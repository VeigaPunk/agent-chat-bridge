/**
 * Shared contracts. Every module in this project talks to the others only
 * through the types in this file. See docs/architecture.md for the semantics.
 */

import type { Logger } from "./log.ts";

// ---------------------------------------------------------------------------
// Channels: a chat platform the bridge listens on
// ---------------------------------------------------------------------------

/** One text message received from a chat platform, normalised. */
export interface InboundMessage {
  /** Name of the channel that received it, e.g. "whatsapp-agent". */
  channel: string;
  /** Stable id of the chat. Unique within the channel; opaque to everyone else. */
  conversationId: string;
  /** Platform id of the person who wrote the message. Opaque. */
  senderId: string;
  /** Platform id of the message. Opaque. */
  messageId: string;
  /** Message text. Never empty. */
  text: string;
  /** When the platform says it was sent, in Unix seconds. */
  timestamp: number;
}

/** How a handler answers the message it was given. */
export interface Reply {
  /** Show a "typing" indicator. Best effort: never throws. */
  typing(): Promise<void>;
  /**
   * Send text back to the same chat. The channel splits it to the platform's
   * message size with `splitText`. Blank text sends nothing. Throws if the
   * platform rejects the send.
   */
  text(text: string): Promise<void>;
}

export type MessageHandler = (message: InboundMessage, reply: Reply) => Promise<void>;

export interface Channel {
  readonly name: string;
  /**
   * Receive messages until `signal` aborts, then resolve.
   *
   * - Calls `handler` for one message at a time, in arrival order, and waits
   *   for it to finish before taking the next.
   * - Retries transient failures (network errors, 429, 5xx) itself, with backoff.
   * - Rejects with `FatalChannelError` when it cannot continue, for example
   *   when the platform rejects the token.
   * - Answers non-text messages itself with `TEXT_ONLY_NOTICE` and does not
   *   pass them to `handler`.
   * - A handler that throws is logged and does not stop the channel.
   */
  run(handler: MessageHandler, signal: AbortSignal): Promise<void>;
}

/** The channel cannot continue and retrying will not help. */
export class FatalChannelError extends Error {
  override name = "FatalChannelError";
}

/** Dependencies every channel takes. `fetch` is injectable for tests. */
export interface ChannelDeps {
  logger: Logger;
  fetch?: typeof fetch;
}

/** Options for `createWhatsAppAgentChannel` in src/channels/whatsapp-agent.ts. */
export interface WhatsAppAgentOptions extends ChannelDeps {
  /** API key generated in WhatsApp under Settings > Agents. */
  token: string;
  /** Base URL including the version path, without a trailing slash. */
  baseUrl: string;
  /** Directory where the channel keeps its poll cursor between restarts. */
  stateDir: string;
}

/** Options for `createTelegramChannel` in src/channels/telegram.ts. */
export interface TelegramOptions extends ChannelDeps {
  /** Bot token from @BotFather. */
  token: string;
  /** Base URL without a trailing slash, e.g. "https://api.telegram.org". */
  baseUrl: string;
  /** Telegram user ids allowed to use the bot. Empty means nobody. */
  allowedUserIds: readonly string[];
}

// ---------------------------------------------------------------------------
// Model backend and conversation history
// ---------------------------------------------------------------------------

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ModelBackend {
  /**
   * Produce the assistant's next message for a conversation that ends with a
   * user turn. Throws on failure; the message is safe to log.
   */
  complete(turns: readonly ChatTurn[], signal?: AbortSignal): Promise<string>;
}

export interface HistoryStore {
  /** Turns for a conversation, oldest first. Empty if unknown. */
  load(key: string): Promise<ChatTurn[]>;
  /** Append turns, then drop the oldest so the configured cap is respected. */
  append(key: string, turns: readonly ChatTurn[]): Promise<void>;
  clear(key: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface AnthropicConfig {
  apiKey: string;
  model: string;
  maxTokens: number;
  baseUrl: string;
  systemPrompt: string | undefined;
}

export interface Config {
  anthropic: AnthropicConfig;
  /** Most turns kept per conversation. */
  historyMaxTurns: number;
  /** Directory for conversation history and channel state. */
  dataDir: string;
  /** Present when the WhatsApp agent channel is enabled. */
  whatsappAgent: { token: string; baseUrl: string } | undefined;
  /** Present when the Telegram channel is enabled. */
  telegram: { token: string; baseUrl: string; allowedUserIds: string[] } | undefined;
}
