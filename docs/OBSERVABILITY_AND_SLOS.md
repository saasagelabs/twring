# Twring Observability and SLOs

## 1. Why this matters

A voice product can be technically “up” and still feel broken.

Twring measures perceived call quality, not only server availability.

## 2. Golden signals

- call start success;
- media connection success;
- STT availability;
- agent availability;
- TTS availability;
- speech-end to first-audio latency;
- interruption latency;
- reconnect success;
- error rate;
- crash-free sessions.

## 3. Initial engineering targets

These are internal starting targets, not contractual user promises. Tune with beta data.

### Tap Call → active listening

- p50 < 2.0s
- p95 < 4.0s

### User speech end → committed turn

- p50 < 450ms
- p95 < 900ms

### First useful agent text → first TTS audio

- p50 < 350ms
- p95 < 800ms

### Barge-in detected → audible agent stop

- p50 < 200ms
- p95 < 400ms

### Caller voice onset → agent ducked (ADR-015, 2026-12-05)

- 60ms of loud caller audio to `barge_in_ducked`, plus the LiveKit queue already cleared: the drop should be audible within about 100ms of the caller's first syllable.
- `duck_released` with reason `timeout`, `echo` or `discarded` is a false duck unless it carries `click: true`; watch its rate per call (the cap is 2).
- `duck_released` with reason `quiet` (2026-12-26) is a click whose duck lifted after 300 ms of quiet instead of 1.2 s (always `click: true`, never a false duck). `since_quiet_ms` on `barge_in_ducked` and `barge_in` is the time since the call's last such release, absent before the first: a `barge_in` with a small value means the click was the start of an interruption.
- `caller_voice_episode` with `heard: false` is caller voice over the agent that STT never reported (diagnostics only, 2026-12-05); `caller_voice_summary` gives the per-call counts and `unheard_loud_ms_total`.
- Voice pause (ADR-015, 2026-12-05): `voice_paused` is the answer paused on 200 ms of caller voice without an STT word (`voice_ms`, `detect_ms`); `barge_in` with `source: voice` is a pause STT turned into the cut (`pause_ms`); `voice_resumed` is a pause that came to nothing (`reason`, `paused_ms`; cap 3 unconfirmed per call, then `voice_pause_disabled`). `caller_voice_episode` carries `cut_source`, `paused` and `resumed`. `duck_released` with `click: true` is a short bump, not counted as a false duck.
- Voice pause speech gate (ADR-015, 2026-12-06): `speech_model_loaded` (`ms`) or `speech_model_unavailable` (`reason`: `model_missing`, `runtime_missing`, `load_failed`) once at startup; `speech_detector_failed` (`call_id`) when a call's Silero inference fails and it falls back to level only; `voice_paused` carries `speech_prob`; `caller_voice_episode` carries `speech_max` (highest Silero probability, omitted without one) and `speech_ms` (loud frames called speech).

Agent response latency itself is measured separately because the connected agent is external.

## 4. End-to-end perceived latency

Primary metric:

```text
user_speech_ended → audio_first_published
```

Breakdown:

```text
endpoint detection
+ connected-agent first response
+ TTS first byte
+ media playout
```

This prevents blaming “the model” for infrastructure delay.

## 5. Telemetry events

Emit structured events:

```text
call_created
livekit_connect_started
livekit_connected
gateway_ready
stt_connected
agent_connected
user_speech_started
user_speech_ended
turn_committed
agent_first_event
agent_first_text
tts_first_audio
agent_audio_published
barge_in_detected
tts_cancelled
transport_lost
transport_restored
call_ended
call_failed
```

Rings held during another call (ADR-063), never with the agent's words:

- `ring_held` (`invite_id`, `agent_id`): a ring waits for the owner's call to end.
- `ring_released` (`held_ms`, `others`: how many more were waiting): it rings now.
- `ring_held_missed` (`held_ms`, `why`: `stale` after 10 minutes, `superseded` by a newer one, or the refusal code): a missed call without ringing.
- `ring_held_dropped` (`why`): `called_agent` (the owner was on a call with that agent in the meantime) or `replaced` (the same agent rang again).
- `ring_release_failed`, `ring_held_expiry_failed`: a store error; the ring still becomes a missed call when its time runs out, tried again each minute.

