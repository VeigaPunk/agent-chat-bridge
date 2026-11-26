import assert from "node:assert/strict";
import { test } from "node:test";

import { AnthropicApiError, createAnthropicBackend } from "../src/model/anthropic.ts";
import type { AnthropicConfig } from "../src/types.ts";

const API_KEY = "sk-ant-test-SECRET";
const USER_TEXT = "a private question";

function makeConfig(overrides: Partial<AnthropicConfig> = {}): AnthropicConfig {
  return {
    apiKey: API_KEY,
    model: "claude-test-model",
    maxTokens: 321,
    baseUrl: "https://api.anthropic.test",
    systemPrompt: "Be brief.",
    ...overrides,
  };
}

interface RecordedCall {
  url: string;
  init: RequestInit;
}

type Responder = (call: RecordedCall) => Response | Promise<Response>;

/**
 * A stand-in for `fetch` that records every call. Responders answer in order;
 * once the list runs out, the last one keeps answering.
 */
function createFetch(responders: Responder[]): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const call: RecordedCall = { url, init: init ?? {} };
    calls.push(call);
    const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
    assert.ok(responder, "fake fetch has no responder");
    return await responder(call);
  };
  return { fetchImpl, calls };
}

/** A sleep that records the requested delay and resolves at once. */
function createSleep(): {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  delays: number[];
} {
  const delays: number[] = [];
  return {
    sleep: async (ms) => {
      delays.push(ms);
    },
    delays,
  };
}

function jsonResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function answer(text: string): Response {
  return jsonResponse({
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 5 },
  });
}

function apiErrorResponse(
  status: number,
  errorType: string,
  message: string,
  requestId: string | undefined,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(
    {
      type: "error",
      error: { type: errorType, message },
      ...(requestId === undefined ? {} : { request_id: requestId }),
    },
    status,
    headers,
  );
}

test("posts the conversation to the Messages API with the documented headers", async () => {
  const { fetchImpl, calls } = createFetch([() => answer("pong")]);
  const backend = createAnthropicBackend(makeConfig({ baseUrl: "http://127.0.0.1:1/proxy" }), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  const reply = await backend.complete([
    { role: "user", content: USER_TEXT },
    { role: "assistant", content: "an earlier answer" },
    { role: "user", content: "and another question" },
  ]);

  assert.equal(reply, "pong");
  assert.equal(calls.length, 1);

  const call = calls[0]!;
  assert.equal(call.url, "http://127.0.0.1:1/proxy/v1/messages");
  assert.equal(call.init.method, "POST");

  const headers = new Headers(call.init.headers);
  assert.equal(headers.get("x-api-key"), API_KEY);
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.equal(headers.get("content-type"), "application/json");

  assert.deepEqual(JSON.parse(String(call.init.body)), {
    model: "claude-test-model",
    max_tokens: 321,
    system: "Be brief.",
    messages: [
      { role: "user", content: USER_TEXT },
      { role: "assistant", content: "an earlier answer" },
      { role: "user", content: "and another question" },
    ],
  });
});

test("omits the system key when the prompt is undefined or empty", async () => {
  for (const systemPrompt of [undefined, ""]) {
    const { fetchImpl, calls } = createFetch([() => answer("pong")]);
    const backend = createAnthropicBackend(makeConfig({ systemPrompt }), {
      fetch: fetchImpl,
      sleep: createSleep().sleep,
    });

    await backend.complete([{ role: "user", content: "ping" }]);

    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    assert.equal("system" in body, false);
    assert.deepEqual(body.messages, [{ role: "user", content: "ping" }]);
  }
});

test("joins text blocks and ignores non-text blocks", async () => {
  const { fetchImpl } = createFetch([
    () =>
      jsonResponse({
        content: [
          { type: "text", text: "po" },
          { type: "tool_use", id: "tool_1", name: "clock", input: {} },
          { type: "thinking", thinking: "internal notes" },
          { type: "text", text: "ng" },
        ],
        stop_reason: "end_turn",
      }),
  ]);
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  assert.equal(await backend.complete([{ role: "user", content: "ping" }]), "pong");
});

test("retries 429 and waits the retry-after delay", async () => {
  const { fetchImpl, calls } = createFetch([
    () => apiErrorResponse(429, "rate_limit_error", "slow down", "req_1", { "retry-after": "7" }),
    () => answer("pong"),
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  assert.equal(await backend.complete([{ role: "user", content: "ping" }]), "pong");
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [7000]);
});

test("caps a long retry-after and falls back for a bad one", async () => {
  const cases = [
    { header: "120", delay: 60_000 },
    { header: "soon", delay: 1000 },
  ] as const;

  for (const { header, delay } of cases) {
    const { fetchImpl } = createFetch([
      () =>
        apiErrorResponse(429, "rate_limit_error", "slow down", undefined, {
          "retry-after": header,
        }),
      () => answer("pong"),
    ]);
    const { sleep, delays } = createSleep();
    const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });

    assert.equal(await backend.complete([{ role: "user", content: "ping" }]), "pong");
    assert.deepEqual(delays, [delay]);
  }
});

