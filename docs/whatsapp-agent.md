# Chatting with Claude on WhatsApp

This bridge connects a WhatsApp agent chat to the Claude API. You type in
WhatsApp; the bridge sends the text to Claude and posts the answer back to the
same chat. It uses your own Claude API key and a WhatsApp agent token.

> **Status:** The WhatsApp channel was written from WhatsApp's official
> developer manual and tested against a local mock of its API. It has not yet
> been run against the live platform, because the feature had not reached the
> author's account.

## 1. What the WhatsApp Agents feature is

WhatsApp's Agents feature lets you chat with a third-party agent that you
connect to your own WhatsApp account with an API key. WhatsApp describes it
this way: "Only you can chat with your agent and it can’t be added to or access
other chats."

That makes it a personal channel: a conversation between you and a service you
chose. The bridge uses this feature, not the WhatsApp Business Platform.
WhatsApp's developer manual calls this the WhatsApp Agent Platform.

## 2. Create an agent and get its key

1. In WhatsApp, open **Settings > Agents**.
2. Add an agent. The help page calls the button **Add an agent**; the developer
   manual calls the step **Create an agent**. Give it a name (and a photo if
   you like) and confirm.
3. Open the new agent's chat, then **Chat info > API key**. Copy the key.

An API key is generated when you create the agent. The help page also offers
**Generate new key**. The manual says rotation invalidates the token, so
generating a new key invalidates the old one. If you lose the key, you must
regenerate it. The manual also says that uninstalling the app requires you to
regenerate the key, so a reinstall means generating a new key as well.

Treat the key like a password. The manual says to store it securely. Put it in
`.env` (which this repository ignores), and keep it out of code, screenshots
and chat messages.

## 3. Configure and run the bridge

You need Node.js 24 or newer.

Create a `.env` file in the project root with at least:

```dotenv
ANTHROPIC_API_KEY=your-claude-api-key
WHATSAPP_AGENT_TOKEN=your-whatsapp-agent-token
```

`WHATSAPP_AGENT_TOKEN` is what enables the WhatsApp channel. Two optional
settings matter here:

- `WHATSAPP_AGENT_BASE_URL` defaults to
  `https://api.whatsapp.com/agent/v1`. You only change it to use the local
  mock.
- `DATA_DIR` defaults to `./data` and holds the channel state and conversation
  history.

The complete variable table is in [docs/architecture.md](architecture.md).

Start the bridge from the project root:

```sh
npm start
```

Run one bridge per agent. The platform allows one poller per agent: if a second
process polls the same agent, WhatsApp ends the older poll with HTTP 409. If
the logs warn about a 409, stop the extra process.

## 4. Try it without access: the local mock

If the Agents feature is not on your account yet, you can still try the
WhatsApp side of the bridge. The repository includes a local mock of the
platform API.

In one terminal:

```sh
npm run mock:whatsapp
```

The mock prints the two settings to add to `.env`:

```dotenv
WHATSAPP_AGENT_TOKEN=mock-whatsapp-agent-dev-token
WHATSAPP_AGENT_BASE_URL=http://127.0.0.1:8787/agent/v1
```

Keep your real `ANTHROPIC_API_KEY` in `.env`; only WhatsApp is mocked, so
Claude is still called for real. The mock token is a fixed development value,
not a secret.

If the mock says port 8787 is already in use, start it on another port, for
example `MOCK_WHATSAPP_PORT=8790 npm run mock:whatsapp`, and copy the lines it
prints then.

In a second terminal, start the bridge:

```sh
npm start
```

Type a line in the mock terminal. It is sent to the bridge as if you had
written it in WhatsApp, and when the bridge replies the mock prints the answer
as `agent> ...`.

When you are done, remove `WHATSAPP_AGENT_BASE_URL` from `.env` (or set it back
to the real URL) and put the real WhatsApp token back in
`WHATSAPP_AGENT_TOKEN`. If you leave the mock URL in place, the bridge will
keep talking to `127.0.0.1` and never reach WhatsApp.

## 5. How the channel behaves

**Long polling, no public server.** The bridge repeatedly asks WhatsApp for
new messages and holds each request open until something arrives or the
timeout ends. All connections are outbound. You do not need a public address,
a webhook or an open port.

