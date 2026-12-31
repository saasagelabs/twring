<div align="center">

<img src=".github/assets/twring-logo.png" width="88" height="88" alt="Twring logo">

# Twring

### Call the AI agents you already run. Let them call you back.

A live voice call with Hermes, Claude Code, Codex and more, on iPhone and Android.<br>
Your agent keeps its own model, memory and tools. Twring adds the voice.

[![License: AGPL-3.0 and Apache-2.0](https://img.shields.io/badge/license-AGPL--3.0%20%7C%20Apache--2.0-19D6F2?style=flat-square&labelColor=05070A)](LICENSING.md)
[![Platforms](https://img.shields.io/badge/app-iPhone%20%7C%20Android-19D6F2?style=flat-square&labelColor=05070A)](https://twring.com)
[![Self-hostable](https://img.shields.io/badge/self--hostable-one%20command-19D6F2?style=flat-square&labelColor=05070A)](https://twring.com/self-hosting/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-19D6F2?style=flat-square&labelColor=05070A&logo=typescript&logoColor=white)](tsconfig.base.json)
[![DCO](https://img.shields.io/badge/commits-signed%20off%20(DCO)-19D6F2?style=flat-square&labelColor=05070A)](CONTRIBUTING.md)

[**Website**](https://twring.com) &nbsp;·&nbsp;
[**Get the app**](https://twring.com/join/) &nbsp;·&nbsp;
[**Self-hosting guide**](https://twring.com/self-hosting/guide/) &nbsp;·&nbsp;
[**Docs**](docs/README.md) &nbsp;·&nbsp;
[**Discussions**](https://github.com/saasagelabs/twring/discussions)

<br>

<a href="https://twring.com/media/twring-in-30-seconds.mp4">
  <img src=".github/assets/twring-demo.webp" width="840" alt="A Twring call: you ask Claude Code what is left before launch, cut in while it answers and it stops, then it rings your phone when the job is done">
</a>

<sub>Talk to it. Cut in, and it stops. When the job is done, it calls you. <a href="https://twring.com/media/twring-in-30-seconds.mp4">Watch the film with sound</a>.</sub>

</div>

<br>

## Run it yourself, with one command

On a Linux machine or VPS with Docker that the internet can reach, with your own speech account (Deepgram or xAI):

```sh
curl -fsSL https://twring.com/install.sh | sudo sh
```

In the app, choose **More options, Use my own server**, scan the code it printed, and call. Your chats and files stay on your server. Read the [self-hosting guide](https://twring.com/self-hosting/guide/), or skip the server and [use Twring's service](https://twring.com/join/).

## Works with

| | Live calls | Rings and messages | How it connects |
| --- | :---: | :---: | --- |
| **Hermes** | ✅ | ✅ | [Twring plugin](https://twring.com/hermes/) |
| **Claude Code** | ✅ | ✅ | [One command](https://twring.com/claude-code/) on its computer |
| **Codex** | ✅ | ✅ | [One command](https://twring.com/codex/) on its computer |
| **Claude, ChatGPT, Grok Bot, Cursor** | | ✅ | [Custom connector](https://twring.com/connector/): these apps can't take calls |
| **Your own agent** | ✅ | ✅ | [Its web address or a ChatGPT-style API](docs/ADAPTERS.md), ACP, or any command |

**Should connect too, not tested by us yet:** OpenClaw (its ChatGPT-style API), [OpenMausBot](https://github.com/milind-soni/OpenMausBot) and [OpenBot](https://github.com/CopilotKit/OpenBot) (as a custom MCP server, for rings and messages). Tried one? [Tell us how it went](https://github.com/saasagelabs/twring/discussions).

**Speech:** Deepgram, Cartesia and xAI (Grok voices) on Twring's service.

## Why Twring

Your agents are working. Why are you still watching them?

|  |  |
| --- | --- |
| **Talk to the agent you already run** | Press Call and talk to Hermes, Claude Code, Codex or any agent with its own web address. Same agent, same memory, same tools. |
| **It rings you when it matters** | When a job is done or needs your OK, your agent rings your phone, even when it is locked. |
| **A real call, not voice notes** | Streaming speech both ways, natural turn-taking, and you can interrupt at any moment. |
| **You stay in control** | Approvals arrive as a question on the call. Say yes or no, or tap. Twring never runs your agent's tools for it. |

## How it works

```mermaid
flowchart LR
    you(["You<br/>Twring app"]) <-->|live audio| room["Call room<br/>(LiveKit)"]
    room <--> gw["Twring gateway"]
    gw -->|your words| agent(["Your agent<br/>its own model, memory, tools"])
    agent -->|its reply, streamed| gw
    gw <-.->|speech to text| stt["Deepgram / xAI"]
    gw <-.->|text to speech| tts["Cartesia / Deepgram / xAI"]
```

Voice is input and output, not intelligence. Twring turns your speech into text for your agent and its reply into speech for you, handles turn-taking and interruptions, and keeps the call alive across network changes. Everything your agent decides and does stays with your agent.

## Get started

<details open>
<summary><b>Use Twring's service</b> &nbsp;(nothing to run)</summary>

<br>

1. Install the app: Android from [Google Play](https://play.google.com/store/apps/details?id=com.twring.app), iPhone through TestFlight after you join at [twring.com/join](https://twring.com/join/).
2. Sign in, then connect your agent: the app shows the one command to run on the computer where your agent lives.
3. Press **Call**.

</details>

<details>
<summary><b>Bring your own speech account</b> &nbsp;(Deepgram, Cartesia or xAI)</summary>

<br>

Use Twring's service with your own speech provider: in the app, open **Settings, AI apps, Your own voice accounts** and add your key. Twring checks it with the provider before saving, keeps it encrypted on the server, and never puts it in the app.

</details>

<details>
<summary><b>Connect Claude, ChatGPT or another AI app</b></summary>

<br>

AI chat apps can't take calls, but they can ring you and message you in Twring. Add Twring as a custom connector in the app's settings: the steps are at [twring.com/connector](https://twring.com/connector/).

</details>

## Status

| Twring's own service, 23 October to 27 December 2026 | |
| --- | --- |
| Calls | **2,000+** |
| Minutes talked | **5,000+** |

<sub>The maintainer's own calls and self-hosted servers are not counted. Updated with each release, last on 28 December 2026.</sub>

**What people can do today:** call an agent, interrupt it, get rung on a locked phone, approve what Hermes asks for by voice or tap, and chat with files both ways. Earlier changes are in the [changelog](https://twring.com/changelog/).

**Three things to try on your first call**

- "What did you finish since yesterday, and what is stuck?"
- "Run the tests, and ring me when they pass."
- Start talking while it answers. It stops.

## Built on these rules

- **Voice is I/O, not intelligence.** The connected agent does the thinking.
- **Twring never calls your agent's tools.** Your agent calls its own.
- **No provider secret in the app.** Keys stay on the server.
- **Streaming by default.** Partial speech drives the screen; the agent's text is spoken as it arrives.
- **Interruptions come first.** When you speak over your agent, its voice stops at once.

The full set, and every decision behind it, is in [docs/DECISIONS.md](docs/DECISIONS.md).

## What is in this repository

<details>
<summary>Repository map</summary>

<br>

| Folder | What it is |
| --- | --- |
| [`apps/gateway`](apps/gateway) | The server: calls, agents, chats, rings, self-hosted mode |
| [`apps/relay`](apps/relay) | The ring relay that wakes a locked phone for self-hosted servers |
| [`apps/mobile`](apps/mobile) | The phone app (Expo, React Native) |
| [`apps/connector`](apps/connector) | The tool that links an agent's computer to Twring |
| [`apps/site`](apps/site) | twring.com |
| [`deploy/selfhost`](deploy/selfhost) | The self-host kit: installer, `twring` command, compose files |
| [`packages/`](packages) | Shared contracts, config, agent adapters and push |
| [`skills/twring`](skills/twring) | The agent skill: how an agent behaves on a Twring call |
| [`docs/`](docs) | Product, architecture, voice, security and decisions |

</details>

<details>
<summary>Develop</summary>

<br>

```sh
corepack enable
pnpm install
pnpm typecheck && pnpm lint && pnpm test
```

Start with [CLAUDE.md](CLAUDE.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Setup, keys and device testing: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

</details>

## Contributing

If Twring is useful to you, a star helps other people find it.

New here? Start with a [good first issue](https://github.com/saasagelabs/twring/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22). Questions and ideas are welcome in [Discussions](https://github.com/saasagelabs/twring/discussions). Found a bug? [Open an issue](https://github.com/saasagelabs/twring/issues/new/choose). Pull requests are welcome too: read [CONTRIBUTING.md](CONTRIBUTING.md) first. Every commit needs a sign-off (`git commit -s`).

Found a security problem? Please don't open an issue: see [SECURITY.md](SECURITY.md).

## License

The server, relay and self-host kit are AGPL-3.0; the app, the computer tool and everything else are Apache-2.0. Details: [LICENSING.md](LICENSING.md). The Twring name and logo: [TRADEMARKS.md](TRADEMARKS.md).

<div align="center">
<br>
<sub>Made by <a href="https://github.com/saasagelabs">SaaSage Labs</a> &nbsp;·&nbsp; <a href="https://twring.com">twring.com</a> &nbsp;·&nbsp; <a href="mailto:hello@twring.com">hello@twring.com</a></sub>
</div>
