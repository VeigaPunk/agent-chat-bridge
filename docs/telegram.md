# Chatting with Claude through a Telegram bot

This guide goes from nothing to a private Telegram bot that answers with Claude
using your own Anthropic API key, assuming no previous Telegram bot experience.

## 1. What this does

`agent-chat-bridge` is one long-running Node.js process. It polls the official
Telegram Bot API for messages you send to your bot, forwards each text to the
Claude API with the `ANTHROPIC_API_KEY` you provide, and posts Claude's answer
back to the same chat. It has no hosted component and needs no inbound port. It
is not affiliated with, endorsed by, or sponsored by Telegram or Anthropic.

## 2. Create a bot with @BotFather

A Telegram bot is a special account with no phone number, driven by code you
run. Telegram's instructions start with: "To get started, message @BotFather on
Telegram to register your bot and receive its authentication token."
([Bots overview](https://core.telegram.org/bots))

1. In Telegram, message **@BotFather** and send `/newbot`. "@BotFather will ask
   you for a name and username, then generate an authentication token for your
   new bot."
   ([Bot features](https://core.telegram.org/bots/features#botfather))
2. Pick a display name and a username. Usernames are 5-32 characters of Latin
   letters, numbers and underscores, "must end in 'bot'", and "the username
   cannot be changed later".
   ([Bot features](https://core.telegram.org/bots/features#botfather))
3. BotFather answers with the token. Treat it as a password: "Everyone who has
   your token will have full control over your bot."
   ([Bots overview](https://core.telegram.org/bots))
4. If the token leaks or you lose it: "If your existing token is compromised or
   you lost it for some reason, use the /token command to generate a new one."
   ([Bot features](https://core.telegram.org/bots/features#botfather)) Store the
   token only in your local `.env`; never commit it or paste it into a chat.

## 3. Find your own Telegram user id

The bridge answers only user ids listed in `TELEGRAM_ALLOWED_USER_IDS`, and an
empty list allows nobody, not even you. So the first run is also an id lookup.
You still need a valid `ANTHROPIC_API_KEY`, because the bridge refuses to start
without one (see [docs/architecture.md](architecture.md)).

1. Start the bridge with `TELEGRAM_ALLOWED_USER_IDS` empty or unset.
2. Send the bot any text message. It never reaches Claude; the bridge replies
   with (shown with a placeholder id):

   ```
   This bot is private. Your Telegram user id is <id>. If this is your bot, add this id to TELEGRAM_ALLOWED_USER_IDS and restart the bridge.
   ```

3. Put the number in `.env`, for example `TELEGRAM_ALLOWED_USER_IDS=123456789`,
   and restart the bridge.

Comma-separate several ids. The notice is sent at most once per hour per user,
so messaging again too soon stays silent. An empty or mistyped list allows
nobody, so check the logs after restarting rather than assuming a broken bot.

## 4. Configure and run

Requirements: Node.js 24 or later, a bot token, and an Anthropic API key from
the Claude Console. Create `.env` in the directory you start the bridge from
(it loads `.env` automatically when present), replacing the placeholders:

```sh
ANTHROPIC_API_KEY=sk-ant-replace-me
TELEGRAM_BOT_TOKEN=123456:replace-me
TELEGRAM_ALLOWED_USER_IDS=123456789
```

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | to enable Telegram | none | Token from @BotFather; setting it enables the channel. |
| `TELEGRAM_ALLOWED_USER_IDS` | no | none (nobody) | Comma-separated numeric user ids allowed to use the bot. |
| `TELEGRAM_BASE_URL` | no | `https://api.telegram.org` | Bot API base URL. |

`ANTHROPIC_API_KEY` is required. Every other setting (`ANTHROPIC_MODEL`,
`SYSTEM_PROMPT`, `HISTORY_MAX_TURNS`, `DATA_DIR`, ...) is documented in
[docs/architecture.md](architecture.md). Then run `npm start`:

```sh
npm start
```

In the chat, `/start` and `/help` reply with a short greeting and `/reset`
clears that conversation's history; none of them call the model.

## 5. Limits of this version

- Private chats only. Messages from groups and channels are ignored silently.
- Text only. Any other message gets "I can only read text messages for now."
- Replies are plain text, with no Markdown or HTML formatting.
- Long answers are split into messages of at most 4096 characters, preferring
  to break at a blank line, then a line break, then a space.
- One running copy per bot.
- Long polling only: no webhook, no public address, no open port. If a webhook
  is set, polling gets HTTP 409; remove it with the `deleteWebhook` method,
  because polling "will not work if an outgoing webhook is set up"
  ([Bot API](https://core.telegram.org/bots/api)).

## 6. Privacy

**Bot chats are cloud chats, not secret chats.** Telegram's FAQ says:
"Server-client encryption is used in Cloud Chats (private and group chats),
Secret Chats use an additional layer of client-client encryption." It also
says: "Messages in Secret Chats use client-client encryption, while Cloud Chats
use client-server/server-client encryption and are stored encrypted in the
Telegram Cloud" ([Telegram FAQ](https://telegram.org/faq)). A chat with a bot
is an ordinary cloud chat, so it is **not end-to-end encrypted**. Telegram's
servers decrypt your text (server-client encryption) and store it encrypted in
the Telegram Cloud; the bridge receives it in plain text over HTTPS and sends
it to the Claude API at Anthropic.

**Anyone who finds the bot can message it.** "Bots can't start conversations
with users. A user must either add them to a group or send them a message
first. People can search for your bot’s username or start a chat via its unique
t.me/bot_username link." ([Bots overview](https://core.telegram.org/bots))
That is why `TELEGRAM_ALLOWED_USER_IDS` exists: a stranger gets the notice from
section 3 at most once per hour, and their text never reaches Claude.

**History is stored locally.** One plain JSON file per conversation under
`DATA_DIR`, unencrypted: keep that disk encrypted and use `/reset` to clear it.

**Telegram's Bot Developer Terms.** Connecting a service through the Bot
Platform means accepting those terms "in addition to the Telegram Terms of
Service and Telegram Privacy Policy"
([Bot Developer Terms](https://telegram.org/tos/bot-developers)):

- "all TPA must be bound by a privacy policy that is easily accessible to their
  users". Telegram's "Standard Privacy Policy for Bots and Mini Apps" "applies
  by default to all TPA that don’t provide a privacy policy of their own". If
  you do not set your own policy in @BotFather, the standard one covers your
  bot, and the terms make it your responsibility that it fits what you do.
- Section 4.2 requires deleting user data on request and when keeping it is no
  longer necessary. Here that means deleting the files under `DATA_DIR`, or
  clearing a conversation with `/reset`.
- Section 4.4(a): "Make sure user data is always encrypted at rest and stored
  separately from its encryption key". Plain JSON does not meet that by itself,
  hence the encrypted-disk advice above.
- Section 4.4(b): "Your TPA must not harass or spam users with unsolicited
  messages". The bridge never starts a chat, and the stranger notice is limited
  to once per hour per user.

Bot API requests use `https://api.telegram.org/bot<token>/METHOD_NAME`, so the
token is part of the URL ([Bot API](https://core.telegram.org/bots/api)), and
the bridge never logs URLs; treat such URLs as secrets. This section is a
summary, not legal advice: read the current terms and the Telegram Privacy
Policy before running a bot for other people.

## 7. Troubleshooting

**Token rejected.** The bridge stops with: "Telegram rejected the bot token
(HTTP 401). Check TELEGRAM_BOT_TOKEN, or create a new token with /token in
@BotFather." A token that Telegram answers with HTTP 404 is treated the same
way. Copy the token from @BotFather again, or issue a new one with `/token`,
update `.env`, and restart.

**HTTP 409 from `getUpdates`.** This is what happens when a webhook is set on
the bot: long polling "will not work if an outgoing webhook is set up"
([Bot API](https://core.telegram.org/bots/api)). Remove it with
`curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/deleteWebhook"`, then
restart. Also make sure only one copy of the bridge runs against this bot.

**The bot never answers.** Check the token; check your numeric id is in
`TELEGRAM_ALLOWED_USER_IDS` (an empty list allows nobody, and ids are numbers,
not usernames); did you restart after editing `.env`; is a webhook set; are you
writing in a private chat with text rather than a group? The bridge logs only
metadata (ids, lengths, status codes; never text or tokens) to standard error.
