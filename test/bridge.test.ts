import assert from "node:assert/strict";
import { test } from "node:test";

import { createBridge } from "../src/bridge.ts";
import type { LogFields, Logger } from "../src/log.ts";
import type {
  ChatTurn,
  HistoryStore,
  InboundMessage,
  ModelBackend,
  Reply,
} from "../src/types.ts";

interface LogLine {
  level: "info" | "warn" | "error";
  message: string;
  fields: LogFields | undefined;
}

function createRecordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    logger: {
      info: (message, fields) => {
        lines.push({ level: "info", message, fields });
      },
      warn: (message, fields) => {
        lines.push({ level: "warn", message, fields });
      },
      error: (message, fields) => {
        lines.push({ level: "error", message, fields });
      },
    },
    lines,
  };
}

/** In-memory stand-in for the on-disk store, with optional injected failures. */
function createMemoryHistory() {
  const saved = new Map<string, ChatTurn[]>();
  const loads: string[] = [];
  const appends: { key: string; turns: ChatTurn[] }[] = [];
  const clears: string[] = [];
  const failures: { load?: Error; append?: Error; clear?: Error } = {};

  const history: HistoryStore = {
    async load(key) {
      loads.push(key);
      if (failures.load) throw failures.load;
      return [...(saved.get(key) ?? [])];
    },
    async append(key, turns) {
      appends.push({ key, turns: [...turns] });
      if (failures.append) throw failures.append;
      saved.set(key, [...(saved.get(key) ?? []), ...turns]);
    },
    async clear(key) {
      clears.push(key);
      if (failures.clear) throw failures.clear;
      saved.delete(key);
    },
  };

  return { history, saved, loads, appends, clears, failures };
}

function createFakeModel(answer = "the answer") {
  const calls: ChatTurn[][] = [];
  const state: { answer: string; failure?: Error } = { answer };

  const model: ModelBackend = {
    async complete(turns) {
      calls.push(turns.map((turn) => ({ ...turn })));
      if (state.failure) throw state.failure;
      return state.answer;
    },
  };

  return { model, calls, state };
}

function createFakeReply() {
  const texts: string[] = [];
  const counts = { typing: 0, text: 0 };
  const state: {
    typingError?: Error;
    textError?: Error;
    /** How many of the next `text` calls fail before one succeeds. */
    failTextCalls: number;
  } = { failTextCalls: 0 };

  const reply: Reply = {
    async typing() {
      counts.typing += 1;
      if (state.typingError) throw state.typingError;
    },
    async text(text) {
      counts.text += 1;
      if (state.textError && state.failTextCalls > 0) {
        state.failTextCalls -= 1;
        throw state.textError;
      }
      texts.push(text);
    },
  };

  return { reply, texts, counts, state };
}

function message(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    channel: "telegram",
    conversationId: "chat-1",
    senderId: "sender-1",
    messageId: "message-1",
    text: "hello",
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

test("an ordinary message sends the answer and stores both turns", async () => {
  const history = createMemoryHistory();
  const earlier: ChatTurn[] = [
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer" },
  ];
  history.saved.set("telegram:chat-1", [...earlier]);
  const { model, calls } = createFakeModel("the answer");
  const { reply, texts, counts } = createFakeReply();
  const { logger } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "new question" }), reply);

  assert.equal(counts.typing, 1);
  assert.deepEqual(texts, ["the answer"]);
  assert.deepEqual(calls, [
    [...earlier, { role: "user", content: "new question" }],
  ]);
  assert.deepEqual(history.saved.get("telegram:chat-1"), [
    ...earlier,
    { role: "user", content: "new question" },
    { role: "assistant", content: "the answer" },
  ]);
  assert.equal(history.appends.length, 1);
  assert.equal(history.appends[0]?.key, "telegram:chat-1");
  assert.deepEqual(history.appends[0]?.turns, [
    { role: "user", content: "new question" },
    { role: "assistant", content: "the answer" },
  ]);
});

test("a model failure sends a notice, stores nothing and resolves", async () => {
  const history = createMemoryHistory();
  const { model, calls, state } = createFakeModel();
  state.failure = new Error("upstream returned 500");
  const { reply, texts } = createFakeReply();
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "please answer" }), reply);

  assert.equal(calls.length, 1);
  assert.equal(texts.length, 1);
  assert.match(texts[0] ?? "", /try again/i);
  assert.equal(history.appends.length, 0);
  assert.equal(history.saved.size, 0);
  assert.equal(lines.some((line) => line.message === "answered"), false);
  assert.equal(
    lines.some(
      (line) =>
        line.level === "error" && line.fields?.error === "upstream returned 500",
    ),
    true,
  );
});

test("a history load failure skips the model and sends a notice", async () => {
  const history = createMemoryHistory();
  history.failures.load = new Error("cannot read the history file");
  const { model, calls } = createFakeModel();
  const { reply, texts } = createFakeReply();
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "hello" }), reply);

  assert.equal(calls.length, 0);
  assert.equal(texts.length, 1);
  assert.match(texts[0] ?? "", /try again/i);
  assert.equal(history.appends.length, 0);
  assert.equal(
    lines.some(
      (line) =>
        line.level === "error" &&
        line.fields?.error === "cannot read the history file",
    ),
    true,
  );
});

test("a rejected answer send stores nothing and still tries a notice", async () => {
  const history = createMemoryHistory();
  const { model } = createFakeModel();
  const { reply, texts, counts, state } = createFakeReply();
  state.textError = new Error("platform rejected the send");
  state.failTextCalls = 1;
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "hello" }), reply);

  // The answer send fails, then the error notice goes through.
  assert.equal(counts.text, 2);
  assert.equal(texts.length, 1);
  assert.match(texts[0] ?? "", /try again/i);
  assert.equal(history.appends.length, 0);
  assert.equal(history.saved.size, 0);
  assert.equal(
    lines.some(
      (line) =>
        line.level === "error" &&
        line.fields?.error === "platform rejected the send",
    ),
    true,
  );
});

