/**
 * A local stand-in for the WhatsApp Agent Platform API.
 *
 * The bridge is developed and taught against this server, so its answers keep
 * to the manual: one shared sequence for inbound messages and receipts,
 * long-poll offsets that never consume anything, and the documented error
 * codes. It only listens on 127.0.0.1 and never talks to WhatsApp.
 */

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SentMessage {
  readonly id: string;
  readonly to: string;
  readonly text: string;
}

export interface StatusCall {
  readonly messageId: string;
  readonly typing: boolean;
}

export interface InjectOptions {
  readonly id?: string;
  /** Unix seconds. Defaults to now. */
  readonly timestamp?: number;
}

export interface ScriptedFailure {
  /** HTTP status to answer with. Defaults to 500. */
  readonly status?: number;
  /** `error.code` in the body. Defaults to 2. */
  readonly code?: number;
  /** Messages only: record the message in `sent` before failing. */
  readonly deliver?: boolean;
  /** Drop the connection without a response instead of answering. */
  readonly destroySocket?: boolean;
}

export interface MockWhatsAppAgentOptions {
  token: string;
  /** Defaults to 127.0.0.1. */
  host?: string;
  /** Defaults to 0, which asks the operating system for a free port. */
  port?: number;
  /** Defaults to true. */
  enforceRateLimits?: boolean;
  onSent?: (message: SentMessage) => void;
}

export interface MockWhatsAppAgentServer {
  readonly url: string;
  readonly creatorId: string;
  /** Accepted text messages, oldest first. A fresh copy on every read. */
  readonly sent: readonly SentMessage[];
  /** Accepted `POST /statuses` calls, oldest first. A fresh copy on every read. */
  readonly statuses: readonly StatusCall[];
  injectText(text: string, options?: InjectOptions): string;
  injectMessage(
    payload: { readonly type: string } & Record<string, unknown>,
    options?: InjectOptions,
  ): string;
  failNext(path: "updates" | "messages" | "statuses", failure: ScriptedFailure): void;
  waitForSent(count: number, timeoutMs: number): Promise<readonly SentMessage[]>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Constants that mirror the platform
// ---------------------------------------------------------------------------

const CREATOR_ID = "user:50972923564215";
const AGENT_ID = "123456789";
const BASE_PATH = "/agent/v1";
const MAX_TEXT_CHARS = 4096;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMITS: Readonly<Record<RoutePath, number>> = {
  updates: 15,
  messages: 12,
  statuses: 12,
};

type RoutePath = "updates" | "messages" | "statuses";

interface Waiter {
  readonly res: ServerResponse;
  readonly offset: number;
  readonly limit: number;
  timer: NodeJS.Timeout | undefined;
  done: boolean;
}

interface MessageEntry {
  readonly kind: "message";
  readonly seq: number;
  readonly message: Record<string, unknown>;
}

interface StatusEntry {
  readonly kind: "status";
  readonly seq: number;
  readonly status: Record<string, unknown>;
}

type Entry = MessageEntry | StatusEntry;

interface SentWaiter {
  readonly count: number;
  readonly resolve: (messages: readonly SentMessage[]) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Fields the mock reads from JSON request bodies. Each one stays `unknown`
 * until the route using it checks its type.
 */
interface MessagesRequest {
  readonly messaging_product?: unknown;
  readonly to?: unknown;
  readonly type?: unknown;
  readonly text?: unknown;
}

interface StatusesRequest {
  readonly messaging_product?: unknown;
  readonly status?: unknown;
  readonly message_id?: unknown;
  readonly typing_indicator?: unknown;
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

export async function startMockWhatsAppAgentServer(
  options: MockWhatsAppAgentOptions,
): Promise<MockWhatsAppAgentServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const enforceRateLimits = options.enforceRateLimits !== false;

