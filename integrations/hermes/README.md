# Twring for Hermes

![Twring for Hermes: when it matters, Hermes calls you](assets/banner.png)

**Call your Hermes. Hermes calls you.**

Twring is a phone app (iPhone and Android) for the AI agents you already run. This plugin makes Twring a Hermes messaging platform, like Telegram, except you can also **talk**:

- **Live two-way calls.** Press Call in the Twring app and talk to your own Hermes. Twring turns your speech into text, Hermes streams its answer, and Twring speaks it as it arrives. Talk over Hermes at any time: its voice stops at once and its work carries on. When you go on to ask something new, Twring replaces the old turn, Hermes stops that run (as if you typed `/stop`) and answers what you just said. Hang up instead, and Hermes keeps working.
- **Calls and chat in one conversation.** Typed messages in the Twring app and spoken turns on a call reach the same Hermes conversation. Photos, PDFs, Word, Excel and text files you attach to a chat message reach Hermes too (up to five, 10 MB each), and once you turn it on, photos, PDFs, Word, Excel and text files Hermes makes for you arrive in the same chat. **Start new conversation** in the app starts a new Hermes session, as `/new` does, so background tasks Hermes handed out in the old one end with it. An answer Hermes is still working on is not cut off: if it is still working after a few seconds, the old conversation goes on and Hermes says so.
- **Questions you answer with a tap.** When Hermes asks a question with fixed answers in the chat, you tap one, or type your own. A question that does not fit a card (more than 10 answers, or a long one), an older app and a call get Hermes's numbered list as before.
- **Hermes's everyday commands after "/".** Type "/" in the chat and pick one: it goes into the message box, and you send it. Any other command works when you type it.
- **Approvals by voice or tap.** When Hermes needs your OK for a risky command, the request appears on your phone, on a call or in the chat. Say "yes" or "no", or tap. The answer goes back through Hermes's own approval system: the plugin never approves anything for you, and silence means no. If a request during a call has to go to the chat, Twring shows and says that Hermes is waiting for your OK there.
- **It rings you back.** When a scheduled Hermes job delivers to `twring`, its result lands in your Twring chat and your phone rings with the first sentence. Hang up while Hermes is still working, and the rest of its answer reaches your chat, with a ring if your Twring settings allow. A short goodbye it needed no tools for comes as a message, not a ring, unless you had waited 15 seconds or more without hearing a word. If the work fails, what Hermes had written so far and its own note about it reach your chat. Call again before it is done, and it tells you the answer on that call instead.

Hermes keeps its own model, memory, tools and permissions. Twring adds the call.

## Set up (3 steps)

