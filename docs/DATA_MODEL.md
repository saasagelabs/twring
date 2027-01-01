# Twring Data Model

## 1. Principles

Persist only what the product needs.

Realtime provider/session objects remain ephemeral.

Use opaque IDs. All user-owned data carries `user_id`.

## 2. Core entities

```text
users
agents
agent_credentials
calls
call_turns       optional based on transcript policy
call_events      compact product events only
user_settings
usage_records
```

### V1 store (until Supabase)

Auth is deferred (ADR-018). Until Supabase Postgres + Auth land, the gateway keeps `agents`, `agent_credentials`, and a call-history summary as JSON files under `CORD_DATA_DIR`, one file per collection, written atomically (temp file + rename) under a per-process lock. Every row carries `user_id` (today always `dev-user`) and every query is scoped by it, behind the `AgentRepository`, `CredentialVault`, and `CallHistoryRepository` interfaces in `apps/gateway/src/store/`. The Supabase move replaces those implementations, not the routes. Credentials are sealed in the gateway (AES-256-GCM, random 12-byte IV, `key_version`, AAD = user + agent) before they are written; the file holds no plaintext. Call history keeps only call id, agent id/name, start, duration, outcome, and the public end reason: no transcript, no audio. A call transcript the person asks for (ADR-050) lives only on the call's card in the chat (`threads.db`, sealed body), never in call history.

