# Twring UX/UI Specification

## 1. Experience objective

Twring should feel more like a premium calling application than an AI dashboard.

The interface should communicate presence, immediacy, calm, trust, and understandable agent activity.

Users should not need to understand STT, TTS, WebRTC, LiveKit, SSE, MCP, AG-UI, or A2A.

## 2. UX principles

### One obvious action
Each primary screen has one dominant next action.

### Call first
Agent detail is organized around **Call**.

### Progressive technical complexity
Advanced protocol/config details appear only when needed.

### Never lie
Waveforms/statuses reflect real state.

### Recovery is part of UX
Network failure should not dump raw technical errors.

### Preserve identity
The user should feel they are talking to the same agent they connected, not a separate Twring assistant.

## 3. Information architecture

```text
Auth
└── Tabs
    ├── Agents (home: one list of agents and their chats)
    │   ├── Chat (when chats are on)
    │   ├── Agent Detail
    │   │   ├── Call
    │   │   ├── Connection
    │   │   ├── Voice
    │   │   └── Advanced
    │   └── Connect Agent
    ├── Recents (call history)
    └── Settings
```

Three tabs: Agents, Recents, Settings. The Agents tab badge is the total unread chat count.
There is no separate Chats tab (ADR-040).

A screen's title is the name on the tab or row that opened it. (Audit 2026-11-12: the Recents tab opened a screen titled Call history; the screen is now titled Recents.)

## 4. First-run onboarding

Keep to three concise screens maximum before setup.

Show progress once. (Audit 2026-11-12: each page carried a STEP 1 OF 3 label above the headline and the progress bars above the button; the label is gone.)

### Screen 1

Headline:

> Call the agent you already use.

Support:

> Twring adds realtime voice without replacing your agent's brain, tools, or memory.

CTA: `Connect my agent`

### Screen 2: authority/privacy

Explain simply:

- Twring turns your speech into text;
- your connected agent receives the text;
- its actions remain controlled by its own system;
- Twring speaks its response.

CTA: `Continue`

### Screen 3: microphone

Explain why mic permission is required before triggering OS prompt.

## 5. Home / agent list

One list, titled Agents, with one row per agent, newest activity first:

```text
[Avatar•] Operator                 14:02  [Call]
          Done, the PR is open.      (2)
```

- Avatar with an online dot (none for AI apps), name, time of the last activity.
- Second line: the chat preview. With chats off it says what a tap does: "Ready to call" or
  "Offline · check your computer is on".
- An unseen missed ring turns that agent's line into "Missed call" in red until the owner taps
  the row, calls it, or opens Recents. Nothing is inserted above the list.
- Unread badge from the chat.
- A long press opens a small menu by the row with one choice, "Pin to top" or "Unpin". Pinned
  agents stay above the others, the latest pinned at the very top, with a small pin by the time.
  Pins are kept on this phone for the account. The Twring guide can't be pinned.
- Right column: a Call button for agents you can call, greyed when the agent is offline,
  empty for AI apps.
- Tap the row: the chat when chats are on, otherwise the agent page.
- The last row is "Connect another agent".

Primary empty-state CTA: `Connect Agent`.

## 6. Connect Agent wizard

### The first agent (ADR-082, ADR-083)

- The app asks which agent the person uses, by name. No tech words.
- Claude Code and Hermes get one short line to type, on its own two rows: "Set up Twring: read" and
  `twring.com/go/XXXX-XXXX`. "Email it to me" and "Copy" sit under it. The server names the agents
  that get it (`go_agents`); every other agent, and every server without the page, gets the long
  message to paste.
- On the join page, a computer shows a QR code that opens `twring.com/join/#app` on the phone, and
  "Email me the link instead" when the server offers it. "Can't scan it?" keeps the store links one
  tap away. A phone goes straight to its own store button.

### An agent with an address

Suggested steps:

1. identity/name;
2. connection method;
3. endpoint/config;
4. credentials;
5. connection test;
6. voice;
7. ready.

Connection method ordering:

- Twring Native;
- API Endpoint;
- AG-UI in advanced/compatible section.

Use examples inline. Do not write a protocol textbook into the form.

## 7. Connection test

Possible truthful progression:

```text
Checking endpoint…
Authenticating…
Testing response…
Testing streaming…
Connected
```

Only show checks actually performed.

Success:

> Your agent is ready to call.

Failure:

> Twring reached the endpoint, but authentication was rejected. Check the API key and try again.

Never echo the saved secret.

## 8. Agent detail

```text
[<]                                   [pencil]

[Avatar 56]  Operator                 [ Call ]
             On your computer · Online

SETTINGS       Voice · Words to recognise · Connection
CALLS          Planned call · Call history (last five calls)
CONVERSATION   Start a new conversation · Clear chat
ADVANCED       Connection details  >   · Delete agent
```

