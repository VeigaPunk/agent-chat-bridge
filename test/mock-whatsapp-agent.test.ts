import assert from "node:assert/strict";
import { test } from "node:test";

import {
  startMockWhatsAppAgentServer,
  type MockWhatsAppAgentOptions,
  type MockWhatsAppAgentServer,
} from "../dev/mock-whatsapp-agent/server.ts";

const TOKEN = "test-token";

interface MockMessage {
  id: string;
  from: string;
  timestamp: string;
  type: string;
  text?: { body: string };
}

interface MockStatus {
  id: string;
  status: string;
}

interface UpdatesBody {
  object: string;
  entry: {
    id: string;
    changes: {
      field: string;
      value: {
        messaging_product: string;
        contacts: unknown[];
        messages: MockMessage[];
        statuses: MockStatus[];
      };
    }[];
  }[];
  next_offset: number;
}

interface ErrorBody {
  error: {
    message: string;
    type: string;
    code: number;
    error_data?: { messaging_product: string; details: string };
  };
}

async function start(
  options: Partial<MockWhatsAppAgentOptions> = {},
): Promise<MockWhatsAppAgentServer> {
  return startMockWhatsAppAgentServer({
    token: TOKEN,
    enforceRateLimits: false,
    ...options,
  });
}

/**
 * These are integration tests over real HTTP. The mock exposes no "a poll is
 * held" event, so a few milliseconds of real time is the only way to order
 * two requests; deterministic fake timers cannot see the server's state.
 */
async function pause(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

function updatesRequest(
  mock: MockWhatsAppAgentServer,
  query: string,
): Promise<Response> {
  return fetch(`${mock.url}/updates?${query}`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
}

async function readUpdates(response: Response): Promise<UpdatesBody> {
  assert.equal(response.status, 200);
  return (await response.json()) as UpdatesBody;
}

function messagesOf(body: UpdatesBody): MockMessage[] {
  return body.entry[0]?.changes[0]?.value.messages ?? [];
}

function idsOf(body: UpdatesBody): string[] {
  return messagesOf(body).map((message) => message.id);
}

function postMessage(
  mock: MockWhatsAppAgentServer,
  to: string,
  text: string,
): Promise<Response> {
  return fetch(`${mock.url}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });
}

function postStatus(
  mock: MockWhatsAppAgentServer,
  messageId: string,
  typingIndicator: { readonly type: string } | null,
): Promise<Response> {
  return fetch(`${mock.url}/statuses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      status: "read",
      message_id: messageId,
      typing_indicator: typingIndicator,
    }),
  });
}

test("auth: missing or malformed header is 401/190, a wrong token is 400/100", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const missing = await fetch(`${mock.url}/updates?timeout=0`);
  assert.equal(missing.status, 401);
  assert.equal(((await missing.json()) as ErrorBody).error.code, 190);

  const malformed = await fetch(`${mock.url}/updates?timeout=0`, {
    headers: { authorization: "Token abc" },
  });
  assert.equal(malformed.status, 401);
  assert.equal(((await malformed.json()) as ErrorBody).error.code, 190);

  const wrong = await fetch(`${mock.url}/updates?timeout=0`, {
    headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as ErrorBody).error.code, 100);
});

test("offset: 0 replays everything, next_offset advances, absent offset starts at the head", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const first = mock.injectText("first");
  const second = mock.injectText("second");

  const replay = await readUpdates(await updatesRequest(mock, "offset=0&timeout=0"));
  assert.deepEqual(idsOf(replay), [first, second]);
  assert.equal(replay.next_offset, 3);
  assert.equal(replay.entry[0]?.changes[0]?.value.contacts.length, 1);

  // Polling does not consume: the same offset returns the same entries.
  const reread = await readUpdates(await updatesRequest(mock, "offset=0&timeout=0"));
  assert.deepEqual(idsOf(reread), [first, second]);

  const third = mock.injectText("third");
  const next = await readUpdates(
    await updatesRequest(mock, `offset=${replay.next_offset}&timeout=0`),
  );
  assert.deepEqual(idsOf(next), [third]);
  assert.equal(next.next_offset, 4);

  // No offset means the head at request time, so the three earlier messages
  // are skipped and an empty poll answers 204.
  const head = await updatesRequest(mock, "timeout=0");
  assert.equal(head.status, 204);
});