Chats (ADR-031) live in a separate SQLite file, `threads.db` beside the JSON files (`node:sqlite`, WAL), behind `SqliteThreadStore`: one thread per user and saved agent, messages with a per-thread `seq` (order) and `rev` (change cursor for the phone's catch-up), bodies sealed with AES-256-GCM. Calls appear as cards with no text.

A permission request too long for its card (ADR-065) keeps its full text in gateway memory only, while it waits. Its message row has `detail_chars` in `meta` and a SHA-256 `detail_digest` inside the sealed body. The table `app_features` in the same file (`user_id`, `features`) holds what the app the person used last can show (`approval_detail`, `choices`); no row means nothing, and Delete my data removes it.

A question with fixed answers (ADR-074) is a `choice` message: the question, its options and the answer are sealed; `meta` has only its time and flags. Its row says `agent_text`, with the question as plain text for an older server, and holds the card in `meta.newer`. A message with a Word or Excel file is stored the same way, and the file's type is in `files.newer_type`. An agent's list of commands is never stored: it is held in memory while its computer is connected.

Stars (ADR-076) are the `message_stars` table in the same file: `message_id` (primary key, a foreign key, deleted with the message), `user_id`, `thread_id`, `created_at`. Setting or removing one gives the message a new `rev` and changes nothing else of the thread. Making a chat private deletes its stars.

The work list (ADR-064) is the `tasks` table in the same file: `id`, `thread_id` (a foreign key, deleted with the thread), `user_id`, `key_hash` (HMAC-SHA256 of the thread id and the agent's key, unique per thread; the HMAC key is derived by HKDF, info `cord-task-keys-v1`, from the key that seals message bodies, and older key versions are looked up too), `state`, `body` (key, title and note, sealed as message bodies are, AAD = user, thread and task ids), `source` (a call id or message id), `created_at`, `updated_at`. A row without a `body` is a task the owner removed. Done and stopped tasks are swept 7 days after their last update, every other row after 30.

Calls whose open jobs the agent was asked to do (ADR-084) are the `after_call_asks` table in the same file: `thread_id` (a foreign key, deleted with the thread), `call_id`, `created_at`, one row per call. No text. It is written together with the message, so a call is asked about at most once, also when the message is deleted. Rows older than a day go at the next write. That message has `auto: "after_call"` in `meta`.

Planned rings (ADR-081) are `planned-rings.json` beside the other JSON files: `id`, `user_id`, `agent_id` (one row per user and agent), `due_at`, `created_at`, and `claimed_at` once the agent is about to be asked. No text of any kind. The row is deleted when it rings, when it cannot, when it is cancelled, and with the agent or the person's data.

The emails of the first hour (ADR-083, hosted only) are `no-agent-reminders.json`, one row per account: `user_id`, `email` (only while an email is waited for), `first_seen_at`, `via` (`site` or `app`), `app_seen_at` (first sign-in in the app), `get_app_due_at` (only on people who joined on the website while `GET_APP_EMAIL_ENABLED` was on; without it that email is never sent), `get_app_settled_at`, `get_app_outcome`, and `settled_at` and `outcome` of the reminder to connect an agent. With `get_app_due_at`, the reminder's 24 hours count from `app_seen_at`, otherwise from `first_seen_at`. The row is deleted with the person's data. `email-stops.json` is written by the owner: a JSON list of account ids that get neither email, read at each run; no file means nobody, an unreadable one means nothing is sent.

Twring IDs and usernames (ADR-066, hosted only) live in their own SQLite file, `identity.db`, behind `IdentityStore`. Three tables:

- `accounts`: `user_id` (primary key), `public_id` (the Twring ID, unique), `username` (unique, null until chosen), `username_key` (the name without `.` and `_`, unique), `username_changed_at`, `correction_until` (24 hours after the first choice; null once used), `created_at`. The row is made the first time the app asks for it.
- `username_history`: `user_id`, `old_username`, `old_key`, `changed_at`. One row per name left, deleted after 365 days.
- `username_tombstones`: `key_hash` (HMAC of a deleted account's `username_key`), `until`. No user id. Deleted once `until` has passed.

Expired rows are ignored at once and deleted by the next write. Delete account removes the first two for that person and writes the third; Delete my data touches none of them.

## 3. Agents

```text
agents
- id
- user_id
- name
- avatar_url nullable
- adapter_type
- adapter_config json/jsonb
- credential_ref nullable
- voice_provider
- voice_id
- capabilities nullable
- last_connection_test_at nullable
- last_connection_status nullable
- created_at
- updated_at
```

`adapter_config` contains non-secret data such as endpoint URL/protocol settings.

Never store raw API secret inside it.

## 4. Credentials

```text
agent_credentials
- id
- user_id
- agent_id
- ciphertext
- encryption_metadata
- key_version
- created_at
- updated_at
```

API never returns ciphertext/plaintext secret.

## 5. Calls

```text
calls
- id
- user_id
- agent_id
- session_id
- status
- started_at nullable
- connected_at nullable
- ended_at nullable
- duration_ms nullable
- failure_code nullable
- transcript_policy
- created_at
- updated_at
```

Do not persist LiveKit access token.

## 6. Turns

Only when transcript storage is enabled:

```text
call_turns
- id
- call_id
- user_id
- turn_id
- role
- text
- started_at nullable
- committed_at nullable
- completed_at nullable
- interrupted boolean
- created_at
```

Roles: `user`, `agent`.

Never persist chain-of-thought/private reasoning.

## 7. Product events

Optional user-visible timeline:

```text
call_events
- id
- call_id
- user_id
- turn_id nullable
- type
- label nullable
- status nullable
- metadata nullable
- occurred_at
```

Examples: connected, tool activity, approval, reconnect, ended.

Do not dump all raw provider events into product DB.

## 8. Usage

```text
usage_records
- id
- user_id
- call_id
- provider
- metric
- quantity
- unit
- recorded_at
```

Possible metrics: livekit_minutes, stt_audio_seconds, tts_characters, call_seconds.

As built (Milestone 8): until this table exists, each call's usage summary is stored on its call-history row as `usage` (see `callUsageSchema` in `packages/contracts` and OBSERVABILITY_AND_SLOS §16), and `CallHistoryRepository.usageRollup` sums it per UTC day and agent. It holds counts and durations only, no transcript, and ages out with the history (200 calls per user).

## 9. User settings

```text
user_settings
- user_id
- retain_transcripts boolean
- analytics_opt_in nullable
- default_audio_preference nullable
- created_at
- updated_at
```

Future: incoming calls, quiet hours, ring rules.

## 10. Durable statuses

Agent health:

```text
unknown
healthy
failed
```

Call:

```text
created
connecting
active
ending
ended
failed
```

Do not mirror every transient state-machine state into database.

## 11. Retention

Suggested baseline:

- raw audio not retained by Twring by default;
- transcript retention explicitly disclosed/configured;
- call metadata retained per product account policy;
- diagnostics bounded;
- provider retention settings reviewed before launch.

## 12. Deletion

Deleting agent removes credential material immediately.

Deleting call removes transcript/events associated with it, subject only to legitimate accounting/legal retention for non-content metadata.

Account deletion revokes sessions and removes/anonymizes user-owned records according to published policy.

## 13. Indexes

Likely initial indexes:

- agents(user_id, updated_at)
- calls(user_id, created_at desc)
- calls(agent_id, created_at desc)
- call_turns(call_id, created_at)

Measure before exotic indexing.

## 14. RLS

If mobile accesses Supabase tables directly, enforce/test RLS.

Prefer backend API for secret-bearing resources.

## 15. API models are not DB rows

Map persistence models into DTOs so secret/internal fields never leak accidentally.

## 16. No raw event lake in V1

Do not store STT partials, audio frames, LiveKit packets, or TTS chunks in product database.
