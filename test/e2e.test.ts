/**
 * End to end: the real entry point (`src/main.ts`) as a child process, talking
 * to the local WhatsApp mock on one side and a local stand-in for the Claude
 * API on the other. Nothing leaves 127.0.0.1.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startMockWhatsAppAgentServer } from "../dev/mock-whatsapp-agent/server.ts";

const MAIN = join(import.meta.dirname, "..", "src", "main.ts");
const API_KEY = "test-api-key";
const AGENT_TOKEN = "test-agent-token";

interface ClaudeRequest {
  apiKey: string | undefined;
  messages: { role: string; content: string }[];
}

/** A Claude API stand-in that answers "echo: <the last user message>". */
async function startFakeClaude(): Promise<{
  url: string;
  requests: ClaudeRequest[];
  close(): Promise<void>;
}> {
  const requests: ClaudeRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as { messages: ClaudeRequest["messages"] };
      const header = req.headers["x-api-key"];
      requests.push({
        apiKey: typeof header === "string" ? header : undefined,
        messages: body.messages,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: `echo: ${body.messages.at(-1)?.content}` }],
          stop_reason: "end_turn",
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

test("a WhatsApp message is answered by Claude, remembered, and reset on request", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "agent-chat-bridge-e2e-"));
  const dataDir = join(workDir, "data");
  const whatsapp = await startMockWhatsAppAgentServer({ token: AGENT_TOKEN });
  const claude = await startFakeClaude();

  // The working directory is an empty folder so that a developer's own `.env`
  // can never be picked up and enable a real channel during the test.
  const bridge = spawn(process.execPath, [MAIN], {
    cwd: workDir,
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: API_KEY,
      ANTHROPIC_BASE_URL: claude.url,
      WHATSAPP_AGENT_TOKEN: AGENT_TOKEN,
      WHATSAPP_AGENT_BASE_URL: whatsapp.url,
      DATA_DIR: dataDir,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  bridge.stderr.setEncoding("utf8");
  bridge.stderr.on("data", (chunk: string) => {
    log += chunk;
  });
  const exited = once(bridge, "exit") as Promise<[number | null, NodeJS.Signals | null]>;

  try {
    // The channel ignores messages older than its first start, so wait until
    // it has recorded that moment before writing to it.
    await waitFor(
      () => existsSync(join(dataDir, "whatsapp-agent", "whatsapp-agent-state.json")),
      "the channel to start",
    );

    whatsapp.injectText("hello");
    assert.equal((await whatsapp.waitForSent(1, 5_000))[0]?.text, "echo: hello");
    assert.equal(claude.requests[0]?.apiKey, API_KEY);

    whatsapp.injectText("and again");
    assert.equal((await whatsapp.waitForSent(2, 5_000))[1]?.text, "echo: and again");
    assert.deepEqual(claude.requests[1]?.messages, [
      { role: "user", content: "hello" },
      { role: "assistant", content: "echo: hello" },
      { role: "user", content: "and again" },
    ]);

    whatsapp.injectText("/reset");
    await whatsapp.waitForSent(3, 5_000);
    assert.equal(claude.requests.length, 2, "a command must not call the model");

    whatsapp.injectText("fresh start");
    assert.equal((await whatsapp.waitForSent(4, 5_000))[3]?.text, "echo: fresh start");
    assert.deepEqual(claude.requests[2]?.messages, [{ role: "user", content: "fresh start" }]);

    bridge.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0, `the bridge should stop cleanly on SIGTERM. Log:\n${log}`);

    assert.ok(!log.includes("hello"), "message text must not be logged");
    assert.ok(!log.includes(API_KEY), "the API key must not be logged");
    assert.ok(!log.includes(AGENT_TOKEN), "the agent token must not be logged");
  } finally {
    bridge.kill("SIGKILL");
    await whatsapp.close();
    await claude.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("a missing setting stops the bridge with exit code 2 and names the setting", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "agent-chat-bridge-e2e-"));
  try {
    const bridge = spawn(process.execPath, [MAIN], {
      cwd: workDir,
      env: { PATH: process.env.PATH, WHATSAPP_AGENT_TOKEN: AGENT_TOKEN },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let output = "";
    bridge.stderr.setEncoding("utf8");
    bridge.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    const [code] = (await once(bridge, "exit")) as [number | null];
    assert.equal(code, 2);
    assert.match(output, /ANTHROPIC_API_KEY/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
