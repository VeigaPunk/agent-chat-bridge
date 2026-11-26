/**
 * Telegram Bot API channel.
 *
 * A Telegram bot has no inbox: it asks `getUpdates` and the platform holds the
 * request open until a message arrives or the timeout passes (long polling).
 * That keeps the bridge behind NAT, with no webhook and no open port.
 *
 * The token is part of every request URL (`/bot<token>/<method>`), so URLs
 * never appear in a log line or an error message. Error descriptions come
 * from Telegram and are redacted before use as well, so nothing the API sends
 * back can echo the secret into a log.
 */

import type { Channel, InboundMessage, MessageHandler, Reply, TelegramOptions } from "../types.ts";
import { FatalChannelError } from "../types.ts";
import { TEXT_ONLY_NOTICE, splitText } from "../text.ts";

/** Dependencies a test can replace to run without real time or network. */
export interface TelegramInternals {
  /** Waits `ms`; must resolve early (not reject) when `signal` aborts. Default: real timer. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Milliseconds clock for the stranger-notice rate limit. Default: Date.now. */
  now?: () => number;
  /** getUpdates long-poll timeout in seconds. Default: 30. */
  pollTimeoutSeconds?: number;
}

/** One notice per stranger per hour: enough to be helpful, not enough to spam. */
const STRANGER_NOTICE_INTERVAL_MS = 60 * 60 * 1000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_SEND_ATTEMPTS = 5;
const DEFAULT_POLL_TIMEOUT_SECONDS = 30;

/**
 * What a stranger is told. Tests and docs rely on the exact wording, so keep
 * it in one place.
 */
export function strangerNotice(userId: string): string {
  return (
    `This bot is private. Your Telegram user id is ${userId}. ` +
    "If this is your bot, add this id to TELEGRAM_ALLOWED_USER_IDS and restart the bridge."
  );
}

interface TelegramEnvelope<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}

interface TelegramChat {
  id: number;
  type: string;
}

interface TelegramUser {
  id: number;
  is_bot?: boolean;
}