test("a failed history append sends no extra notice and keeps the answer", async () => {
  const history = createMemoryHistory();
  history.failures.append = new Error("disk is full");
  const { model } = createFakeModel("the answer");
  const { reply, texts, counts } = createFakeReply();
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "hello" }), reply);

  assert.deepEqual(texts, ["the answer"]);
  assert.equal(counts.text, 1);
  assert.equal(history.saved.size, 0);
  assert.equal(
    lines.some(
      (line) => line.level === "error" && line.fields?.error === "disk is full",
    ),
    true,
  );
  assert.equal(lines.some((line) => line.message === "answered"), false);
});

test("/reset clears only the conversation it was sent to", async () => {
  const history = createMemoryHistory();
  history.saved.set("telegram:chat-1", [{ role: "user", content: "a" }]);
  history.saved.set("telegram:chat-2", [{ role: "user", content: "b" }]);
  history.saved.set("whatsapp:chat-1", [{ role: "user", content: "c" }]);
  const { model, calls } = createFakeModel();
  const { reply, texts, counts } = createFakeReply();
  const { logger } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "/reset" }), reply);

  assert.deepEqual(history.clears, ["telegram:chat-1"]);
  assert.equal(history.saved.has("telegram:chat-1"), false);
  assert.equal(history.saved.has("telegram:chat-2"), true);
  assert.equal(history.saved.has("whatsapp:chat-1"), true);
  assert.equal(calls.length, 0);
  assert.equal(counts.typing, 0);
  assert.equal(texts.length, 1);
});

test("/start and /help explain the bot without calling the model", async () => {
  const history = createMemoryHistory();
  const { model, calls } = createFakeModel();
  const { logger } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  for (const command of ["/start", "/help"]) {
    const { reply, texts, counts } = createFakeReply();

    await handler(message({ text: command }), reply);

    assert.equal(counts.typing, 0, command);
    assert.equal(texts.length, 1, command);
    assert.match(texts[0] ?? "", /Claude/, command);
    assert.match(texts[0] ?? "", /\/reset/, command);
  }

  assert.equal(calls.length, 0);
});

test("/RESET and /reset@SomeBot are reset commands", async () => {
  for (const command of ["/RESET", "/reset@SomeBot", "/reset now"]) {
    const history = createMemoryHistory();
    history.saved.set("telegram:chat-1", [{ role: "user", content: "old" }]);
    const { model, calls } = createFakeModel();
    const { reply, texts, counts } = createFakeReply();
    const { logger } = createRecordingLogger();
    const handler = createBridge({ model, history: history.history, logger });

    await handler(message({ text: command }), reply);

    assert.equal(calls.length, 0, command);
    assert.equal(counts.typing, 0, command);
    assert.deepEqual(history.clears, ["telegram:chat-1"], command);
    assert.equal(history.saved.has("telegram:chat-1"), false, command);
    assert.equal(texts.length, 1, command);
  }
});

test("an unknown command is ordinary text for the model", async () => {
  const history = createMemoryHistory();
  const { model, calls } = createFakeModel("an answer");
  const { reply, texts, counts } = createFakeReply();
  const { logger } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "/foo" }), reply);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [{ role: "user", content: "/foo" }]);
  assert.deepEqual(texts, ["an answer"]);
  assert.equal(counts.typing, 1);
  assert.deepEqual(history.saved.get("telegram:chat-1"), [
    { role: "user", content: "/foo" },
    { role: "assistant", content: "an answer" },
  ]);
});

test("a failing typing indicator does not stop the answer", async () => {
  const history = createMemoryHistory();
  const { model } = createFakeModel("the answer");
  const { reply, texts, state } = createFakeReply();
  state.typingError = new Error("typing is not supported");
  const { logger } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "hello" }), reply);

  assert.deepEqual(texts, ["the answer"]);
  assert.equal(history.saved.has("telegram:chat-1"), true);
});

test("a failed reset sends a notice and resolves", async () => {
  const history = createMemoryHistory();
  history.failures.clear = new Error("cannot write the history file");
  const { model, calls } = createFakeModel();
  const { reply, texts, counts } = createFakeReply();
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: "/reset" }), reply);

  assert.equal(calls.length, 0);
  assert.equal(counts.typing, 0);
  assert.equal(texts.length, 1);
  assert.match(texts[0] ?? "", /could not clear/i);
  assert.equal(
    lines.some(
      (line) =>
        line.level === "error" &&
        line.fields?.error === "cannot write the history file",
    ),
    true,
  );
});

test("logs never contain the message or the answer text", async () => {
  const prompt = "SECRET-PROMPT-b7d1";
  const answer = "SECRET-ANSWER-4e9a";
  const history = createMemoryHistory();
  const { model, state } = createFakeModel(answer);
  const { logger, lines } = createRecordingLogger();
  const handler = createBridge({ model, history: history.history, logger });

  await handler(message({ text: prompt }), createFakeReply().reply);

  // Fail a second message so the error path is covered as well.
  state.failure = new Error("safe failure");
  await handler(
    message({ messageId: "message-2", text: prompt }),
    createFakeReply().reply,
  );

  const logged = JSON.stringify(lines);
  assert.equal(logged.includes(prompt), false);
  assert.equal(logged.includes(answer), false);

  const answered = lines.find((line) => line.message === "answered");
  assert.ok(answered);
  assert.equal(answered.fields?.inputChars, prompt.length);
  assert.equal(answered.fields?.outputChars, answer.length);
});
