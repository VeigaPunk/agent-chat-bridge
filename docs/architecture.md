# Architecture

The bridge is one long-running Node.js process. It listens on one or more chat
platforms, sends each message you write to the Claude API, and posts the answer
back to the same chat.

```mermaid
flowchart LR
  WA[WhatsApp agent chat] -->|long poll| CW[channels/whatsapp-agent.ts]
  TG[Telegram bot chat] -->|long poll| CT[channels/telegram.ts]
  CW --> B[bridge.ts]
  CT --> B
  B <--> H[history.ts]
  B --> M[model/anthropic.ts]
  M -->|HTTPS| API[Claude API]
```

Both channels use long polling, so the process only makes outbound connections.
It needs no public address, no webhook and no open port.

## Modules

| File | Responsibility |
| --- | --- |
| `src/types.ts` | Shared contracts. Modules talk to each other only through these types. |
| `src/log.ts` | Line logger. |
| `src/text.ts` | `splitText`, the 4096-character message limit, the text-only notice. |
| `src/config.ts` | Reads and validates environment variables into a `Config`. |
| `src/history.ts` | `HistoryStore` kept on disk under `DATA_DIR`. |
| `src/model/anthropic.ts` | `ModelBackend` that calls the Claude Messages API. |
| `src/bridge.ts` | The `MessageHandler`: commands, history, model call, reply. |
| `src/channels/whatsapp-agent.ts` | `Channel` for the WhatsApp Agent Platform. |
| `src/channels/telegram.ts` | `Channel` for the Telegram Bot API. |
| `src/main.ts` | Entry point: loads config, starts the enabled channels, handles shutdown. |
| `dev/mock-whatsapp-agent/` | A local stand-in for the WhatsApp Agent Platform API. |

The project has no runtime dependencies. Node.js 24 runs the TypeScript sources
directly and provides `fetch`, the test runner and `.env` loading.

## Contracts

### Channel

A channel exports one factory that returns a `Channel`:

```ts
createWhatsAppAgentChannel(options: WhatsAppAgentOptions): Channel
createTelegramChannel(options: TelegramOptions): Channel
```

`Channel.run(handler, signal)`:

- receives messages until `signal` aborts, then resolves;
- calls `handler` for one message at a time, in arrival order, and waits for it;
- retries transient failures (network errors, HTTP 429, HTTP 5xx) itself, with
  backoff, and honours the platform's rate limits; a send whose outcome is
  unknown is not repeated, because a duplicate answer is worse than a missing
  one;
- rejects with `FatalChannelError` when retrying cannot help, for example when
  the platform rejects the token;
- answers non-text messages itself with `TEXT_ONLY_NOTICE` and does not pass
  them to the handler;
- logs a handler that throws and carries on.

The handler gets an `InboundMessage` and a `Reply`. `Reply.typing()` is best
effort and never throws. `Reply.text()` splits long text with `splitText` and
throws if the platform rejects the send.

Access control belongs to the channel, because only the channel knows who the
platform says the sender is:

- WhatsApp agents can only be messaged by the person who created them. The
  platform enforces this.
- A Telegram bot can be messaged by anyone who finds its username, so the
  Telegram channel checks `allowedUserIds`. A sender who is not on the list is
  told their own user id and how to allow it, and never reaches the handler.
  An empty list allows nobody.

### Bridge

`createBridge({ model, history, logger }): MessageHandler` in `src/bridge.ts`.

For each message it:

1. handles commands: `/start` and `/help` reply with a short greeting, `/reset`
   clears the conversation's history; none of them call the model;
2. shows the typing indicator;
3. loads the conversation's history, adds the new user turn, calls the model;
4. on success, replies with the answer and appends both turns to the history;
5. on failure, replies with a short error notice and stores nothing.

The bridge never throws. The history key is `` `${channel}:${conversationId}` ``.

### Model backend

`createAnthropicBackend(config: AnthropicConfig, deps?: { fetch?: typeof fetch }): ModelBackend`
in `src/model/anthropic.ts`. It calls `POST {baseUrl}/v1/messages` with the
`x-api-key` and `anthropic-version: 2023-06-01` headers and returns the
concatenated text blocks of the response. It retries HTTP 429, 529 and 5xx a
few times with backoff and throws an error whose message is safe to log.

### History

`createFileHistoryStore({ dir, maxTurns }): HistoryStore` in `src/history.ts`.
One JSON file per conversation under `dir`, written atomically. After a trim the
stored turns still start with a user turn.

### Configuration

`loadConfig(env: NodeJS.ProcessEnv): Config` in `src/config.ts`. It throws one
error listing every problem it found. `src/main.ts` loads `.env` from the
working directory when the file exists, before calling it.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | yes | | Claude API key from the Claude Console. |
| `ANTHROPIC_MODEL` | no | `claude-sonnet-5-5` | Model id. |
| `ANTHROPIC_MAX_TOKENS` | no | `2048` | Longest answer, in tokens. |
| `ANTHROPIC_BASE_URL` | no | `https://api.anthropic.com` | API base URL. |
| `SYSTEM_PROMPT` | no | Tells the model it is in a chat app and should answer in plain text, without Markdown. | Instructions given to the model for every chat. |
| `HISTORY_MAX_TURNS` | no | `40` | Turns remembered per conversation. |
| `DATA_DIR` | no | `./data` | Where history and channel state are kept. |
| `WHATSAPP_AGENT_TOKEN` | no | | Enables the WhatsApp channel. |
| `WHATSAPP_AGENT_BASE_URL` | no | `https://api.whatsapp.com/agent/v1` | Point at the local mock to try it without access. |
| `TELEGRAM_BOT_TOKEN` | no | | Enables the Telegram channel. |
| `TELEGRAM_ALLOWED_USER_IDS` | no | | Comma-separated Telegram user ids allowed to use the bot. |
| `TELEGRAM_BASE_URL` | no | `https://api.telegram.org` | API base URL. |

At least one channel must be enabled.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Stopped on request (Ctrl-C or `SIGTERM`). |
| `1` | Unexpected failure. Restarting may help. |
| `2` | Configuration problem, such as a missing setting or a rejected token. Restarting will not help until it is fixed. |

If one channel cannot continue, the whole process stops. A supervisor should
restart on code `1` and leave code `2` alone.

## Privacy rules for the code

- Logs carry metadata only: ids, counts, lengths, status codes. Never message
  text, tokens or API keys.
- Message text leaves the machine only towards the chat platform it came from
  and the Claude API.
- Secrets come from the environment. Nothing in the repository contains one.
