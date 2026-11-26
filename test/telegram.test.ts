import assert from "node:assert/strict";
import { test } from "node:test";

import { createLogger } from "../src/log.ts";
import { MAX_MESSAGE_CHARS, TEXT_ONLY_NOTICE, splitText } from "../src/text.ts";
import { FatalChannelError } from "../src/types.ts";
import type { InboundMessage, TelegramOptions } from "../src/types.ts";
import {
  createTelegramChannel,
  strangerNotice,
  type TelegramInternals,
} from "../src/channels/telegram.ts";

const TOKEN = "123456:ABC-secret";
const ALLOWED_USER = 111;
const ALLOWED_CHAT = 777;
const MESSAGE_DATE = 1_700_000_000;

// ---------------------------------------------------------------------------
// A fake Telegram API
// ---------------------------------------------------------------------------

interface FakeChat {
  id: number;
  type: string;
}

interface FakeUser {
  id: number;
  is_bot?: boolean;
}

interface FakeMessage {
  message_id: number;
  date: number;
  chat: FakeChat;
  from?: FakeUser;
  text?: string;
  photo?: unknown[];
}

interface FakeUpdate {
  update_id: number;
  message?: FakeMessage;
}

interface RecordedCall {
  method: string;
  body: Record<string, unknown>;
}

type ScriptedFailure =
  | { kind: "http"; status: number; payload: Record<string, unknown> }
  | { kind: "network"; error: Error };

interface MessageOptions {
  userId?: number;
  chatId?: number;
  chatType?: string;
  text?: string;
}

function messageUpdate(updateId: number, options: MessageOptions = {}): FakeUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: MESSAGE_DATE,
      chat: {
        id: options.chatId ?? ALLOWED_CHAT,
        type: options.chatType ?? "private",
      },
      from: { id: options.userId ?? ALLOWED_USER, is_bot: false },
      text: options.text ?? `message ${updateId}`,
    },
  };
}

function photoUpdate(updateId: number, options: MessageOptions = {}): FakeUpdate {
  const update = messageUpdate(updateId, options);
  if (update.message) {
    delete update.message.text;
    update.message.photo = [{ file_id: "photo-1" }];
  }
  return update;
}

function createFakeTelegram(token: string) {
  // Telegram keeps updates until a later getUpdates confirms them with an
  // offset; the queue mirrors that so tests can prove deduplication.
  let queue: FakeUpdate[] = [];
  const calls: RecordedCall[] = [];
  const waiters = new Set<() => void>();
  const scripted = new Map<string, ScriptedFailure[]>();

  function jsonResponse(status: number, payload: Record<string, unknown>): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function scriptsFor(method: string): ScriptedFailure[] {
    const existing = scripted.get(method);
    if (existing) return existing;
    const list: ScriptedFailure[] = [];
    scripted.set(method, list);
    return list;
  }

  function wakeWaiters(): void {
    for (const notify of [...waiters]) notify();
  }

  /**
   * Long polling without timers: a getUpdates with no pending update stays
   * pending until `push` wakes it or the request signal aborts.
   */
  function waitForQueued(signal: AbortSignal | undefined): Promise<Response> {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();

    function cleanup(): void {
      waiters.delete(notify);
      signal?.removeEventListener("abort", onAbort);
    }

    function notify(): void {
      if (queue.length === 0) return;
      cleanup();
      resolve(jsonResponse(200, { ok: true, result: queue }));
    }

    function onAbort(): void {
      cleanup();
      reject(new DOMException("aborted", "AbortError"));
    }

    if (signal?.aborted === true) {
      onAbort();
      return promise;
    }
    waiters.add(notify);
    signal?.addEventListener("abort", onAbort, { once: true });
    notify();
    return promise;
  }

  async function handleGetUpdates(
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    if (typeof body.offset === "number") {
      const offset = body.offset;
      queue = queue.filter((update) => update.update_id >= offset);
    }
    if (queue.length > 0) return jsonResponse(200, { ok: true, result: queue });
    if (body.timeout === 0) return jsonResponse(200, { ok: true, result: [] });
    return waitForQueued(signal);
  }

  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) throw new Error(`unexpected request path: ${url.pathname}`);
    const requestToken = match[1];
    const method = match[2];
    if (requestToken !== token || method === undefined) {
      throw new Error("request did not use the bot token");
    }

    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ method, body });

    const failure = scriptsFor(method).shift();
    if (failure) {
      if (failure.kind === "network") throw failure.error;
      return jsonResponse(failure.status, {
        ok: false,
        error_code: failure.status,
        ...failure.payload,
      });
    }

    if (method === "getUpdates") {
      return handleGetUpdates(body, init?.signal ?? undefined);
    }
    if (method === "sendMessage" || method === "sendChatAction") {
      return jsonResponse(200, { ok: true, result: true });
    }
    throw new Error(`unexpected method: ${method}`);
  };

  return {
    fetch: fetchFn,
    push(...updates: FakeUpdate[]): void {
      queue.push(...updates);
      wakeWaiters();
    },
    callsTo(method: string): RecordedCall[] {
      return calls.filter((call) => call.method === method);
    },
    failNext(method: string, status: number, payload: Record<string, unknown> = {}): void {
      scriptsFor(method).push({ kind: "http", status, payload });
    },
    failNextNetwork(method: string): void {
      scriptsFor(method).push({ kind: "network", error: new TypeError("fetch failed") });
    },
  };
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

