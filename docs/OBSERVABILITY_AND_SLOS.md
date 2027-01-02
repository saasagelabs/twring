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
- Loudspeaker hold (ADR-015, 2026-12-30; switch `SPEAKER_HOLD`: `off`, `shadow` or `on`, Android loudspeaker only): `voice_hold` takes the place of `voice_paused` when the pause is a hold (`voice_ms`, `detect_ms`, `speech_prob`, `margin_db` over the echo floor, `sure: true` when a short piece started it, `stt_open` when the call's own hearing was already in a turn without words). `barge_in` with `hold: true` is a hold that became the cut; `voice_resumed` with `hold: true` ended without one and carries `hold_strikes` (in a row) and `hold_strikes_total` (the whole call); `voice_hold_disabled` ends the hold for the call, with `reason` `in_a_row` (3) or `total` (6). In `shadow`, `voice_hold_shadow` has the fields of `voice_hold`, and `caller_voice_episode` carries `would_hold: true`. Before turning it on, compare `voice_hold_shadow` with `heard` on the same episodes, and check that a silent caller on the loudspeaker gives none.
- Loud scraps (ADR-015, 2026-12-30; switch `SPEAKER_HOLD_LOUD`: `off`, `shadow` or `on`, needs `SPEAKER_HOLD=on`): `trigger` on `voice_hold` and `voice_hold_shadow` says what started the hold, `sure` (a short piece that is surely speech) or `loud` (loud scraps; `voice_ms` is then their loud time); absent for the plain 200 ms. In `shadow`, `voice_hold_shadow` with `trigger: loud` is a hold it would have begun, and an ordinary `voice_hold` may follow it. `barge_in` and `voice_resumed` carry `trigger: loud` for a hold it began, `voice_resumed` also `loud_strikes` (in a row) and `loud_strikes_total` (the whole call); one with speech in it adds to `hold_strikes` instead. `voice_hold_loud_disabled` ends only this trigger for the call, with `reason` `in_a_row` (3) or `total` (6). Before turning it on, check that a silent caller on the loudspeaker gives no `trigger: loud`.
- "Yes?" in a hold (ADR-015, 2026-12-31; switch `SPEAKER_HOLD_LINE`): `hold_line` is one said (`since_hold_ms`, `since_quiet_ms`, `audio_ms`, `speech_ms` of clear caller speech, `stt_open`). `hold_line_answered` (`after_ms`) is a hold that then became the cut, `hold_line_unanswered` (`reason`, `in_a_row`) one that did not. `hold_line_skipped` with `not_ready` came before the sound was made, `hold_line_failed` (`reason_code`) is a voice that could not make it. `echo_rejected` with phase `hold_line` is the line itself, heard back; `after_line_ms` is how long after its end the phone still sent sound (must stay under 500, `HOLD_LINE_LATE_MS`); `echo_passed` with that phase is a turn that was let through, so one or two words there may be an echo that came later. Judge it by `since_hold_ms` to words: the share of holds understood within 2 s must go up.
- Second listener in a hold (ADR-015, 2026-12-30; switch `SPEAKER_HOLD_SECOND`: `off`, `shadow` or `on`): numbers and codes only.

| Event | Fields |
| --- | --- |
| `voice_hold_second` | Its first real words in a hold: `phase` (`partial` or `turn`), `words`, `since_hold_ms`, `began_ms` (its turn's start from the onset). |
| `second_ignored` | Once a hold and reason: `reason_code` (`began_before`, `echo`, `other_script`, `main_words`: the call's own hearing has words), `words`. |
| `second_turn_committed` | Its turns became the caller's turn: `generation_id`, `reason` (`second_done`, `quiet`, `discarded`, `cap`), `turns`, `words`, `hold_ms`, `since_last_ms`, `main` (`silent`, or `open`: the own hearing was in a turn without words), `conf_mean`. The `barge_in` after it has `heard_by: second`, and its `caller_voice_episode` keeps `heard: false`. |
| `second_turn_shadow` | The same fields, in `shadow`: `on` would have done it. Once a hold. |
| `second_turn_unused` | The hold ended without using it: `reason_code` (`not_clear`: our detector did not hear the caller clearly, `no_turn`: no finished turn, `approval`), `words`. |
| `second_late_dropped`, `second_late_trimmed` | The own hearing reported the words afterwards: `reason_code` (`no_new_speech`: our detector heard no voice since, `same_words`, `echo`: of the new answer, in a turn that was open when the words were used, `approval`: one was waiting and the turn may be from before it, so it was asked again; `new_words` when trimmed), `late_ms`, `words`, `words_kept`. |

Before turning it on, compare `second_turn_shadow` with what the own hearing reported right after. A `second_late_trimmed` with nearly all words kept is a copy that was heard differently, or a new sentence that lost its first words. A `second_late_dropped` with `no_new_speech` and a `late_ms` well after the usual delay may be a real turn our detector missed.

- `voice_trace` (switch `VOICE_TRACE`, off by default, for test servers): one line per 2 s of an Android loudspeaker call with the loudness (dBFS), speech score (0 to 100), agent frames sent and output state (0 playing or silent, 1 ducked, 2 paused) of each 20 ms. Numbers only: no sound, no words, and neither can be rebuilt from it. It replays a real call through the echo bar.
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

The greeting a call opens with (ADR-077), never its words or a name:

- `greeting_line` (`generation_id`, `caller_named`: whether it had a name to use).
- `greeting_skipped` (`reason`: `caller_speaking` when a voice was heard for the whole 6 s it waits, `turn` when the caller's words were already sent, or `call_ended` during the wait).
- `presence_cue_cut` with `kind: greeting` and `played_ms`: the caller talked over it.

It logs a `tts_first_audio` like every Twring line: leave that `generation_id` out of the agent's figures.

Questions with fixed answers in chats (ADR-074), never with their words:

- `choice_asked` (`agent_id`, `message_id`, `options`: how many answers it offers).
- `choice_settled` (`agent_id`, `message_id`, `status`: `answered`, `expired` or `cancelled`).

Rings held during another call (ADR-063), never with the agent's words:

- `ring_held` (`invite_id`, `agent_id`): a ring waits for the owner's call to end.
- `ring_released` (`held_ms`, `others`: how many more were waiting): it rings now.
- `ring_held_missed` (`held_ms`, `why`: `stale` after 10 minutes, `superseded` by a newer one, or the refusal code): a missed call without ringing.
- `ring_held_dropped` (`why`): `called_agent` (the owner was on a call with that agent in the meantime) `replaced` (the same agent rang again) or `seen` (the owner read or answered the message it was about).
- `result_delivered` carries `urgency` and `ring` (`now`, `later`, `no`) for a message with an urgency (ADR-073).
- `ring_release_failed`, `ring_held_expiry_failed`: a store error; the ring still becomes a missed call when its time runs out, tried again each minute.

Watch the ratio of `ring_released` to `ring_held`, and `held_ms`.

Voice isolation (ADR-067, staging only), never words:

- `isolation_started`: the caller's audio is cleaned from here on.
- `isolation_unavailable` (`reason`: `cap`, `start_failed`): this call runs on plain audio.
- `isolation_ended` (`reason`: `passthrough`, `error`, `slow`): the filter stopped by itself; plain audio for the rest of the call.
- Once for the process: `isolation_off` (`not_cloud`), `isolation_package_unavailable`.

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

Voice isolation adds to `call_usage`, only on calls where it started. The speech level fields above then describe the cleaned audio.

| Field | Question it answers |
| --- | --- |
| `isolation_model`, `isolation_end` | Which model ran, and why it stopped by itself (absent when it did not). |
| `isolation_s`, `isolation_unfiltered_s` | How much audio was cleaned, and how much passed plain after it started. |
| `isolation_removed_s`, `isolation_kept_s` | Of the sound over -45 dBFS: how much came out at least 10 dB quieter, and how much did not. High `removed` on a call without a television means the caller was dropped. |
| `isolation_plain_dbfs`, `isolation_clean_dbfs` | Mean level of that sound before and after. |
| `isolation_process_ms_avg`, `isolation_process_ms_max` | What a 20 ms frame costs the event loop (about 0.6 ms expected). |

Language detection (ADR-068, `LANGUAGE_DETECT=shadow`) logs codes and counts, never words. A listener that started ends in exactly one `lang_decision` or `lang_detect_off`.

| Event | Fields |
| --- | --- |
| `lang_detect_started` | `open_ms`: the second listener is open. |
| `lang_turn` | One finished turn of the second listener: `words`, `langs` (the provider's list), `lang_words` (words per code), `conf_mean`; `english_words` and `english_conf_mean` for the English model over the same time (the confidence is absent while its turn goes on, `english_pending`); `countable`, `foreign_strong`, `english_strong`; `agent_audible` when the turn began. |
| `lang_decision` | What a live switch would have done: `type` (`takeover`, `english`, `mixed`, `window_end`), `language`, `turns`, `foreign_turns`, `english_turns`, `at_ms`. |
| `lang_detect_off` | `reason_code`: `call_ended`, `english_ended`, `open_timeout`, `open_429` and the like, `session_drops`, `exception`; or, when it never started, `cap`, `breaker`, `link_down`. |

`call_usage` adds `detect_audio_s`, the audio sent to the second listener. It is not part of `stt_audio_s`, the cost estimate or anyone's minutes. How many people need detection: distinct callers with a `takeover`.

`LANGUAGE_DETECT=live` (ADR-069) switches the call at a Tamil sentence. The lines above stay the same, except `lang_decision` comes only for a real switch (`takeover`, `shadow: false`): without a switch the listening ends with the call, its first hearing session or a failure, as a `lang_detect_off`. A call goes back and forth as often as the caller does, and each time it is English again a new listener starts: `listener` counts them (1, 2, ...) in `lang_detect_started`, `lang_turn`, `lang_decision`, `lang_detect_off` and `lang_reverted`, and each one that started still ends in exactly one `lang_decision` or `lang_detect_off`. `detect_audio_s` can be as long as the call. After a switch the second listener's audio counts in `stt_audio_s`, no longer in `detect_audio_s`, which then counts the audio of the English session beside it until that one hears the call again.

| Event | Fields |
| --- | --- |
| `lang_decision` (`takeover`) | `first_turn`: `replaced` (the sentence ended the English model's turn, or was a turn of its own), `held_replaced` (that turn had ended and was waiting), `kept` (the agent was already asked with the English words). `asked: true`: the caller asked for Tamil in English (always `kept`). A sentence the English model was lost on shows in the `lang_turn` before it: `conf_mean` under 0.9 or `english_words` near 0. |
| `lang_hold` | An English turn's end that waited: `held_ms`, and `ended`: `replaced`, `kept`, `not_live_language`, `timeout`, `new_turn`, `english_ended`, `call_ended`, or a `lang_detect_off` reason. |
| `lang_turn_after` | A finished turn after the switch, until an undo: `words`, `lang_words`, `own_letters` (share of words in Tamil letters); `english_words`, `english_conf_mean` and `english_conf_min` for the English session beside it over the same turn (the confidence is absent when it heard nothing, or gave none for every word), `heard_as_english`: the turn went out in that session's words. |
| `lang_beside_lost` | The English session beside failed for the first time since the hearing opened (`reason_code`), and is opened once more if that can help; `cap` or `breaker`: no place for it after a drop. |
| `lang_hearing_back`, `lang_hearing_back_failed` | After an undo the English session hears the call again, or it was lost and could not open (`reason_code`) and the many-language session goes on. |
| `lang_switch_rolled_back` | `language`, `reason_code`: `exception` (nothing changed; also `lang_detect_off` with `switch_failed`) or `voice` (the new voice could not open or broke for good: the old voice and lines are back). |
| `lang_reverted` | The call went back to English: `language`, `reason_code` (`english`: two English turns in a row; `long`: one of 10 words or more; `asked`: the caller asked for English; `tapped`: "Not right?" on the phone, without `heard_by`), `heard_by` (`english` or `many`: the model whose words showed it), `turns` and `english_turns` since the switch, `confirmed`, `after_ms`. `lang_revert_failed`: the undo threw. |
| `lang_voice_lost` | The voice of a call that began in Tamil, Hindi, Russian or Japanese could not open or broke for good: the call goes on in English. |
| `answer_unread` | An answer dropped at going back and left on the screen: `reason` is `voice_failed` or `undone`. |
| `tts_replaced`, `tts_restored` | The new voice is open (`attempts`), or the old one was taken back. |
| `lang_hearing_fallback` | Hearing could not reopen after a drop, so the English model hears the call. |
| `lang_first_turn_failed` | The switch was made but handing over its sentence threw. |

## 17. Privacy

Observability is not transcript storage.

Content-level diagnostic capture, if ever introduced, requires explicit opt-in and strong expiry.

## 18. Healthy-call definition

A healthy call connects, receives user audio, commits a turn, obtains an agent result, produces audible output, allows interruption, and closes resources correctly.