test("a held poll answers 204 with an empty body when its timeout elapses", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const started = Date.now();
  const response = await updatesRequest(mock, "timeout=1");
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.ok(Date.now() - started >= 900, "the poll was held for about its timeout");
});

test("a held poll wakes with 200 as soon as a message is injected", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const poll = updatesRequest(mock, "timeout=5");
  await pause(30);

  const started = Date.now();
  const id = mock.injectText("wake up");
  const response = await poll;
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started < 1000, "the poll did not wait for its timeout");
  assert.deepEqual(idsOf(await readUpdates(response)), [id]);
});

test("a newer poll gets 409 code 1752041 for the older one and replaces it", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const older = updatesRequest(mock, "timeout=5");
  await pause(30);
  const newer = updatesRequest(mock, "timeout=5");
  await pause(30);

  const olderResponse = await older;
  assert.equal(olderResponse.status, 409);
  assert.equal(((await olderResponse.json()) as ErrorBody).error.code, 1752041);

  // The newer poll is still alive and receives the next message.
  const id = mock.injectText("for the newer poll");
  const newerResponse = await newer;
  assert.equal(newerResponse.status, 200);
  assert.deepEqual(idsOf(await readUpdates(newerResponse)), [id]);
});

test("send validation: only the creator, and text.body is capped at 4096", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const stranger = await postMessage(mock, "user:123", "hello");
  assert.equal(stranger.status, 403);
  assert.equal(((await stranger.json()) as ErrorBody).error.code, 131005);
  assert.equal(mock.sent.length, 0);

  const tooLong = await postMessage(mock, mock.creatorId, "x".repeat(4097));
  assert.equal(tooLong.status, 400);
  const tooLongBody = (await tooLong.json()) as ErrorBody;
  assert.equal(tooLongBody.error.code, 100);
  assert.equal(tooLongBody.error.message, "text.body");
  assert.equal(mock.sent.length, 0);

  const exact = await postMessage(mock, mock.creatorId, "y".repeat(4096));
  assert.equal(exact.status, 200);
  const [sent] = mock.sent;
  assert.ok(sent);
  assert.equal(sent.to, mock.creatorId);
  assert.equal(sent.text.length, 4096);
});

test("failNext with deliver records the message and still answers 500", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  mock.failNext("messages", { status: 500, code: 2, deliver: true });
  const response = await postMessage(mock, mock.creatorId, "recorded anyway");
  assert.equal(response.status, 500);
  assert.equal(((await response.json()) as ErrorBody).error.code, 2);

  const [sent] = await mock.waitForSent(1, 200);
  assert.ok(sent);
  assert.equal(sent.text, "recorded anyway");
  assert.equal(mock.sent[0]?.to, mock.creatorId);
});

test("the 13th send within a minute is rejected with 429 code 130429", async (t) => {
  const mock = await start({ enforceRateLimits: true });
  t.after(() => mock.close());

  for (let index = 0; index < 12; index += 1) {
    const response = await postMessage(mock, mock.creatorId, `message ${index}`);
    assert.equal(response.status, 200);
  }

  const limited = await postMessage(mock, mock.creatorId, "one too many");
  assert.equal(limited.status, 429);
  assert.equal(((await limited.json()) as ErrorBody).error.code, 130429);
  assert.equal(mock.sent.length, 12);
});

test("statuses reject unknown wamids and accept read plus typing for an injected one", async (t) => {
  const mock = await start();
  t.after(() => mock.close());

  const unknown = await postStatus(mock, "wamid.not-issued", { type: "text" });
  assert.equal(unknown.status, 400);
  const unknownBody = (await unknown.json()) as ErrorBody;
  assert.equal(unknownBody.error.code, 131009);
  assert.equal(
    unknownBody.error.error_data?.details,
    'Field "message_id" must be a wamid issued by this platform.',
  );
  assert.deepEqual(mock.statuses, []);

  const id = mock.injectText("read me");
  const accepted = await postStatus(mock, id, { type: "text" });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { success: true });
  assert.deepEqual(mock.statuses, [{ messageId: id, typing: true }]);
});