- Header: back on the left, a pencil (edit) on the right when the user may edit the agent.
- Identity row: avatar, name on one line, status caption, and a Call pill on the right. The pill is
  greyed out while the computer is offline and absent for AI apps (they show how to reach them
  instead).
- Short values sit on the right of their row. Nothing unfolds in place: "Connection details" opens
  its own page (connection method, address, model, key, Edit connection).
- "Planned call" shows only while a ring is planned with this agent: its day and time. A tap opens the
  sheet with Change and Cancel (section 16).
- Errors show at the top of the content, never between rows.

Do not turn this into a dense dashboard.

## 9. Outgoing call

After tapping Call:

```text
Operator

Calling…
```

Use subtle connection animation. Allow End/Cancel.

A fake telephone ring sound is optional and should only be added after testing; it must never mask connection problems.

## 10. Active call

Keep the surface calm. Portrait, like a phone call; every band keeps its height:

```text
   < Back                    [words]

          ( agent picture )      ring = state: cyan listening, white speaking,
            Claude Code           grey working, amber reconnecting
          AI voice · 3:14

            Working…             status, detail line (reserved)
        Running the tests

     [one waveform: whoever has the floor, in their colour]

      “What did the tests say?”   one place for words, 4 lines

     Mute      ( End )      Audio
```

The name is there once, and nothing says that all is well: no "Connected", "Mic is on" or where the
agent runs (owner, 29 December 2026). No small spaced capitals. "AI voice" stays: the person must be
told they talk to an AI. The one place for words shows the reply while there is one, otherwise what
the caller last said, in quotes and a quieter colour. The globe of section 11 is not used here.

End is bottom centre and larger than Mute and Audio. Mute and Audio appear once. A line under them
appears only for a problem: "Waiting for audio…" when no sound from the phone arrives, or a sound
output that could not be used. Muted and reconnecting are said by the status. Transcript opens as a sheet rather than dominating by default.

The reply shows only what the caller has heard, in step with the voice (ADR-050): it rolls up
as the agent speaks and shows the last 4 lines. When the caller talks over the reply, or the reply
has played out, it shows the whole reply.

New letters fade in from Twring blue and settle in the colour of the text, at an even pace, here and
in the chat. With reduced motion they are simply there. The icon opposite Back turns the words of
the call off and on: off means no words at all, the agent's or the caller's. They are on by default,
the phone keeps the choice, and the chat is not affected (owner, 29 December 2026).

A word that is on screen never moves to another line and is never written twice, however long the
answer is and also when it ends: the last words come at reading pace, not all at once.

The ring screen shows who calls: the picture, the name once, "Twring call, AI voice", the reason and
how long it still rings. No wave behind the name and no small spaced capitals (owner, 29 December
2026).

## 11. Voice visualization

States must visually differ:

- listening → calm presence;
- user speaking → microphone-driven waveform/amplitude;
- agent working → quiet progress state, not a fake waveform;
- agent speaking → output-audio-driven waveform;
- reconnecting → explicit reconnect state.

Outside a call, a small turning globe of dots stands beside "Working": in the chat's status line and
on an agent's row in Agents. It is there only while the agent is really working, and stands still
with reduced motion.

## 12. Agent activity

Map normalized activity to safe concise language.

Examples:

- Searching…
- Checking calendar…
- Reviewing deployment…
- Waiting for approval…

If no specific event exists:

> Working…

Raw tool names belong in diagnostics, not primary call UI.

### Work list (ADR-064)

An agent on the owner's computer writes down what it was asked to do. The app shows it and never
changes it; the owner can only take a line off. An agent that writes nothing shows nothing. There
is no tab, setting or notification for it, and private chats never show it.

- **Bar** under the chat header, only while there are tasks: "1 needs you · 2 working · 3 done",
  zero groups left out. "Needs you" is in the accent colour; finished work alone is in the quiet
  secondary colour. Stopped tasks count as done. A tap opens the sheet.
- **Sheet** titled "Hermes's work", grouped Needs you, Working, Done. A stopped row says "Stopped".
  A row has the title (2 lines), the agent's note (2 lines) and the time. An open task the agent
  said nothing about for 60 minutes says "No update since 14:05", with the date when it was not
  today, in the phone's own time format. Nothing left: "Nothing here now."
- **A row's actions** replace the list in the same sheet. "Open in chat" is the main button: it goes
  to the message or call card that asked for it, or to the newest messages when that is not there,
  without an error. "Fix this" puts `About "<title>": ` in the message box, in front of any draft,
  with the keyboard open. "Ask to stop" (working tasks) shows the exact message first, then sends it
  as an ordinary chat message; it is "Stop" when the message that asked is being answered now.
  "Remove" is for done, stopped and stale tasks. During a call with the agent, Fix this and Ask to
  stop are left out, because the message box is off.