interface TelegramMessage {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

/**
 * An error Telegram reported, or a network failure. `status` is 0 for the
 * network case so the retry policy has one thing to branch on.
 */
class TelegramApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(message: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.name = "TelegramApiError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The token is rejected; no amount of retrying will help. */
class TelegramTokenError extends FatalChannelError {
  readonly status: number;

  constructor(status: number) {
    super(
      `Telegram rejected the bot token (HTTP ${status}). Check TELEGRAM_BOT_TOKEN, ` +
        "or create a new token with /token in @BotFather.",
    );
    this.status = status;
  }
}

/** Status for logs. Anything that is not a Telegram error has no status. */
function statusOf(error: unknown): number {
  if (error instanceof TelegramApiError || error instanceof TelegramTokenError) {
    return error.status;
  }
  return 0;
}

/** The OS-level code of a failed fetch, when it has one (e.g. "ECONNRESET"). */
function networkCode(cause: unknown): string | undefined {
  const direct = (cause as { code?: unknown } | null)?.code;
  if (typeof direct === "string") return direct;
  const nested = (cause as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof nested === "string" ? nested : undefined;
}

/** Real sleep used outside tests. Resolving on abort keeps shutdown prompt. */
function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const finish = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", finish);
    resolve();
  };
  const timer = setTimeout(finish, ms);
  signal.addEventListener("abort", finish, { once: true });
  return promise;
}

export function createTelegramChannel(
  options: TelegramOptions,
  internals: TelegramInternals = {},
): Channel {
  const { logger, token, baseUrl } = options;
  const fetchFn = options.fetch ?? fetch;
  const sleep = internals.sleep ?? defaultSleep;
  const now = internals.now ?? Date.now;
  const pollTimeoutSeconds = internals.pollTimeoutSeconds ?? DEFAULT_POLL_TIMEOUT_SECONDS;

  // Built once: access checks run for every message and the list never changes
  // while the process lives.
  const allowedUserIds = new Set(
    options.allowedUserIds.map((id) => id.trim()).filter((id) => id !== ""),
  );
  const lastNoticeAt = new Map<string, number>();

  /** Defence in depth: no string built from server data may contain the token. */
  const redact = (text: string): string =>
    token === "" ? text : text.split(token).join("<redacted>");

  /**
   * One HTTP attempt. Returns the result, or throws `TelegramApiError` / a
   * fatal token error. Never retries: that is the caller's decision.
   */
  async function request<T>(method: string, body: unknown, signal: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      // An aborted caller is a shutdown, not a transient network failure.
      if (signal.aborted) throw cause;
      const code = networkCode(cause);
      throw new TelegramApiError(
        `Telegram ${method} failed: network error${code === undefined ? "" : ` (${code})`}`,
        0,
      );
    }

    let envelope: TelegramEnvelope<T>;
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed !== "object" || parsed === null) {
        throw new TypeError("body is not a JSON object");
      }
      envelope = parsed as TelegramEnvelope<T>;
    } catch (cause) {
      if (signal.aborted) throw cause;
      throw new TelegramApiError(`Telegram ${method} failed: network error`, 0);
    }

    if (response.ok && envelope.ok === true) {
      return envelope.result as T;
    }

    // HTTP status is authoritative. The body's error_code is a fallback for a
    // proxy that answers 200 with an error envelope.
    const status = response.status >= 400 ? response.status : (envelope.error_code ?? response.status);

    // A bad token stays bad, and a mistyped base URL rarely fixes itself.
    if (status === 401 || status === 404) {
      throw new TelegramTokenError(status);
    }

    const description =
      envelope.description === undefined ? "" : `: ${redact(envelope.description)}`;
    throw new TelegramApiError(
      `Telegram ${method} failed: HTTP ${status}${description}`,
      status,
      envelope.parameters?.retry_after,
    );
  }

  async function pollUpdates(
    offset: number | undefined,
    signal: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    const body: { timeout: number; allowed_updates: string[]; offset?: number } = {
      timeout: pollTimeoutSeconds,
      allowed_updates: ["message"],
    };
    if (offset !== undefined) body.offset = offset;
    return request<TelegramUpdate[]>("getUpdates", body, signal);
  }

  /**
   * Why a final confirmation is needed: the last long poll may have been
   * aborted before Telegram received the new offset, so a restart could
   * redeliver updates this process already handled. A fresh signal keeps
   * shutdown bounded; failures here are safe to ignore.
   */
  async function confirmOffset(offset: number): Promise<void> {
    try {
      await request<TelegramUpdate[]>(
        "getUpdates",
        { offset, timeout: 0, limit: 1, allowed_updates: ["message"] },
        AbortSignal.timeout(5_000),
      );
    } catch {
      // Best effort: shutdown must not fail because Telegram is unreachable.
    }
  }

  async function sendMessage(chatId: number, text: string, signal: AbortSignal): Promise<void> {
    let backoff = INITIAL_BACKOFF_MS;
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        await request("sendMessage", { chat_id: chatId, text }, signal);
        return;
      } catch (error) {
        // Fatal token errors and caller aborts are not retryable.
        if (!(error instanceof TelegramApiError)) throw error;
        const retryable = error.status === 0 || error.status === 429 || error.status >= 500;
        if (!retryable) throw error;
        if (attempt >= MAX_SEND_ATTEMPTS) throw error;

        const waitMs =
          error.status === 429 && error.retryAfterSeconds !== undefined
            ? error.retryAfterSeconds * 1000
            : backoff;
        logger.warn("sendMessage failed, retrying", {
          status: error.status,
          attempt,
          wait_ms: waitMs,
        });
        await sleep(waitMs, signal);
        // 429 already told us when to come back; only blind failures grow.
        if (error.status !== 429) backoff *= 2;
      }
    }
  }

  /** Typing is a nicety: one attempt, never an error for the caller. */
  async function sendTyping(chatId: number, signal: AbortSignal): Promise<void> {
    try {
      await request("sendChatAction", { chat_id: chatId, action: "typing" }, signal);
    } catch (error) {
      logger.warn("typing indicator failed", { status: statusOf(error) });
    }
  }

  async function sendStrangerNoticeIfDue(
    userId: string,
    chatId: number,
    signal: AbortSignal,
  ): Promise<void> {
    const timestamp = now();
    const previous = lastNoticeAt.get(userId);
    if (previous !== undefined && timestamp - previous < STRANGER_NOTICE_INTERVAL_MS) {
      return;
    }

    // Record before sending: if the send fails, the next message must not try
    // again, otherwise a stranger could make the bot hammer Telegram.
    lastNoticeAt.set(userId, timestamp);
    for (const [id, sentAt] of lastNoticeAt) {
      if (timestamp - sentAt >= STRANGER_NOTICE_INTERVAL_MS) lastNoticeAt.delete(id);
    }

    try {
      await sendMessage(chatId, strangerNotice(userId), signal);
    } catch (error) {
      logger.warn("could not send the stranger notice", {
        user_id: userId,
        status: statusOf(error),
      });
    }
  }

  async function handleUpdate(
    update: TelegramUpdate,
    handler: MessageHandler,
    signal: AbortSignal,
  ): Promise<void> {
    const msg = update.message;
    if (!msg) return;

    // A bot in a group would answer everybody; this bridge is one-to-one only.
    if (msg.chat.type !== "private") {
      logger.info("ignoring a message from a non-private chat", {
        update_id: update.update_id,
        chat_type: msg.chat.type,
      });
      return;
    }

    // Bots cannot be users here, and a missing sender has no identity to gate.
    if (!msg.from || msg.from.is_bot) return;

    const senderId = String(msg.from.id);
    const conversationId = String(msg.chat.id);

    if (!allowedUserIds.has(senderId)) {
      logger.warn("message from a user who is not allowed", { user_id: senderId });
      await sendStrangerNoticeIfDue(senderId, msg.chat.id, signal);
      return;
    }

    if (typeof msg.text !== "string" || msg.text.trim() === "") {
      try {
        await sendMessage(msg.chat.id, TEXT_ONLY_NOTICE, signal);
      } catch (error) {
        logger.warn("could not send the text-only notice", {
          user_id: senderId,
          status: statusOf(error),
        });
      }
      return;
    }

    const message: InboundMessage = {
      channel: "telegram",
      conversationId,
      senderId,
      messageId: String(msg.message_id),
      text: msg.text,
      timestamp: msg.date,
    };

    const reply: Reply = {
      typing: () => sendTyping(msg.chat.id, signal),
      text: async (text) => {
        // Telegram drops anything past 4096 characters, so the reply is split
        // into several messages and sent in order. No parse_mode: model output
        // is plain text and should never be interpreted as markup.
        for (const chunk of splitText(text)) {
          await sendMessage(msg.chat.id, chunk, signal);
        }
      },
    };

    await handler(message, reply);
  }

  return {
    name: "telegram",

    async run(handler: MessageHandler, signal: AbortSignal): Promise<void> {
      logger.info("polling", { allowed_users: allowedUserIds.size });

      // Telegram remembers which updates were confirmed; the cursor lives in
      // memory because after a restart the platform simply redelivers.
      let offset: number | undefined;
      let backoff = INITIAL_BACKOFF_MS;
      // Set when an update was handled but no completed getUpdates has yet
      // carried its offset. An aborted long poll does not count as confirmation.
      let needsConfirmation = false;

      while (!signal.aborted) {
        let updates: TelegramUpdate[];
        try {
          updates = await pollUpdates(offset, signal);
        } catch (error) {
          if (error instanceof FatalChannelError) throw error;
          if (signal.aborted) break;
          if (!(error instanceof TelegramApiError)) throw error;

          if (error.status === 429) {
            const waitMs =
              error.retryAfterSeconds !== undefined ? error.retryAfterSeconds * 1000 : backoff;
            logger.warn("getUpdates rate limited", {
              status: 429,
              retry_after: error.retryAfterSeconds,
            });
            await sleep(waitMs, signal);
            continue;
          }

          if (error.status === 409) {
            // Happens when a second copy of the bot runs, or a webhook is set:
            // Telegram allows only one receiver.
            logger.warn(
              "getUpdates conflict (HTTP 409): another copy of this bot is polling, or a webhook is set. Stop the other copy, or remove the webhook with deleteWebhook.",
              { status: 409 },
            );
          } else if (error.status >= 400 && error.status < 500) {
            // A persistent 4xx would otherwise turn the loop into a spin.
            logger.error("getUpdates rejected", { status: error.status });
          } else {
            logger.warn("getUpdates failed, retrying", { status: error.status });
          }

          await sleep(backoff, signal);
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
          continue;
        }

        // A completed poll proves Telegram received the offset we sent.
        backoff = INITIAL_BACKOFF_MS;
        needsConfirmation = false;

        for (const update of updates) {
          if (signal.aborted) break;
          try {
            await handleUpdate(update, handler, signal);
          } catch (error) {
            // The message may quote the user or the API; only the class is safe.
            logger.error("handler failed", {
              update_id: update.update_id,
              error: error instanceof Error ? error.name : "unknown",
            });
          }
          // An update handled while shutting down is not confirmed: a restart
          // may deliver it again, which is better than losing it.
          if (signal.aborted) break;
          offset = update.update_id + 1;
          needsConfirmation = true;
        }
      }

      if (needsConfirmation && offset !== undefined) {
        await confirmOffset(offset);
      }
    },
  };
}
