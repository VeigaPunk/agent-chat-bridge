/**
 * WhatsApp Agent Platform channel.
 *
 * The platform has no webhooks: the bridge long-polls one endpoint and keeps
 * a cursor in a small state file between restarts. Every message is handled at
 * most once — its id is written to disk before the handler runs, so a crash can
 * lose an answer but never send one twice.
 *
 * The semantics come from the Agent Platform developer manual; the shared
 * Channel contract is described in docs/architecture.md.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Logger } from "../log.ts";
import { splitText, TEXT_ONLY_NOTICE } from "../text.ts";
import type { Channel, InboundMessage, MessageHandler, Reply, WhatsAppAgentOptions } from "../types.ts";
import { FatalChannelError } from "../types.ts";

/** Knobs for tests. Production uses the defaults. */
export interface WhatsAppAgentTestHooks {
  /** Milliseconds since epoch. Default `Date.now`. */
  now?: () => number;
  /** Wait `ms`, resolving early (without rejecting) when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Long-poll timeout sent to the platform, in seconds. Default 25, the manual's maximum. */
  pollTimeoutSeconds?: number;
}

/**
 * Request budget for one HTTP method, shared by every attempt of that method.
 *
 * The platform allows a rolling 60-second window per method; this keeps the
 * timestamps of recent requests and waits until one leaves the window.
 */
export interface RateLimiter {
  /** Wait for a free slot, record it, and return true; false only when aborted. */
  acquire(signal: AbortSignal): Promise<boolean>;
  /** Record a slot if one is free right now; never waits. */
  tryAcquire(): boolean;
}

type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * The manual's window is 60 s. Keep one second of margin so a request made at
 * the very edge of our window is not rejected by the platform's window, which
 * starts counting at a slightly different moment.
 */
const RATE_LIMIT_WINDOW_MS = 61_000;
const UPDATES_PER_WINDOW = 15;
const MESSAGES_PER_WINDOW = 12;
const STATUSES_PER_WINDOW = 12;

const STATE_FILE_NAME = "whatsapp-agent-state.json";
const STATE_VERSION = 1;
/** Old ids are kept only to suppress replays from the platform's 30-day buffer. */
const MAX_HANDLED_IDS = 1_000;

const MAX_SEND_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** The manual asks for a read timeout well above a normal send. */
const SEND_READ_TIMEOUT_MS = 60_000;
const STATUS_READ_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Destination
// ---------------------------------------------------------------------------