- **Call card**: "Written down on this call" with that call's tasks, each with its state in words. A
  tap opens the same actions.
- **From Twring** (ADR-084): when Twring gives the agent the jobs a call left open, the chat shows a small
  card like the call card, with the Twring mark: "From Twring" and "Asked Hermes to start your job" ("your
  3 jobs"). Never a bubble: neither the person nor the agent wrote it. A long press offers Copy and Delete.
- The agent's words are plain text everywhere, never markdown or links.

## 13. Approval

If supported:

```text
Operator needs approval

Send the prepared message to John?

[ Don't send ]  [ Send ]
```

V1 should favor explicit tap approval over loosely interpreted voice approval for consequential actions.

### A question with fixed answers (ADR-074)

A card in the chat with the question, its answers and the time left, in the approval card's style.

- One tap on an answer sends it. When several may be picked, a tap marks one and Send sends them.
- "Something else", where the agent allows it, opens a field in the card. The message box works too, and
  the card says so: "Or type your answer below."
- When it is over the card keeps the question and says how it ended: "You answered: Pune", "This question has
  ended. You can still type your answer.", "This question was closed without an answer.", or "Answered." when the agent
  got it elsewhere and does not say what it was. Nothing is left to tap.
- No connection: "Couldn't send. Try again." An answer is never sent later by itself.

### The message menu and stars (ADR-076)

A long press on a message opens its menu, one row with a small icon for each choice: Reply, Copy, Select text, Listen,
Star (or Unstar), Share, Delete, Report. A choice that does not apply is left out. A screen reader has the same choices
as actions on the message.

- **Select text** shows the message alone on a black screen, larger, as readable text without its markdown marks. "Press
  and hold a word, then drag to choose." "Copy all" says "Copied" for a moment. It fades in; with reduced motion it is
  simply there.
- **Listen** reads an agent's reply aloud. Nothing stands under a message until it is chosen: then the small player with
  Stop, or the reason it could not play with "Try again" and "Close". Chosen again while it plays, it plays on.
- **Star** puts a small filled star beside the time, in the accent colour (in the bubble's quiet ink on the person's own
  messages). It shows at once and is undone with "Couldn't star this message" if the server refuses.
- **Starred** on the agent's page, after Photos and files, lists them, the newest star first: who said it, when, and up
  to three lines. A tap opens the chat at that message; the star at the end of the row, or a long press, unstars. Empty:
  "No starred messages yet." and "Press and hold a message in the chat, then tap Star."
- A private chat has no stars and no Starred row.

### Commands after "/"

Typing "/" shows the agent's own commands over the message box, narrowed as the person types. A tap puts the
command in the box with a space after it and sends nothing. No list, a private chat or a call: no menu.

## 14. Interruption UX

When user starts speaking during agent speech:

- audio stops immediately;
- UI switches to user/listening state;
- no unnecessary “Cancelling…” state unless an actual cancellable operation matters to the user.

It should feel normal, not like issuing a system command.

### When the call changes language by itself (ADR-069)

One quiet line over the words: "Hearing you in Tamil. Not right?" It stays while the call is in that language, gives
way to a notice, and is said aloud once. A tap anywhere on it takes it away at once and the call goes on in English.
Its place is always kept, so nothing on the screen moves. It is not drawn while the agent asks for an OK, and in a
language whose spoken answers do not count that card says "Tap Allow or Deny" instead of "Say yes or no, or tap".

The language screen lists the languages in alphabetical order of their own names, other letters after the Latin ones.

## 15. Reconnecting

Short outage:

```text
Reconnecting…
Your call is still active.
```

A drop that is over within 2 seconds is not shown: most are the control connection alone, and the
audio keeps flowing. From 2 seconds on, do not keep normal speaking/listening animation while
transport is unavailable.

Recovered: subtle haptic, continue.

Failed:

```text
Call lost

We couldn't restore the connection.

[ Call again ]
```

## 16. Call-ended screen

```text
Call ended
8m 42s

Operator

[ Call again ]

Ring me when it's done           [switch]
Put call transcripts in chat     [switch]
Activity
```

When the agent wrote work down on the call (section 12), one tappable line sits right under the
call's length, above the rating: "Written down: Book the 8 am train", or "3 things written down". It
opens the chat. It shows only when the list is there within 1 second of this screen appearing, and
then stays as it is, so it never moves the rating under a finger. Later than that it is left out: the
call's card in the chat has it. Not for a call that never connected, nor the demo.

The transcripts switch is the `call_transcripts` ring setting (ADR-050): on, every call's
transcript goes on its card in the agent's chat. The app can also send the call just
ended, while the gateway still holds it (10 minutes). Not shown for private chats.

### Ring me tomorrow (ADR-081)

After a good call the agent can ring back once, at a time the person picks. The offer:

> Want a call tomorrow?
> {name} will ring you with something useful.

- "Ring me tomorrow, 9:00 AM" plans it with one tap. Between midnight and 5 in the morning it asks "Want a call this
  morning?" and offers today. "Another time" opens the sheet. "When it's done" is the
  switch of today, "Ring me when it's done".
- Once planned it reads "Tomorrow, 9:00 AM" and "{name} will ring you. Keep its computer on.", with Change and Cancel.
- The sheet asks "When should {name} ring?": six ready times, "Choose an exact time", and "If its computer is off then,
  you get a message."
- It shows only after a call that connected, lasted at least 30 seconds and ended normally: not after a call cut by the
  daily limit, nor the demo, and only when the server says within 1 second that this agent can. Otherwise, and
  on an older server, the screen shows today's switch.
- When it does not ring, a missed call in the chat says why, such as "Could not ring as planned: its
  computer was off."

Do not auto-generate a separate Twring AI summary in V1 unless product scope explicitly adds it.

## 17. Call history

Recents: one header row (title and Twring lockup), a one-line summary caption, then rows grouped
by day. Each row shows the agent, then "{outcome} · {time} · {duration}" (red when the call
failed). A missed ring shows "Missed · {time}" in red with the agent's reason underneath, and a
round Call button to call back (an AI app gets a chat button instead). Recents keep no transcript and
preview none (a transcript, if asked for, is on the call's card in the chat).

Long-press a row (or use the screen reader action "Delete from Recents") to delete that entry;
"Clear all" on the summary line deletes the whole list. Both ask first, and neither touches chats
(`DELETE /v1/calls/history/:id` answers 204 or 404; `DELETE /v1/calls/history` answers
`{ deleted }`).

## 18. Settings

One header row (title and Twring lockup), then groups: account, calls (whether agents can ring
this phone, Do not disturb, quiet hours, today's calling), language, AI apps, help, privacy and
data, about.

- "Ring me about an unread message after" (calls) opens a choice of 1, 2, 5, 10 or 30 minutes. It is for
  messages an agent marks as needed soon (ADR-073). A server without the setting has no such row.
- Short values (an email, a language, a version) sit on the right of the row; sentences sit under
  the label.
- Account shows the username ("Choose one" until there is one) and the Twring ID, a code to give
  Twring support; a tap copies it. Both are left out on a server without them. The Username screen
  has one field, checked while typing, and one Save button; it says who can see the name and when it
  can change (ADR-066).
- Work in progress ("Deleting your data…") replaces the row's value text; it never adds a row.
- Sign out, Delete my data and Delete account always ask first.

## 19. Error writing

Bad:

> WebSocket 1006

Good:

> The agent connection dropped. Twring will try to reconnect.

Advanced details may show:

> AGENT_STREAM_LOST · ref 8DK2

## 20. Empty states

No agents:

> Your agents will appear here. Connect one and Twring will make it callable.

No history:

> No recent calls. Your calls and missed calls show up here.

Under it, up to three agents to call. With none online: up to three dimmed faces, "Your agents are
offline. Tap one to see what to do.", and a tap opens that agent's page.

Under it, "Call an agent": up to three agents that can be called now, as faces side by side in the
order of the Agents tab. A tap calls. With large text they are rows. A person with no agents gets
`Connect an agent` instead.

## 21. Accessibility

Required:

- screen-reader labels;
- dynamic text;
- contrast;
- non-color cues;
- minimum touch targets;
- reduced motion;
- haptics not required for understanding;
- semantic replacement for waveform.

## 22. Haptics

Use sparingly for:

- connected;
- ended;
- reconnect success;
- approval confirmation;
- important error.

Do not vibrate continuously for speech.

## 23. Sound design

Potential UI sounds:

- connection;
- end;
- failure.

They must not interfere with STT/audio session routing.

## 24. “Buttery smooth” means measurable behavior

- target 60fps for normal UI;
- no JS-heavy visualizer that harms audio;
- no layout jumps on status changes;
- immediate button feedback;
- no blocking network calls on navigation;
- virtualized history;
- stable animations tied to semantic state.

## 25. Website

The home page hero is four things: the headline, one paragraph, one action (Get the app; joining happens in the app with an email code, Google or Apple, ADR-051) with a quiet second link, and the film. What happens after the action (install steps) lives in the FAQ and on the invite page, with one line under the buttons to say an email follows. (Audit 2026-11-12: the hero also carried a three-row install list.)

Pages reached from inside another product's flow (`/connector/`, `/oauth/consent/`) look like the rest of the site. The consent page has a logo-only header: nothing invites leaving in the middle of signing in.

## 26. Product voice

Twring itself speaks very little. The connected agent is the conversational personality.

Twring copy is neutral and operational.