function eventLoopTurn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let iteration = 0; iteration < 2_000; iteration += 1) {
    if (predicate()) return;
    await eventLoopTurn();
  }
  throw new Error(`timed out waiting for ${label}`);
}

function assertNoToken(lines: readonly string[], token: string): void {
  for (const line of lines) {
    assert.equal(line.includes(token), false, `log line leaked the token: ${line}`);
  }
}

function setup(options: { allowed?: readonly string[]; token?: string } = {}) {
  const token = options.token ?? TOKEN;
  const fake = createFakeTelegram(token);
  const lines: string[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;

  const internals: TelegramInternals = {
    sleep: async (ms) => {
      // Record and yield instead of sleeping: the file stays fast and ordering
      // between the retry and the rest of the loop is deterministic.
      sleeps.push(ms);
      await eventLoopTurn();
    },
    now: () => clock,
    pollTimeoutSeconds: 30,
  };

  const channelOptions: TelegramOptions = {
    token,
    baseUrl: "https://telegram.test",
    allowedUserIds: options.allowed ?? [String(ALLOWED_USER)],
    logger: createLogger("test", (line) => {
      lines.push(line);
    }),
    fetch: fake.fetch,
  };

  return {
    channel: createTelegramChannel(channelOptions, internals),
    fake,
    lines,
    sleeps,
    token,
    advanceClock(ms: number): void {
      clock += ms;
    },
  };
}

// ---------------------------------------------------------------------------
// Required behaviour
// ---------------------------------------------------------------------------

test("allowed text reaches the handler and reply.text answers the same chat", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(messageUpdate(1, { userId: 111, chatId: 777, text: "hello bridge" }));

  const controller = new AbortController();
  let seen: InboundMessage | undefined;
  const runPromise = h.channel.run(async (message, reply) => {
    seen = message;
    await reply.typing();
    await reply.text("pong");
  }, controller.signal);

  await waitFor(() => h.fake.callsTo("sendMessage").length === 1, "reply send");
  controller.abort();
  await runPromise;

  assert.equal(h.channel.name, "telegram");
  assert.deepEqual(seen, {
    channel: "telegram",
    conversationId: "777",
    senderId: "111",
    messageId: "1",
    text: "hello bridge",
    timestamp: MESSAGE_DATE,
  });

  const sends = h.fake.callsTo("sendMessage");
  assert.equal(sends.length, 1);
  const send = sends[0];
  assert.ok(send);
  assert.deepEqual(send.body, { chat_id: 777, text: "pong" });
  assert.equal("parse_mode" in send.body, false);

  const typing = h.fake.callsTo("sendChatAction");
  assert.equal(typing.length, 1);
  assert.deepEqual(typing[0]?.body, { chat_id: 777, action: "typing" });

  assert.ok(h.lines.some((line) => line.includes("INFO") && line.includes("allowed_users=1")));
  assertNoToken(h.lines, h.token);
});