**First start and restarts.** On the first start, with no state file, the
bridge notes the current time and ignores messages older than that. It does
not answer the backlog. It saves its place in
`DATA_DIR/whatsapp-agent-state.json` (by default
`./data/whatsapp-agent-state.json`) after each batch, and records message ids
before it starts working on a message. A restart therefore does not replay
messages it has already taken, and messages that arrived while it was stopped
are still waiting (WhatsApp keeps updates for 30 days). Deleting the state
file makes the next start a fresh start: messages that arrived while the
bridge was stopped are then older than the new start time and are skipped.

**At most once.** A message is handled at most once. The bridge records the
message id before it calls Claude. If sending a reply fails in a way where
WhatsApp may already have delivered it, such as a server error, a dropped
connection or the bridge's own read timeout, the reply is not sent again. A
duplicate answer is worse than a missing one. If a long answer was split into
parts, the parts already sent stay sent and the remaining parts are not sent.

**Rate limits.** The bridge keeps its own counters and waits before it would
go over WhatsApp's limits: 12 sends a minute, 15 polls a minute, and 12
read-receipt or typing calls a minute. Rate-limit responses and other
retryable failures are retried with backoff rather than in a tight loop.

**Receipts and typing.** While Claude works, the bridge marks your message as
read and shows a typing indicator. Both calls are best effort and count
against the same 12-a-minute status limit.

**Non-text messages.** Images, audio, video, documents and stickers get a
short text reply: "I can only read text messages for now." Reactions are
ignored.

**Long answers.** Text longer than 4096 characters is split into several
messages, each at most 4096 characters, and sent in order. The split prefers a
blank line, then a line break, then a space.

**A rejected key.** If WhatsApp rejects the agent token, the bridge stops with
an error that tells you to regenerate the key in the agent chat (Chat info >
API key) and update `WHATSAPP_AGENT_TOKEN`. The error includes the HTTP status
and error code, never the token.

## 6. Limits

- **One person.** Only you, the agent's creator, can chat with the agent. It
  cannot be added to a group or another chat, and it cannot access them.
- **Five agents.** You can connect up to five agents to one WhatsApp account at
  a time.
- **Rate limits.** Per agent: 12 outbound messages a minute, 15 update polls a
  minute, and 12 read-receipt or typing calls a minute. These are WhatsApp's
  limits; the bridge stays under them.
- **Text only.** This version of the bridge sends and accepts text. The
  platform supports media, but the bridge does not use it.
- **Availability.** The feature is available in limited countries and may not
  be on your account yet, even if other people in your country have it.

## 7. Privacy

Agent chats are not end-to-end encrypted. WhatsApp's help page explains that
messages with third-party agents are managed by a service from Meta on behalf
of the agent, so "these conversations are not considered end-to-end
encrypted." The terms make the same point.

Your message text leaves the machine in two directions: to WhatsApp's agent
service (a service from Meta) and to the Claude API. The bridge also keeps
conversation history on disk under `DATA_DIR`.

Logs contain metadata only: message ids, counts, lengths and status codes. They
do not contain message text, tokens or API keys. That makes the logs useful
when something goes wrong without exposing what was said.

## 8. Status of this channel

The WhatsApp channel was written from the official developer manual (version
1, August 25, 2026) and tested against the local mock in
`dev/mock-whatsapp-agent/`. It has not been run against the live WhatsApp Agent
Platform: the feature had not reached the author's account.

So the request shapes, error handling and limits follow the manual, and the
mock exercises the channel's logic; the live service has not been exercised.
If you have access, the manual and the live API take precedence. If something
differs, the log lines are the right thing to include in a report; they contain
no message text.

## 9. Sources

- [WhatsApp Agent Platform. Developer Manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf),
  version 1, August 25, 2026. The API reference: endpoints, errors, rate
  limits and message limits.
- [WhatsApp Help Center: How to add, remove, and manage third-party agents](https://faq.whatsapp.com/1022679690578731).
  The user-facing feature, the five-agent limit, availability and encryption.
- [Terms of Service for Use of Third Party Agents](https://www.whatsapp.com/legal/third-party-agents-terms),
  last updated August 25, 2026. The rules for connecting and using an agent.

These are WhatsApp's own pages. Terms change; check the links for the current
version.

This project is not affiliated with, endorsed by or sponsored by WhatsApp, Meta
or Anthropic.
