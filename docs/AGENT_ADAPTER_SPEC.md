# Twring Agent Adapter Specification

## 1. Purpose

The adapter is Twring's primary interoperability boundary.

The product promise “Bring any agent brain. Get the voice.” requires connecting an existing agent without forcing a new agent framework or moving tool ownership into Twring.

## 2. Core contract

Conceptual TypeScript:

```ts
export interface TwringAgentAdapter {
  readonly capabilities: AdapterCapabilities;

  connect(
    context: AgentConnectionContext,
    signal: AbortSignal
  ): Promise<void>;

  sendTurn(
    turn: UserTurn,
    signal: AbortSignal
  ): AsyncIterable<AgentEvent>;

  cancelTurn?(
    turnId: string,
    reason: TurnCancelReason
  ): Promise<void>;

  resume?(
    request: ResumeRequest,
    signal: AbortSignal
  ): AsyncIterable<AgentEvent>;

  close(): Promise<void>;
}
```

## 3. Minimum usable integration

An agent integration is usable if it can:

- connect/authenticate;
- receive one text user message;
- stream or return agent text;
- indicate completion;
- return errors.

Everything else is capability-based.

## 4. Capabilities

```ts
type AdapterCapabilities = {
  streamingText: boolean;
  cancellation: boolean;
  resumableStream: boolean;
  activityEvents: boolean;
  toolEvents: boolean;
  approvals: boolean;
  conversationResume: boolean;
  serverInitiatedCalls: boolean;
};
```

UI degrades according to real capability. Never pretend support exists.

## 5. Stable identifiers

Call/session:

```text
call_id
session_id
```

Interaction:

```text
turn_id
```

Event:

```text
event_id
seq (optional but recommended)
```

## 6. User turn

```ts
type UserTurn = {
  callId: string;
  sessionId: string;
  turnId: string;
  role: "user";
  text: string;
  attachments?: TurnAttachment[];
  startedAt: string;
  committedAt: string;
  metadata?: Record<string, JsonValue>;
};
```

Do not send partial STT as a normal committed `UserTurn`.

Typed turns may carry up to five attachments. Agents that ignore them still see `[Attached: …]` lines in the text.

A turn superseded before the caller heard any reply to it is merged into the next turn's `text` (bounded to the most recent 2000 characters), so agents without memory of cancelled turns still get the whole request. The merge is skipped (the new turn goes alone, `turn_merge_skipped` {reason} is logged) when the superseded turn may have acted: the agent finished it (`done`/`error`), it reported any `activity`, `tool.start` or `tool.end`, or the adapter does not declare `toolEvents` (Twring cannot know). A non-idempotent action is never replayed.

## 7. Normalized agent event union

```ts
type AgentEvent =
  | AgentRunStarted
  | AgentTextStart
  | AgentTextDelta
  | AgentTextEnd
  | AgentActivity
  | AgentToolStart
  | AgentToolEnd
  | AgentApprovalRequired
  | AgentApprovalResolved
  | AgentChoiceRequired
  | AgentChoiceResolved
  | AgentError
  | AgentDone;
```

### Example `text.delta`

```json
{
  "type": "text.delta",
  "event_id": "evt_3",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "message_id": "msg_1",
  "delta": "I found the deployment.",
  "seq": 3
}
```

### Example activity

```json
{
  "type": "activity",
  "event_id": "evt_5",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "label": "Checking deployments",
  "kind": "working",
  "seq": 5
}
```

### Example tool start

```json
{
  "type": "tool.start",
  "event_id": "evt_6",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "tool_call_id": "tool_1",
  "tool_name": "deployments.get",
  "display_label": "Checking deployment",
  "seq": 6
}
```

### Example tool end

```json
{
  "type": "tool.end",
  "event_id": "evt_7",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "tool_call_id": "tool_1",
  "status": "success",
  "seq": 7
}
```

Twring does not require full tool results unless explicitly safe/useful for presentation.

### Example approval

For relay adapters, `approval.required` is answered by a gateway-to-agent `approval.decision`
message with `turn_id`, `approval_id`, and `decision` (`approve` or `deny`). Relay adapters claim
the `approvals` capability; only ACP local agents emit approval requests in v0.01.

`expires_in_s` (optional, a whole number from 10 to 600) says how long the agent itself waits for the
answer. In a chat the card then lasts that long instead of the usual 10 minutes, so it never offers
an Allow that would do nothing. Absent or out of range, the card lasts 10 minutes. Calls ignore it
and keep their own limit, and a server that does not know the field drops it.

```json
{
  "type": "approval.required",
  "event_id": "evt_8",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "approval_id": "approval_1",
  "title": "Send email?",
  "description": "Send the prepared message to John.",
  "options": [
    { "id": "approve", "label": "Send" },
    { "id": "deny", "label": "Don't send" }
  ],
  "expires_in_s": 300,
  "seq": 8
}
```

### A request too long for its card