/** Poll for one batch, then answer everything in it, until `signal` aborts. */
export function createWhatsAppAgentChannel(options: WhatsAppAgentOptions & WhatsAppAgentTestHooks): Channel {
  const logger = options.logger;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
  const fetchImpl = options.fetch ?? fetch;
  // Accept a base URL written with a trailing slash; URLs are built by appending.
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const stateDir = options.stateDir;
  const stateFile = join(stateDir, STATE_FILE_NAME);

  return {
    name: "whatsapp-agent",

    async run(handler: MessageHandler, signal: AbortSignal): Promise<void> {
      const loaded = await loadState(stateFile, stateDir, now);
      const state = loaded.state;
      logger.info(loaded.created ? "WhatsApp channel started with a new state file" : "WhatsApp channel resumed", {
        offset: state.offset,
        startedAt: state.startedAt,
        handledIds: state.handledIds.length,
        pollTimeoutSeconds,
      });

      const runtime: Runtime = {
        token: options.token,
        baseUrl,
        stateDir,
        stateFile,
        pollTimeoutSeconds,
        fetch: fetchImpl,
        logger,
        sleep,
        signal,
        handler,
        state,
        updates: createRateLimiter(UPDATES_PER_WINDOW, RATE_LIMIT_WINDOW_MS, now, sleep),
        messages: createRateLimiter(MESSAGES_PER_WINDOW, RATE_LIMIT_WINDOW_MS, now, sleep),
        statuses: createRateLimiter(STATUSES_PER_WINDOW, RATE_LIMIT_WINDOW_MS, now, sleep),
      };

      let backoffMs = INITIAL_BACKOFF_MS;
      while (!signal.aborted) {
        if (!(await runtime.updates.acquire(signal))) return;

        const result = await pollOnce(runtime);
        if (result === "aborted") return;
        if (result === "retry") {
          // Warnings were logged where the failure was seen; wait, then grow.
          await sleep(backoffMs, signal);
          backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        } else {
          backoffMs = INITIAL_BACKOFF_MS;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export function createRateLimiter(
  limit: number,
  windowMs: number,
  now: () => number,
  sleep: Sleep,
): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  if (!Number.isInteger(windowMs) || windowMs < 1) throw new RangeError("windowMs must be a positive integer");

  /** Request times still inside the window, oldest first. */
  const recent: number[] = [];

  const prune = (): void => {
    const cutoff = now() - windowMs;
    for (;;) {
      const oldest = recent[0];
      if (oldest === undefined || oldest > cutoff) return;
      recent.shift();
    }
  };

  return {
    async acquire(signal: AbortSignal): Promise<boolean> {
      for (;;) {
        if (signal.aborted) return false;
        prune();
        const oldest = recent[0];
        if (oldest === undefined || recent.length < limit) {
          recent.push(now());
          return true;
        }
        await sleep(oldest + windowMs - now(), signal);
        if (signal.aborted) return false;
      }
    },

    tryAcquire(): boolean {
      prune();
      if (recent.length >= limit) return false;
      recent.push(now());
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/**
 * The poll cursor and the dedupe set, persisted between runs.
 *
 * `offset` is a decimal string, not a number: `next_offset` is a signed 64-bit
 * integer and JavaScript numbers silently lose precision above 2^53.
 */
interface ChannelState {
  /** Unix seconds when this channel first ran with this state file. */
  startedAt: number;
  offset: string;
  /** Ids of handled messages, oldest first, at most MAX_HANDLED_IDS. */
  handledIds: string[];
  /** Membership copy of handledIds, so dedupe does not scan the array. */
  handled: Set<string>;
}

interface LoadedState {
  readonly state: ChannelState;
  /** True when there was no state file and this run created one. */
  readonly created: boolean;
}

async function loadState(stateFile: string, stateDir: string, now: () => number): Promise<LoadedState> {
  let text: string;
  try {
    text = await readFile(stateFile, "utf8");
  } catch (error) {
    if (errorCodeName(error) === "ENOENT") {
      const state: ChannelState = {
        startedAt: Math.floor(now() / 1000),
        offset: "0",
        handledIds: [],
        handled: new Set(),
      };
      // Save before the first poll: a crash on the very first batch must still
      // leave a cursor, otherwise the next start would treat it as new.
      await saveState(stateDir, stateFile, state);
      return { state, created: true };
    }
    throw new FatalChannelError(
      `could not read the WhatsApp state file ${stateFile} (${describeError(error)}); ` +
        "fix it, or delete it to start fresh — messages sent while the bridge was stopped would then be skipped",
    );
  }

  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    throw invalidStateError(stateFile);
  }
  if (!isStoredState(stored)) throw invalidStateError(stateFile);

  const handledIds = stored.handledIds.slice(-MAX_HANDLED_IDS);
  return {
    state: { startedAt: stored.startedAt, offset: stored.offset, handledIds, handled: new Set(handledIds) },
    created: false,
  };
}

interface StoredState {
  readonly version: number;
  readonly startedAt: number;
  readonly offset: string;
  readonly handledIds: string[];
}

function isStoredState(value: unknown): value is StoredState {
  if (typeof value !== "object" || value === null) return false;
  return (
    "version" in value &&
    value.version === STATE_VERSION &&
    "startedAt" in value &&
    typeof value.startedAt === "number" &&
    Number.isInteger(value.startedAt) &&
    value.startedAt >= 0 &&
    "offset" in value &&
    typeof value.offset === "string" &&
    /^-?\d+$/.test(value.offset) &&
    "handledIds" in value &&
    Array.isArray(value.handledIds) &&
    value.handledIds.every((id) => typeof id === "string")
  );
}

function invalidStateError(stateFile: string): FatalChannelError {
  return new FatalChannelError(
    `${stateFile} is not a valid WhatsApp channel state file; delete it to start fresh — ` +
      "messages sent while the bridge was stopped would then be skipped",
  );
}

async function saveState(stateDir: string, stateFile: string, state: ChannelState): Promise<void> {
  const body = JSON.stringify({
    version: STATE_VERSION,
    startedAt: state.startedAt,
    offset: state.offset,
    handledIds: state.handledIds,
  } satisfies StoredState);
  const temporary = `${stateFile}.${process.pid}.tmp`;
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(temporary, body, "utf8");
    // rename is atomic on one filesystem, so a crash leaves the old cursor or
    // the new one, never half a file.
    await rename(temporary, stateFile);
  } catch (error) {
    throw new FatalChannelError(
      `could not save the WhatsApp state file ${stateFile} (${describeError(error)}); ` +
        "stopping so no more messages are acknowledged",
    );
  }
}

function rememberHandled(state: ChannelState, id: string): void {
  state.handledIds.push(id);
  state.handled.add(id);
  while (state.handledIds.length > MAX_HANDLED_IDS) {
    const dropped = state.handledIds.shift();
    if (dropped !== undefined) state.handled.delete(dropped);
  }
}

// ---------------------------------------------------------------------------
// Run context and poll loop
// ---------------------------------------------------------------------------

type PollResult = "ok" | "empty" | "retry" | "aborted";

/** Everything one `run` call needs; built after the state file is loaded. */
interface Runtime {
  readonly token: string;
  readonly baseUrl: string;
  readonly stateDir: string;
  readonly stateFile: string;
  readonly pollTimeoutSeconds: number;
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  readonly sleep: Sleep;
  readonly signal: AbortSignal;
  readonly handler: MessageHandler;
  readonly state: ChannelState;
  readonly updates: RateLimiter;
  readonly messages: RateLimiter;
  readonly statuses: RateLimiter;
}

async function pollOnce(runtime: Runtime): Promise<PollResult> {
  const { logger, signal, state } = runtime;
  // The manual wants the cursor sent back unchanged, so it goes in as the
  // exact decimal string that came out of the previous response.
  const url =
    `${runtime.baseUrl}/updates?offset=${encodeURIComponent(state.offset)}` +
    `&limit=100&timeout=${runtime.pollTimeoutSeconds}`;
  // The request is held for `timeout` seconds, so the read timeout must be
  // well above that; the platform closes the poll itself.
  const readTimeoutMs = (runtime.pollTimeoutSeconds + 15) * 1000;

  let response: Response;
  try {
    response = await runtime.fetch(url, {
      headers: { authorization: `Bearer ${runtime.token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(readTimeoutMs)]),
    });
  } catch (error) {
    if (signal.aborted) return "aborted";
    logger.warn("WhatsApp update poll failed", { error: describeError(error) });
    return "retry";
  }

  if (response.status === 204) {
    // The poll timeout elapsed with nothing to deliver; the cursor is unchanged.
    await discardBody(response);
    return "empty";
  }

  if (response.status === 200) {
    let bodyText: string;
    try {
      bodyText = await response.text();
    } catch (error) {
      if (signal.aborted) return "aborted";
      logger.warn("could not read the WhatsApp update response", { error: describeError(error) });
      return "retry";
    }
    const batch = parseUpdates(bodyText);
    if (batch === undefined) {
      // No usable next_offset means the cursor cannot move; re-poll from the
      // same place instead of guessing one.
      logger.warn("WhatsApp returned an update response without a usable next_offset", {
        bytes: bodyText.length,
      });
      return "retry";
    }
    await handleBatch(runtime, batch);
    return "ok";
  }

  const failure = await readFailure(response);
  const { status, code } = failure;

  if (status === 401 || (status === 400 && code === 100)) {
    throw new FatalChannelError(
      `WhatsApp rejected the agent's API token (HTTP ${status}, code ${code ?? "unknown"}); ` +
        "regenerate it in WhatsApp (agent chat > Chat info > API key) and update WHATSAPP_AGENT_TOKEN",
    );
  }

  if (status === 409) {
    logger.warn("another poller is using this agent's token; run only one bridge per agent", {
      status,
      code,
    });
    return "retry";
  }

  if (status === 429 || status >= 500) {
    logger.warn("WhatsApp update poll failed; backing off", { status, code });
    return "retry";
  }

  if (status >= 400 && status < 500) {
    throw new FatalChannelError(
      `WhatsApp rejected the update poll (HTTP ${status}, code ${code ?? "unknown"})`,
    );
  }

  logger.warn("WhatsApp returned an unexpected status for the update poll", { status });
  return "retry";
}

interface UpdatesBatch {
  /** Raw message objects in platform order; statuses are dropped. */
  readonly messages: readonly unknown[];
  /** The platform's exact next cursor, as decimal text. */
  readonly nextOffset: string;
}

/** Reviver shape with the raw source text that Node 24 provides. */
type SourceAwareReviver = (
  key: string,
  value: unknown,
  context?: { readonly source?: string },
) => unknown;

function parseUpdates(bodyText: string): UpdatesBatch | undefined {
  // A plain JSON.parse would turn `next_offset` into a double and lose
  // precision above 2^53. Node 24 passes the raw source text of each primitive
  // to the reviver, so the cursor can be stored and sent back exactly as the
  // platform wrote it. The cast is needed because TypeScript's JSON.parse
  // typing predates the reviver's third `context` argument.
  let nextOffset: string | undefined;
  const reviver = ((key: string, value: unknown, context?: { readonly source?: string }) => {
    if (key === "next_offset" && context?.source !== undefined) nextOffset = context.source;
    return value;
  }) as SourceAwareReviver;

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText, reviver);
  } catch {
    return undefined;
  }
  if (nextOffset === undefined || !/^-?\d+$/.test(nextOffset)) return undefined;
  return { messages: collectMessages(parsed), nextOffset };
}

/**
 * Pull `changes[].value.messages[]` out of an update response.
 *
 * Messages and statuses share one sequence and may arrive together; the channel
 * only ever answers messages. Each field is checked where it is used, so a
 * changed or partial body yields fewer messages instead of throwing.
 */
function collectMessages(body: unknown): unknown[] {
  const messages: unknown[] = [];
  if (typeof body !== "object" || body === null || !("entry" in body)) return messages;
  const entries = body.entry;
  if (!Array.isArray(entries)) return messages;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || !("changes" in entry)) continue;
    const changes = entry.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (typeof change !== "object" || change === null || !("value" in change)) continue;
      const value = change.value;
      if (typeof value !== "object" || value === null || !("messages" in value)) continue;
      const batch = value.messages;
      if (Array.isArray(batch)) messages.push(...batch);
    }
  }
  return messages;
}

async function handleBatch(runtime: Runtime, batch: UpdatesBatch): Promise<void> {
  let skippedBacklog = 0;
  for (const raw of batch.messages) {
    const message = readMessage(raw);
    if (message === undefined) {
      runtime.logger.warn("ignoring a malformed WhatsApp message");
      continue;
    }
    if (runtime.state.handled.has(message.id)) continue;
    if (message.timestamp < runtime.state.startedAt) {
      // First run starts at offset 0, which replays up to 30 days of backlog.
      // Answering it would spam the user for messages written before the bridge
      // existed, so older-than-start messages are dropped unanswered.
      skippedBacklog += 1;
      continue;
    }

    // Shutting down: leave the rest of the batch, and the cursor, for the next
    // run. Claiming a message now would mark it handled while its reply is
    // cancelled, so it would never be answered.
    if (runtime.signal.aborted) return;
    rememberHandled(runtime.state, message.id);
    // At-most-once: the id reaches disk before the handler runs. A crash now
    // loses this answer instead of sending it twice after the restart.
    await saveState(runtime.stateDir, runtime.stateFile, runtime.state);
    await dispatch(runtime, message);
  }
  if (skippedBacklog > 0) {
    runtime.logger.info("skipped WhatsApp messages from before the bridge first started", {
      count: skippedBacklog,
    });
  }

  if (batch.nextOffset !== runtime.state.offset) {
    runtime.state.offset = batch.nextOffset;
    await saveState(runtime.stateDir, runtime.stateFile, runtime.state);
  }
}

// ---------------------------------------------------------------------------
// One message
// ---------------------------------------------------------------------------

interface IncomingMessage {
  readonly from: string;
  readonly id: string;
  /** Unix seconds, as the platform reports it. */
  readonly timestamp: number;
  readonly type: string;
  readonly text: string | undefined;
}

interface ReadReceipt {
  /** True once a read receipt (with or without typing) was accepted. */
  sent: boolean;
}

function readMessage(raw: unknown): IncomingMessage | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const from = "from" in raw ? raw.from : undefined;
  const id = "id" in raw ? raw.id : undefined;
  const timestamp = "timestamp" in raw ? raw.timestamp : undefined;
  const type = "type" in raw ? raw.type : undefined;
  if (typeof from !== "string" || typeof id !== "string" || typeof type !== "string") return undefined;
  const seconds = typeof timestamp === "string" ? Number(timestamp) : timestamp;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;

  let text: string | undefined;
  if ("text" in raw) {
    const payload = raw.text;
    if (typeof payload === "object" && payload !== null && "body" in payload && typeof payload.body === "string") {
      text = payload.body;
    }
  }
  return { from, id, timestamp: seconds, type, text };
}

async function dispatch(runtime: Runtime, message: IncomingMessage): Promise<void> {
  const receipt: ReadReceipt = { sent: false };
  const reply = createReply(runtime, message.from, message.id, receipt);

  try {
    if (message.type === "reaction") {
      // A reaction is not something to answer; a text-only notice on a 👍
      // would be noise.
      runtime.logger.info("ignoring a WhatsApp reaction", { messageId: message.id });
    } else if (message.type === "text") {
      const text = message.text ?? "";
      if (text.trim() === "") {
        runtime.logger.info("ignoring a blank WhatsApp text message", { messageId: message.id });
      } else {
        runtime.logger.info("received a WhatsApp text message", {
          messageId: message.id,
          length: text.length,
        });
        try {
          await runtime.handler(toInbound(message, text), reply);
        } catch (error) {
          // One failed answer must not stop the channel.
          runtime.logger.error("the message handler threw; continuing", {
            messageId: message.id,
            error: describeError(error),
          });
        }
      }
    } else {
      runtime.logger.info("answering a non-text message with the text-only notice", {
        messageId: message.id,
        type: message.type,
      });
      try {
        await reply.text(TEXT_ONLY_NOTICE);
      } catch (error) {
        runtime.logger.warn("could not send the text-only notice", {
          messageId: message.id,
          error: describeError(error),
        });
      }
    }
  } finally {
    // The user should see the message was read even when no answer followed
    // (reaction, blank text, handler crash). typing() already sent the receipt
    // on success, so only the missing case is filled in, best effort.
    if (!receipt.sent) await sendReadStatus(runtime, message.id, false, receipt);
  }
}

function toInbound(message: IncomingMessage, text: string): InboundMessage {
  return {
    channel: "whatsapp-agent",
    conversationId: message.from,
    senderId: message.from,
    messageId: message.id,
    text,
    timestamp: message.timestamp,
  };
}

function createReply(runtime: Runtime, to: string, messageId: string, receipt: ReadReceipt): Reply {
  return {
    typing: (): Promise<void> => sendReadStatus(runtime, messageId, true, receipt),

    async text(text: string): Promise<void> {
      const chunks = splitText(text);
      let chunkNumber = 0;
      // One chunk at a time keeps the platform's ordering guarantee; it does
      // not allow concurrent sends to the same recipient.
      for (const chunk of chunks) {
        chunkNumber += 1;
        await sendTextChunk(runtime, to, chunk, chunkNumber, chunks.length);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP sends
// ---------------------------------------------------------------------------

/**
 * Send one chunk with retries for outcomes that are known not to have been
 * delivered. An unknown outcome is never retried: a duplicate is worse than a
 * lost answer, and the handler already has the user's message.
 */
async function sendTextChunk(
  runtime: Runtime,
  to: string,
  text: string,
  chunk: number,
  chunkCount: number,
): Promise<void> {
  const fields = { chunk, of: chunkCount, length: text.length };
  let backoffMs = INITIAL_BACKOFF_MS;

  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
    // Every attempt, retries included, spends one slot of the platform budget.
    if (!(await runtime.messages.acquire(runtime.signal))) {
      throw new Error("the WhatsApp send was cancelled before it was accepted");
    }

    let response: Response;
    try {
      response = await runtime.fetch(`${runtime.baseUrl}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "text",
          text: { body: text },
        }),
        signal: AbortSignal.any([runtime.signal, AbortSignal.timeout(SEND_READ_TIMEOUT_MS)]),
      });
    } catch (error) {
      if (runtime.signal.aborted) {
        throw new Error("the WhatsApp send was cancelled before it was accepted");
      }
      if (didNotReachServer(error)) {
        // Connection refused or DNS failure: no request reached the platform,
        // so retrying cannot duplicate anything.
        runtime.logger.warn("WhatsApp send could not reach the platform; retrying", {
          ...fields,
          attempt,
          error: describeError(error),
        });
        if (attempt === MAX_SEND_ATTEMPTS) {
          throw new Error(
            `WhatsApp could not be reached after ${MAX_SEND_ATTEMPTS} attempts; the message was not sent`,
          );
        }
        await runtime.sleep(backoffMs, runtime.signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        continue;
      }
      runtime.logger.warn("WhatsApp send outcome is unknown; not retrying", {
        ...fields,
        attempt,
        error: describeError(error),
      });
      throw new Error(
        "the WhatsApp send outcome is unknown; it was not retried to avoid sending a duplicate",
      );
    }

    if (response.ok) {
      await discardBody(response);
      return;
    }

    const failure = await readFailure(response);
    if (failure.status === 429 || (failure.status === 503 && failure.code === 131016)) {
      // These two responses mean the platform did not accept the message.
      runtime.logger.warn("WhatsApp did not accept the send; retrying", {
        ...fields,
        attempt,
        status: failure.status,
        code: failure.code,
      });
      if (attempt === MAX_SEND_ATTEMPTS) {
        throw new Error(
          `WhatsApp did not accept the message after ${MAX_SEND_ATTEMPTS} attempts ` +
            `(HTTP ${failure.status}, code ${failure.code ?? "unknown"}); it was not sent`,
        );
      }
      await runtime.sleep(backoffMs, runtime.signal);
      backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      continue;
    }

    if (failure.status >= 500) {
      // 500 and other 5xx leave it unknown whether the text went out.
      runtime.logger.warn("WhatsApp send outcome is unknown; not retrying", {
        ...fields,
        attempt,
        status: failure.status,
        code: failure.code,
      });
      throw new Error(
        `the WhatsApp send outcome is unknown (HTTP ${failure.status}, code ${failure.code ?? "unknown"}); ` +
          "it was not retried to avoid sending a duplicate",
      );
    }

    // Other 4xx: the platform rejected the request, so nothing was sent.
    runtime.logger.error("WhatsApp rejected the message", {
      ...fields,
      status: failure.status,
      code: failure.code,
    });
    throw new Error(
      `WhatsApp rejected the message (HTTP ${failure.status}, code ${failure.code ?? "unknown"}); it was not sent`,
    );
  }
}

/**
 * Mark a message as read, optionally with a typing indicator.
 *
 * Best effort by contract: never throws and never retries. The statuses budget
 * is shared with typing indicators, so a spent budget silently skips the call.
 */
async function sendReadStatus(
  runtime: Runtime,
  messageId: string,
  typing: boolean,
  receipt: ReadReceipt,
): Promise<void> {
  if (!runtime.statuses.tryAcquire()) {
    runtime.logger.info("skipping the read receipt: the statuses rate limit is used up", { messageId });
    return;
  }

  const body: Record<string, unknown> = {
    messaging_product: "whatsapp",
    status: "read",
    message_id: messageId,
  };
  if (typing) body.typing_indicator = { type: "text" };

  try {
    const response = await runtime.fetch(`${runtime.baseUrl}/statuses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runtime.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([runtime.signal, AbortSignal.timeout(STATUS_READ_TIMEOUT_MS)]),
    });
    if (response.ok) {
      await discardBody(response);
      receipt.sent = true;
      return;
    }
    const failure = await readFailure(response);
    runtime.logger.warn("WhatsApp did not accept the read receipt", {
      messageId,
      status: failure.status,
      code: failure.code,
      typing,
    });
  } catch (error) {
    runtime.logger.warn("could not send the read receipt", {
      messageId,
      error: describeError(error),
      typing,
    });
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return promise;
  }
  const finish = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", finish);
    resolve();
  };
  const timer = setTimeout(finish, ms);
  signal.addEventListener("abort", finish, { once: true });
  return promise;
}

/** Read an error response's `error.code` without ever touching the token. */
async function readFailure(response: Response): Promise<{ status: number; code: number | undefined }> {
  try {
    const body: unknown = JSON.parse(await response.text());
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = body.error;
      if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number") {
        return { status: response.status, code: error.code };
      }
    }
  } catch {
    // An empty or non-JSON error body still has a status worth reporting.
  }
  return { status: response.status, code: undefined };
}

/** Drain a response body so the socket can be reused or closed. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // The body no longer matters once the status was read.
  }
}

function errorCodeName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** The `cause` of a thrown error, when it has one. */
function errorCause(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("cause" in error)) return undefined;
  return error.cause;
}

/**
 * True when the connection failed before a request could reach the platform.
 * Node reports this as `TypeError("fetch failed")` whose cause (sometimes an
 * AggregateError covering IPv4 and IPv6) carries the system error code.
 */
function didNotReachServer(error: unknown): boolean {
  const codes = [errorCodeName(error)];
  const cause = errorCause(error);
  codes.push(errorCodeName(cause));
  if (cause instanceof AggregateError) {
    codes.push(...cause.errors.map((inner) => errorCodeName(inner)));
  }
  return codes.some((code) => code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN");
}

/** Short, log-safe description of an error: its name and system code only. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = errorCodeName(error) ?? errorCodeName(errorCause(error));
    return code === undefined ? error.name : `${error.name} (${code})`;
  }
  return "unknown error";
}