test("a stranger is told their id once per hour and never reaches the handler", async () => {
  const h = setup({ allowed: ["999"] });
  h.fake.push(
    messageUpdate(1, { userId: 4242, chatId: 4242, text: "one" }),
    messageUpdate(2, { userId: 4242, chatId: 4242, text: "two" }),
  );

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => h.fake.callsTo("sendMessage").length === 1, "first notice");
  await waitFor(
    () => h.fake.callsTo("getUpdates").some((call) => call.body.offset === 3),
    "both stranger messages consumed",
  );
  assert.equal(h.fake.callsTo("sendMessage").length, 1);

  const expectedNotice =
    "This bot is private. Your Telegram user id is 4242. If this is your bot, add this id to TELEGRAM_ALLOWED_USER_IDS and restart the bridge.";
  assert.equal(h.fake.callsTo("sendMessage")[0]?.body.text, expectedNotice);
  assert.equal(strangerNotice("4242"), expectedNotice);

  h.advanceClock(3_600_001);
  h.fake.push(messageUpdate(3, { userId: 4242, chatId: 4242, text: "three" }));
  await waitFor(() => h.fake.callsTo("sendMessage").length === 2, "second notice after an hour");
  assert.equal(h.fake.callsTo("sendMessage")[1]?.body.text, expectedNotice);

  controller.abort();
  await runPromise;
  assert.equal(handled, 0);
  assertNoToken(h.lines, h.token);
});

test("an empty allow list lets nobody in", async () => {
  const h = setup({ allowed: [] });
  h.fake.push(messageUpdate(1, { userId: 111, chatId: 777 }));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => h.fake.callsTo("sendMessage").length === 1, "notice");
  controller.abort();
  await runPromise;

  assert.equal(handled, 0);
  assert.equal(h.fake.callsTo("sendMessage")[0]?.body.text, strangerNotice("111"));
});

test("allow-list matching is exact and group chats are ignored", async () => {
  const h = setup({ allowed: ["123456"] });
  h.fake.push(messageUpdate(1, { userId: 12345, chatId: 12345 }));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => h.fake.callsTo("sendMessage").length === 1, "stranger notice");
  assert.equal(h.fake.callsTo("sendMessage")[0]?.body.text, strangerNotice("12345"));

  h.fake.push(messageUpdate(2, { userId: 123456, chatId: -1001, chatType: "group" }));
  await waitFor(
    () => h.fake.callsTo("getUpdates").some((call) => call.body.offset === 3),
    "group update consumed",
  );

  assert.equal(handled, 0);
  assert.equal(h.fake.callsTo("sendMessage").length, 1);
  assert.ok(h.lines.some((line) => line.includes("non-private")));

  controller.abort();
  await runPromise;
});

test("updates are handled once and the offset advances past them", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(messageUpdate(1), messageUpdate(2));

  const controller = new AbortController();
  const seen: string[] = [];
  const runPromise = h.channel.run(async (message) => {
    seen.push(message.messageId);
  }, controller.signal);

  await waitFor(() => seen.length === 2, "both updates handled");
  await waitFor(
    () => h.fake.callsTo("getUpdates").some((call) => call.body.offset === 3),
    "poll with the next offset",
  );
  controller.abort();
  await runPromise;

  assert.deepEqual(seen, ["1", "2"]);
  const polls = h.fake.callsTo("getUpdates").filter((call) => call.body.timeout !== 0);
  assert.equal(polls[0]?.body.offset, undefined);
  assert.equal(polls[1]?.body.offset, 3);
});