  // Messages and receipts share one sequence. Entry 1 is the first entry; the
  // next entry to be created gets `nextSequence`.
  const entries: Entry[] = [];
  let nextSequence = 1;

  const sentMessages: SentMessage[] = [];
  const statusCalls: StatusCall[] = [];
  /** Wamids the platform issued for messages the creator sent to the agent. */
  const inboundIds = new Set<string>();

  const failures: Record<RoutePath, ScriptedFailure[]> = {
    updates: [],
    messages: [],
    statuses: [],
  };
  const requestTimes: Record<RoutePath, number[]> = {
    updates: [],
    messages: [],
    statuses: [],
  };

  // The platform allows one long poll per agent. At most one request waits.
  let activePoll: Waiter | null = null;
  const sentWaiters: SentWaiter[] = [];
  let closePromise: Promise<void> | undefined;

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = error instanceof Error ? error.message : "unknown error";
      sendJson(res, 500, errorBody(2, `(#2) Internal mock error: ${message}`));
    });
  });

  const listening = Promise.withResolvers<void>();
  const onListenError = (error: Error): void => listening.reject(error);
  server.once("error", onListenError);
  server.listen({ host, port: requestedPort }, () => {
    server.off("error", onListenError);
    listening.resolve();
  });
  await listening.promise;

  const address = server.address();
  if (address === null || typeof address === "string") {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    throw new Error("The mock server did not obtain a TCP port.");
  }
  const url = `http://${host}:${address.port}${BASE_PATH}`;

  // -------------------------------------------------------------------------
  // Sequence and outbound bookkeeping
  // -------------------------------------------------------------------------

  function createWamid(): string {
    // Wamids are opaque, but they always start with "wamid." in the manual.
    return `wamid.${randomBytes(24).toString("base64")}`;
  }

  function appendEntry(entry: Entry): void {
    entries.push(entry);
    const waiter = activePoll;
    if (waiter === null || waiter.done || entry.seq < waiter.offset) return;
    finishWaiter(waiter);
    sendJson(waiter.res, 200, updatesBody(entriesFrom(waiter.offset, waiter.limit)));
  }

  function queueInboundMessage(message: Record<string, unknown>, id: string): string {
    inboundIds.add(id);
    appendEntry({ kind: "message", seq: nextSequence++, message });
    return id;
  }

  function recordOutbound(to: string, text: string): SentMessage {
    const id = createWamid();
    const message: SentMessage = { id, to, text };
    sentMessages.push(message);

    // Real polls mix receipts for the agent's messages with inbound messages,
    // so the mock emits one delivered receipt for every accepted send.
    appendEntry({
      kind: "status",
      seq: nextSequence++,
      status: {
        id,
        status: "delivered",
        recipient_id: to,
        timestamp: String(Math.floor(Date.now() / 1000)),
      },
    });

    options.onSent?.(message);
    notifySentWaiters();
    return message;
  }

  // -------------------------------------------------------------------------
  // Query parsing and response shapes
  // -------------------------------------------------------------------------

  function entriesFrom(offset: number, limit: number): Entry[] {
    return entries.filter((entry) => entry.seq >= offset).slice(0, limit);
  }

  function updatesBody(batch: Entry[]): Record<string, unknown> {
    const messages: unknown[] = [];
    const statuses: unknown[] = [];
    for (const entry of batch) {
      if (entry.kind === "message") messages.push(entry.message);
      else statuses.push(entry.status);
    }
    const last = batch.at(-1);
    return {
      object: "whatsapp_agent_platform",
      entry: [
        {
          id: AGENT_ID,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                contacts:
                  messages.length > 0
                    ? [{ wa_id: CREATOR_ID, profile: { name: "Mock creator" } }]
                    : [],
                messages,
                statuses,
              },
            },
          ],
        },
      ],
      next_offset: last === undefined ? nextSequence : last.seq + 1,
    };
  }

  function isPlainInteger(raw: string): boolean {
    return /^-?\d+$/.test(raw);
  }

  function malformedQuery(res: ServerResponse, name: string): void {
    sendJson(
      res,
      400,
      errorBody(131009, "(#131009) Malformed query parameter.", `"${name}" must be a plain integer.`),
    );
  }

  // -------------------------------------------------------------------------
  // Long polls
  // -------------------------------------------------------------------------

  function finishWaiter(waiter: Waiter): void {
    waiter.done = true;
    clearTimeout(waiter.timer);
    if (activePoll === waiter) activePoll = null;
  }

  function replaceHeldPoll(): void {
    const waiter = activePoll;
    if (waiter === null || waiter.done) return;
    finishWaiter(waiter);
    if (waiter.res.writableEnded || waiter.res.destroyed) return;
    sendJson(waiter.res, 409, errorBody(1752041, "(#1752041) A newer poll replaced this one."));
  }

  function holdPoll(
    res: ServerResponse,
    offset: number,
    limit: number,
    timeoutSeconds: number,
  ): void {
    const waiter: Waiter = { res, offset, limit, timer: undefined, done: false };
    waiter.timer = setTimeout(() => {
      if (waiter.done) return;
      finishWaiter(waiter);
      sendNoContent(res);
    }, timeoutSeconds * 1000);
    // A forgotten long poll must not keep the process alive after `close()`.
    waiter.timer.unref();
    activePoll = waiter;
    res.on("close", () => {
      if (waiter.done) return;
      waiter.done = true;
      clearTimeout(waiter.timer);
      if (activePoll === waiter) activePoll = null;
    });
  }

  // -------------------------------------------------------------------------
  // Auth and rate limits
  // -------------------------------------------------------------------------

  function authenticate(req: IncomingMessage, res: ServerResponse): boolean {
    const header = req.headers.authorization;
    const prefix = "Bearer ";
    if (
      typeof header !== "string" ||
      !header.startsWith(prefix) ||
      header.length <= prefix.length
    ) {
      sendJson(res, 401, errorBody(190, "(#190) Authorization header is missing or malformed."));
      return false;
    }
    const token = header.slice(prefix.length);
    if (/\s/.test(token)) {
      // "Bearer two words" is a malformed header, not a wrong token.
      sendJson(res, 401, errorBody(190, "(#190) Authorization header is missing or malformed."));
      return false;
    }
    if (token !== options.token) {
      sendJson(res, 400, errorBody(100, "(#100) The API token is present but not valid."));
      return false;
    }
    return true;
  }

  function takeRateLimitBudget(route: RoutePath): boolean {
    if (!enforceRateLimits) return true;
    const now = Date.now();
    const times = requestTimes[route];
    while (times.length > 0) {
      const oldest = times[0];
      if (oldest === undefined || now - oldest < RATE_WINDOW_MS) break;
      times.shift();
    }
    if (times.length >= RATE_LIMITS[route]) return false;
    times.push(now);
    return true;
  }

  // -------------------------------------------------------------------------
  // Request routing
  // -------------------------------------------------------------------------

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestUrl = new URL(req.url ?? "/", "http://mock.invalid");
    const route = matchRoute(req.method ?? "", requestUrl.pathname);
    if (route === undefined) {
      sendJson(res, 404, errorBody(100, "(#100) Unknown endpoint."));
      return;
    }
    if (!authenticate(req, res)) return;
    if (!takeRateLimitBudget(route)) {
      sendJson(res, 429, errorBody(130429, "(#130429) Too many requests."));
      return;
    }

    if (route === "updates") {
      handleUpdates(req, res, requestUrl);
      return;
    }
    if (route === "messages") {
      await handleMessages(req, res);
      return;
    }
    await handleStatuses(req, res);
  }

  function matchRoute(method: string, pathname: string): RoutePath | undefined {
    if (method === "GET" && pathname === `${BASE_PATH}/updates`) return "updates";
    if (method === "POST" && pathname === `${BASE_PATH}/messages`) return "messages";
    if (method === "POST" && pathname === `${BASE_PATH}/statuses`) return "statuses";
    return undefined;
  }

  function handleUpdates(
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl: URL,
  ): void {
    // A newer poll always replaces the held one, even if this request then
    // fails: the platform only tracks the latest poller.
    replaceHeldPoll();

    const scripted = failures.updates.shift();
    if (scripted !== undefined) {
      answerScriptedFailure(req, res, scripted);
      return;
    }

    const rawOffset = requestUrl.searchParams.get("offset");
    let offset: number;
    if (rawOffset === null) {
      // Omitting the offset means "the head at the moment the request arrives".
      offset = nextSequence;
    } else {
      if (!isPlainInteger(rawOffset)) {
        malformedQuery(res, "offset");
        return;
      }
      offset = Number(rawOffset);
      if (offset < 0) offset = 0;
    }

    const rawLimit = requestUrl.searchParams.get("limit");
    let limit = 50;
    if (rawLimit !== null) {
      if (!isPlainInteger(rawLimit)) {
        malformedQuery(res, "limit");
        return;
      }
      limit = Number(rawLimit);
      if (limit <= 0) limit = 50;
      else if (limit > 100) limit = 100;
    }

    const rawTimeout = requestUrl.searchParams.get("timeout");
    let timeoutSeconds = 15;
    if (rawTimeout !== null) {
      if (!isPlainInteger(rawTimeout)) {
        malformedQuery(res, "timeout");
        return;
      }
      timeoutSeconds = Number(rawTimeout);
      if (timeoutSeconds < 0) timeoutSeconds = 0;
      else if (timeoutSeconds > 25) timeoutSeconds = 25;
    }

    const batch = entriesFrom(offset, limit);
    if (batch.length > 0) {
      sendJson(res, 200, updatesBody(batch));
      return;
    }
    if (timeoutSeconds === 0) {
      sendNoContent(res);
      return;
    }
    holdPoll(res, offset, limit, timeoutSeconds);
  }

  // -------------------------------------------------------------------------
  // POST /messages
  // -------------------------------------------------------------------------

  async function handleMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const scripted = failures.messages.shift();
    if (scripted !== undefined) {
      if (scripted.deliver) {
        // The queued failure simulates an ambiguous outcome. Record the
        // message first, exactly as if it had been accepted, then fail.
        const parsed: unknown = parseJson(await readRawBody(req));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const deliverable = parsed as MessagesRequest;
          const to = deliverable.to;
          const textPayload = deliverable.text;
          const text =
            typeof textPayload === "object" &&
            textPayload !== null &&
            "body" in textPayload
              ? textPayload.body
              : undefined;
          if (typeof to === "string" && typeof text === "string" && text.length > 0) {
            recordOutbound(to, text);
          }
        }
      }
      answerScriptedFailure(req, res, scripted);
      return;
    }

    const parsed = await readJsonBody(req, res);
    if (parsed === INVALID_BODY) return;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sendJson(res, 400, errorBody(131009, "(#131009) Request body must be a JSON object."));
      return;
    }
    const body = parsed as MessagesRequest;

    if (body.messaging_product !== "whatsapp") {
      sendJson(res, 400, errorBody(131009, "(#131009) messaging_product must be \"whatsapp\"."));
      return;
    }

    const to = body.to;
    if (typeof to !== "string" || !/^user:\d+$/.test(to)) {
      sendJson(
        res,
        400,
        errorBody(
          131009,
          "(#131009) Invalid participant format.",
          'Expected "user:<id>", where <id> is a numeric WhatsApp user id.',
        ),
      );
      return;
    }
    if (to !== CREATOR_ID) {
      sendJson(
        res,
        403,
        errorBody(131005, "(#131005) The recipient is not the agent's creator."),
      );
      return;
    }

    if (body.type === "reaction") {
      sendJson(res, 400, errorBody(131009, "(#131009) Reactions are receive-only."));
      return;
    }
    if (body.type !== "text") {
      sendJson(res, 400, errorBody(131009, "(#131009) The mock only sends text messages."));
      return;
    }

    const textPayload = body.text;
    const text =
      typeof textPayload === "object" &&
      textPayload !== null &&
      "body" in textPayload
        ? textPayload.body
        : undefined;
    if (typeof text !== "string" || text.length === 0) {
      sendJson(res, 400, errorBody(131009, "(#131009) text.body must be a non-empty string."));
      return;
    }
    if (text.length > MAX_TEXT_CHARS) {
      // The manual is explicit: for a length cap, error.message is the field
      // name rather than a sentence.
      sendJson(res, 400, errorBody(100, "text.body"));
      return;
    }

    const message = recordOutbound(to, text);
    sendJson(res, 200, {
      messaging_product: "whatsapp",
      contacts: [{ input: to, wa_id: to }],
      messages: [{ id: message.id }],
    });
  }

  // -------------------------------------------------------------------------
  // POST /statuses
  // -------------------------------------------------------------------------

  async function handleStatuses(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const scripted = failures.statuses.shift();
    if (scripted !== undefined) {
      answerScriptedFailure(req, res, scripted);
      return;
    }

    const parsed = await readJsonBody(req, res);
    if (parsed === INVALID_BODY) return;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      sendJson(res, 400, errorBody(131009, "(#131009) Request body must be a JSON object."));
      return;
    }
    const body = parsed as StatusesRequest;

    if (body.messaging_product !== "whatsapp") {
      sendJson(res, 400, errorBody(131009, "(#131009) messaging_product must be \"whatsapp\"."));
      return;
    }
    if (body.status !== "read") {
      sendJson(res, 400, errorBody(131009, "(#131009) status must be \"read\"."));
      return;
    }

    const messageId = body.message_id;
    if (typeof messageId !== "string" || !inboundIds.has(messageId)) {
      sendJson(
        res,
        400,
        errorBody(
          131009,
          '(#131009) Field "message_id" must be a wamid issued by this platform.',
          'Field "message_id" must be a wamid issued by this platform.',
        ),
      );
      return;
    }

    const indicator = body.typing_indicator;
    let typing = false;
    if (indicator !== undefined && indicator !== null) {
      if (typeof indicator !== "object" || Array.isArray(indicator)) {
        sendJson(
          res,
          400,
          errorBody(131009, '(#131009) typing_indicator must be exactly {"type":"text"}.'),
        );
        return;
      }
      const typedIndicator = indicator as { type?: unknown };
      if (Object.keys(indicator).length !== 1 || typedIndicator.type !== "text") {
        sendJson(
          res,
          400,
          errorBody(
            131009,
            '(#131009) typing_indicator must be exactly {"type":"text"}.',
          ),
        );
        return;
      }
      typing = true;
    }

    statusCalls.push({ messageId, typing });
    sendJson(res, 200, { success: true });
  }

  // -------------------------------------------------------------------------
  // Scripted failures
  // -------------------------------------------------------------------------

  function answerScriptedFailure(
    req: IncomingMessage,
    res: ServerResponse,
    failure: ScriptedFailure,
  ): void {
    if (failure.destroySocket) {
      req.socket.destroy();
      return;
    }
    const status = failure.status ?? 500;
    const code = failure.code ?? 2;
    sendJson(res, status, errorBody(code, `(#${code}) Scripted failure from the mock server.`));
  }

  // -------------------------------------------------------------------------
  // Body helpers
  // -------------------------------------------------------------------------

  async function readRawBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const raw = await readRawBody(req);
    const parsed = parseJson(raw);
    if (parsed === INVALID_JSON) {
      sendJson(res, 400, errorBody(131009, "(#131009) Request body must be valid JSON."));
      return INVALID_BODY;
    }
    return parsed;
  }

  // -------------------------------------------------------------------------
  // waitForSent
  // -------------------------------------------------------------------------

  function notifySentWaiters(): void {
    for (const waiter of [...sentWaiters]) {
      if (sentMessages.length < waiter.count) continue;
      const index = sentWaiters.indexOf(waiter);
      if (index !== -1) sentWaiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(sentMessages.slice());
    }
  }

  function waitForSent(count: number, timeoutMs: number): Promise<readonly SentMessage[]> {
    if (sentMessages.length >= count) return Promise.resolve(sentMessages.slice());
    const { promise, resolve, reject } = Promise.withResolvers<readonly SentMessage[]>();
    const waiter: SentWaiter = {
      count,
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = sentWaiters.indexOf(waiter);
        if (index !== -1) sentWaiters.splice(index, 1);
        reject(
          new Error(
            `Timed out after ${timeoutMs} ms waiting for ${count} sent message(s); ` +
              `the mock has ${sentMessages.length}.`,
          ),
        );
      }, timeoutMs),
    };
    sentWaiters.push(waiter);
    return promise;
  }

  // -------------------------------------------------------------------------
  // Close
  // -------------------------------------------------------------------------

  function close(): Promise<void> {
    if (closePromise !== undefined) return closePromise;
    const { promise, resolve } = Promise.withResolvers<void>();
    closePromise = promise;

    const waiter = activePoll;
    if (waiter !== null && !waiter.done) {
      finishWaiter(waiter);
      sendNoContent(waiter.res);
    }
    for (const sentWaiter of sentWaiters.splice(0)) {
      clearTimeout(sentWaiter.timer);
      sentWaiter.reject(new Error("The mock server was closed before the messages arrived."));
    }
    server.close(() => resolve());
    // Keep-alive sockets and any poll that was still open must not keep
    // `close()` pending. Give the 204 above one tick to flush first.
    setImmediate(() => server.closeAllConnections());
    return promise;
  }

  return {
    url,
    creatorId: CREATOR_ID,
    get sent() {
      return sentMessages.slice();
    },
    get statuses() {
      return statusCalls.slice();
    },
    injectText(text: string, injectOptions?: InjectOptions): string {
      const id = injectOptions?.id ?? createWamid();
      const timestamp = String(
        injectOptions?.timestamp ?? Math.floor(Date.now() / 1000),
      );
      return queueInboundMessage(
        { from: CREATOR_ID, id, timestamp, type: "text", text: { body: text } },
        id,
      );
    },
    injectMessage(
      payload: { readonly type: string } & Record<string, unknown>,
      injectOptions?: InjectOptions,
    ): string {
      const id = injectOptions?.id ?? createWamid();
      const timestamp = String(
        injectOptions?.timestamp ?? Math.floor(Date.now() / 1000),
      );
      // The platform assigns identity; a payload cannot override it.
      return queueInboundMessage(
        { ...payload, from: CREATOR_ID, id, timestamp },
        id,
      );
    },
    failNext(path: "updates" | "messages" | "statuses", failure: ScriptedFailure): void {
      failures[path].push(failure);
    },
    waitForSent,
    close,
  };
}

// ---------------------------------------------------------------------------
// Small helpers shared by every route
// ---------------------------------------------------------------------------

const INVALID_JSON = Symbol("invalid-json");
const INVALID_BODY = Symbol("invalid-body");

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return INVALID_JSON;
  }
}

function errorBody(code: number, message: string, details?: string): Record<string, unknown> {
  const error: Record<string, unknown> = {
    message,
    type: "OAuthException",
    code,
    fbtrace_id: "mock-fbtrace-id",
  };
  if (details !== undefined) {
    error.error_data = { messaging_product: "whatsapp", details };
  }
  return { error };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendNoContent(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(204);
  res.end();
}
