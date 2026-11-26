/**
 * `ModelBackend` for the Claude Messages API.
 *
 * The bridge does not stream: one `complete` call is one HTTP request that
 * resolves with the whole answer, retries included. The bridge therefore only
 * has to handle one "give up" error per user message.
 *
 * Error messages contain metadata only (HTTP status, error type, request id,
 * attempt count), so they are safe to log and safe to show to a user.
 */

import { setTimeout as sleepFor } from "node:timers/promises";

import type { AnthropicConfig, ChatTurn, ModelBackend } from "../types.ts";

/**
 * Per-attempt deadline. A non-streamed answer of a few thousand tokens can
 * take a minute or more when the API is busy, so two minutes is the default.
 */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Retries after the first attempt, so at most three attempts in total. */
const MAX_RETRIES = 2;

const ANTHROPIC_VERSION = "2023-06-01";

/** A server may ask us to wait before retrying; never wait more than this. */
const MAX_RETRY_AFTER_MS = 60_000;

export interface AnthropicDeps {
  /** Defaults to the global `fetch`; tests inject a fake. */
  fetch?: typeof fetch;
  /** Wait between retries. Defaults to a `setTimeout` promise. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Per-attempt deadline in milliseconds. Overridable so tests stay fast. */
  timeoutMs?: number;
}

/**
 * A failed call to the Claude API.
 *
 * `message` is built from metadata only, so it can be logged and sent to the
 * user without leaking the API key or the conversation.
 */
export class AnthropicApiError extends Error {
  override name = "AnthropicApiError";
  /** HTTP status, or `undefined` when no response arrived (network, timeout). */
  status: number | undefined;
  /** `error.type` from the response body, when it could be read. */
  errorType: string | undefined;
  /** `request_id` from the body or the `request-id` header, when present. */
  requestId: string | undefined;

