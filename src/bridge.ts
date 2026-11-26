/**
 * The bridge: turns one inbound chat message into one Claude answer.
 *
 * Channels own the platform details; this module owns the conversation:
 * commands, history, the model call and how a failure is reported. Everything
 * it needs is injected, which keeps it free of network and disk access and
 * easy to test.
 */

import type { LogFields, Logger } from "./log.ts";
import type {
  ChatTurn,
  HistoryStore,
  InboundMessage,
  MessageHandler,
  ModelBackend,
  Reply,
} from "./types.ts";

/** Dependencies of the bridge; see `createBridge`. */
export interface BridgeDeps {
  model: ModelBackend;
  history: HistoryStore;
  logger: Logger;
}

/**
 * A command at the start of a message: `/name` or `/name@bot`, optionally
 * followed by arguments. The `i` flag makes `/RESET` a command too.
 */
const COMMAND_PATTERN = /^\/([a-z]+)(?:@\w+)?(?:\s|$)/i;

const GREETING =
  "Hi! I answer your messages with Claude and remember our recent conversation. Send /reset to start over.";

const RESET_CONFIRMATION = "Done. This conversation starts over.";

const ANSWER_FAILED =
  "Sorry, something went wrong while I was answering. Please try again in a moment.";

const RESET_FAILED =
  "Sorry, I could not clear this conversation. Please try again in a moment.";

/**
 * Build the `MessageHandler` a channel calls for every text message.
 *
 * The returned handler never rejects. Channels do log a throwing handler and
 * carry on, but a rejection would leave the person looking at silence instead
 * of an explanation, so every failure is handled here.
 */
export function createBridge(deps: BridgeDeps): MessageHandler {
  return async (message, reply) => {
    try {
      await handleMessage(deps, message, reply);
    } catch (error) {
      // `handleMessage` reports the failures it knows about. This guard covers
      // the rest (a logger that throws, for example) so the channel never sees
      // a rejected handler.
      try {
        deps.logger.error("bridge failed", {
          channel: message.channel,
          conversationId: message.conversationId,
          messageId: message.messageId,
          error: errorMessage(error),
        });
      } catch {
        // The logger itself is what failed; there is nothing left to report to.
      }
    }
  };
}

async function handleMessage(
  deps: BridgeDeps,
  message: InboundMessage,
  reply: Reply,
): Promise<void> {
  const text = message.text.trim();
  const key = `${message.channel}:${message.conversationId}`;
  const fields: LogFields = {
    channel: message.channel,
    conversationId: message.conversationId,
    messageId: message.messageId,
  };

  const command = COMMAND_PATTERN.exec(text)?.[1]?.toLowerCase();

  switch (command) {
    case "start":
    case "help":
      // Commands are answered immediately: no typing indicator, no model call.
      await sendReply(deps, reply, GREETING, fields);
      return;
    case "reset":
      await resetConversation(deps, reply, key, fields);
      return;
    default:
      // Unknown commands such as /foo are ordinary text and go to the model.
      await answerMessage(deps, reply, key, text, fields);
  }
}

async function resetConversation(
  deps: BridgeDeps,
  reply: Reply,
  key: string,
  fields: LogFields,
): Promise<void> {
  try {
    await deps.history.clear(key);
  } catch (error) {
    deps.logger.error("failed to clear the conversation", {
      ...fields,
      error: errorMessage(error),
    });
    await sendNotice(deps, reply, RESET_FAILED, fields);
    return;
  }

  await sendReply(deps, reply, RESET_CONFIRMATION, fields);
}

interface CompletedAnswer {
  answer: string;
  historyTurns: number;
}

async function answerMessage(
  deps: BridgeDeps,
  reply: Reply,
  key: string,
  text: string,
  fields: LogFields,
): Promise<void> {
  const userTurn: ChatTurn = { role: "user", content: text };
  const completed = await askAndReply(deps, reply, key, userTurn, fields);
  if (!completed) return;

  // Store the exchange only after the person has the answer: a reply that
  // never arrived should not become context for the next question.
  try {
    await deps.history.append(key, [
      userTurn,
      { role: "assistant", content: completed.answer },
    ]);
  } catch (error) {
    // The person already has the answer, so an error notice would only confuse.
    deps.logger.error("failed to remember the exchange", {
      ...fields,
      error: errorMessage(error),
    });
    return;
  }

  deps.logger.info("answered", {
    ...fields,
    inputChars: text.length,
    outputChars: completed.answer.length,
    historyTurns: completed.historyTurns,
  });
}

async function askAndReply(
  deps: BridgeDeps,
  reply: Reply,
  key: string,
  userTurn: ChatTurn,
  fields: LogFields,
): Promise<CompletedAnswer | undefined> {
  try {
    try {
      await reply.typing();
    } catch {
      // The typing indicator is best effort; a channel that cannot show it
      // must still be able to deliver the answer.
    }

    const history = await deps.history.load(key);
    const turns: ChatTurn[] = [...history, userTurn];
    const answer = await deps.model.complete(turns);
    await reply.text(answer);

    // The count describes what the model saw, including this message's turn.
    return { answer, historyTurns: turns.length };
  } catch (error) {
    deps.logger.error("failed to answer", {
      ...fields,
      error: errorMessage(error),
    });
    await sendNotice(deps, reply, ANSWER_FAILED, fields);
    return undefined;
  }
}

async function sendReply(
  deps: BridgeDeps,
  reply: Reply,
  text: string,
  fields: LogFields,
): Promise<void> {
  try {
    await reply.text(text);
  } catch (error) {
    deps.logger.error("failed to send a reply", {
      ...fields,
      error: errorMessage(error),
    });
    await sendNotice(deps, reply, ANSWER_FAILED, fields);
  }
}

async function sendNotice(
  deps: BridgeDeps,
  reply: Reply,
  notice: string,
  fields: LogFields,
): Promise<void> {
  try {
    await reply.text(notice);
  } catch (error) {
    // Sending the notice is the last thing left; a channel that rejects it
    // gets one more log line and the handler still resolves.
    deps.logger.error("failed to send the error notice", {
      ...fields,
      error: errorMessage(error),
    });
  }
}

/**
 * The safe part of a thrown value. `ModelBackend.complete` promises a message
 * that is safe to log; for the other dependencies this is still only ids and
 * file paths, never message text.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