Watch the ratio of `ring_released` to `ring_held`, and `held_ms`.

Voice isolation (ADR-067, staging only), counts and levels only, never words:

- `isolation_started` (`mode`, `route`), `isolation_unavailable` (`reason`: `cap`, `load`, `disabled`, `start_failed`), `isolation_ended` (`reason`: `error`, `ended`).
- `isolation_promoted`: STT now hears the isolated audio (`at_ms`, `near_dbfs`: the caller's own level, `route`: `held` or `open`, `trips_before`).
- `isolation_tripped`: back to plain audio. `reason` is `mismatch` (the caller's voice was missing), `unsure` (a quieter voice did not stop for 8 s), `route`, `stall`, `behind`, `clean_ended` or `restart`; `swallowed_ms` (how late the oldest held-back audio reached STT), `replay_ms`, `lost_ms`, `plain_dbfs`, `clean_dbfs`, `near_dbfs`, `since_near_ms`, `fed_ms`, `backlog_ms`, `route`, `stt_in_turn` (a word may repeat).
- `isolation_released`: a quieter voice that was held back stopped for 1.2 s and was given to STT (`replay_ms`, `voice_dbfs`, `near_dbfs`, `route`). Often with a television on: the rule is too weak.
- `isolation_kept_out`: somebody else was found talking before and after the caller's words; STT does not get them until they were silent for 5 s.
- `isolation_other_over`: that ended, after `lasted_ms`. Long ones on calls without a television mean the caller is taken for somebody else.
- `isolation_reopened`: the isolated stream fell behind and was replaced (`behinds`: how many times so far).
- `isolation_locked`: off for the rest of the call (`reason`: `failures`, `trip_cap`, `health`, `behind`).
- Once for the process: `isolation_off` (`not_cloud`), `isolation_package_unavailable`, `isolation_disabled` (three faulty streams in ten minutes).

Each per-call event carries `mode`; with `shadow` nothing changed for the caller.

## 6. Correlation fields

Where applicable:

- environment;
- release;
- request_id;
- call_id;
- session_id;
- agent_id;
- turn_id.

Never use transcript text as correlation data.

## 7. Metrics

Counters:

- calls_started;
- calls_connected;
- calls_failed;
- turns_committed;
- adapter_errors;
- stt_errors;
- tts_errors;
- reconnect_attempts;
- reconnect_successes;
- barge_ins.

Histograms:

- call_connect_ms;
- turn_commit_ms;
- agent_first_event_ms;
- tts_first_audio_ms;
- end_to_audio_ms;
- barge_in_stop_ms;
- reconnect_ms;
- call_duration_ms.

Gauges:

- active_calls;
- gateway_sessions;
- provider_connections.

## 8. Provider tags

Tag provider names and adapter type, but never credentials/account keys.

## 9. Tracing

A turn trace should resemble:

```text
turn
├─ stt.finalize
├─ adapter.send
│  ├─ first_event
│  └─ done
├─ tts.first_chunk
└─ audio.publish
```

High-latency/error calls should be preferentially sampled if sampling is introduced.

## 10. Safe logs

Example:

```json
{
  "event": "turn_committed",
  "call_id": "call_...",
  "turn_id": "turn_...",
  "text_chars": 42,
  "words": 8,
  "speech_ms": 4200,
  "quiet_ms": 1200,
  "turn_commit_ms": 318
}
```

`speech_ms` runs from the start of the caller's speech to the commit (so it includes the wait after the
last word); `quiet_ms` is how long the words had stopped changing before the commit. Talking time is
about `speech_ms - quiet_ms`. A caller whose audio stops arriving for 5 s mid-call (not muted, the
gateway not reconnecting) logs `caller_audio_stalled` once, and `caller_audio_resumed` with
`stalled_ms` when it comes back.

Do not log the transcript content by default.

## 11. Mobile observability

Sentry captures crashes/native crashes/app hangs where supported, navigation breadcrumbs, call-state breadcrumbs, release/environment, and safe correlation IDs. An audio interruption is only a breadcrumb; Sentry reports one only when the call ended without ever recovering from it (`call_audio_interruption_unrecovered`). On the gateway it also captures sampled HTTP request traces when `SENTRY_TRACES_SAMPLE_RATE` is set (health checks excluded, spans scrubbed to route templates and provider host names, ADR-054).

No raw audio/transcript.

## 12. Launch dashboard

Must show:

- calls started/connected;
- failure codes;
- end-to-audio percentiles;
- barge-in latency;
- provider error rates;
- reconnect rates;
- active calls;
- crash-free sessions.

## 13. Alerts

Alert when:

- call start success drops significantly;
- provider auth fails globally;
- gateway errors spike;
- p95 latency regresses materially;
- core auth/database unavailable.

Do not alert on every user's broken custom endpoint.

LiveKit monthly minutes: set `LIVEKIT_MONTHLY_PARTICIPANT_MINUTES` to the LiveKit plan's participant minutes a month (5000 on the free Build plan; 0 turns it off). The gateway counts each call as twice its gateway-connected time (the phone and the gateway, an estimate) in `livekit-month.json` and emails `OWNER_ALERT_TO` once each at 70%, 90% and 100% of the month (UTC). It never refuses calls itself; on the free plan LiveKit refuses new connections at the cap until the 1st. `twring usage` prints `livekit_participant_minutes_this_month`.

## 14. Synthetic checks

Periodic staging checks:

- API health;
- fake-adapter call setup;
- streamed turn;
- optional bounded-cost provider smoke test.

## 15. Release comparison

Every RC compares call connect, end-to-first-audio, barge-in, and crash rate against previous stable build.

Block major unexplained regressions.

## 16. Cost telemetry

Monitor provider usage per call and detect anomalies such as TTS after call end, stuck STT, duplicate gateway worker, runaway call duration.

### Usage telemetry as built (Milestone 8)

The gateway measures each call itself and, when the call ends, writes one `call_usage` log line (after `call_ended`/`call_failed`) and stores the same summary as `usage` on the call-history row (`CallHistoryItem.usage`, optional). Counts and durations only; never transcript text.

| Field | Meaning |
| --- | --- |
| `stt_audio_s` | Audio streamed to STT, including keepalive silence (what Flux bills). |
| `stt_connected_s` | Time an STT session was open (reconnect gaps excluded). |
| `tts_chars` | Characters of agent text sent to TTS. |
| `tts_audio_s` | Synthesized audio received from TTS (48 kHz linear16), including audio later cut by a barge-in. |
| `agent_turns`, `agent_turns_completed`, `agent_turns_failed` | Turns sent to the agent; completed/failed (timeouts count as failed). Superseded turns are the remainder. |
| `barge_ins` | Confirmed barge-ins that cut agent speech. |
| `gateway_connected_s` | Gateway participant time in the room: the room/participant-minutes estimate (the caller's minutes are about the same). |
| `stt_reconnects`, `tts_reconnects` | Successful provider reconnects. |
| `estimated_cost_usd` | Only when at least one rate is set. |

Cost rates come from config, in USD, and default to 0 (unknown, left out of the estimate): `CORD_RATE_STT_PER_MIN` (per streamed STT audio minute), `CORD_RATE_TTS_PER_1K_CHARS`, `CORD_RATE_ROOM_PER_MIN` (per gateway-connected minute; set it per call-minute if you want both participants priced). Twring ships no vendor prices: they change and depend on contracts, so the estimate is only as good as the rates you set.

`CallHistoryRepository.usageRollup(userId, sinceDay?)` sums usage per UTC day and agent for later dashboards. It covers only the history still kept (200 calls per user in the V1 store); a Supabase `usage_records` table (DATA_MODEL §8) replaces it when billing needs full history.

Pricing data (2026-11-30): each call-history row also carries `speech_providers` (`stt`, `tts`: the provider that listened and spoke when the call started, plus `tts_failed_over` when the voice moved to its backup for good), next to `speech_source` (whose key). Voice notes and Listen are counted per person, UTC day, kind, provider and key source in `speech-usage.json` (`count`, `audio_s` from the phone's measured note length, `chars` sent to TTS; no text, no ids beyond the user id; pruned after 90 days, removed by Delete my data). `node dist/admin-cli.js usage [days]` (default 30) reads `CORD_DATA_DIR` read-only and prints JSON aggregates: calls, call minutes, callers, per-caller median/p90/max, top-5 share, minutes by voice provider and key, TTS characters per call minute, demo-line calls, and voice notes and Listen by provider and source. No user ids, emails, agent names or text.

### Long calls (Milestone 8 audit)

- LiveKit: tokens are checked only at join. The server refreshes tokens for connected participants, so the caller's 10-minute token and the gateway's call-length token do not end a long call; a caller that fully rejoins after `CALL_TOKEN_TTL_S` relies on the SDK's refreshed token.
- Deepgram STT: streams close after about 10 s without audio. Caller frames stop while the phone is muted or away, so the pipeline sends 100 ms of silence after 4 s without audio (`STT_IDLE_KEEPALIVE_MS`). No maximum Flux session length is documented; a drop is handled by the reconnect path (an utterance in progress is reported discarded, never half-committed), so no proactive reconnect is scheduled.
- Deepgram TTS: WebSocket ping every 20 s (Flux TTS drops sessions idle 60 s).
- Reconnects: delays 250 ms, 1 s, 3 s, then the call fails. The budget is restored only after a reconnected session stays up 10 s (`RECONNECT_STABLE_MS`), so a provider that accepts and drops at once cannot reconnect-storm forever.
- Per-call state is bounded: playout history (8 generations), echo-window generations (pruned after their tail), TTS started turns (8), per-turn timers, and the output queue (one minute of speech). A 60-minute soak test (`apps/gateway/src/calls/reliability.test.ts`) asserts this and that hang-up leaves no timers.

Recognition diagnostics (numbers and short identifiers only, never words): `turn_committed` carries `conf_mean`, `conf_min` and `low_conf_words` (words under 0.5) from Flux per-word confidence, one summary per Flux turn. `call_usage` adds the caller's speech level and bandwidth over frames above the -35 dBFS speech gate (`speech_rms_dbfs`, `speech_peak_dbfs`, `hf_ratio` = energy above 4.5 kHz over total, `narrowband` = `hf_ratio` under 0.003, which marks 8 kHz Bluetooth or codec audio), plus the phone's first `route` and `app_build`. `call_route` logs `route`, `platform`, `os`, `model` and `app_build` when the audio route changes (at most 50 reports per call).

Voice isolation adds to `call_usage`, only on calls where it ran:

| Field | Question it answers |
| --- | --- |
| `isolation_mode`, `isolation_final` | Did it run for real or in shadow; which audio STT ended on (`plain`, `clean`, `locked`). |
| `isolation_s` | Isolation minutes used: how long the isolated stream ran. |
| `isolation_fed_s`, `isolation_bg_speech_s` | Did it help: time STT heard isolated audio, and background speech kept from it. |
| `isolation_promotions`, `isolation_trips`, `isolation_trips_mismatch`, `isolation_trips_unsure`, `isolation_trips_health`, `isolation_releases`, `isolation_kept_out`, `isolation_other_s` | How often the safety net acted, and why. |
| `isolation_swallowed_ms`, `isolation_lost_ms` | Audio that reached STT late, and audio that never did (must be 0). |
| `isolation_near_frames_max` | On a call that never proved: how close it came (10 proves). |
| `isolation_lag_ms_max` | Did the isolated stream fall behind or skip sound (a busy server). |
| `isolation_behinds` | How often it fell behind and was opened anew (the fifth time ends it). |

## 17. Privacy

Observability is not transcript storage.

Content-level diagnostic capture, if ever introduced, requires explicit opt-in and strong expiry.

## 18. Healthy-call definition

A healthy call connects, receives user audio, commits a turn, obtains an agent result, produces audible output, allows interruption, and closes resources correctly.
