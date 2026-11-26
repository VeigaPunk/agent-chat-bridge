/**
 * Reads the environment into a `Config`.
 *
 * All problems are collected before throwing so a setup mistake costs the user
 * one fix-and-retry round instead of one per bad variable: the error lists
 * every missing or malformed setting, and the person edits `.env` once.
 *
 * The thrown message names variables but never shows their values, because
 * some of them are secrets and base URLs may embed credentials.
 */

import type { Config } from "./types.ts";

/** Given to the model when `SYSTEM_PROMPT` is not set. */
export const DEFAULT_SYSTEM_PROMPT =
  "You are chatting with one person through a chat app (WhatsApp or Telegram). " +
  "Write plain text only: no Markdown, no headings, no bold, no tables and no " +
  "code fences. Keep answers short and easy to read on a phone screen.";

const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 2048;
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const DEFAULT_HISTORY_MAX_TURNS = 40;
const DEFAULT_DATA_DIR = "./data";
const DEFAULT_WHATSAPP_AGENT_BASE_URL = "https://api.whatsapp.com/agent/v1";
const DEFAULT_TELEGRAM_BASE_URL = "https://api.telegram.org";

/** Digits only, so "1.5", "-3" and "10k" can never pass. */
const DIGITS_ONLY = /^\d+$/;

/** A value that is unset or only whitespace counts as unset. */
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Reads a positive whole number, pushing a problem instead of throwing so the
 * remaining variables are still checked. Falls back so `Config` stays usable.
 */
function readPositiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  problems: string[],
): number {
  const value = read(env, name);
  if (value === undefined) return fallback;
  const number = Number(value);
  // The pattern check rejects fractions and signs before Number() can turn
  // them into something that looks valid; the safe-integer check rejects
  // numbers too large to use exactly.
  if (!DIGITS_ONLY.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    problems.push(
      `${name} must be a whole number greater than zero, like ${fallback}. ` +
        "Check it in your .env file.",
    );
    return fallback;
  }
  return number;
}

/**
 * Reads an http(s) URL. Trailing slashes are removed because every caller adds
 * its own path, and "https://host//v1/messages" is not the same URL.
 */
function readBaseUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
  problems: string[],
): string {
  const value = read(env, name);
  if (value === undefined) return fallback;
  let parsed: URL | undefined;
  try {
    parsed = new URL(value);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    problems.push(
      `${name} must be a web address starting with http:// or https://, ` +
        `like ${fallback}. Check it in your .env file.`,
    );
    return fallback;
  }
  return value.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const apiKey = read(env, "ANTHROPIC_API_KEY");
  if (apiKey === undefined) {
    problems.push(
      "ANTHROPIC_API_KEY is not set. Create a key in the Claude Console and " +
        "add it to your .env file.",
    );
  }

  const model = read(env, "ANTHROPIC_MODEL") ?? DEFAULT_ANTHROPIC_MODEL;
  const maxTokens = readPositiveInteger(
    env,
    "ANTHROPIC_MAX_TOKENS",
    DEFAULT_ANTHROPIC_MAX_TOKENS,
    problems,
  );
  const anthropicBaseUrl = readBaseUrl(
    env,
    "ANTHROPIC_BASE_URL",
    DEFAULT_ANTHROPIC_BASE_URL,
    problems,
  );
  const systemPrompt = read(env, "SYSTEM_PROMPT") ?? DEFAULT_SYSTEM_PROMPT;

  const historyMaxTurns = readPositiveInteger(
    env,
    "HISTORY_MAX_TURNS",
    DEFAULT_HISTORY_MAX_TURNS,
    problems,
  );
  const dataDir = read(env, "DATA_DIR") ?? DEFAULT_DATA_DIR;

  // Base URLs are checked even when their channel is disabled: a broken value
  // would otherwise only surface later, when the user enables that channel.
  const whatsappToken = read(env, "WHATSAPP_AGENT_TOKEN");
  const whatsappBaseUrl = readBaseUrl(
    env,
    "WHATSAPP_AGENT_BASE_URL",
    DEFAULT_WHATSAPP_AGENT_BASE_URL,
    problems,
  );

  const telegramToken = read(env, "TELEGRAM_BOT_TOKEN");
  const telegramBaseUrl = readBaseUrl(
    env,
    "TELEGRAM_BASE_URL",
    DEFAULT_TELEGRAM_BASE_URL,
    problems,
  );
  const allowedUserIds: string[] = [];
  if (telegramToken !== undefined) {
    // The variable only matters for Telegram, so it is ignored when the bot
    // token is unset rather than failing a WhatsApp-only setup.
    const ids = read(env, "TELEGRAM_ALLOWED_USER_IDS");
    if (ids !== undefined) {
      const entries = ids
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
      if (entries.some((entry) => !DIGITS_ONLY.test(entry))) {
        problems.push(
          "TELEGRAM_ALLOWED_USER_IDS must be a comma-separated list of " +
            "Telegram user ids. Ids are numbers like 123456789. " +
            "Check it in your .env file.",
        );
      } else {
        allowedUserIds.push(...entries);
      }
    }
  }

  if (whatsappToken === undefined && telegramToken === undefined) {
    problems.push(
      "No chat channel is enabled. Set WHATSAPP_AGENT_TOKEN and/or " +
        "TELEGRAM_BOT_TOKEN in your .env file.",
    );
  }

  if (problems.length > 0) {
    throw new Error(`Configuration problems:\n- ${problems.join("\n- ")}`);
  }

  return {
    // The error above guarantees a key, but the type needs a string here.
    anthropic: {
      apiKey: apiKey ?? "",
      model,
      maxTokens,
      baseUrl: anthropicBaseUrl,
      systemPrompt,
    },
    historyMaxTurns,
    dataDir,
    whatsappAgent:
      whatsappToken === undefined
        ? undefined
        : { token: whatsappToken, baseUrl: whatsappBaseUrl },
    telegram:
      telegramToken === undefined
        ? undefined
        : { token: telegramToken, baseUrl: telegramBaseUrl, allowedUserIds },
  };
}