test("the offset does not advance while an update is being handled", async () => {
  const first = setup({ allowed: ["111"] });
  first.fake.push(messageUpdate(10));
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const controller = new AbortController();
  const runPromise = first.channel.run(async () => {
    entered = true;
    await gate.promise;
  }, controller.signal);

  await waitFor(() => entered, "handler entered");
  assert.equal(
    first.fake.callsTo("getUpdates").some((call) => call.body.offset === 11),
    false,
    "must not poll past an update that is still being handled",
  );

  gate.resolve();
  await waitFor(
    () => first.fake.callsTo("getUpdates").some((call) => call.body.offset === 11),
    "poll after the handler returned",
  );
  controller.abort();
  await runPromise;

  const second = setup({ allowed: ["111"] });
  second.fake.push(messageUpdate(10));
  const secondGate = Promise.withResolvers<void>();
  let secondEntered = false;
  const secondController = new AbortController();
  const secondRun = second.channel.run(async () => {
    secondEntered = true;
    await secondGate.promise;
  }, secondController.signal);

  await waitFor(() => secondEntered, "second handler entered");
  secondController.abort();
  secondGate.resolve();
  await secondRun;

  assert.equal(
    second.fake.callsTo("getUpdates").some((call) => call.body.offset === 11),
    false,
    "shutdown must not confirm an update it never finished",
  );
  assert.equal(second.fake.callsTo("getUpdates").length, 1);
});

test("shutdown confirms the last handled offset with a timeout-0 poll", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(messageUpdate(20, { text: "twenty" }));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => handled === 1, "update 20 handled");
  controller.abort();
  await runPromise;

  const confirmation = h.fake.callsTo("getUpdates").find((call) => call.body.timeout === 0);
  assert.ok(confirmation, "expected a final confirmation poll");
  assert.equal(confirmation.body.offset, 21);
  assert.equal(confirmation.body.limit, 1);
  assert.deepEqual(confirmation.body.allowed_updates, ["message"]);
});

test("429 on getUpdates waits retry_after and then keeps polling", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.failNext("getUpdates", 429, { parameters: { retry_after: 7 } });
  h.fake.push(messageUpdate(1));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => handled === 1, "message after the rate limit");
  controller.abort();
  await runPromise;

  assert.deepEqual(h.sleeps, [7000]);
});

test("429 on sendMessage waits retry_after and sends the chunk once", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.failNext("sendMessage", 429, { parameters: { retry_after: 3 } });
  h.fake.push(messageUpdate(1));

  const controller = new AbortController();
  let sent = false;
  const runPromise = h.channel.run(async (_message, reply) => {
    await reply.text("hi");
    sent = true;
  }, controller.signal);

  await waitFor(() => sent, "reply sent after the rate limit");
  controller.abort();
  await runPromise;

  const sends = h.fake.callsTo("sendMessage");
  assert.equal(sends.length, 2);
  assert.equal(sends[0]?.body.text, "hi");
  assert.equal(sends[1]?.body.text, "hi");
  assert.deepEqual(h.sleeps, [3000]);
});

test("500 and network failures retry with growing backoff", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.failNext("getUpdates", 500);
  h.fake.failNextNetwork("getUpdates");
  h.fake.push(messageUpdate(1));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => handled === 1, "message after two failures");
  controller.abort();
  await runPromise;

  assert.deepEqual(h.sleeps, [1000, 2000]);
});

test("401 and 404 reject the run with FatalChannelError and never retry", async () => {
  for (const status of [401, 404]) {
    const h = setup({ token: TOKEN });
    h.fake.failNext("getUpdates", status);
    const controller = new AbortController();

    await assert.rejects(h.channel.run(async () => {}, controller.signal), (error: unknown) => {
      assert.ok(error instanceof FatalChannelError);
      assert.match(error.message, /TELEGRAM_BOT_TOKEN/);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });

    assert.deepEqual(h.sleeps, []);
    assertNoToken(h.lines, TOKEN);
  }
});