The card shows a `title` (80 characters) and a `description` (200 in a turn, 500 on
`POST /v1/connectors/approvals`). A request that does not fit sends the whole text beside them, as
`detail`. The phone then shows a short card with "Show all"; Allow is only under the full text, and
Deny works from the card at any time. The rule: nobody can allow a command they could not read in
full.

**Who may use it.** All three sides say `approval_detail`, or it is not used:

- the server in `connector.ready.features`. Never send `detail` to a server that did not say it: an
  older one drops the field in a turn, and would show a short card with a working Allow;
- the computer in `connector.hello.features`;
- the owner's app in its `x-twring-features` header. The agent learns this per typed turn from
  `user.turn.app_features` (an array of strings that holds `approval_detail`, sent only to a computer
  that said it; absent means no), and on `POST /v1/connectors/approvals` from the refusal 409
  `approval_needs_app_update`.

When any side is missing, ask as before: a short card if the request fits one, else the agent's own
prompt.

**What to send.** `detail` is the whole text the owner must read, exactly as it will run (after the
agent's own redaction of secrets), not only the part that did not fit. With it, `title` is a plain
name ("Run a command") and `description` one plain line that says why. The `detail` is never in a
notification, a ring, a message list, a socket frame or a log; the `title` is, so no command in it.

```json
{
  "type": "approval.required",
  "event_id": "evt_8",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "approval_id": "approval_1",
  "action": "run_command",
  "title": "Run a command",
  "description": "It changes files outside the project.",
  "detail": "rsync -a --delete /srv/site/ ...",
  "expires_in_s": 300,
  "seq": 8
}
```

**Limits.** At most 20,000 UTF-16 units (an emoji counts as two; in Python
`len(text.encode("utf-16-le")) // 2`) and 48,000 bytes of UTF-8, and at least one character that is
not white space. In a turn the whole frame must also fit 65,536 bytes as sent, so do not escape
non-ASCII text (`ensure_ascii=False`). Too long is refused, never cut: a turn fails with
`protocol_violation`, and the route answers 400 `bad_request`. Check before sending, and use the
agent's own prompt for a longer text.

**Denied at once, with no card:** `detail` on a call (a caller cannot read it), on a control turn,
or in a turn whose `user.turn` did not have `approval_detail` in `app_features`.

Everything else is as for a short card: one per turn, `expires_in_s`, `approval.decision`,
`approval.resolved`, the notification and the later ring.

**What the phone does.** All with the owner's sign-in:

- The card (`kind: "approval"`) has `detail_chars`, the length of the full text in UTF-16 units, only
  while it is `pending` and only when there is more than the card shows. No `detail_chars` means the
  card shows everything.
- `GET /v1/agents/:agentId/approvals/:messageId/detail` answers `200 {detail}`
  (`cache-control: private, no-store`) while the card waits. 409 `approval_already_decided` with
  `message` (the card as it is now) once it settled or its time is over; 404 `not_found` for another
  person's card, a card without a full text, or a text this server no longer has; 429
  `rate_limited` (the chat read limit). A `detail` whose length is not `detail_chars` is a failed
  load.
- `POST /v1/agents/:agentId/approvals/:messageId` with `{decision: "approve", read: true}`, sent only
  by a phone that loaded and showed the full text. Send `read` only for a card with `detail_chars`:
  an older server refuses the field. Without `read`, or before any phone of the owner's loaded the
  text, Allow answers 409 `approval_unread`, with no `message`; the card still waits and nothing went
  to the computer. `{decision: "deny"}` always works.
- The app says `approval_detail` in `x-twring-features` (comma separated, with `sealed_chat`) on
  `GET /v1/threads`, `GET` and `POST /v1/agents/:agentId/messages`, the detail route, the decision, and the phone
  socket's connect request. Reading or writing in a chat sets what the server believes of the
  person's app: the app used last counts, and one that says nothing has none. The list only ever adds
  the feature, because an old phone that is merely signed in reads it with every message.
- An app that does not say it gets the same card with a note after the `description`: the request is
  too long for this version, update Twring to read and allow it, deny works here. Its Allow answers
  409 `approval_unread`.
- The text is agent text: draw it as plain fixed-width text, never as markdown or links, and make
  control, bidi-override and invisible characters visible, so that what is read is what runs.

The server keeps `detail` in memory only, while the card waits. It is gone when the card settles
(allowed, denied, expired, withdrawn, settled on the computer), when the message, chat, agent or
account is deleted, and on a restart, which expires every waiting card.

### Example settled approval

An agent that settles its own request (its time ran out, the action was cancelled, or the owner
answered on the computer) says so with `approval.resolved`. Send it as soon as that happens: until
then a chat shows the card as waiting, and denies any other request in the same turn.

```json
{
  "type": "approval.resolved",
  "event_id": "evt_9",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "approval_id": "approval_1",
  "decision": "deny",
  "by": "timeout",
  "seq": 9
}
```

What the chat card shows:

- `by: "owner"`: Allowed or Denied, as `decision` says;
- `by: "timeout"` or `by: "cancelled"`: Expired, whatever `decision` says;
- `decision: "deny"`, whatever `by` says, after the owner's Allow was saved in the same turn: nothing
  ran, so the card is corrected to Expired. Only the first
  `approval.resolved` for a request counts.

A card already denied or expired never changes. An event naming a request the turn does not hold, or
arriving after `done`, is ignored. Twring sends nothing back.

### When an approval card rings

A card in a chat sends a notification at once, unless that chat is on screen. If nobody has answered
after 2 minutes, the phone rings once (answering opens the chat, not a call). A card that lasts less
than 4 minutes rings at half its lifetime, but never before 1 minute. No card rings with under 20
seconds left, so one that lasts about 80 seconds or less only notifies. While the chat is on screen
or the owner is on a call, the ring waits until that is over. The other ring rules apply (Do Not
Disturb, quiet hours, minutes, hourly limit, one ring at a time): a ring refused by one of them is
not tried again. There is never a second notification. The ring stops as soon as the card settles. The notification and
the ring carry the title only, so put the command in `description`, not in `title`.

### A question with fixed answers (ADR-074)

In a typed turn an agent can ask a question whose answers the owner taps:

```json
{
  "type": "choice.required",
  "event_id": "evt_21",
  "turn_id": "turn_123",
  "choice_id": "q_7",
  "question": "Which branch should I deploy?",
  "options": [
    { "id": "main", "label": "main" },
    { "id": "beta", "label": "beta" }
  ],
  "multiple": false,
  "other": true,
  "expires_in_s": 600
}
```

**Who may use it.** All three sides say `choices`, or it is not used: the server in
`connector.ready.features`, the computer in `connector.hello.features`, and the owner's app, which the
agent hears as `choices` in `user.turn.app_features`. Otherwise ask in the text of the reply.

**Limits** (in UTF-16 units): `question` 1 to 500; 2 to 10 `options`; `id` `^[a-z0-9_]{1,32}$`; `label` 1
to 80 on one line. Ids and labels must differ. `multiple` lets the owner pick several, `other` lets them
answer in their own words (up to 500 characters on the card, 4,000 in the message box). `expires_in_s` is 10 to 1800 seconds, 600 when absent or out
of range. Never cut a label to make it fit: ask in text instead.

**What comes back**, on the same turn, exactly one of:

- `{ "type": "choice.answer", "turn_id", "choice_id", "option_ids": ["main"] }`, or with
  `"option_ids": []` and `"other": "the owner's own words"`.
- `{ "type": "choice.cancel", "turn_id", "choice_id" }`: no answer will come. Its time ran out, the owner
  wrote about something else or removed the card, a new question took its place, the question was refused
  (malformed, on a call, in a private chat, or not declared as above), or more than 50 were asked in one turn.
- nothing, when the turn itself ends or the link drops.

Go on with the turn after either one. When the agent stops waiting by itself, or the question was answered
somewhere else, send `{ "type": "choice.resolved", "choice_id", "outcome" }` with `answered`, `cancelled`
or `expired`, so that the card closes. When an answer arrives after the agent gave up, send `expired`: the
card then says so instead of showing the answer as given.

- One question waits at a time in a turn. While it waits the turn may be silent; the whole turn still ends
  after 30 minutes, so a question ends at the latest 1 minute before that.
- What the owner types in the chat while a question waits is its answer when it is an option's label or
  number, or any words where `other` is true. Files, a quoted reply and a slash command are not: the
  question is then cancelled and the message follows as usual. A control command (`/stop`) leaves it.
- It notifies like a message (the first line of the question) and rings once if nobody answers, with the
  same rules as an approval below.

### Example done

```json
{
  "type": "done",
  "event_id": "evt_10",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "status": "completed",
  "seq": 10
}
```

## 8. Ordering/deduplication

Within a turn:

- `seq` increases when supplied;
- duplicate `(turn_id,event_id)` is ignored;
- small bounded out-of-order buffering is allowed;
- unrecoverable protocol corruption fails the turn instead of inventing order;
- text delta order is authoritative.

## 9. Exactly-once intent

Twring cannot guarantee globally exactly-once side effects inside arbitrary agents.

Twring does guarantee:

- one generated `turn_id`;
- no intentional duplicate committed send;
- retries reuse idempotency identity where supported;
- reconnect does not imply a new turn.

## 10. Conversation identity

External agent thread/conversation ID is stored as opaque metadata.

Twring does not parse provider-specific semantics from it.

## 11. Cancellation

`cancelTurn` means stop producing/continuing the current agent turn if safely supported.

It does **not** mean undo external side effects.

## 12. Resume

```ts
type ResumeRequest = {
  sessionId: string;
  turnId: string;
  lastEventId?: string;
  lastSeq?: number;
};
```

If resume is supported, return events after cursor.

If not, fail the interrupted agent stream honestly rather than replaying the turn.

## 13. Authentication

Potential adapter credentials:

- bearer token;
- API key header;
- signed request;
- future OAuth.

Credentials are server-side encrypted.

Reject dangerous configurable headers such as `Host`, `Content-Length`, proxy headers, etc.

## 14. Endpoint security

Server-side outbound adapter connections require:

- HTTPS/WSS in production;
- SSRF protection;
- redirect validation;
- bounded event/response size;
- connection timeout;
- idle timeout;
- total turn timeout.

## 15. Protocol versioning

Native protocol negotiates explicit major version.

```json
{
  "type": "session.hello",
  "cord_protocol": "1.0",
  "supported_features": ["streaming_text", "cancel"]
}
```

Breaking changes require new major version. Additive fields should remain compatible.

## 16. Connection test

Every adapter provides a test result:

```ts
type ConnectionTestResult = {
  reachable: boolean;
  authenticated: boolean;
  protocolValid: boolean;
  streamingObserved?: boolean;
  latencyMs?: number;
  capabilities?: AdapterCapabilities;
  safeMessage: string;
};
```

Never return raw secret in error text.

## 17. Non-streaming agents

REST adapter may support final-only response.

UI warns:

> This agent does not stream. Calls may respond more slowly.

Do not fake streaming.

## 18. Conformance tests

Every adapter passes:

- valid streamed answer;
- single final answer;
- empty answer;
- auth failure;
- timeout;
- malformed event;
- oversized event;
- duplicate event;
- out-of-order event;
- cancellation;
- late event after done;
- disconnect;
- resume when declared.

## 19. Developer experience goal

A developer with an existing streaming chat agent should wrap its existing input/output boundary rather than rebuilding internal tools.

## 20. `cord-agent/1` wire protocol (as built)

Schemas: `packages/contracts/src/native-protocol.ts`. Adapter: `NativeWsAdapter` in `packages/agent-adapter`.

Transport: one WebSocket per call, JSON text frames only, at most `MAX_NATIVE_MESSAGE_BYTES` (64 KiB) per frame. Credentials go in `Authorization: Bearer <token>` on the upgrade request, never in the URL. Twring does not follow redirects. `wss://` is required outside development, and the endpoint passes the SSRF guard (`assertSafeAgentEndpoint`) first.

Twring → agent:

| `type` | Fields | When |
| --- | --- | --- |
| `session.hello` | `protocol` (`cord-agent/1`), `session_id`, `call_id`, `capabilities_requested[]` | First frame after the upgrade |
| `user.turn` | `session_id`, `turn_id`, `text`, `started_at`, `committed_at`, optional `surface` (`call` or `text`; absent means `call`), optional `attachments`, optional `delivery` (`control`: see "Control turns"), optional `app_features` (what the owner's app can show, e.g. `approval_detail`: see "A request too long for its card" in section 7) | Once per committed turn. It is never resent, even after a reconnect |
| `choice.answer`, `choice.cancel` | `turn_id`, `choice_id`, and for an answer `option_ids`, `other?` | After a `choice.required`, once: see "A question with fixed answers" in section 7 |
| `turn.cancel` | `turn_id`, `reason` (`superseded`, `barge_in`, `call_ended`, `timeout`) | Twring stopped listening to a turn, and only when the agent declared `cancel` |
| `ping` | `id` | Every 20 s when idle |

Agent → Twring:

| `type` | Fields | When |
| --- | --- | --- |
| `session.ready` | `protocol`, `capabilities { streaming_text, cancel, activity, tools, resume }`, `busy?` | Reply to `session.hello`, within 5 s. `busy: true`: the agent still works on a turn of an earlier session (ADR-084). Left out means not known, which Twring takes as free |
| `session.error` | `code`, `message?` | Refuses or ends the session. `message` is never shown or logged |
| `pong` | `id` | Reply to `ping`, within 10 s |
| any §7 `AgentEvent` | as §7 | Events for the current `turn_id`, ending with `done` or `error` |

Rules:

- On typed turns, `attachments` is an optional array of `{ id, name, mime_type, size_bytes, url, expires_at }`. Each URL is a signed download link that needs no other credentials, expires after 15 minutes, and should be downloaded promptly.
- Word (`.docx`) and Excel (`.xlsx`) attachments (ADR-072) reach a linked computer only when its `connector.hello.features` holds `office_files`. Otherwise the message fails with `computer_files_update` and no turn is sent. An agent may send them back once `connector.ready.features` holds it.

- Versioning: `cord-agent/1` and `cord-agent/1.x` are accepted. Any other version fails the handshake with `protocol_unsupported`.
- Capabilities that are omitted count as `false`. `resume` is recorded but not yet used, so the adapter reports `resumableStream: false`.
- Events for other turns, and events after `done`, are dropped. Duplicates are dropped. A `seq` that goes backwards, a malformed or oversized frame, or a binary frame fails the turn with `protocol_violation`.
- Reconnect happens only between turns, on the next turn: up to 3 attempts, after waits of 250 ms, 1 s and 3 s. A drop mid-turn fails that turn with retryable `connection_lost`, and Twring does not replay it.
- Close: Twring closes with code 1000.

Codes of the `error` event are the agent's own (up to 64 characters). Twring knows some of them and then tells the owner why the turn failed (`agentFailureReason`, ADR-032 amendment 2026-12-29); every other code gets the general line:

| `error.code` | Send it when | Known from |
| --- | --- | --- |
| `agent_usage_limit` | a plan or rate limit is reached that passes with time; not when credit has run out | any agent |
| `agent_provider_error` | the agent's AI service failed | any agent |
| `agent_signed_out` | the agent is signed out on the computer and signing in there fixes it; not for an API key | `cord-connector`, for the computer's owner |
| `agent_unavailable` | the agent did not start on the computer | `cord-connector`, for the computer's owner |

Adapter error codes (`AdapterError.code`; the `message` is always Twring's own safe text):

| Code | Retryable | Meaning |
| --- | --- | --- |
| `auth_failed` | no | HTTP 401/403 on the upgrade, or `session.error` with this code |
| `timeout` | yes | Connect (10 s) or handshake (5 s) budget exceeded |
| `protocol_unsupported` | no | Agent answered with another major version |
| `protocol_violation` | no | Malformed, oversized, out-of-order, or unexpected frame |
| `connection_failed` | yes | Could not connect, or a non-auth HTTP status on the upgrade |
| `connection_lost` | yes | Socket closed or the heartbeat failed after the handshake |
| `endpoint_rejected` | no | The SSRF guard refused the URL |
| `not_connected` | no | Used after `close()` or before `connect()` |
| `agent_error` | no | `session.error` with a code Twring doesn't define. The agent's code is kept as `agentCode` |

## 21. `cord-rest/1` wire protocol (as built)

Schemas: `packages/contracts/src/rest-protocol.ts`. Adapter: `RestSseAdapter` in `packages/agent-adapter` (SSE parsing: `SseParser`, WHATWG event-stream rules).

Request: one `POST {url}` per committed turn. There is no session handshake; `connect()` only checks configuration and makes no request.

The JSON request may include `surface: "call" | "text"`; absent means `call`.
Typed requests may also include `attachments` with the same shape and 15-minute signed links as `user.turn` in §20. Download them promptly; no other credentials are needed.

```http
POST /cord/turns
Authorization: Bearer <token>
Content-Type: application/json
Accept: text/event-stream, application/json
Idempotency-Key: <turn_id>
```

```json
{
  "protocol": "cord-rest/1",
  "session_id": "call_...",
  "call_id": "call_...",
  "turn_id": "turn_k3f5x2m7q4w6e5r4t6y2_1",
  "text": "Check production deployment.",
  "started_at": "2026-09-27T10:00:00.000Z",
  "committed_at": "2026-09-27T10:00:01.200Z"
}
```

Streaming response (`200`, `Content-Type: text/event-stream`): each event's `event:` is the §7 `type` and `data:` is the event body as JSON. `turn_id`, `event_id`, and `seq` may be left out: Twring fills `turn_id` from the request, and `event_id` from that block's `id:` field, or else `cord-auto-<n>` (a per-response sequence under a prefix chosen not to collide with an agent's own ids). If `data` has a `type`, it must match `event:`; a block without `event:` is read by the `type` in its data. Comment lines (`: hb`) keep the stream alive. The stream must end with `done` (or `error`); a stream that ends without one fails the turn with `connection_lost`, or with `protocol_violation` when it was cut inside an event (an unterminated line or event is discarded, never parsed).

```text
event: text.delta
id: evt_3
data: {"message_id":"msg_1","delta":"I checked "}

event: done
data: {"status":"completed"}
```

Final JSON fallback (`200`, `Content-Type: application/json`): `{"text": "...", "status": "completed" | "failed"}` (`status` optional). Twring turns it into `text.start`, `text.delta` (split at 4096 characters), `text.end`, and `done`, and, once such a body has validated, reports `streamingText: false` for the rest of the call. The phone shows a one-time notice (`agent_not_streaming`, §17) on the first answered turn of any `cord-native` or `cord-rest` agent that doesn't stream (declared at connect or found through this fallback); built-in test lines such as the repeat agent never get it. Streaming is never faked.

Capabilities: `streamingText` is true until a JSON reply is seen; `cancellation` is true (closing the request is the cancel; there is no separate cancel call); `toolEvents` and `activityEvents` are true because they can't be known in advance (the UI shows nothing extra if none arrive); `resumableStream` is false.

Idempotency and retry:

- `Idempotency-Key` is always the `turn_id`. A `turn_id` is never used again, also not on a later call: one that repeated would make an agent, or Twring's own `/v1/connectors/messages`, take a new turn for an old one. An agent should refuse (for example with `409`) or replay a key it has already accepted, and never run it twice.
- Twring retries at most once, after 250 ms, with the same key, and only when the connection failed before any request bytes could have been sent (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`). Once connected, a failure is never retried.

Limits and timeouts:

| Limit | Value |
| --- | --- |
| One SSE event's `data` | 64 KiB (`MAX_SSE_EVENT_BYTES`), UTF-8 bytes |
| One line still arriving (unterminated) | 64 KiB + 64 bytes of headroom for the field prefix, UTF-8 bytes |
| Whole response body, SSE or JSON | 1 MiB (`MAX_REST_RESPONSE_BYTES`) |
| Connect (TCP + TLS) | 10 s |
| Idle between response bytes | 30 s (heartbeat comments reset it) |
| Request to first event | the gateway's first-event budget |

Redirects are not followed. The request connects to the address the SSRF guard validated (no re-resolution), `https://` is required outside development, and events pass the §8 stream guard like any adapter's.

Errors (`AdapterError.code`; never the response body, URL, or token):

| Condition | Code | Retryable |
| --- | --- | --- |
| HTTP 401 | `auth_failed` (the gateway ends the call as `agent_unavailable`, on any turn) | no |
| HTTP 403 | `auth_failed` (on the call's first turn the gateway ends the call as `agent_unavailable`; later it fails only that turn with the `agent_failed` notice) | no |
| Any other non-2xx, including 3xx | `agent_error`, with the status code only | no |
| Could not connect (after the one retry) | `connection_failed` (on the first turn the gateway ends the call as `agent_unavailable`; later it fails only that turn with the `agent_unreachable` notice) | yes |
| Connect over 10 s, or 30 s idle | `timeout` | yes |
| Dropped, or ended without `done` | `connection_lost` | yes |
| Bad content type, invalid JSON, unknown or mismatched event type, oversized event or body, `seq` going backwards | `protocol_violation` | no |

"First turn" means no earlier turn of the call has received an event from the agent yet. The gateway also caps the text of any user turn it sends at 8000 characters (`MAX_USER_TURN_CHARS`), keeping the most recent speech.

## 22. `cord-relay/1`: agents on the user's computer (as built, ADR-023)

For typed turns, the connector checks that signed file links come from its linked server, downloads them into a private per-turn folder, and removes the folder after the turn. Claude Code receives images and PDFs inline and other files as paths. Codex receives images through `--image` and other files as paths. ACP uses image or resource blocks when the agent declares support, and paths otherwise. Generic commands receive paths. Call turns ignore attachments.

A `cord-connector` agent runs on the user's own computer behind `cord-connect` (`apps/connector`), which dials **out** to the gateway. The relay carries unchanged `cord-agent/1` frames (§20), with the connector as the agent end, so every §20 rule, the §8 stream guard, and §18 conformance apply (the conformance suite runs against the relayed adapter in `apps/gateway/src/connectors/conformance.test.ts`).

Pairing (`packages/contracts/src/connectors.ts`):

| Step | Call |
| --- | --- |
| App asks for a code | `POST /v1/connectors/pairings` (signed in) → `{ pairing_id, code: "XXXX-XXXX", expires_at }`, 10 minutes, single use |
| Connector claims it | `POST /v1/connectors/claim` `{ code, name, agents: [{ id, label, kind }] }` (no sign-in; rate limited per IP) → `{ connector_id, token }`, shown once |
| App waits | `GET /v1/connectors/pairings/:id` → `pending` / `claimed` (with the connector) / `expired` |
| List, revoke | `GET /v1/connectors`, `DELETE /v1/connectors/:id` (also `DELETE /v1/me/data`) |

Socket: `wss://<gateway>/v1/connectors/socket` with `Authorization: Bearer <token>` on the upgrade (401 without a valid, unrevoked token; a well-formed token whose pairing is gone gets the 401 with `x-twring-pairing: revoked`, the only refusal that makes a connector forget its pairing, while a bare 401 or 403 is retried). One JSON object per text frame, at most `MAX_RELAY_MESSAGE_BYTES` (the native limit plus 4 KiB of envelope).

| Direction | Frame |
| --- | --- |
| connector → gateway, first | `{ type: "connector.hello", protocol: "cord-relay/1", agent_protocol: "cord-agent/1", agents, version?, features?, control_commands?, commands? }` (within 10 s, or close 4400). A refused hello also closes 4400, with the close reason `duplicate_agent_ids`, `too_many_agents`, `invalid_agents`, `unsupported_protocol` or `invalid_hello`: the connector tells the person what is wrong and keeps retrying |
| gateway → connector | `{ type: "connector.ready", protocol, connector_id, name }` |
| gateway → connector | `{ type: "channel.open", channel, agent }`: one call to local agent `agent` |
| both | `{ type: "channel.message", channel, message }`: one `cord-agent/1` frame |
| both | `{ type: "channel.close", channel }` |

Rules: frames sent after the hello and before `connector.ready` are kept (at most 64) and handled in order after it; more closes 4400 `too many frames before ready`. More than 60 hellos a minute on one socket closes 4400 `too many hellos`; a repeated hello whose agent list is unchanged is not written to the store. One socket per connector (a newer socket closes the older with 4409); revocation closes with 4403 (the connector stops and does not reconnect); a replaced connector exits with code 79, which its service manager does not restart; the gateway pings every 15 s and drops a socket that misses two pongs in a row (any message from the connector counts as an answer), so a dead link is cut after 30 to 45 s; the connector reconnects with full-jitter backoff (a random wait up to 1, 2, 4, 8, then 15 s; 0.5 to 1 s after a 1001 or 1012 restart close) and drops a link silent for 42 s. An answer that finishes after the link dropped is delivered through `POST /v1/connectors/messages` (Idempotency-Key: the turn id), held in a small in-memory outbox while Twring is unreachable, and sent again after the reconnect. At most 8 channels per connector. A dropped socket fails the running turn with `connection_lost`; the turn is never resent. A saved agent's endpoint is `cord-connector://<connector id>/<local agent id>`; the gateway opens a channel only on a connector owned by the calling user. When the computer is not connected (or the connector is someone else's), connect fails with `agent_offline` (not retryable), the call ends with end reason `agent_offline`, and the phone says "Your computer isn't connected. Start cord-connect on it." A local agent the connector does not offer answers `session.error agent_error`.

**How a message reached the owner.** `POST /v1/connectors/messages` answers `{message_id, delivery}`, where `delivery` is `ring`, `push` or `none` (`none` also for a repeated post with the same `Idempotency-Key`). A client that sends `twring-delivery-why: 1` also gets `delivery_why` when a new message made no ring and no notification on purpose: `on_call` (the owner is on a call with this agent) or `chat_open` (the owner has this agent's chat on screen). The message is in the chat either way. Clients without the header get exactly the two fields, because older connectors parse the answer strictly.

**How soon a message is needed (ADR-073).** A client may send `twring-urgency: normal | soon | urgent` with `POST /v1/connectors/messages` (a header, because older servers refuse an unknown body field and ignore this). `normal` is a notification without a sound. `soon` is a notification and, if the message is still unread after the owner's chosen wait (2 minutes unless they changed it), one ring that opens the chat. `urgent` rings now with the message's first sentence, and is a notification where that ring is refused. With the chat on screen it rings only if the owner leaves the message unread. Neither rings through Do Not Disturb or quiet hours, and both count toward six rings an hour. The result of work from a call (`call_turn`) never rings for an owner who chose a message for finished work. The answer then also has `ring`: `now`, `later` (once, if it is still unread and rings are allowed then) or `no` (also when it is already known that no ring could come at that time). No header, or a word the server does not know: an ordinary notification and no `ring`. A private chat ignores the urgency. The connected-app tool `message_me` takes the same words as `urgency`.

**Approvals outside a call (ADR-047).** A connector may ask the owner to allow one action with `POST /v1/connectors/approvals` (`Idempotency-Key` equal to `request_id`; body `{local_agent, request_id, title, description, detail?, origin_label?, expires_in_s}`; `detail` is the full text of a request too long for the card, section 7, and only for a server that said `approval_detail`). It answers `201 {approval_id, status, expires_at}` for a new approval and `200` with the same body for a repeat. `GET /v1/connectors/approvals/:approvalId?wait=0..25` long-polls for `pending | allowed | denied | expired`; `DELETE` withdraws it (204). Refusals: 404 `agent_not_saved`, 409 `approval_private_chat`, 409 `approvals_full` (3 pending per agent), 409 `approval_needs_app_update` (`detail`, and the owner's app cannot show it; nothing was created, so ask on the computer), 409 `invalid_request` (the `request_id` was used for another title, description or `detail`), 403 `session_scoped` (shared computer), 404 `not_found`, 429 `rate_limited` (30 a minute per connector). The card notifies at once and rings later, if nobody answers, by the same rule as a card in a typed turn (section 7). The phone answers on `POST /v1/agents/:agentId/approvals/:messageId`; a restart expires every pending approval.

**Commands for the chat's menu (ADR-074).** `commands` in `connector.hello` is an optional list of at most 50 `{ name, description }`, for every agent on the link: `name` without the slash, `^[a-z][a-z0-9_]{0,31}$`, `description` at most 80 characters. When the owner types `/` in the chat, the app offers them; a tap puts `/name ` in the message box and sends nothing. A malformed list counts as absent and never refuses the link; a repeated hello replaces it. An older server ignores the field. It says nothing about when a command may run: that is `control_commands`.

**Control turns (ADR-065).** A connector may name the commands its agent takes while it works: `control_commands` in `connector.hello`, at most 16 names without the slash, each `^[a-z][a-z0-9_]{0,31}$`, for every agent on the link. A malformed list counts as absent and never refuses the link; a repeated hello replaces it. A typed message that starts with a declared command while a typed turn of that chat runs is then sent at once, as a `user.turn` with `surface: "text"` and `delivery: "control"`, on a channel of its own beside the running turn's.

- What the connector must do: not supersede, end or fold into the running turn; answer on the control turn's own `turn_id` with the usual events, ending with `done`, within 60 seconds. The answer may be empty (`done` with no text), and then the chat shows no message. Text is saved as its own message. Whatever the command does to the running turn is said on the running turn's `turn_id` (`done` with `cancelled` after a stop, `approval.resolved` after an answer).
- `turn.cancel` with a control turn's id ends only that turn, never the running one. It comes when the owner stops the command or clears the chat, and with `timeout` after 60 seconds.
- An `approval.required` on a control turn is answered `deny` at once. Its `activity` and partial text are not shown, and `new_session` on its `run.started` is ignored.
- The command is read as Hermes reads one: spaces and line breaks before it and capitals do not matter, the words after it are its arguments, and `/stop@name` is `/stop`. So `/Stop`, ` /stop ` and `/stop now` are all `stop`; `/ stop`, `/stop.` and `/stopnow` are not. `text` is what the owner typed, trimmed, arguments and capitals included.
- Everything else waits its turn as an ordinary turn with no `delivery`: a command that was not declared, one sent when no turn runs or before the running turn reached the agent, on a live call, to an offline computer, as a voice note, with a file, as a reply to a message, and a third while two are in flight in that chat. A private chat never makes one.
- A control turn is sent at most once. If the running turn ends before the command went out, the command becomes an ordinary turn, even when the next turn already runs. The running turn may still end while the frame is on its way, so a connector must accept a control turn with nothing running.
- `channel.open` for a control turn never carries `fresh_session`: a new conversation the owner asked for starts with the next ordinary turn.

**The work list (ADR-064).** An agent may write down what its owner asked for with `POST /v1/connectors/tasks` (connector token; no `Idempotency-Key`: the key is the idempotency). Body: `{local_agent, key, title?, state?, note?, source?, reopen?}`; `key` is the agent's own name for the task (`[A-Za-z0-9._:-]`, 1 to 64), `title` 1 to 140 characters and `note` at most 280 (UTF-16 units, so most emoji count as two) once cleaned to one line of plain text; longer text is refused, not cut. `state` is `working | needs_you | done | stopped`; `stopped` is work the agent ended without finishing it. A field left out keeps its value, except that a new task is `working` and a new `state` without a `note` drops the old note. `source` is the `call_id` from `session.hello` (a call id, or the owner's message id on a typed turn); one that is not this owner's with this agent is dropped, never an error. It answers `{key, state, created}`, 201 when created and 200 otherwise; `removed: true` means the owner took the task off the list and nothing was saved. It stays off whatever is sent, unless the body has `reopen: true` with a `title` and `state` `working` or `needs_you`: send that only when the owner asks for the work again. A `done` or `stopped` task that was not removed opens again with a plain `state: "working"`. `GET /v1/connectors/tasks?local_agent=` answers `{tasks: [{key, title, state, note?, updated_at}]}` with the open ones (`working`, `needs_you`). Refusals: 400 `bad_request` (the message names the field), 404 `agent_not_saved`, 404 `task_not_found` (an unknown key without a title), 409 `tasks_full` (20 open), 409 `private_chat`, 403 `session_scoped` (shared computer), 429 `rate_limited` (30 a minute per connector). A gateway from before this answers 404 `not_found`.

**The work line and the jobs after a call (ADR-084).** With the server feature `work_line` in `connector.ready`, the connector may tell an agent to write `⟪work <tag> <name> <state>: <text>⟫` in its reply. `<tag>` is known only to this connector and its agent, and `<state>` is one of the four above. The connector takes every such line out of the text, spoken or written, and sends at most 5 a turn to `POST /v1/connectors/tasks`. For an agent behind a web address the gateway does the same itself, with a tag of its own for each agent, and tells the agent in a note with every turn (`docs/ADAPTERS.md`). With the feature `after_call_jobs`, the gateway gives an agent the jobs a call left `working` once, shortly after the call: first it opens a channel and reads `busy` without sending a turn, then it sends one ordinary `user.turn` with `surface: "text"`. Its text begins "From Twring, after your call." and ends with a bracketed note to the agent. A connector needs no code for that turn. A connected AI app keeps the same list with the MCP tool `note_work` (`title?`, `state?`, `name?`, `note?`); it is never given jobs after a call, because Twring cannot start it.

Reliability rules (v0.01). A repeated `connector.hello` replaces the stored agent list; a channel for an agent missing from the latest hello fails with `agent_not_on_computer` (not retryable; end reason `agent_not_on_computer`, phone copy "This agent isn't set up on your computer anymore."). While a turn is open and its local agent process is alive, the connector sends an `activity` event (the running tool's label, else "Working…") after every 10 s without any other event, so the gateway's 30 s idle budget does not end a quiet tool run; it adds no speech and the phone keeps showing the working state. `AGENT_TURN_MAX_S` (default 1800) is the hard cap on any turn, however busy. Activity labels are coalesced on the connector to at most one per 500 ms, latest wins; a label still waiting when the turn ends is dropped. A single stdout line from a local agent is capped at 1 MB; a longer line fails the turn with `line_too_long`. The gateway holds at most 2000 unread events per turn (`MAX_TURN_BACKLOG`); past that the turn fails with `protocol_violation`. Revoking a computer ends its live calls with end reason `agent_offline`; its saved agents report `connector_removed: true` ("Computer removed. Pair it again.") and new calls to them answer 409 `connector_invalid`. `POST /v1/calls` answers 409 `agent_offline` for an offline computer before the daily allowance is counted. Pairing answers carry `server_time`, so the phone's countdown uses the server's clock, and the claim poll decides expiry (the phone gives up on its own only 15 s after its countdown ends).
