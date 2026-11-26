# agent-chat-bridge

agent-chat-bridge lets you chat with Claude from WhatsApp or Telegram. It is a
small program you run yourself, on your own computer or server, with your own
Claude API key.

This project is not affiliated with, endorsed by or sponsored by Anthropic,
Meta, WhatsApp or Telegram. "Claude", "WhatsApp" and "Telegram" are names of
their owners' products and are used here only to say what the program works
with.

It is a personal tool for one person. It is not a service for other people.

## What you need

- [Node.js](https://nodejs.org/en/download) 24 or later.
- A Claude API key from the [Claude Console](https://platform.claude.com/).
  An API key is a long secret string that lets a program use Claude on your
  account. Using it costs money; see [What it costs](#what-it-costs).
- At least one of:
  - a WhatsApp account that has **Settings > Agents**. WhatsApp says this
    feature is "currently only available in limited countries", so your
    account may not have it yet. You can try the bridge without it, using the
    local stand-in described below;
  - a Telegram account.

## Quick start

These steps take you from nothing to a first answer. They use a terminal (a
command-line window).

1. Download the code and install the development tools:

   ```sh
   git clone https://github.com/VeigaPunk/agent-chat-bridge.git
   cd agent-chat-bridge
   npm ci
   ```

   The bridge itself has no dependencies. `npm ci` only installs the type
   checker that the tests use.

2. Create your settings file from the example:

   ```sh
   cp .env.example .env
   ```

   Open `.env` in a text editor and paste your Claude API key after
   `ANTHROPIC_API_KEY=`. The `.env` file holds your secrets. Never share it and
   never commit it; the repository already ignores it.

3. Connect one chat. Pick one of the three routes.

   **Try it without WhatsApp access.** The project includes a local stand-in
   for the WhatsApp agent service, so you can see the whole flow on your own
   machine. In a second terminal, in the same folder, run:

   ```sh
   npm run mock:whatsapp
   ```

   It prints two lines. Copy them into your `.env`, replacing the WhatsApp
   lines that are there. Leave this terminal open: it is where you will type
   your messages and see the answers.

   **WhatsApp.** Follow [docs/whatsapp-agent.md](docs/whatsapp-agent.md) to
   create an agent in WhatsApp and put its key in `.env`.

   **Telegram.** Follow [docs/telegram.md](docs/telegram.md) to create a bot,
   put its token in `.env` and allow your own Telegram user id.

4. Start the bridge:

   ```sh
   npm start
   ```

   Leave it running. It prints a line for each thing it does, such as receiving
   a message or sending an answer, but never the text itself. Stop it with Ctrl-C.

5. Send "Hello" in the chat you connected: the stand-in's terminal, your
   WhatsApp agent chat or your Telegram bot chat. Claude's answer arrives in
   the same chat.

If the bridge stops straight away, read the last lines it printed. A missing
or wrong setting is reported there by name.

To keep the bridge running after you close the terminal, see
[docs/deploy.md](docs/deploy.md).

## How it works

```mermaid
flowchart LR
  WA[WhatsApp agent chat] -->|long poll| BR[agent-chat-bridge]
  TG[Telegram bot chat] -->|long poll| BR
  BR -->|HTTPS| API[Claude API]
```

The bridge is one program that keeps running. It asks WhatsApp or Telegram for
new messages, sends each one to the Claude API together with the earlier turns
of the same chat, and posts the answer back to the chat.

It asks for messages with "long polling": it opens a request and the platform
answers as soon as a message arrives. So the bridge only makes outgoing
connections. It needs no public web address and no open port, and it works
behind a home router.

It handles one message at a time, in the order they arrived. Answers longer
than one chat message (4096 characters) are sent in several parts. It handles
text only; if you send a photo, voice note or file, it replies that it reads
text only.

The [architecture page](docs/architecture.md) describes the modules and how
they fit together.

## Configuration

The bridge reads its settings from environment variables. When a file named
`.env` exists in the folder you start it from, it reads that file too.
[`.env.example`](.env.example) lists every setting with a comment.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | yes | | Claude API key from the Claude Console. |
| `ANTHROPIC_MODEL` | no | `claude-sonnet-5-5` | Model id. |
| `ANTHROPIC_MAX_TOKENS` | no | `2048` | Longest answer, in tokens. |
| `ANTHROPIC_BASE_URL` | no | `https://api.anthropic.com` | API base URL. |
| `SYSTEM_PROMPT` | no | | Instructions given to the model for every chat. When unset, a built-in prompt tells the model it is talking through a chat app and should answer in plain text without Markdown. |
| `HISTORY_MAX_TURNS` | no | `40` | Turns remembered per conversation. |
| `DATA_DIR` | no | `./data` | Where history and channel state are kept. |
| `WHATSAPP_AGENT_TOKEN` | no | | Enables the WhatsApp channel. |
| `WHATSAPP_AGENT_BASE_URL` | no | `https://api.whatsapp.com/agent/v1` | Point at the local mock to try it without access. |
| `TELEGRAM_BOT_TOKEN` | no | | Enables the Telegram channel. |
| `TELEGRAM_ALLOWED_USER_IDS` | no | | Comma-separated Telegram user ids allowed to use the bot. |
| `TELEGRAM_BASE_URL` | no | `https://api.telegram.org` | API base URL. |

At least one channel must be enabled. You can enable both; each chat keeps its
own history.

A "token" is a unit of text the model reads or writes, roughly a short word.
Both the length of the answers and the amount of history you keep affect what
each message costs.

## Commands in chat

| Command | What it does |
| --- | --- |
| `/start` | Replies with a short greeting. |
| `/help` | Replies with the same short greeting. |
| `/reset` | Forgets the conversation so far. The next message starts a new one. |

These commands do not call Claude and cost nothing.

## What it costs

- **Claude API.** You pay Anthropic for what you use, per token, at the prices
  on the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing).
  API usage is
  [billed separately](https://support.claude.com/en/articles/9876003-why-is-claude-api-usage-billed-separately-from-my-paid-claude-plan)
  from a paid Claude plan.
- **Monthly credit on Max and Ultra plans.** Max plans include $100 and Ultra
  plans $200 of Claude API credit each month. You claim it on claude.ai under
  Settings > Billing > API credits, after seven days on the plan. Free and Pro
  plans are not eligible. Unused credit does not roll over. When it runs out and
  you have bought no other credit, API requests stop until the next month; the
  usage is never charged to your Claude plan. Details:
  [Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans).
- **WhatsApp.** Meta's
  [terms for third-party agents](https://www.whatsapp.com/legal/third-party-agents-terms)
  say: "WhatsApp currently makes the 3P Platform available at no charge."
- **Telegram.** Telegram
  [says](https://core.telegram.org/bots) its bot platform "is free for both
  users and developers."

## Privacy

- Your messages go to two places only: the chat platform they came from, and
  the Claude API.
- The bridge keeps each chat's recent turns as plain JSON files in `DATA_DIR`
  on your machine, so that Claude can follow the conversation. `/reset`
  clears them for that chat.
- Its log lines contain ids, counts, lengths and status codes, never message
  text, tokens or keys.
- Chats with a WhatsApp agent are not end-to-end encrypted, and a Telegram bot
  chat is not a Telegram "secret chat". Do not send anything you would not
  want those services, Anthropic and your own server to see.

[docs/compliance.md](docs/compliance.md) quotes the providers' own words on
this.

## Status and limits

- Version 0.1. Expect rough edges.
- **The WhatsApp channel has not yet been run against the real WhatsApp
  service.** It was written from WhatsApp's developer manual and tested
  against the local stand-in, because the Agents feature had not reached the
  author's account. If you try it for real, please report what happens.
- The Telegram channel uses the public Telegram Bot API.
- Text only. Photos, voice notes, files and stickers get a short "text only"
  reply.
- One person. On WhatsApp only the agent's creator can write to it. On
  Telegram anyone can find a bot, so the bridge answers only the user ids in
  `TELEGRAM_ALLOWED_USER_IDS`. Anyone else is told their own user id and
  nothing reaches Claude.
- No streaming: the answer arrives in one go when it is complete.

## More documentation

- [WhatsApp setup](docs/whatsapp-agent.md)
- [Telegram setup](docs/telegram.md)
- [Is this allowed?](docs/compliance.md) The terms of each provider, quoted.
- [Running it permanently](docs/deploy.md) with systemd or a container.
- [Architecture](docs/architecture.md)
- [Reporting a security problem](SECURITY.md)

## Development

```sh
npm test            # run the tests
npm run typecheck   # check the types
```

## Licence

[MIT](LICENSE).
