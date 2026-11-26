# Is this allowed?

Short answer: as far as we can tell from the providers' own pages, yes, for
the way this project is built and meant to be used: one person, their own
Claude API key, and the official ways in that WhatsApp and Telegram offer for
connecting a program to a chat. This page shows the words that answer rests
on, so you can judge for yourself.

**This is not legal advice.** We are not lawyers. Terms change, and they can
differ by country. Every quote below was read on the linked page on
26 November 2026. Read the current version before you rely on it.

This project is not affiliated with, endorsed by or sponsored by Anthropic,
Meta, WhatsApp or Telegram.

## Claude (Anthropic)

### The bridge uses an API key

The Claude API is Anthropic's service for programs. You create an API key in
the [Claude Console](https://platform.claude.com/) and pay for what you use.

Anthropic's help centre answers the question
[Can I use the Claude API for individual use?](https://support.claude.com/en/articles/8987200-can-i-use-the-claude-api-for-individual-use)
with: "Yes, individuals and hobbyists are welcome to use the Claude API." The
same answer adds that API use "is subject to our Commercial Terms of Service,
regardless of whether you are an individual or representing a company." The
[Consumer Terms](https://www.anthropic.com/legal/consumer-terms) say the same:
the [Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms)
"govern your use of any Anthropic API key".

The Consumer Terms (effective 8 October 2025), section 3, list things you may
not do. Item 7 is:

> Except when you are accessing our Services via an Anthropic API Key or where
> we otherwise explicitly permit it, to access the Services through automated
> or non-human means, whether through a bot, script, or otherwise.

A program answering your chat messages is automated access. With an API key it
is the permitted kind.

### Why not log in with a Claude subscription instead

Many people already pay for a Claude plan, and it is tempting to reuse that
login. This project deliberately does not. Anthropic's
[Claude Code legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance),
section "Authentication and credential use", says that logging in with a
Claude account (OAuth) "is intended exclusively for purchasers of Claude Free,
Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to
support ordinary use of Claude Code and other native Anthropic applications."
It goes on:

> Developers building products or services that interact with Claude's
> capabilities, including those using the Agent SDK, should use API key
> authentication through Claude Console or a supported cloud provider.
> Anthropic does not permit third-party developers to offer Claude.ai login
> into their own applications, or to route requests through Free, Pro, Max,
> or Ultra plan credentials on behalf of their users.

So the bridge takes an API key and nothing else. It does not ask for, store or
use your Claude login, and it does not automate the claude.ai website.

If you have a Max or Ultra plan, you do not lose out: those plans include a
monthly Claude API credit ($100 for Max, $200 for Ultra) that you can use with
an API key. See
[Monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans).

### Names

The Consumer Terms, under "Use of our brand", say you may not, without
Anthropic's written permission, use its "name, logos, or other trademarks ...
in any other way that implies our affiliation, endorsement, or sponsorship."
That is why this project's name does not contain "Claude". If you give your
WhatsApp agent or Telegram bot a name, pick one that does not suggest
Anthropic made it.

### Check for yourself

- That you live in one of Anthropic's
  [supported countries and regions](https://www.anthropic.com/supported-countries).
- The current [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)
  and the [Usage Policy](https://www.anthropic.com/legal/aup), which apply to
  what you ask Claude to do.

## WhatsApp

### The bridge uses the Agents feature

WhatsApp has a feature for connecting your own AI agent to your own account.
The help page
[How to add, remove, and manage third-party agents](https://faq.whatsapp.com/1022679690578731)
describes it:

> You can easily chat with your third-party agents through WhatsApp by
> connecting them to your WhatsApp account with an API key. Only you can chat
> with your agent and it can’t be added to or access other chats.

You find it under Settings > Agents. WhatsApp generates an API key for each
agent you add, and this bridge uses that key with WhatsApp's documented
interface, described in the
[WhatsApp Agent Platform developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf).

Things the same page and the
[Terms of Service for Use of Third Party Agents](https://www.whatsapp.com/legal/third-party-agents-terms)
(last updated 25 August 2026) tell you:

- **It is not available everywhere.** "This experience is currently only
  available in limited countries and might not be available to you yet, even
  if others in your country have access."
- **It is not end-to-end encrypted.** The help page: because these messages
  are managed by a service from Meta on behalf of the agent, "these
  conversations are not considered end-to-end encrypted." The terms: "The
  communications you exchange with 3P Agents are not end-to-end encrypted."
- **It is free today.** "WhatsApp currently makes the 3P Platform available at
  no charge."
- **There is a limit.** "You may connect up to five (5) 3P Agents at any time".
- **It can change.** WhatsApp "may modify, suspend, or discontinue access to
  the 3P Platform (in whole or in part) at any time, with or without notice."

When you connect an agent, you agree to those terms. Read them in full: they
also list what you may not use an agent for.

This project's WhatsApp channel was written from the developer manual and
tested only against a local stand-in. It has not yet been run against the
real WhatsApp service, because the feature had not reached the author's
account.

### Why not an unofficial WhatsApp client

Many WhatsApp bots connect through unofficial client libraries such as
Baileys or whatsapp-web.js, which sign in to your account the way a WhatsApp
app would. WhatsApp's page
[About unofficial WhatsApp apps](https://faq.whatsapp.com/1217634902127718)
says: "Using these apps or linking your WhatsApp account to unofficial versions
of WhatsApp violates our Terms of Service." It warns that your account "might
also be temporarily or permanently banned". The same page adds that connecting
an agent through WhatsApp's supported Agents feature "is different from using
an unofficial WhatsApp app or website." This project uses only the Agents
feature.

### Why not the WhatsApp Business Platform

The WhatsApp Business Platform (the "Cloud API") is how companies message
their customers. It is not meant for this:

- The [WhatsApp Terms for WhatsApp Business Platform](https://www.whatsapp.com/legal/WhatsApp-Terms-for-WhatsApp-Business-Platform),
  section 3, require that you "will use our Platform Services solely for
  business, commercial, and authorized purposes, and not for personal use".
- The [Meta Terms for WhatsApp Business Platform](https://www.facebook.com/legal/Meta-Terms-for-WhatsApp-Business-Platform)
  (last modified 23 September 2026), section 4.7 "AI Providers", say that
  providers and developers of AI technologies "are strictly prohibited from
  accessing or using the WhatsApp Business Platform, whether directly or
  indirectly, for the purposes of providing, delivering, offering, selling, or
  otherwise making available such technologies when such technologies are the
  primary (rather than incidental or ancillary) functionality being made
  available for use, as determined by Meta in its sole discretion". The
  section then makes an exception for businesses in certain countries; it
  does not cover personal use.

A personal chat with Claude is personal use, and the AI is its whole purpose.

### Check for yourself

- Whether Settings > Agents exists in your WhatsApp. If it does not, the
  feature has not reached you; there is no supported way around that.
- The current
  [third-party agent terms](https://www.whatsapp.com/legal/third-party-agents-terms)
  and the [WhatsApp Terms of Service](https://www.whatsapp.com/legal/terms-of-service)
  they build on.

## Telegram

### The bridge uses the Bot API

Telegram offers bots officially. You create one by talking to @BotFather in
Telegram, which gives you a token, and your program uses the
[Bot API](https://core.telegram.org/bots/api) with that token. Telegram's
[bot overview](https://core.telegram.org/bots) says the bot platform "is free
for both users and developers."

### Anyone can message a bot

The same overview: "People can search for your bot’s username or start a chat
via its unique t.me/bot_username link." A bot is not private by itself. That is
why the bridge answers only the Telegram user ids listed in
`TELEGRAM_ALLOWED_USER_IDS`. Anyone else gets their own user id back and
nothing else; their message never reaches Claude, so it costs you nothing.

### Encryption

Telegram's [FAQ](https://telegram.org/faq#q-how-are-secret-chats-different)
describes a special kind of chat, the secret chat: "All messages in secret
chats use end-to-end encryption." A chat with a bot is not a secret chat. Your
messages reach the bot's program as ordinary readable text through the Bot
API. For data "not covered by end-to-end encryption", the FAQ says "Cloud chat
data is stored in multiple data centers around the globe". It also says: "If
you use AI through a third-party bot or mini app, you are using a third-party
service, not Telegram."

### What the bot developer terms ask of you

When you create a bot you are its developer, and the
[Telegram Bot Platform Developer Terms of Service](https://telegram.org/tos/bot-developers)
apply to you. A few points matter for this project:

- **Privacy policy.** Section 4: "all TPA must be bound by a privacy policy
  that is easily accessible to their users". (TPA means bots and mini apps.)
  Telegram's
  [Standard Privacy Policy for Bots and Mini Apps](https://telegram.org/privacy-tpa)
  applies by default to bots without their own, but section 2.6 of that policy
  says it is "solely their responsibility to ensure that the Policy fits the
  Developer’s use case". Your bot serves only you, but read it and decide.
- **Data at rest.** Section 4.4 says that at a minimum you must "Make sure
  user data is always encrypted at rest and stored separately from its
  encryption key". The bridge keeps chat history as plain JSON files in
  `DATA_DIR`. Keep that folder on an encrypted disk (for example, full-disk
  encryption on your computer or server), or use `/reset` and a small
  `HISTORY_MAX_TURNS` to keep less.
- **The token is a secret.** Section 4.5 says the credentials Telegram gives
  you must not be made "available to the public". Keep the token in `.env`
  only.
- **Names.** Section 5.2 says your bot, "including its name, username and
  branding", must not impersonate Telegram "or any entity which did not
  authorize you to represent them". Do not name your bot after Claude or
  Anthropic.

### Check for yourself

- The current [developer terms](https://telegram.org/tos/bot-developers), the
  [Telegram Terms of Service](https://telegram.org/tos) and whether Telegram
  is available where you live.

## What every user must check

- **Your country.** Anthropic, WhatsApp's Agents feature and Telegram are each
  available in some countries and not others, and local law may add rules of
  its own.
- **The current terms.** The quotes above were correct on 26 November 2026.
  Read each linked page again before you rely on it.
- **Who uses it.** The bridge is built for one person: you, with your own key.
  Letting other people use your bridge or your API key is a different
  situation from the one this page describes; the Consumer Terms, for example,
  say you may not share your "Anthropic API key" with anyone else.