1. Get the Twring app: leave your email at [twring.com/beta](https://twring.com/beta/) and we email the link for your iPhone or Android phone, usually within minutes. It's free while we launch. Install it and sign in with that email.
2. Link this Hermes to it:

   ```sh
   hermes plugins install twring
   hermes twring link
   ```

   In the app, tap **Add agent**, **On my computer or server**, and scan the code (or type it).

3. Start the gateway so your phone can reach Hermes:

   ```sh
   hermes gateway
   ```

That's it: **Hermes** now appears in the Twring app. Press Call.

`hermes gateway setup` offers the same link step. `hermes twring status` shows whether you're linked, and `hermes twring unlink` forgets the link on this computer (then delete Hermes in the app too).

### Hermes can message you or ring you from anywhere

From any chat (Telegram, Discord, the terminal) or a scheduled job, Hermes can send a message to your Twring chat with it (`twring_message_owner`, with a file if you turned that on) or ring your phone (`twring_ring_owner`) when it is blocked on you, finished something long, or hit a failure. It can also mark a message: `normal` (a silent notification), `soon` (your phone rings once if you haven't seen it after 2 minutes, or the time you chose in the app) or `urgent` (it rings now, but never through Do Not Disturb or quiet hours). If the ring is refused (quiet hours, Do Not Disturb, the hourly limit), the news is still in your Twring chat. If you are on a call with another agent, the ring waits: Twring tries to ring you once when that call ends, and if it cannot you see a missed call. When Hermes asks for your OK at the computer and nobody answers for 2 minutes, your phone rings once: "Hermes is waiting for your OK in Telegram." That ring stops once you answer at the computer or the request times out. A scheduled job that stops on an error tells you too.

### What you asked for, on a list

When you ask Hermes to do something, on a call or in the chat, it writes that down in the same turn (`twring_task`) and starts. You see the list in the Twring app: what Hermes is working on, what needs you, what is done and what was stopped. A task written down on a call shows with that call. Hermes keeps each one up to date, and reads what is still open after a restart or when you ask (`twring_tasks`). If a call ends with something from it still open, Twring can give it back to Hermes once, as a message in your chat, so that it is done and not forgotten. A call where you asked for nothing leaves nothing. When Twring cannot save a task (no internet, a private chat, a server without the list), Hermes keeps it in its own file instead.

### Ring me when a scheduled job finishes

Deliver any Hermes cron job to `twring`. Its result is saved in your Twring chat and your phone rings with its first sentence (at most 140 characters). Set `TWRING_RING_ON_DELIVERY=false` for a notification instead of a ring.

### Files from Hermes (off until you turn it on)

Hermes sends you text only until you say it may send files from this computer:

```sh
hermes twring files on      # Hermes may send files to your Twring chat
hermes twring files off     # text only
hermes twring files status  # show which one is set
```

`hermes twring link` asks too, and Enter means no. The choice belongs to one Hermes profile and one link: a computer linked before this setting existed starts off, and linking again or unlinking turns it off. A change works at once, without restarting the gateway; newer Hermes versions reconnect Twring for about a second when it changes, so do it between calls. For another profile, run `hermes -p <profile> twring files on`. Turning it on is yours to do: the command refuses to run without a terminal, and Hermes is told never to run it. While it is off, no file is opened, looked up or named. The words still arrive, with a line saying a file was not sent and how to turn this on. Files you attach for Hermes are not affected.

When it is on, ask for a chart, a PDF or a text file in the chat and it arrives with the answer. On a call, after you hang up, or from a scheduled job, the file is its own message in your Twring chat. Twring carries photos (JPEG, PNG, WebP), PDFs, Word (`.docx`), Excel (`.xlsx`) and text files (`.txt`, `.md`, `.csv`, `.json`), at most 10 MB each. Hermes says so in the chat when a file could not be sent.

When it is on, Hermes decides which files may leave this computer: the plugin asks Hermes's own path check before it reads one. By default that check allows most files outside system and credential folders. Set `HERMES_MEDIA_DELIVERY_STRICT=1` for Hermes to allow only its own folders, folders you list and files it has just made.

### Use one link, not two

If you already use Twring's `twring-connect` program for Hermes on this computer, stop it before linking the plugin. Otherwise the app shows two "Hermes" agents, and the two programs take the same link from each other.

### Your own Twring server

Self-host Twring? Link to it with `hermes twring link --server https://your-twring-server`.

## Settings

| Variable | What it does |
| --- | --- |
| `TWRING_TOKEN` | This computer's link token. Saved by `hermes twring link`; never printed |
| `TWRING_SERVER` | Twring server, default `https://api.twring.com` |
| `TWRING_ALLOWED_USERS` | `owner` (the linked Twring account), set by `link` |
| `TWRING_HOME_CHANNEL` | Where scheduled-job results go: `owner`, set by `link` |
| `TWRING_RING_ON_DELIVERY` | Ring for scheduled-job results and stopped scheduled jobs (`true` by default) |
| `TWRING_SEND_FILES` | Let Hermes send files from this computer (`false` by default). Set by `hermes twring files on` or `off` |

## Approve Hermes's commands from your phone

`hermes twring link` asks "Approve Hermes's commands from your phone? [Y/n]" (Enter means yes). Yes sets Hermes's `security.approval.transport` to `twring` and `transport_fallback` to `builtin`, so every approval Hermes asks for, from the terminal, Telegram, a scheduled job or a call, shows up on your phone to approve or deny. Change it any time:

```sh
hermes twring approvals on      # approvals go to your phone
hermes twring approvals off     # approvals stay with Hermes's own prompt
hermes twring approvals status  # show which one is set
```

When Hermes asks while it answers a message you typed in Twring, the request is a card in that same conversation, whether phone approvals are on or off: it shows the whole command, with Allow and Deny. That card brings a notification, not a ring. A command over 200 characters does not fit it. With an up-to-date Twring app the card then says why Hermes asks and has "Show all": you read the whole command there, and Allow is under it. With an older app or server it goes to the ringing card above (phone approvals on), or Hermes asks in its own words (off).

Allow runs that one command once. If you do not answer, or Hermes stops waiting (five minutes unless you changed its `approvals.timeout`), the answer is no.

The ringing card shows up to 500 characters; a longer command has "Show all" there too, when Hermes's gateway asks (Telegram, a scheduled job, the Twring chat). Hermes's own prompt asks instead for a longer command from the terminal, during a call, or with an older app or server, for one over 20,000 characters, on an unlinked computer, in a private chat, and when the Twring server refuses or cannot be reached.

## Type a command while Hermes works

In the Twring chat, these work at once, even while Hermes is still on your last message:

- `/stop` stops the work. On newer Hermes versions it also ends the work this chat has going in the background, the same as the Stop button. A request that was waiting for your OK is closed and its command does not run. If the work has just ended, it says so and leaves your next message alone.
- `/approve` allows the one command that is waiting, once. `/deny` says no to it. They work for a request that did not fit a card too, once Hermes has shown you the whole command. A card with "Show all" is the exception: allow it there, under the whole command; `/deny` still works.
- `/status` shows what Hermes is doing, as its own message.

`/approve` takes nothing after it: `/approve session` or `/approve always` is refused, and nothing is allowed. With more than one request waiting it allows none of them, so you never approve the wrong one. A request answered somewhere else, such as in Telegram, shows here as it was answered.

## What this plugin does on your computer (disclosure)

- **Network:** one outbound WebSocket to your Twring server (`wss://api.twring.com/v1/connectors/socket` by default) while `hermes gateway` runs, plus HTTPS calls to the same server to link, to post messages and scheduled-job results to your chat, to ring your phone or stop a ring (`/v1/connectors/ring`), to fetch the files you attach to a chat message, only if you turned it on, to upload the files Hermes sends you (`/v1/connectors/files`), and to save and read the work list (`/v1/connectors/tasks`). Those HTTPS calls also happen outside the gateway when Hermes uses its Twring tools, when an approval at the computer waits 2 minutes, and when a scheduled job stops on an error. With phone approvals on, every approval from any Hermes process (terminal, Telegram, cron, gateway) makes up to three HTTPS calls to `/v1/connectors/approvals`: a POST to ask, a GET long-poll for your answer and a DELETE when it is settled. Nothing else is contacted. Redirects are refused, and the token only travels in an `Authorization` header to the server you linked.
- **What goes to Twring:** the text of your turns comes from Twring, and Hermes's replies, approval questions (the command, after Hermes's own redaction, and its reason; on a call cut to fit the card) and scheduled-job results go to Twring, which shows them in your app and speaks them on calls. While a turn runs, the name of each tool Hermes starts and whether it succeeded go to Twring (never its arguments or output), so Twring knows Hermes acted on that turn. With phone approvals on, every approval from any surface sends the command (after Hermes's own redaction), Hermes's reason and an origin label such as "from Telegram" to the Twring server.
- **The work list:** for each task Hermes writes down, its title (at most 140 characters), state and one-line note go to the Twring server, with the id of the call or message you asked on when the plugin knows it for certain. The plugin keeps no copy of the list on your computer.
- **Files Hermes sends:** off until you turn it on for this Hermes profile (`hermes twring files on`). While off, no file is read, and neither its contents nor its name leaves this computer. When on, a photo, PDF, Word, Excel or text file Hermes attaches to an answer, a scheduled job's result or a message to you is uploaded, with its name, to your Twring server and shown in your chat. Only files Hermes's own path check allows are read, and the path itself is never sent.
- **Tools and hooks:** four tools, `twring_message_owner`, `twring_ring_owner`, `twring_task` and `twring_tasks`, shown to Hermes only while it is linked; Hermes decides when to use them and never sees the token. Hooks on Hermes's approvals and model errors send only "Hermes is waiting for your OK in <where>." (never the command) and "A scheduled Hermes job stopped: <error type>." (never the error text). They never block, change or answer an approval. `on_session_end` only says whether a run failed, so that its error text never rings your phone.
- **Stored credential:** one long-lived link token (`TWRING_TOKEN`), saved through Hermes's own `.env` route by `hermes twring link`. Revoke it by deleting Hermes in the Twring app.
- **Files you send:** a photo, PDF, Word, Excel or text file you attach in the Twring app is fetched from your Twring server and saved in Hermes's own cache folder on this computer, where Hermes deletes it after about 24 hours. The plugin writes no other files.
- **Approvals:** answered only by you, through Hermes's approval system. In a typed conversation the card shows the whole command, or opens to it before you can allow it, or is not used, and a typed `/approve` allows only the one waiting command, once. With phone approvals on, the phone answers approvals from every surface with approve once or deny; a command too long to show whole, an unlinked computer, a private chat, or a refused or unreachable server goes back to Hermes's own prompt at the computer.
- **No shell commands, no background processes** besides the gateway's own connection, **no telemetry**, **no self-update** (updates come only through the Hermes catalog).

## How it works

Twring links agents on your own machine through one outbound WebSocket (`cord-relay/1`), with one channel per call or chat carrying `cord-agent/1` frames. Twring does speech-to-text and text-to-speech on its server, so the plugin only exchanges text: a committed spoken turn arrives as a Hermes message, and Hermes's streaming drafts become Twring text deltas, spoken as they arrive. The protocol is specified in the Twring repository, [docs/AGENT_ADAPTER_SPEC.md](https://github.com/saasagelabs/twring/blob/main/docs/AGENT_ADAPTER_SPEC.md) (sections 20 and 22).

| Twring | Hermes |
| --- | --- |
| `user.turn` (spoken or typed) | `MessageEvent` in one direct chat with the owner |
| files on a typed `user.turn` | the event's media: images to look at, other files as saved paths |
| `file` on a typed turn, else a chat message with the file | `MEDIA:` files in an answer, if you turned files on (`send_image_file`, `send_document`, `send_multiple_images`) |
| `text.delta` (spoken as it arrives) | streaming drafts (`send_draft`) and the final `send` |
| `activity` (the phone shows "working") | the typing heartbeat |
| `tool.start` / `tool.end` | Hermes's `pre_tool_call` / `post_tool_call` hooks |
| `approval.required` / `approval.decision` (calls and typed turns) | native approval card / `resolve_gateway_approval_card`; with phone approvals on, the `twring` approval transport |
| `approval.resolved` | your answer, here or somewhere else; Hermes no longer waiting is always a no |
| a ring and a chat message | cron delivery to `twring` |
| the work list | the `twring_task` and `twring_tasks` tools |
| `busy` in `session.ready` | Hermes still runs an earlier turn, such as one from a call that ended |
| `user.turn` with `delivery: "control"` (`/stop`, `/status`) | the same command, past the running turn; its reply ends that turn |
| `choice.required` / `choice.answer`, `choice.cancel` (typed turns) | Hermes's `clarify` question (`send_clarify`) / `resolve_gateway_clarify` |
| `choice.resolved` | your answer, or Hermes no longer waiting (`retire_clarify_card`) |
| `commands` in `connector.hello` | Hermes's own commands that work in a chat |
| `user.turn` with `delivery: "control"` (`/approve`, `/deny`) | the one waiting request, answered by its id |
| `turn.cancel` (your next turn replaced this one) | `/stop` for the run; a hang-up does not stop it |

## Develop

```sh
pip install pytest pytest-asyncio httpx websockets
python -m pytest -q        # protocol, linking and CLI tests
```

`tests/test_adapter.py` runs the adapter inside real Hermes against a fake Twring server; run it with Hermes's own Python. `tests/test_hermes_tools.py` checks, also with Hermes's Python, that the tools and hooks load in a process that never starts the gateway. Then validate the plugin as the catalog does:

```sh
hermes plugins validate . --install-deps
```

## License

Apache-2.0. Twring and its logo are trademarks of SaaSage Labs; see the [Twring repository](https://github.com/saasagelabs/twring).