test("retries 500 and 529 with exponential backoff", async () => {
  const { fetchImpl, calls } = createFetch([
    () => apiErrorResponse(500, "api_error", "boom", undefined),
    () => apiErrorResponse(529, "overloaded_error", "busy", undefined),
    () => answer("pong"),
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  assert.equal(await backend.complete([{ role: "user", content: "ping" }]), "pong");
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("gives up after three attempts and reports the status", async () => {
  const { fetchImpl, calls } = createFetch([
    () => apiErrorResponse(503, "api_error", "down", "req_503"),
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.status, 503);
    assert.equal(error.errorType, "api_error");
    assert.equal(error.requestId, "req_503");
    assert.equal(
      error.message,
      "Claude API request failed: HTTP 503 api_error (request req_503, after 3 attempts)",
    );
    return true;
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("does not retry client errors and reports their type", async () => {
  const cases = [
    { status: 400, errorType: "invalid_request_error" },
    { status: 401, errorType: "authentication_error" },
  ] as const;

  for (const { status, errorType } of cases) {
    const { fetchImpl, calls } = createFetch([
      () => apiErrorResponse(status, errorType, "the request was rejected", "req_bad"),
    ]);
    const { sleep, delays } = createSleep();
    const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });

    await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
      assert.ok(error instanceof AnthropicApiError);
      assert.equal(error.status, status);
      assert.equal(error.errorType, errorType);
      assert.equal(error.requestId, "req_bad");
      assert.ok(error.message.includes(`HTTP ${status}`));
      assert.ok(error.message.includes(errorType));
      assert.ok(error.message.includes("request req_bad"));
      assert.ok(error.message.includes("after 1 attempt"));
      return true;
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(delays, []);
  }
});

test("honours x-should-retry: false on a server error", async () => {
  const { fetchImpl, calls } = createFetch([
    () =>
      apiErrorResponse(500, "api_error", "do not retry", undefined, { "x-should-retry": "false" }),
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.status, 500);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test("retries a network failure and then succeeds", async () => {
  const { fetchImpl, calls } = createFetch([
    () => {
      throw new TypeError("fetch failed");
    },
    () => answer("pong"),
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  assert.equal(await backend.complete([{ role: "user", content: "ping" }]), "pong");
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [1000]);
});

test("reports a network failure after the last attempt", async () => {
  const { fetchImpl, calls } = createFetch([
    () => {
      throw new TypeError("fetch failed");
    },
  ]);
  const { sleep, delays } = createSleep();

  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });
  await assert.rejects(
    backend.complete([{ role: "user", content: "ping" }]),
    /Claude API request failed: network error \(after 3 attempts\)/,
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test("keeps the API key and the user's text out of thrown errors", async () => {
  const echoed = `Rejected key ${API_KEY} while processing "${USER_TEXT}"`;
  const { fetchImpl, calls } = createFetch([
    () => apiErrorResponse(400, "invalid_request_error", echoed, "req_echo"),
  ]);
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  await assert.rejects(backend.complete([{ role: "user", content: USER_TEXT }]), (error: unknown) => {
    assert.ok(error instanceof Error);
    const trace = `${error.message}\n${error.stack ?? ""}`;
    assert.equal(trace.includes(API_KEY), false);
    assert.equal(trace.includes(USER_TEXT), false);
    return true;
  });

  // Prove the request really carried both secrets, so the assertion above is
  // about a response that would have leaked them.
  const call = calls[0]!;
  assert.ok(String(call.init.body).includes(USER_TEXT));
  assert.equal(new Headers(call.init.headers).get("x-api-key"), API_KEY);
});

test("rejects an answer whose content array is empty", async () => {
  const { fetchImpl } = createFetch([
    () => jsonResponse({ content: [], stop_reason: "end_turn" }),
  ]);
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.status, 200);
    assert.equal(error.message, "Claude API returned no text (stop_reason: end_turn)");
    return true;
  });
});

test("reports a refusal as a missing answer", async () => {
  const { fetchImpl } = createFetch([
    () => jsonResponse({ content: [], stop_reason: "refusal" }),
  ]);
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.message, "Claude API returned no text (stop_reason: refusal)");
    return true;
  });
});

test("rejects a 200 response that is not JSON", async () => {
  const { fetchImpl } = createFetch([
    () => new Response("<html>gateway</html>", { status: 200 }),
  ]);
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep: createSleep().sleep,
  });

  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.status, 200);
    assert.equal(error.message, "Claude API returned an unreadable response");
    return true;
  });
});

test("does not retry a caller abort", async () => {
  const abortError = new DOMException("This operation was aborted", "AbortError");
  const controller = new AbortController();
  controller.abort(abortError);

  const { fetchImpl, calls } = createFetch([
    (call) => {
      assert.equal(call.init.signal?.aborted, true);
      throw abortError;
    },
  ]);
  const { sleep, delays } = createSleep();
  const backend = createAnthropicBackend(makeConfig(), { fetch: fetchImpl, sleep });

  await assert.rejects(
    backend.complete([{ role: "user", content: "ping" }], controller.signal),
    (error: unknown) => {
      assert.equal(error, abortError);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test("does not retry a timed-out attempt", async () => {
  const { fetchImpl, calls } = createFetch([
    (call) => {
      const signal = call.init.signal;
      assert.ok(signal);
      const { promise, reject } = Promise.withResolvers<Response>();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      return promise;
    },
  ]);
  const { sleep, delays } = createSleep();
  const backend = createAnthropicBackend(makeConfig(), {
    fetch: fetchImpl,
    sleep,
    timeoutMs: 20,
  });

  await assert.rejects(backend.complete([{ role: "user", content: "ping" }]), (error: unknown) => {
    assert.ok(error instanceof AnthropicApiError);
    assert.equal(error.status, undefined);
    assert.equal(error.message, "Claude API request timed out after 0.02s");
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});
