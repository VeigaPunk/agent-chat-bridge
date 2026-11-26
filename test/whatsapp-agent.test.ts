/**
 * Channel tests against the local mock of the WhatsApp Agent Platform.
 *
 * The fake clock and injected `sleep` make backoff and rate-limit windows cost
 * no real time, so the whole file runs in about a second. The fake clock starts
 * at the real wall time, because the mock timestamps injected messages with the
 * real clock and the channel compares them with `startedAt`.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as waitForImmediate, setTimeout as waitForTimeout } from "node:timers/promises";

import { startMockWhatsAppAgentServer } from "../dev/mock-whatsapp-agent/server.ts";
import type { MockWhatsAppAgentServer } from "../dev/mock-whatsapp-agent/server.ts";
import { createRateLimiter, createWhatsAppAgentChannel } from "../src/channels/whatsapp-agent.ts";
import type { WhatsAppAgentTestHooks } from "../src/channels/whatsapp-agent.ts";
import type { LogFields, Logger } from "../src/log.ts";
import { MAX_MESSAGE_CHARS, splitText, TEXT_ONLY_NOTICE } from "../src/text.ts";
import { FatalChannelError } from "../src/types.ts";
import type { InboundMessage, MessageHandler } from "../src/types.ts";

/** A throwaway token for the local mock; never a real secret. */
const TOKEN = "test-whatsapp-agent-token";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface FakeClock {
  /** Milliseconds since epoch, advanced by `sleep`. */
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

function createClock(): FakeClock {
  let current = Date.now();
  return {
    now: () => current,
    sleep: async (ms: number): Promise<void> => {
      // Resolve on the next macrotask, but advance the fake clock by the full
      // wait, so retries and rate-limit windows never cost real time.
      current += Math.max(0, ms);
      await waitForImmediate();
    },
  };
}

interface RecordingLogger extends Logger {
  readonly lines: string[];
  warnings(): string[];
}

function createRecordingLogger(): RecordingLogger {
  const lines: string[] = [];
  const record = (level: string, message: string, fields?: LogFields): void => {
    const suffix =
      fields === undefined
        ? ""
        : Object.entries(fields)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => ` ${key}=${String(value)}`)
            .join("");
    lines.push(`${level} ${message}${suffix}`);
  };
  return {
    lines,
    info: (message, fields) => record("INFO", message, fields),
    warn: (message, fields) => record("WARN", message, fields),
    error: (message, fields) => record("ERROR", message, fields),
    warnings: () => lines.filter((line) => line.startsWith("WARN")),
  };
}

async function waitFor<T>(what: string, check: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await waitForTimeout(5);
  }
}

/**
 * A timestamp just after the current second. A message injected with the
 * platform's default timestamp can look older than the channel's `startedAt`
 * when the two land on different sides of a second boundary; this removes that
 * race from the tests.
 */
function upcomingTimestamp(): number {
  return Math.floor(Date.now() / 1000) + 1;
}

// ---------------------------------------------------------------------------
// Channel under test
// ---------------------------------------------------------------------------

interface RunOptions {
  readonly token?: string;
  readonly logger?: RecordingLogger;
  readonly clock?: FakeClock;
  readonly pollTimeoutSeconds?: number;
}

interface RunningChannel {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly logger: RecordingLogger;
}

function startChannel(
  mock: MockWhatsAppAgentServer,
  stateDir: string,
  handler: MessageHandler,
  options: RunOptions = {},
): RunningChannel {
  const clock = options.clock ?? createClock();
  const logger = options.logger ?? createRecordingLogger();
  const hooks: WhatsAppAgentTestHooks = {
    now: clock.now,
    sleep: clock.sleep,
    pollTimeoutSeconds: options.pollTimeoutSeconds ?? 1,
  };
  const channel = createWhatsAppAgentChannel({
    token: options.token ?? TOKEN,
    baseUrl: mock.url,
    stateDir,
    logger,
    ...hooks,
  });
  const controller = new AbortController();
  return { controller, done: channel.run(handler, controller.signal), logger };
}

interface Session {
  readonly mock: MockWhatsAppAgentServer;
  readonly stateDir: string;
  readonly run: RunningChannel;
}

async function startSession(handler: MessageHandler, options: RunOptions = {}): Promise<Session> {
  const stateDir = await mkdtemp(join(tmpdir(), "whatsapp-agent-test-"));
  const mock = await startMockWhatsAppAgentServer({ token: TOKEN });
  const run = startChannel(mock, stateDir, handler, options);
  return { mock, stateDir, run };
}

/** Abort and require `run` to resolve cleanly; a rejection fails the test. */
async function stopCleanly(session: Session): Promise<void> {
  session.run.controller.abort();
  await session.run.done;
}