  constructor(
    message: string,
    details: { status?: number; errorType?: string; requestId?: string } = {},
  ) {
    super(message);
    this.status = details.status;
    this.errorType = details.errorType;
    this.requestId = details.requestId;
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  sleepFor(ms, undefined, { signal });

export function createAnthropicBackend(
  config: AnthropicConfig,
  deps: AnthropicDeps = {},
): ModelBackend {
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${config.baseUrl}/v1/messages`;

  return {
    async complete(turns: readonly ChatTurn[], signal?: AbortSignal): Promise<string> {
      const headers = {
        "x-api-key": config.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      };
      const body = JSON.stringify(buildRequestBody(config, turns));

      for (let attempt = 0; ; attempt += 1) {
        // `AbortSignal.timeout` ends one attempt; the caller's signal can end
        // the whole call (shutdown, for example). `any` fires on either one.
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const attemptSignal = AbortSignal.any(
          [timeoutSignal, signal].filter(
            (candidate): candidate is AbortSignal => candidate !== undefined,
          ),
        );

        let response: Response;
        try {
          response = await doFetch(url, {
            method: "POST",
            headers,
            body,
            signal: attemptSignal,
          });
        } catch (error) {
          if (signal?.aborted) {
            // The caller cancelled. That is not a failure to retry; pass the
            // original abort error through so the caller can recognise it.
            throw error;
          }
          if (timeoutSignal.aborted) {
            // Retrying a timeout would make the user wait twice as long for an
            // answer that is already late, and a request this slow is unlikely
            // to be faster on the next attempt.
            throw new AnthropicApiError(`Claude API request timed out after ${timeoutMs / 1000}s`);
          }
          if (attempt < MAX_RETRIES) {
            await sleep(backoffMs(attempt), signal);
            continue;
          }
          throw new AnthropicApiError(
            `Claude API request failed: network error (after ${attemptLabel(attempt + 1)})`,
          );
        }

        if (response.ok) {
          return await readAnswer(response);
        }

        // The API documents `x-should-retry: false` so a caller can be told not
        // to retry even though the status normally is transient. Follow it.
        const apiSaysRetry =
          response.headers.get("x-should-retry")?.trim().toLowerCase() !== "false";
        const retryable =
          (response.status === 429 || response.status === 529 || response.status >= 500) &&
          apiSaysRetry;
        if (retryable && attempt < MAX_RETRIES) {
          const delay = retryDelayMs(response, attempt);
          // Discard the error body we will not read, so the connection is
          // released now instead of whenever garbage collection gets to it.
          await response.body?.cancel();
          await sleep(delay, signal);
          continue;
        }
        throw await httpError(response, attempt + 1);
      }
    },
  };
}

/** The request body described by the Messages API docs. */
function buildRequestBody(
  config: AnthropicConfig,
  turns: readonly ChatTurn[],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: config.maxTokens,
    messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
  };
  // The field is optional. Leave it out when there is no instruction to send:
  // an empty string carries no meaning and would only add noise to the request.
  if (config.systemPrompt !== undefined && config.systemPrompt !== "") {
    body.system = config.systemPrompt;
  }
  return body;
}

/** Read a successful response: every text block, in order, joined as one. */
async function readAnswer(response: Response): Promise<string> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // Never attach the parser error: its message can quote the raw body, which
    // may contain the user's message.
    throw new AnthropicApiError("Claude API returned an unreadable response", {
      status: response.status,
    });
  }

  const { text, stopReason } = parseAnswerBody(payload);
  if (text.trim() === "") {
    // A refusal, or a response that ran out of tokens before writing anything,
    // has no text to send back. Tell the caller why instead of sending "".
    throw new AnthropicApiError(`Claude API returned no text (stop_reason: ${stopReason})`, {
      status: response.status,
    });
  }
  return text;
}

/** The two fields of a Messages API answer that this backend uses. */
interface AnswerBody {
  /** Every text block joined in order; non-text blocks are skipped. */
  text: string;
  /** `stop_reason`, or "unknown" when the body did not carry one. */
  stopReason: string;
}

/** Pull the answer out of a 200 body, which is untrusted JSON until proven. */
function parseAnswerBody(payload: unknown): AnswerBody {
  if (typeof payload !== "object" || payload === null) {
    return { text: "", stopReason: "unknown" };
  }

  const content = "content" in payload ? payload.content : undefined;
  let text = "";
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
      ) {
        text += block.text;
      }
    }
  }

  const stopReason =
    "stop_reason" in payload && typeof payload.stop_reason === "string"
      ? payload.stop_reason
      : "unknown";
  return { text, stopReason };
}

/** Turn a non-2xx response into a safe, informative error. */
async function httpError(response: Response, attempts: number): Promise<AnthropicApiError> {
  let errorType: string | undefined;
  let requestId: string | undefined;
  try {
    ({ errorType, requestId } = parseErrorBody(await response.json()));
  } catch {
    // A proxy may answer with HTML or plain text. The status is still useful.
  }
  // The body is authoritative, but some responses only carry the id in a header.
  requestId ??= response.headers.get("request-id") ?? undefined;

  // Deliberately do not include the body's `error.message`: the API may quote
  // parts of the request in it, and this message must be safe to log.
  const kind = errorType ?? "unknown_error";
  const requestPart = requestId === undefined ? "" : `request ${requestId}, `;
  return new AnthropicApiError(
    `Claude API request failed: HTTP ${response.status} ${kind} (${requestPart}after ${attemptLabel(attempts)})`,
    { status: response.status, errorType, requestId },
  );
}

/** The identifiers an error body carries, when it has them. */
interface ErrorBody {
  errorType: string | undefined;
  requestId: string | undefined;
}

/** Read `error.type` and `request_id` from untrusted JSON. */
function parseErrorBody(payload: unknown): ErrorBody {
  if (typeof payload !== "object" || payload === null) {
    return { errorType: undefined, requestId: undefined };
  }

  let errorType: string | undefined;
  if ("error" in payload) {
    const error = payload.error;
    if (
      typeof error === "object" &&
      error !== null &&
      "type" in error &&
      typeof error.type === "string"
    ) {
      errorType = error.type;
    }
  }

  const requestId =
    "request_id" in payload && typeof payload.request_id === "string"
      ? payload.request_id
      : undefined;
  return { errorType, requestId };
}

/** Wait before retry number `retryIndex` (0-based). */
function retryDelayMs(response: Response, retryIndex: number): number {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const raw = header.trim();
    const seconds = Number(raw);
    // The API sends seconds. An HTTP-date, if a proxy ever sent one, parses as
    // NaN here and falls back to our own backoff.
    if (raw !== "" && Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
  }
  return backoffMs(retryIndex);
}

function backoffMs(retryIndex: number): number {
  return 1000 * 2 ** retryIndex;
}

function attemptLabel(attempts: number): string {
  return `${attempts} ${attempts === 1 ? "attempt" : "attempts"}`;
}
