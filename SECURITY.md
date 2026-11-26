# Security

## Reporting a problem

Please report security problems privately, through GitHub's private
vulnerability reporting:
[Report a vulnerability](https://github.com/VeigaPunk/agent-chat-bridge/security/advisories/new)
(the Security tab of this repository). Only the maintainers can see the
report. GitHub explains how this works in
[Privately reporting a security vulnerability](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability).

Do not open a public issue for a security problem.

Say what you did, what happened and what you expected, and which version or
commit you ran. A short way to reproduce it helps most. This is a small
volunteer project, so replies may take a few days.

## What counts

Anything that could let someone else read, use or abuse what the bridge
handles for you, for example:

- a Claude API key, a WhatsApp agent key or a Telegram bot token leaking
  anywhere: logs, error messages, files, the container image, the repository;
- message text appearing anywhere it should not, such as the logs, or being
  sent anywhere other than the chat platform it came from and the Claude API;
- a stranger getting an answer from someone's bridge, or making it call the
  Claude API, for example by getting past the Telegram allow list;
- a stranger reading or changing someone's stored chat history.

Problems in WhatsApp, Telegram or the Claude API themselves are not ours to
fix; report those to Meta, Telegram or Anthropic.

## Never post a key

Never paste an API key, agent key, bot token or your `.env` file into an issue,
a pull request, a discussion or a report, not even a part of one. Logs from
the bridge do not contain them, but check anything you paste.

If a key or token has already been exposed, replace it straight away, before
anything else:

- Claude API key: delete it in the [Claude Console](https://platform.claude.com/)
  and create a new one;
- WhatsApp agent key: generate a new key under Settings > Agents in WhatsApp;
- Telegram bot token: send `/token` to @BotFather in Telegram to generate a
  new one.

Then put the new value in `.env` and restart the bridge.
