import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SYSTEM_PROMPT, loadConfig } from "../src/config.ts";

/** Runs `loadConfig` and returns the error message it threw. */
function messageOf(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  assert.fail("loadConfig should have thrown");
}

test("a minimal Telegram setup gets every default", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
  });

  assert.deepEqual(config, {
    anthropic: {
      apiKey: "test-key",
      model: "claude-sonnet-5-5",
      maxTokens: 2048,
      baseUrl: "https://api.anthropic.com",
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
    },
    historyMaxTurns: 40,
    dataDir: "./data",
    whatsappAgent: undefined,
    telegram: {
      token: "test-telegram-token",
      baseUrl: "https://api.telegram.org",
      allowedUserIds: [],
    },
  });
});

test("a minimal WhatsApp setup enables only that channel", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
  });

  assert.deepEqual(config.whatsappAgent, {
    token: "test-whatsapp-token",
    baseUrl: "https://api.whatsapp.com/agent/v1",
  });
  assert.equal(config.telegram, undefined);
});

test("every problem is reported in one error", () => {
  const message = messageOf({
    ANTHROPIC_API_KEY: "   ", // whitespace only counts as unset
    ANTHROPIC_MAX_TOKENS: "1.5",
    ANTHROPIC_BASE_URL: "ftp://api.example.test",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_ALLOWED_USER_IDS: "12a, 34",
    HISTORY_MAX_TURNS: "0",
  });

  const lines = message.split("\n");
  assert.equal(lines[0], "Configuration problems:");
  assert.equal(lines.length, 6);
  for (const line of lines.slice(1)) {
    assert.match(line, /^- [A-Z_]+ /);
  }
  assert.match(message, /ANTHROPIC_API_KEY/);
  assert.match(message, /ANTHROPIC_MAX_TOKENS/);
  assert.match(message, /ANTHROPIC_BASE_URL/);
  assert.match(message, /TELEGRAM_ALLOWED_USER_IDS/);
  assert.match(message, /HISTORY_MAX_TURNS/);
});

test("secret values never appear in the error message", () => {
  const message = messageOf({
    ANTHROPIC_API_KEY: "sk-ant-secret-value",
    ANTHROPIC_MAX_TOKENS: "abc", // forces the error even with everything else valid
    WHATSAPP_AGENT_TOKEN: "wa-secret-token",
    WHATSAPP_AGENT_BASE_URL: "https://user:secret@",
    TELEGRAM_BOT_TOKEN: "tg-secret-token",
    TELEGRAM_BASE_URL: "nonsense://tg-secret-token@host",
  });

  for (const secret of [
    "sk-ant-secret-value",
    "wa-secret-token",
    "tg-secret-token",
    "user:secret",
    "secret@",
  ]) {
    assert.ok(!message.includes(secret), `message leaked ${secret}`);
  }
});

test("at least one channel must be enabled", () => {
  const message = messageOf({ ANTHROPIC_API_KEY: "test-key" });

  assert.match(message, /WHATSAPP_AGENT_TOKEN/);
  assert.match(message, /TELEGRAM_BOT_TOKEN/);
});

test("base URLs lose their trailing slashes", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    ANTHROPIC_BASE_URL: "https://x.test/v1//",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
    WHATSAPP_AGENT_BASE_URL: "https://wa.test/v1/",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_BASE_URL: "https://tg.test///",
  });

  assert.equal(config.anthropic.baseUrl, "https://x.test/v1");
  assert.equal(config.whatsappAgent?.baseUrl, "https://wa.test/v1");
  assert.equal(config.telegram?.baseUrl, "https://tg.test");
});

test("allowed user ids tolerate whitespace and empty entries", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_ALLOWED_USER_IDS: " 123 , 456,,",
  });

  assert.deepEqual(config.telegram?.allowedUserIds, ["123", "456"]);
});

test("a list of only separators allows nobody", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_ALLOWED_USER_IDS: " , ",
  });

  assert.deepEqual(config.telegram?.allowedUserIds, []);
});

test("non-numeric user ids are rejected without echoing them", () => {
  for (const badEntry of ["12a", "-5"]) {
    const message = messageOf({
      ANTHROPIC_API_KEY: "test-key",
      TELEGRAM_BOT_TOKEN: "test-telegram-token",
      TELEGRAM_ALLOWED_USER_IDS: badEntry,
    });

    assert.match(message, /TELEGRAM_ALLOWED_USER_IDS/);
    assert.ok(!message.includes(badEntry), `message echoed ${badEntry}`);
  }
});

test("allowed user ids are ignored when Telegram is disabled", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
    TELEGRAM_ALLOWED_USER_IDS: "not an id",
  });

  assert.equal(config.telegram, undefined);
});

test("numbers accept digits with leading zeros and surrounding space", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
    ANTHROPIC_MAX_TOKENS: "08",
    HISTORY_MAX_TURNS: " 7 ",
  });

  assert.equal(config.anthropic.maxTokens, 8);
  assert.equal(config.historyMaxTurns, 7);
});

test("numbers reject anything that is not a positive whole number", () => {
  for (const bad of ["0", "1.5", "-3", "abc", "10k", "99999999999999999999"]) {
    for (const variable of ["ANTHROPIC_MAX_TOKENS", "HISTORY_MAX_TURNS"]) {
      const message = messageOf({
        ANTHROPIC_API_KEY: "test-key",
        WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
        [variable]: bad,
      });

      assert.match(message, new RegExp(variable), `bad ${variable} value was accepted`);
      // A one-character value such as "0" naturally occurs inside example
      // numbers in the message ("2048"), so only check distinctive values.
      if (bad.length > 1) {
        assert.ok(!message.includes(bad), `message echoed ${bad}`);
      }
    }
  }
});

test("SYSTEM_PROMPT overrides the default and blank falls back to it", () => {
  const custom = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
    SYSTEM_PROMPT: "  Speak like a pirate.  ",
  });
  assert.equal(custom.anthropic.systemPrompt, "Speak like a pirate.");

  const blank = loadConfig({
    ANTHROPIC_API_KEY: "test-key",
    WHATSAPP_AGENT_TOKEN: "test-whatsapp-token",
    SYSTEM_PROMPT: "   ",
  });
  assert.equal(blank.anthropic.systemPrompt, DEFAULT_SYSTEM_PROMPT);
});