async function disposeSession(session: Session): Promise<void> {
  session.run.controller.abort();
  // The happy path surfaced any run error in stopCleanly; here it must not
  // mask the assertion that is already on its way out.
  await session.run.done.catch(() => undefined);
  await session.mock.close();
  await rm(session.stateDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

test("a text message reaches the handler and its reply reaches the creator", async () => {
  const calls: InboundMessage[] = [];
  const session = await startSession(async (message, reply) => {
    calls.push(message);
    await reply.text(`echo: ${message.text}`);
  });
  try {
    const timestamp = upcomingTimestamp();
    const messageId = session.mock.injectText("hello bridge", { timestamp });

    const handled = await waitFor("the handler call", () => (calls.length > 0 ? calls : undefined));
    const call = handled[0];
    assert.ok(call);
    assert.equal(call.channel, "whatsapp-agent");
    assert.equal(call.conversationId, session.mock.creatorId);
    assert.equal(call.senderId, session.mock.creatorId);
    assert.equal(call.messageId, messageId);
    assert.equal(call.text, "hello bridge");
    assert.equal(call.timestamp, timestamp);

    const sent = await session.mock.waitForSent(1, 3_000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, session.mock.creatorId);
    assert.equal(sent[0]?.text, "echo: hello bridge");

    // The handler did not show a typing indicator, so the channel marks the
    // message read on its own after the answer.
    const receipts = await waitFor("the read receipt", () =>
      session.mock.statuses.length > 0 ? session.mock.statuses : undefined,
    );
    assert.equal(receipts[0]?.messageId, messageId);
    assert.equal(receipts[0]?.typing, false);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a restart resumes from the saved cursor and does not replay handled messages", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "whatsapp-agent-test-"));
  const mock = await startMockWhatsAppAgentServer({ token: TOKEN });
  try {
    const firstCalls: InboundMessage[] = [];
    const first = startChannel(mock, stateDir, async (message, reply) => {
      firstCalls.push(message);
      await reply.text("first-ok");
    });
    mock.injectText("first", { timestamp: upcomingTimestamp() });
    await waitFor("the first message", () => (firstCalls.length === 1 ? firstCalls : undefined));
    await mock.waitForSent(1, 3_000);
    first.controller.abort();
    await first.done;

    const secondCalls: InboundMessage[] = [];
    const second = startChannel(mock, stateDir, async (message, reply) => {
      secondCalls.push(message);
      await reply.text("second-ok");
    });
    try {
      mock.injectText("second", { timestamp: upcomingTimestamp() });
      await waitFor("the second message", () => (secondCalls.length === 1 ? secondCalls : undefined));
      assert.deepEqual(secondCalls.map((message) => message.text), ["second"]);
      assert.equal(firstCalls.length, 1);
    } finally {
      second.controller.abort();
      await second.done.catch(() => undefined);
    }
  } finally {
    await mock.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("a first-run backlog from before the bridge started is skipped without a reply", async () => {
  const calls: InboundMessage[] = [];
  const session = await startSession(async (message, reply) => {
    calls.push(message);
    await reply.text("ok");
  });
  try {
    // Queued before the state file exists, as if it was written while the
    // bridge was not running.
    const backlogId = session.mock.injectText("old backlog", {
      timestamp: Math.floor(Date.now() / 1000) - 3_600,
    });
    session.mock.injectText("fresh", { timestamp: upcomingTimestamp() });

    const handled = await waitFor("the fresh message", () => (calls.length === 1 ? calls : undefined));
    assert.deepEqual(handled.map((message) => message.text), ["fresh"]);
    assert.equal(session.mock.statuses.some((call) => call.messageId === backlogId), false);
    assert.equal(session.mock.sent.some((message) => message.text === "old backlog"), false);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a duplicate message id reaches the handler only once", async () => {
  const calls: InboundMessage[] = [];
  const session = await startSession(async (message, reply) => {
    calls.push(message);
    await reply.text("ok");
  });
  try {
    const duplicateId = "wamid.duplicate-for-the-test";
    session.mock.injectText("first copy", { id: duplicateId, timestamp: upcomingTimestamp() });
    await waitFor("the first copy", () => (calls.length === 1 ? calls : undefined));

    session.mock.injectText("second copy", { id: duplicateId, timestamp: upcomingTimestamp() });
    const afterId = session.mock.injectText("after the duplicate", { timestamp: upcomingTimestamp() });

    const handled = await waitFor("the message after the duplicate", () =>
      calls.length === 2 ? calls : undefined,
    );
    assert.deepEqual(handled.map((message) => message.text), ["first copy", "after the duplicate"]);
    assert.deepEqual(handled.map((message) => message.messageId), [duplicateId, afterId]);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a rejected API token stops the channel with an actionable error", async () => {
  const wrongToken = "definitely-wrong-token";
  const session = await startSession(async () => {}, { token: wrongToken });
  try {
    await assert.rejects(session.run.done, (error: unknown) => {
      assert.ok(error instanceof FatalChannelError);
      assert.match(error.message, /API token/);
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /code 100/);
      assert.equal(error.message.includes(wrongToken), false);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
  } finally {
    await disposeSession(session);
  }
});

test("a non-text message gets the text-only notice and never reaches the handler", async () => {
  const calls: InboundMessage[] = [];
  const session = await startSession(async (message, reply) => {
    calls.push(message);
    await reply.text("the handler must not answer this");
  });
  try {
    const messageId = session.mock.injectMessage(
      { type: "image", image: { id: "media-1", mime_type: "image/jpeg", sha256: "abc" } },
      { timestamp: upcomingTimestamp() },
    );

    const sent = await session.mock.waitForSent(1, 3_000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, session.mock.creatorId);
    assert.equal(sent[0]?.text, TEXT_ONLY_NOTICE);
    assert.equal(calls.length, 0);

    const receipts = await waitFor("the read receipt", () =>
      session.mock.statuses.length > 0 ? session.mock.statuses : undefined,
    );
    assert.equal(receipts[0]?.messageId, messageId);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a long reply is split into ordered chunks that fit the platform limit", async () => {
  const longText = [
    `First paragraph: ${"a".repeat(3_000)}`,
    `Second paragraph: ${"b".repeat(3_000)}`,
    `Third paragraph: ${"c".repeat(3_000)}`,
  ].join("\n\n");
  assert.ok(longText.length > 9_000);
  const expectedChunks = splitText(longText);
  assert.ok(expectedChunks.length > 1);

  const session = await startSession(async (_message, reply) => {
    await reply.text(longText);
  });
  try {
    session.mock.injectText("please elaborate", { timestamp: upcomingTimestamp() });
    const sent = await session.mock.waitForSent(expectedChunks.length, 5_000);

    assert.deepEqual(sent.map((message) => message.text), expectedChunks);
    assert.ok(sent.every((message) => message.text.length <= MAX_MESSAGE_CHARS));
    assert.equal(sent.map((message) => message.text).join("\n\n"), longText);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("an ambiguous 500 is not retried and the send reports an unknown outcome", async () => {
  let replyError: unknown;
  let handlerFinished = false;
  const session = await startSession(async (_message, reply) => {
    try {
      await reply.text("ambiguous outcome");
    } catch (error) {
      replyError = error;
    } finally {
      handlerFinished = true;
    }
  });
  try {
    session.mock.failNext("messages", { status: 500, code: 2, deliver: true });
    session.mock.injectText("ambiguous", { timestamp: upcomingTimestamp() });

    await waitFor("the handler to finish", () => (handlerFinished ? true : undefined));
    const sent = await session.mock.waitForSent(1, 3_000);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.text, "ambiguous outcome");
    assert.ok(replyError instanceof Error);
    assert.match(replyError.message, /unknown/i);
    assert.match(replyError.message, /duplicate/i);

    // Give a wrong retry the time to show up; the mock would then hold two.
    await waitForTimeout(50);
    assert.equal(session.mock.sent.length, 1);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a 503 with code 131016 is retried and delivered exactly once", async () => {
  let handlerFinished = false;
  const session = await startSession(async (_message, reply) => {
    await reply.text("retry me");
    handlerFinished = true;
  });
  try {
    session.mock.failNext("messages", { status: 503, code: 131016 });
    session.mock.injectText("retry me", { timestamp: upcomingTimestamp() });

    await waitFor("the handler to finish", () => (handlerFinished ? true : undefined));
    assert.equal(session.mock.sent.length, 1);
    assert.equal(session.mock.sent[0]?.text, "retry me");

    await waitForTimeout(50);
    assert.equal(session.mock.sent.length, 1);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("a 409 poller conflict is logged and the channel keeps working", async () => {
  const calls: InboundMessage[] = [];
  const logger = createRecordingLogger();
  const session = await startSession(
    async (message, reply) => {
      calls.push(message);
      await reply.text("still here");
    },
    { logger },
  );
  try {
    // The platform answers 409 code 1752041 when another poll for the same
    // agent replaced this one; the mock can script the same response.
    session.mock.failNext("updates", { status: 409, code: 1_752_041 });
    session.mock.injectText("after the conflict", { timestamp: upcomingTimestamp() });

    const handled = await waitFor("the message after the conflict", () =>
      calls.length === 1 ? calls : undefined,
    );
    assert.equal(handled[0]?.text, "after the conflict");

    const warnings = logger.warnings().join("\n");
    assert.match(warnings, /another poller/);
    assert.match(warnings, /1752041/);

    await stopCleanly(session);
  } finally {
    await disposeSession(session);
  }
});

test("an unusable state location stops the channel before any message is handled", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "whatsapp-agent-test-"));
  const mock = await startMockWhatsAppAgentServer({ token: TOKEN });
  const calls: InboundMessage[] = [];
  try {
    // `stateDir` points below a regular file, so the state directory can never
    // be created and the cursor can never be saved.
    const blocker = join(baseDir, "blocker");
    await writeFile(blocker, "a regular file, not a directory");
    const clock = createClock();
    const channel = createWhatsAppAgentChannel({
      token: TOKEN,
      baseUrl: mock.url,
      stateDir: join(blocker, "state"),
      logger: createRecordingLogger(),
      now: clock.now,
      sleep: clock.sleep,
      pollTimeoutSeconds: 1,
    });

    await assert.rejects(
      channel.run(async (message, reply) => {
        calls.push(message);
        await reply.text("never reached");
      }, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof FatalChannelError);
        assert.match(error.message, /whatsapp-agent-state\.json/);
        return true;
      },
    );
    assert.equal(calls.length, 0);
  } finally {
    await mock.close();
    await rm(baseDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Rate limiter
// ---------------------------------------------------------------------------

test("the rate limiter waits until the oldest request leaves the window", async () => {
  let current = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    sleeps.push(ms);
    current += ms;
  };
  const limiter = createRateLimiter(12, 61_000, () => current, sleep);
  const signal = new AbortController().signal;

  for (let index = 0; index < 12; index += 1) {
    assert.equal(await limiter.acquire(signal), true);
  }
  assert.equal(limiter.tryAcquire(), false);
  assert.equal(sleeps.length, 0);

  // The 13th request waits until the first 12 leave the 61 s window.
  assert.equal(await limiter.acquire(signal), true);
  assert.deepEqual(sleeps, [61_000]);
  assert.ok(current >= 61_000);
});

test("a retried send counts against the per-minute budget", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "whatsapp-agent-test-"));
  // The mock's own limit runs on real time while the channel's runs on the
  // fake clock, so only the channel's limiter is under test here.
  const mock = await startMockWhatsAppAgentServer({ token: TOKEN, enforceRateLimits: false });
  const clock = createClock();
  let handlerFinished = false;
  const run = startChannel(
    mock,
    stateDir,
    async (_message, reply) => {
      // Twelve sends plus one retry are thirteen attempts: one more than the
      // platform allows per minute.
      for (let index = 1; index <= 12; index += 1) await reply.text(`part ${index}`);
      handlerFinished = true;
    },
    { clock },
  );
  try {
    mock.failNext("messages", { status: 429, code: 130429 });
    const startedAt = clock.now();
    mock.injectText("twelve answers please", { timestamp: upcomingTimestamp() });

    await waitFor("the handler to finish", () => (handlerFinished ? true : undefined));
    assert.equal(mock.sent.length, 12);
    // Without counting the retry, only the 1 s backoff would have passed.
    assert.ok(clock.now() - startedAt >= 61_000, "the thirteenth attempt waited for the window");

    run.controller.abort();
    await run.done;
  } finally {
    run.controller.abort();
    await run.done.catch(() => undefined);
    await mock.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("stopping mid-batch leaves the unanswered rest of the batch for the next run", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "whatsapp-agent-test-"));
  const mock = await startMockWhatsAppAgentServer({ token: TOKEN });
  try {
    // Both messages are queued first, so the first poll returns them together.
    const timestamp = upcomingTimestamp();
    mock.injectText("first", { timestamp });
    mock.injectText("second", { timestamp });

    const firstCalls: string[] = [];
    const first: { run?: RunningChannel } = {};
    first.run = startChannel(mock, stateDir, async (message) => {
      firstCalls.push(message.text);
      // The bridge is told to stop while it works on the first message.
      first.run?.controller.abort();
    });
    await first.run.done;
    assert.deepEqual(firstCalls, ["first"]);

    const secondCalls: string[] = [];
    const second = startChannel(mock, stateDir, async (message, reply) => {
      secondCalls.push(message.text);
      await reply.text("ok");
    });
    try {
      await mock.waitForSent(1, 3_000);
      assert.deepEqual(secondCalls, ["second"]);
    } finally {
      second.controller.abort();
      await second.done.catch(() => undefined);
    }
  } finally {
    await mock.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("acquire returns false once the run is aborted", async () => {
  const controller = new AbortController();
  const limiter = createRateLimiter(1, 61_000, () => 0, async () => undefined);
  assert.equal(limiter.tryAcquire(), true);
  controller.abort();
  assert.equal(await limiter.acquire(controller.signal), false);
});