test("409 conflict warns about a webhook and polling continues", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.failNext("getUpdates", 409);
  h.fake.push(messageUpdate(1));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => handled === 1, "message after the conflict");
  controller.abort();
  await runPromise;

  const warning = h.lines.find(
    (line) => line.includes("WARN") && line.includes("getUpdates conflict"),
  );
  assert.ok(warning, "expected a conflict warning");
  assert.match(warning, /webhook/i);
  assert.equal(warning.includes("status=409"), true);
  assert.deepEqual(h.sleeps, [1000]);
  assertNoToken(h.lines, TOKEN);
});

test("non-text messages get the text-only notice, or the stranger notice", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(photoUpdate(1, { userId: 111, chatId: 777 }));

  const controller = new AbortController();
  let handled = 0;
  const runPromise = h.channel.run(async () => {
    handled += 1;
  }, controller.signal);

  await waitFor(() => h.fake.callsTo("sendMessage").length === 1, "text-only notice");
  h.fake.push(photoUpdate(2, { userId: 222, chatId: 222 }));
  await waitFor(() => h.fake.callsTo("sendMessage").length === 2, "stranger notice");
  controller.abort();
  await runPromise;

  assert.equal(handled, 0);
  assert.deepEqual(
    h.fake.callsTo("sendMessage").map((call) => call.body.text),
    [TEXT_ONLY_NOTICE, strangerNotice("222")],
  );
});

test("a long reply is split into ordered chunks under the limit", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(messageUpdate(1));

  const longText = "word ".repeat(2000);
  assert.equal(longText.length, 10_000);
  const expected = splitText(longText);
  assert.ok(expected.length > 1);

  const controller = new AbortController();
  let finished = false;
  const runPromise = h.channel.run(async (_message, reply) => {
    await reply.text(longText);
    finished = true;
  }, controller.signal);

  await waitFor(() => finished, "long reply sent");
  controller.abort();
  await runPromise;

  const sends = h.fake.callsTo("sendMessage");
  assert.deepEqual(
    sends.map((call) => call.body.text),
    expected,
  );
  for (const call of sends) {
    const text = call.body.text;
    assert.ok(typeof text === "string");
    assert.ok(text.length <= MAX_MESSAGE_CHARS);
    assert.equal("parse_mode" in call.body, false);
  }
});

test("a throwing handler is logged and the next update still arrives", async () => {
  const h = setup({ allowed: ["111"] });
  h.fake.push(messageUpdate(1), messageUpdate(2));

  const controller = new AbortController();
  const handled: string[] = [];
  const runPromise = h.channel.run(async (message) => {
    handled.push(message.messageId);
    if (message.messageId === "1") throw new Error("secret failure text");
  }, controller.signal);

  await waitFor(() => handled.length === 2, "second update handled");
  controller.abort();
  await runPromise;

  assert.deepEqual(handled, ["1", "2"]);
  const failure = h.lines.find((line) => line.includes("handler failed"));
  assert.ok(failure, "expected a handler failure log");
  assert.match(failure, /update_id=1/);
  assert.match(failure, /error=Error/);
  assert.equal(
    h.lines.some((line) => line.includes("secret failure text")),
    false,
    "handler error messages must never be logged",
  );
});

test("sendMessage stops after five attempts and reply.text rejects", async () => {
  const h = setup({ allowed: ["111"] });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    h.fake.failNext("sendMessage", 500, { description: `server exploded ${TOKEN}` });
  }
  h.fake.push(messageUpdate(1));

  const controller = new AbortController();
  let rejection: unknown;
  const runPromise = h.channel.run(async (_message, reply) => {
    try {
      await reply.text("hello");
    } catch (error) {
      rejection = error;
    }
  }, controller.signal);

  await waitFor(() => rejection !== undefined, "reply rejection");
  controller.abort();
  await runPromise;

  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /Telegram sendMessage failed: HTTP 500/);
  assert.match(rejection.message, /<redacted>/);
  assert.equal(rejection.message.includes(TOKEN), false);
  assert.equal(h.fake.callsTo("sendMessage").length, 5);
  assert.deepEqual(h.sleeps, [1000, 2000, 4000, 8000]);
  assertNoToken(h.lines, TOKEN);
});
