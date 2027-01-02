# Twring Architecture Decision Log

This file records foundational decisions that should not drift silently.

## ADR-001: React Native + Expo development builds

**Status:** Accepted  
**Date:** 2026-09-24

Twring launches Android first but must remain iOS-friendly and needs native WebRTC/audio. Use React Native + Expo development builds, not Expo Go. Prefer config plugins/CNG where practical.

Revisit only if a required call/audio capability cannot be delivered reliably through this path.

---

## ADR-002: LiveKit is V1 media transport

**Status:** Accepted  
**Date:** 2026-09-24

Use LiveKit Cloud first for WebRTC/media/session transport rather than building raw signaling/TURN/reconnect infrastructure.

Self-hosting remains a later option if cost/compliance/reliability requires it.

---

## ADR-003: Cascaded voice; no S2S agent authority

**Status:** Accepted  
**Date:** 2026-09-24

Use streaming STT → connected agent → streaming TTS.

No speech-to-speech model controls the connected agent's tools/actions.

---

## ADR-004: Deepgram first voice provider

**Status:** Accepted  
**Date:** 2026-09-24

Use Deepgram Flux STT and Deepgram streaming/Aura TTS first, behind replaceable provider interfaces.

---

## ADR-005: Native WebSocket + REST/SSE launch adapters

**Status:** Accepted  
**Date:** 2026-09-24

Launch adapter priority:

1. Twring Native WebSocket;
2. REST/SSE;
3. AG-UI compatibility when schedule allows;
4. A2A later.

MCP remains normally agent-to-tool.

---

## ADR-006: TypeScript-first backend

**Status:** Accepted  
**Date:** 2026-09-24

Node.js + TypeScript for V1 backend/gateway to share contracts and reduce cognitive/operational complexity.

---

## ADR-007: Supabase for V1 persistence/auth path

**Status:** Accepted  
**Date:** 2026-09-24

Use Supabase Postgres and likely Supabase Auth for the shortest reliable V1 path while keeping domain contracts provider-neutral.

---

## ADR-008: No raw audio retention by default

**Status:** Accepted  
**Date:** 2026-09-24

Twring does not persist raw call audio by default. Transcript retention is explicit/disclosed.

---

## ADR-009: Simple pnpm workspace

**Status:** Accepted  
**Date:** 2026-09-24

Use pnpm workspaces without Nx/Turborepo initially. Revisit only after measured build/task pain.

---

## ADR-010: Workspace build conventions (Milestone 0)

**Status:** Accepted\
**Date:** 2026-09-24

- pnpm uses `nodeLinker: hoisted`; Metro and Gradle autolinking expect a flat `node_modules`.
- Internal packages (`@twring/*`) export TypeScript source, not build output. Metro compiles them for mobile; the gateway is bundled by esbuild into `dist/main.js` with `@twring/*` inlined and third-party dependencies external. No per-package build step.
- TypeScript is pinned to 6.0.x: it is the version Expo SDK 57 ships with and the newest typescript-eslint supports. Move to 7.x in a dedicated upgrade task.
- Mobile identity is selected by `APP_VARIANT` (development/staging/production → `.dev` / `.staging` / no suffix) so builds coexist on one device. Backend selection is separate (`EXPO_PUBLIC_CORD_ENV`).

**Open product decision:** the base identifier `com.saasagelabs.cord` is a placeholder. The Android package name is permanent after the first Play upload, so confirm it before Milestone 11.
Decided 2026-10-07: `com.twring.app` (owner).

---

## ADR-011: Codemagic replaces GitHub Actions for CI

**Status:** Accepted\
**Date:** 2026-09-25

- **Requirement:** CI must run lint, types, and tests, produce an installable Android APK, and compile iOS on every PR (TECH_STACK minimum CI; BUILD_ORDER "CI green").
- **Why not GitHub Actions:** the account's Actions are blocked by billing, so no jobs start. Codemagic's free `mac_mini_m2` machine builds both Android and iOS, and on PR #1 its Verify, Android APK, and iOS simulator workflows passed.
- **Decision:** `codemagic.yaml` is the only CI. The `.github/workflows/` files are removed so PRs don't show checks that can never run.
- **Operational cost:** a monthly free-minute budget shared by all workflows, and a one-time Codemagic app connection to the GitHub repo. Mobile workflows skip changes that can't affect the app.
- **Rollback:** restore `.github/workflows/` from git history once Actions billing works. The workflows only call root `pnpm` scripts, so they stay interchangeable.

---

## ADR-012: Interim call API without user auth (Milestones 1–6)

**Status:** Accepted\
**Date:** 2026-09-25

- **Requirement:** Milestone 1 needs a phone to create a real call before auth exists (auth is TWR-101, Milestone 7). SECURITY §12 requires that only an authenticated session can mint call tokens.
- **Decision:** until Milestone 7, `POST /v1/calls` is unauthenticated. It is bounded by: the `CALLS_ENABLED` kill switch, a per-IP rate limit, a concurrent-call cap, a maximum call duration, and caller tokens that expire in 10 minutes, can join only that call's room, and can publish only a microphone (no metadata, no admin; since 2026-12-26 also the small device report on `cord.phone`, see SECURITY_AND_PRIVACY section 13). Calls are addressed by 100-bit random IDs. The request body is strict, so a client-supplied `user_id` is rejected.
- **Also decided:** the call API and the gateway participant run in one Node process (BACKEND_SPEC §1). The call state reducer lives in `@twring/contracts` so mobile and gateway share one definition.
- **Consequences:** staging must not be publicly advertised. Anyone who finds the URL can spend LiveKit minutes up to the caps. The gateway connects to no user-provided endpoints yet, so there is no SSRF surface.
- **Rollback / exit:** Milestone 7 adds Supabase auth to `/v1/calls*`, scopes calls to their owner, and adds the authz tests in SECURITY §12. This ADR is superseded then.

---

## ADR-013: Deepgram Flux TTS (`/v2/speak`) as the first TTS

**Status:** Accepted\
**Date:** 2026-09-26

- **Context:** ADR-004 chose Deepgram streaming/Aura TTS. Since then Deepgram shipped Flux TTS on `/v2/speak`, alongside the unchanged Aura `/v1/speak`. It is built for voice agents: streamed text in, a per-turn lifecycle, and an `Interrupt` message that cancels the active turn and reports what the listener heard (`text_spoken`).
- **Decision:** use Flux TTS over WebSocket, as raw 48 kHz linear16 (LiveKit's native rate, so no resampling), with default voice `flux-haley-en`. One Flux turn is one Twring speech generation. Flux STT (`flux-general-en`, `/v2/listen`) is unchanged from ADR-004.
- **Why:** barge-in (Milestone 4) needs cancellation and "what did the user actually hear" reconciliation. Flux TTS provides both, so Twring doesn't have to approximate them.
- **Consequences:** voices are English-only for now. Both providers stay behind Twring's `SttProvider`/`TtsProvider` interfaces, so swapping back to Aura, or to another vendor, touches only `apps/gateway/src/voice/deepgram-*.ts`. Transport is plain WebSockets (`ws`), with no Deepgram SDK.
- **Revisit when:** a non-English launch market, a Flux TTS quality or latency problem measured on devices, or pricing changes.

---

## ADR-014: The gateway owns the conversational floor; agent text streams straight into Flux TTS

**Status:** Accepted\
**Date:** 2026-09-26

- **Context:** Milestone 3 adds the conversational call states (USER_SPEAKING, AGENT_WORKING, AGENT_SPEAKING). The events that drive them (end of turn, agent events, first audio published, playout finished) all happen on the gateway, while the phone renders the state. VOICE_ARCHITECTURE §9 also describes sentence/clause chunking for TTS. Flux TTS (ADR-013), though, takes a turn's text as a token stream and places its own synthesis boundaries.
- **Decision:**
  - The gateway's `ConversationController` is authoritative for who has the floor. It sends the whole floor (`listening | user_speaking | agent_working(activity) | agent_speaking`, with `turn_id` and a monotonically increasing `seq`) as a reliable `floor` status message on every change. The phone keeps the highest `seq` it has seen, applies it with one reducer event, `FLOOR_CHANGED`, while connected, and re-applies it on reconnect.
  - The floor returns to `listening` only after the agent is done and the answer's last audio frame has been published.
  - Agent text goes to TTS through `SpeechTextFilter`, which releases whole words, holds back incomplete links, and drops markdown syntax, code blocks, URLs, and HTML. It does not split into sentences: that is Flux's job.
- **Why:** a full-state message with `seq` is idempotent and self-correcting after a lost or late packet. Edge events (START/ENDED pairs) can leave the phone stuck in a stale state. Sentence chunking on top of Flux would only add latency before the first audio.
- **Consequences:**
  - The phone doesn't validate conversational transitions itself; the gateway's controller is tested instead.
  - TURN_COMMITTING is not a separate phase, because Flux's end-of-turn is the commit.
  - Until barge-in (Milestone 4, ADR-015), caller speech while the agent holds the floor doesn't change the floor. A committed turn supersedes the answer: speech stops, the agent run is aborted, and `cancelTurn` is sent when supported.
  - A TTS vendor without streamed-text input would need a sentence chunker behind the `TtsSession` interface.
- **Revisit when:** a non-streaming TTS vendor is added, or measured floor lag on devices exceeds the UX budget.

---

## ADR-015: Barge-in: stop at once, never resume, cancel the agent only on a committed turn

**Status:** Accepted\
**Date:** 2026-09-26

- **Context:** Milestone 4 makes the call interruptible. VOICE_ARCHITECTURE §10 and CALL_STATE_MACHINE §5–7 describe an INTERRUPTING state with a false-positive path back to AGENT_SPEAKING; UX_UI_SPEC §14 says audio stops immediately with no "Cancelling…" state. Flux STT's `speech_started` is already a confident start of a user turn, and the caller may only be backchannelling ("uh-huh") rather than taking a turn.
- **Decision:**
  - When STT reports speech-start while the agent's speech generation exists (playing or still being synthesized), a barge-in is pending: speech and floor are unchanged. It is confirmed by the first STT partial that is not echo of the agent's own speech (see below); the gateway then cancels that generation, clears queued audio (`clearOutput`), and moves the floor straight to `user_speaking`. There is no INTERRUPTING phase on the phone. A discard clears a pending barge-in.
  - Echo rejection (amended 2026-09-26, device evidence: on a loud speakerphone with the phone's hardware AEC on, residual echo of the agent's voice reached Flux, fired speech-start and cut the agent off while the caller was silent; sometimes the echo was even committed and superseded the answer. Reworked the same day to judge only what is audible now, after a verifier showed turn-wide memory swallowing real speech). **Audible window:** the pipeline reports per generation how much audio has played (`playedMs`, counted as each queued chunk's last frame is published) and, once TTS is done, its total length (`totalAudioMs`). The controller keeps each generation's speakable text and estimates the text position being heard as `playedMs × rate` (rate = characters ÷ total audio once known, else 14 chars/s). The echo window is the text from `ECHO_LOOKBACK_MS` (4 s) before that position to `ECHO_LOOKAHEAD_MS` (1 s) after it, widened by ±15% of the position for rate error but at most `ECHO_MAX_SLACK_MS` (2 s) of audio, expanded to whole words. A cut generation keeps its window (at the cut) for `ECHO_TAIL_MS` (1 s); a generation that played out in full keeps only its last `ECHO_LOOKBACK_MS` of text (known rate, no slack) for `ECHO_FINISHED_TAIL_MS` (500 ms) after its last frame, so a prompt answer to a closing question is the caller's. Then it drops out. Words not yet near the playout position, or heard longer ago, are never echo. **Audible start:** only an utterance whose speech-start came while the agent was audible (a generation playing, or within its tail) can be echo; anything else (e.g. answering the agent's question after it stopped) is never judged. **Tail judging:** each partial is judged only on the words new since the previous partial of the same utterance (the whole partial when it is not an extension of the previous one). The new words are echo iff every word is in the window and, for 3+ words, at least 60% of their word pairs are too; otherwise the utterance is real and a pending barge-in is confirmed. **Per-utterance confirmation:** once any partial is judged not echo, the utterance is real and its commit is never dropped. A commit of a still-unconfirmed audible-start utterance is stripped of its leading run of window words in the agent's order (STT may drop up to 2 words between them); if nothing remains it is dropped as if it were noise (no agent call, no supersede, held speech released), otherwise it commits normally, confirming the barge-in first. Per generation, the utterance keeps one continuous span of text (the earliest start and latest end audible while it was live), so a long echo commit spanning several windows matches as one run, and a commit that lands after the tail has expired is still judged against what was audible. **Normalisation** (both sides): lowercase, curly/straight apostrophes, 0–99 as words, ok/okay, a.m./p.m., % as "percent", hyphen variants ("e-mail" = "email", "follow-up" = "follow up"; a digit range "3-5" = "three to five"), common contractions expanded (it's, don't, I'm, you're, can't, won't, …). Logged as `echo_rejected` (`phase`, `words`, `overlap`; never the text).
  - The interrupted turn is muted: nothing more from it is ever spoken, even if the caller's speech is later discarded as noise. Its later text still reaches the phone as `agent_text`. The turn completes when the agent is done.
  - The agent run is not aborted at barge-in. It is aborted (and `cancelTurn` sent when supported) only when the caller's new turn commits, through the existing supersede path.
  - When the caller talks over a working agent that is not yet speaking, the floor goes to `user_speaking` and the agent's speakable text is held. If the caller's speech is discarded, the held text is spoken; if their turn commits, it is dropped with the superseded turn. An STT drop mid-utterance counts as a discard: the utterance is gone and no commit will come for it.
  - A speech generation is closed at each tool/activity boundary: the words so far are flushed and ended, and text that arrives while they are still playing out is held until they finish, then starts the next generation. Once the preamble has played, the floor shows `agent_working` with the activity, and caller noise during the silent tool call only holds speech; it is not a barge-in and does not mute the answer that follows. Caller speech while the ended preamble is still playing is a barge-in as before.
  - Telemetry: `barge_in` (turn, generation, `detect_ms` from the first caller frame above -35 dBFS while speech was active to speech-start, `confirm_ms` from speech-start to the confirming partial), `tts_cancelled` with a `reason`, and `tts_stopped` with `dropped_ms` (queued speech audio the barge-in discarded before it was heard). No transcript content is logged.
  - Flux TTS interrupt protocol (observed 2026-09-26 with `scripts/flux-tts-probe.ts`, `flux-haley-en`, `/v2/speak`):
    - Every turn (the text one Twring generation sent between boundaries) gets exactly one `SpeechStarted{speech_id}`, in the order turns were started, even if it is interrupted before any audio or never flushed. `Flushed{speech_id}` follows it.
    - Every `Interrupt` gets exactly one `SpeechInterrupted{audio_played_ms, metadata.speech_id}`, in order; the id is nested under `metadata`.
    - A cut turn never gets `SpeechMetadata`; a completed turn gets `SpeechMetadata{speech_id}` after its last audio.
    - Audio between an `Interrupt` and its `SpeechInterrupted` belongs to the cut turn; the next turn's `SpeechStarted` always arrives after that `SpeechInterrupted`.
    - No `Warning` was seen in any interrupt scenario. Interrupting with nothing playing is acked with `SpeechInterrupted` for the last completed turn; Twring never sends that Interrupt.
    - So the gateway routes by turn order: each `SpeechStarted` is the oldest generation not yet started, audio is delivered only while that generation is the active, uncancelled one, and `SpeechMetadata` completes only the generation it names. Interrupt acknowledgements only drive the 2 s ack timeout (`INTERRUPT_ACK_TIMEOUT_MS`); warnings do not affect routing.
- **Why:** audible speech stopping at once is what makes it feel like a call. Resuming a cut-off answer after a false positive sounds broken and is hard to do cleanly mid-sentence. Keeping the agent running until a turn commits avoids discarding its work for a cough or a backchannel.
- **Consequences:**
  - Backchannels ("uh-huh", "right") also stop the answer, and it does not resume; the text remains on screen.
  - Held text over a working agent can delay its speech by the length of the caller's noise.
  - Echo cancellation on the phone is still required (VOICE_ARCHITECTURE §11); gateway echo rejection only catches residual echo that STT transcribes as the agent's words.
- **Known limits:**
  - `detect_ms` starts at the first caller frame above -35 dBFS, so steady background noise above that level while the agent speaks sets the onset early and inflates it.
  - LiveKit may still play one in-flight 20 ms frame after `clearQueue`.
  - An Interrupt Flux does not acknowledge within 2 s (`INTERRUPT_ACK_TIMEOUT_MS`) costs a TTS reconnect: the session is dropped. A `NOTHING_TO_INTERRUPT` warning settles the oldest pending Interrupt; other warnings are ignored.
  - Routing relies on Flux keeping one `SpeechStarted` per turn in start order; a protocol change there would misroute audio until the next reconnect.
  - `dropped_ms` counts only speech queued in the gateway. The LiveKit `AudioSource` queue (~200 ms, `OUTPUT_QUEUE_MS`) and the in-flight frame are dropped too but not counted.
  - The playout position is an estimate: at 14 chars/s until TTS reports the total, then the generation's average rate. Speech much faster or slower than average in part of a generation shifts the window (the ±15% slack, capped at 2 s, absorbs modest error).
  - A caller who answers within `ECHO_FINISHED_TAIL_MS` of the agent's last frame (as handed to LiveKit) with words from its last ~4 s is still dropped as echo.
  - STT mishearing echo (one wrong word) is not echo: it can still confirm a false barge-in and cut the answer.
  - A caller repeating the words the agent is saying right now (within the audible window) is treated as echo: a barge-in waits for a different word, and a commit made only of them is dropped.
  - Confirmation adds the time to the first partial to barge-in latency (usually small: Flux tends to carry a partial with StartOfTurn).
  - A caller who starts speaking within ~200 ms after a preamble's last frame was handed to LiveKit only holds the agent's next words, not cuts them: the preamble has already reported finished.
- **Revisit when:** device testing shows backchannels or echo cutting answers too often. Options: a minimum-words check, or a semantic backchannel check, before muting.
- **Amendment (2026-12-05, issue 80: speakerphone echo committed as caller speech).** Production logs showed echo committed as the caller's turn because one word misheard by STT made a partial "real", and a real utterance's commit was never dropped. Changes:
  - **Misheard words:** a caller word outside the agent's words is tolerated only as a near-miss of the agent word at that place: edit distance at most max(1, floor(longer length / 3)), never when either word is a number, am/pm, a weekday or a month. "parish" for "paris" passes; "me" for "you", "four" for "three", "am" for "pm", "Thursday" for "Tuesday" do not. A caller word inserted between agent words is never tolerated. Japanese and Chinese text stays exact.
  - **Partials:** a tail of 4+ new words is echo with at most one near-miss in every four, when its first and last words are the agent's and 60% of the pairs between the agent's words are in the window. Tails of 1 to 3 words stay exact, so "wait it is sunny" confirms a barge-in at once.
  - **Commits:** a commit of 3+ words is echo when at least 80% of it follows one window run in order from its first word (STT may drop agent words; a near-miss takes the place of the agent's next word; two unmatched words in a row end the match) and its last word matches. Checked for every audible-start utterance, even one a partial proved real. The exact rule for unproved utterances stays.
  - **After playout:** nothing is dropped after `ECHO_FINISHED_TAIL_MS` (500 ms). 21 days of production showed no 3+ word echo past it, and echo starting that late can be only 1 or 2 words. Such speech is judged as a shadow check only: `echo_passed`, `phase: after_tail`, with `since_end_ms`, `words`, `overlap` and `would_drop` (echo within `ECHO_AFTER_TAIL_SHADOW_MS`, 1500 ms). **Revisit when** 14 days of production show 5 or more `would_drop` events with `words` >= 4 and `since_end_ms` <= 1000.
  - **Hang-up:** echo of the agent's goodbye dropped at commit restores the hang-up its speech start cancelled.
  - **Trade-off:** a caller who reads back 3+ of the agent's exact words in order while the agent is still audible is dropped and has to say it again.
- **Amendment (2026-12-05, barge-in duck: "slow to stop" on long answers).** Owner device test on the Moto: the agent kept talking through the first word of an interruption. Flux reports speech-start with the first word, so `detect_ms` was about 750 ms median, and the barge-in waits for that plus a confirming partial. The gateway already hears the caller's voice rise well before STT does, but only logged it. Changes:
  - **Duck on voice onset:** a caller frame peak above max(-35 dBFS, echo floor + 10 dB) for 3 frames in a row (60 ms) lowers the agent's speech to -24 dB (`DUCK_GAIN`) at once. The echo floor is the loudest caller frame among the last 100 sampled while agent audio went out (within 300 ms of an agent frame). It is armed only once 1 s of agent audio went out within 1.5 s; before that every frame is sampled, so loud speakerphone echo sets the bar. Once armed, one sampled frame raises the floor by at most 2 dB (`MAX_RISE_DB`): growing echo is still learned at 100 dB/s, but a caller's voice that swells over a few frames can no longer carry the floor up with it (2026-12-05 device test: 3 of 5 barge-ins ended with the floor equal to the caller's peak and no loud frame). The cost: echo that jumps more than about 12 dB over its own 2 s maximum within 3 or 4 frames, ending above -35 dBFS, now ducks once before `learnEcho` takes it in. A pause in agent audio keeps the detector armed for 2 s after it was last warm (`REARM_GRACE_MS`) once audio resumes, so a caller who speaks as the agent resumes a sentence is not learned as echo; after a longer silence it warms up again. While ducked the floor is frozen. After an onset, another needs 300 ms of quiet first.
  - **Nothing is cancelled by the duck.** The answer keeps playing, quieter. The last 200 ms already handed to LiveKit (and the frame being handed over, last) are cleared and re-sent ducked, in order, so the drop is heard at once and nothing is skipped. A frame in flight across a cut is never kept for a later replay. Only the unchanged barge-in path (speech-start, then a non-echo partial) cuts the answer, and the volume stays down until it does.
  - **Not at the edges of an answer:** no duck in an answer's first second of audio (`DUCK_ANSWER_START_MS`) or with under a second of it left (`DUCK_ANSWER_END_MS`); the onset logs `duck_skipped` with `answer_start` or `answer_end`. Its first words can come in far louder than the echo before them (a "one moment" line): on 2026-12-05 a duck 0.1 s into an answer was false and the owner heard the answer's start drop very low. A caller who talks there still cuts the answer through STT.
  - **Release:** an echo verdict, a discarded utterance, 1.2 s with nothing heard (`DUCK_RELEASE_MS`; real barge-ins were confirmed 544 to 829 ms after their duck, STT hearing the turn start up to 827 ms in), or the answer ending brings the volume back, ramped over 3 frames. While STT is still judging a turn it heard start, the timeout waits for its words. Echo, discard and timeout count as false ducks, and the onset's level is learned as echo (a jump in echo after warm-up cannot otherwise enter the floor); after 2 in a call (`DUCK_FALSE_BUDGET`) ducking is off for the rest of that call. A click lifts sooner: see "Quick release of clicks" below.
  - **Hold while loud (2026-12-05):** at the release time the duck holds while the caller is still loud since its onset (not yet quiet for 300 ms): ducking drops the agent about 24 dB, so echo falls away at once and a voice does not. It is rechecked every 200 ms (`DUCK_RECHECK_MS`) and lifts as `timeout` at 3 s in all (`DUCK_HOLD_MAX_MS`); `duck_released` then carries `held_loud`. Reason: on a staging call the caller's onset came at 23.608 s, the duck lifted at 24.808 s, and Flux reported the turn start and first words only at 25.104 s, so the duck counted false, ducking turned off for the call and the caller's own voice (-16.7 dBFS) was learned as echo, though the detector still saw them loud. Cost: a cough, another talker or a TV can keep the agent ducked up to 3 s.
  - **Not ducked:** a muted turn, Twring's own lines (cues, approval prompts), a turn whose own speech is not playing (an ended sentence's echo tail never ducks the next one), STT already heard the turn start, or a barge-in already pending.
  - **Voice pause (2026-12-05):** the barge-in no longer always waits for an STT word. When the caller's voice stays over the duck detector's bar for 200 ms of loud frames since an onset (`VOICE_CUT_MS`; quiet gaps up to 60 ms inside it do not reset it, a longer gap before 200 ms ends the candidate), while the turn's own speech is audible and a duck would be allowed (not muted, not `answer_start` or `answer_end`, no pending barge-in, STT not in a turn, never Twring's own lines, cues or approval prompts), the speech is paused at once: nothing more goes to LiveKit, the last 200 ms already handed over is cleared and queued again in front (as the duck does), the TTS keeps streaming into the queue and nothing is cancelled; the duck ends without counting false. STT's first word that is not echo, or a committed turn, turns the pause into the real barge-in (held audio dropped, turn flow unchanged). With no STT turn start the answer resumes 1 s after the caller's voice ended (`VOICE_RESUME_MS`, 2 s until the faster resume below; new caller voice restarts the wait), from exactly where it paused, ramped up from silence over 3 frames. It also resumes if STT's turn is discarded or judged echo, if its words are only a backchannel ("yeah", "okay", "mm-hmm", `BACKCHANNEL_WORDS`; not sent to the agent), and at 6 s in all whatever STT is doing (`VOICE_PAUSE_MAX_MS`). Paused time is not playout (echo window, `answer_end`), and an answer that finished generating stays open, held, until resumed or cut. After 3 pauses that resumed unconfirmed (`VOICE_PAUSE_FALSE_BUDGET`; a backchannel does not count) pausing is off for the call; STT barge-in still works. Action cancellation is unchanged. This copies LiveKit Agents' defaults (`resume_false_interruption`, `false_interruption_timeout` 2.0 s from the caller's end of speech, audio output pause and resume): the owner chose that pattern after reference research on 2026-12-05, replacing a first version that cut the answer and left it stopped. Why: on the owner's staging call (2026-12-05) Flux heard 7 caller voice episodes over agent speech (speech start 364 to 924 ms after onset, 160 to 620 ms loud) and missed 7 real words just like them (200 to 540 ms loud, peaks -2 to -12.7 dBFS, no turn start at all); the owner had to shout 3 or 4 times per interruption.
  - **Speech gate (Silero VAD, 2026-12-06):** on the owner's call on 2026-12-06 all 3 false voice pauses were noise (coughs, taps, bumps), not speech. A loud frame now counts toward `VOICE_CUT_MS` only when it is over the echo bar AND the Silero VAD speech probability is at or above 0.5 (`VOICE_SPEECH_THRESHOLD`). The rule and inference are copied from LiveKit agents-js `plugins/silero` (16 kHz, 512-sample windows with 64 samples of context, recurrent state carried, `activation_threshold` 0.5) and Pipecat (speech counts only when VAD confidence and volume both pass). A loud frame the VAD calls not speech is neutral: it neither counts nor ends the candidate, so the VAD's lag at a word's start does not lose the pause and a long cough never reaches 200 ms. One model is loaded at startup (`onnxruntime-node`, model in `apps/gateway/assets/silero_vad.onnx`, MIT, Silero Team); each call keeps its own state and runs one window at a time, dropping the oldest waiting windows past 4 to stay real time. Without the model or the runtime, before the first result, after an inference error, or with `VOICE_SPEECH_GATE=off`, the level-only rule applies unchanged. The click rule (a duck that lifts with under 200 ms of loud caller sound is a click: not a false duck, not learned as echo) counts every loud frame, speech or not, so a 300 ms cough or a dog bark is still a false duck, learned as echo and counted toward `DUCK_FALSE_BUDGET` as before the gate (pre-production review, 2026-12-06). Telemetry: `speech_model_loaded` (`ms`) or `speech_model_unavailable` (`reason`, and `err` when the runtime or model failed to load) at startup, `speech_detector_failed` per call, `speech_prob` on `voice_paused`, `speech_max` and `speech_ms` on `caller_voice_episode`.
  - **STT already in a turn (2026-12-23):** Cartesia sends `turn.start` about 200 ms into the caller's voice but its first word up to 1.7 s later, and a turn start used to block the voice pause, so the agent only ducked until that word (staging, first Indonesian call). A turn start with no word yet no longer blocks it; a word STT judged echo still does. A turn STT drops with no words no longer resumes a paused answer at once: it waits for the caller's voice to end, as if STT had heard nothing (`VOICE_RESUME_MS`), under the same 6 s cap.
  - **Faster resume (2026-12-06):** `VOICE_RESUME_MS` is 1 s, not LiveKit's 2 s. On the owner's staging call with the speech gate (2026-12-06) noise no longer paused the agent and speech still did, but 3 pauses came from a "hmm hmm" and coughs: Silero scored them 0.98 to 1.0 for 340 to 560 ms, and Flux never started a turn. Silero cannot tell them from words, so the fix is to make such a pause short: the agent now resumes 1 s after the sound ends (about 1.3 to 1.6 s of silence in all, was 2.1 to 2.4 s). Across 18 staging episodes STT heard, its turn start came at most 772 ms after the caller's voice ended, so a real interruption still turns into the cut before the resume. If STT starts later, the answer resumes briefly and STT's word then cuts it as a normal barge-in. The budget of 3 unconfirmed pauses is unchanged.
  - **Quieter on an Android loudspeaker (2026-12-30, on trial):** `SPEAKER_QUIET_DB` (0 by default, which is off; 6 on staging) lowers everything the gateway plays while an Android phone reports the `speaker` route. Reason: on a moto g86 the louder the agent is at the microphone, the shorter the pieces of the caller's voice that WebRTC's echo canceller leaves. In one recording of the owner speaking over a voice at volume 3, 15 of 20 words kept 200 ms of clear speech (`VOICE_CUT_MS`); with the voice raised by calculation, 11 of 20 at +6 dB and 6 of 20 at +12 dB. One call each: at volume 7 the agent never stopped, at volume 3 it stopped in all 6 answers. It is a partial fix, undone when the user turns the volume up. Earpiece, Bluetooth, wired and iPhone calls are not changed. The level sits under the duck and pause gains and moves across one 20 ms frame. Tried and dropped the same night: pausing on 100 ms of sure speech (the owner's call was worse), and a learned echo canceller (DTLN-aec, three sizes: it needs the delay right to 20 ms and lets the agent's voice through as speech). Telemetry: `quiet_db` on `call_route`.
  - **Loudspeaker hold (2026-12-30, on trial):** `SPEAKER_HOLD` (`off` by default, `shadow` or `on`), active only while the phone's last `device_info` says `android` and `speaker`. One short word in a normal voice silences the agent, which then listens. Reason: on a moto g86 the phone's echo canceller leaves 20 to 140 ms of each word said over the agent (Silero 0.95 to 1.0, 12 to 25 dB over the echo floor), so `VOICE_CUT_MS` (200 ms) is rarely reached and the agent only got quieter. Tried first and reverted the same night: 100 ms of sure speech with the 1 s resume, which missed most pieces and talked again before the caller's next word.
    - **Trigger:** since an onset, 40 ms of loud frames at Silero 0.5 or more (`VOICE_SURE_MS`; gaps between the pieces do not matter), Silero at 0.7 or more (`VOICE_SURE_THRESHOLD`; 0.95 at first, but on a moto g86 at full volume the agent's own echo scored at most 0.38 past an answer's first second, and what was left of a "wait" said over it 0.84 to 0.88) on one of them or within 200 ms after the last (`VOICE_SURE_LAG_MS`, the detector runs behind the audio), and a peak at least 12 dB over the floor (`VOICE_SURE_MARGIN_DB`). The skips of the voice pause stay: the first and last second of an answer, Twring's own lines, approvals, a muted turn.
    - **Hold:** the voice pause with longer times. The agent is silent at once, nothing is cancelled, and the phone shows `listening`. It goes on from where it stopped 3 s after the caller's last loud frame (`VOICE_HOLD_MS`), or 4.5 s after it (`VOICE_HOLD_CLEAR_MS`) when they clearly spoke: at least 100 ms of loud speech at Silero 0.9 or more since the onset that started the hold (`HOLD_SPEECH_MS`, `HOLD_CLEAR_THRESHOLD`). After 8 s at the latest (`VOICE_HOLD_MAX_MS`). Reason for 4.5 s: in the owner's call (7 holds) STT reported the word 0.37 to 2.4 s after the hold began, once 3.6 s, when the agent had already gone on for 0.5 s, and once never. On this route the 200 ms pause uses these times too, so there is one rule. A word from STT makes it the cut, "wait" only takes the floor (ADR-017), and "mm-hmm" goes on at once.
    - **Echo level:** while the hold is on, a frame near speech (Silero 0.5 or more up to 500 ms before it or 200 ms after it) never raises the echo floor, and a false onset that scored as speech is not learned as echo (`setSpeechGuard`). Before, each word said over the agent raised the bar for the next one (-48 to -30 dBFS within 6 s), so a caller had to get louder with every try.
    - **Echo:** 1 s into a hold (`ECHO_TAIL_MS`) nothing of the agent is left in the air. With at least 100 ms of loud speech after that (`HOLD_SPEECH_MS`; a noise is not enough), what STT heard is never dropped as echo, even in the agent's own words. A call without a speech detector cannot measure that: there, a turn STT heard start 1 s or more into the hold is never echo.
    - **Limit:** a hold that resumes by quiet, the cap, noise or echo is a strike; a cut or a backchannel sets the count back to 0. After 3 strikes in a row (`VOICE_HOLD_STRIKES`), or 6 in the whole call (`VOICE_HOLD_STRIKES_TOTAL`, which nothing sets back), the hold is off for the rest of the call: it is back to the 200 ms and 1 s rule with its own budget (holds never use that budget), and the echo floor learns from every frame again. A hold that ends by quiet after clear speech (the same 100 ms at 0.9) counts half: STT missed the words, the hold was right. The cap always counts as one.
    - **Still armed:** the duck detector stays armed across a pause of any length (`keepArmed`). Its 2 s of grace ran out during a 3 s hold, and it would have learned a caller who speaks as the agent goes on as echo.
    - **Second listener (2026-12-30, on trial):** `SPEAKER_HOLD_SECOND` (`off` by default, `shadow` or `on`; needs `SPEAKER_HOLD=on` and `LANGUAGE_DETECT=live`, and opens nothing itself). In one of the owner's holds the call's own hearing gave no word in 8 s while language detection's second listener (ADR-068) heard all 10, and the agent talked on over a lost sentence. Why the own hearing is late or deaf there is unknown: both get the same audio, and nothing on our side explains it (`stt_open` on `voice_hold` now shows whether it was in a turn without words).
      - **Two witnesses:** the second listener's finished turns become the caller's turn when the call's own hearing had no word in the hold and our speech detector heard the caller clearly (the same 100 ms at 0.9). They never do when they are the agent's own words, began more than 1 s before the onset (`SECOND_BEFORE_ONSET_MS`) or have letters that are not Latin (the many-language model writes accented English in Tamil letters). From there every rule of a normal turn applies: "wait" only takes the floor, one or two words wait 1.5 s, "mm-hmm" goes on, a working agent is waited for.
      - **When:** 1.5 s after its last turn ended (`SECOND_SETTLE_MS`), if it is in no new one and the caller has not clearly spoken since; else when the hold would have ended. Real words from it make the quiet wait 4.5 s, and a sentence it is still in keeps the hold on, checked every 300 ms (`SECOND_RECHECK_MS`), never past the 8 s cap. A hold that then ends by quiet counts half when those words were in Latin letters (garbled echo can come out in others).
      - **Never sent twice:** the own hearing may still report the same words. A turn of its that starts within 6 s (`SECOND_LATE_MS`), or was open at the time, is dropped when it says nothing new, or when our detector heard no voice at all since; else only its new words go on. Until then it does not cut the new answer. A yes or no heard with another small word ("Sure", "Yeah, sure") says nothing new. "No voice" is under 40 ms at 0.7, close to the bar a hold starts on (`VOICE_SURE_MS`, `VOICE_SURE_THRESHOLD`), because the phone cuts what is said over the new answer short as well; without a speech detector every such turn counts as spoken. New words that only stop the agent ("stop", "wait", "one second") and a "no" are never dropped for lack of a voice, and said again with a voice they stop it again. A turn that was open at the time has no start to be judged by, so its new words are checked for the agent's echo here.
      - **Approvals:** while one is waiting, such a turn answers nothing when it was open at the time, repeats a sent word, or our detector heard no voice since the question. The question is then asked again, once. Any other turn answers as always, also within the 6 s.
      - **Limits:** the four times are first guesses, to be set from the shadow logs. A copy that starts later than 6 s, with no turn open before, is a new turn. For those 6 s a new request our detector heard nothing of is dropped, and so is one that only repeats sent words, such as a second "no". The phone shows no caption for such a turn; the transcript has it.
    - **Loud scraps (2026-12-30, on trial):** `SPEAKER_HOLD_LOUD` (`off` by default, `shadow` or `on`; needs `SPEAKER_HOLD=on`). On the same moto g86 what is left of a voice over the agent is often loud (-10 to -23 dBFS) but scores only 0.3 to 0.6, so nothing held the agent and neither listener understood it. Once the agent is silent the phone stops cutting and the rest of the sentence arrives clean, so the first scraps are worth a short silence.
      - **Trigger:** 100 ms of frames within 300 ms (`VOICE_LOUD_MS`, `VOICE_LOUD_WINDOW_MS`), each at -28 dBFS or more (`VOICE_LOUD_DBFS`) and at least 15 dB over the echo floor at the onset (`VOICE_LOUD_MARGIN_DB`), one of them scored 0.3 or more (`VOICE_LOUD_THRESHOLD`). Loud frames just before an onset count (all of the last 300 ms), an onset is still needed, and it reports once an onset. All skips of the hold stay.
      - **Short:** while nothing in the hold was speech, it ends 1.5 s after the last loud frame (`VOICE_HOLD_LOUD_MS`), also when STT is in a turn without words. Speech is 40 ms at 0.7 since the onset (the bar an ordinary hold starts on), a sure piece or 200 ms of voice reported in it, or real words of the second listener: from then on it has the ordinary times and waits for STT as always. A sound that never goes quiet and is not speech ends it after 3 s (`VOICE_HOLD_LOUD_MAX_MS`), not at the 8 s cap.
      - **Own limit:** a hold it began in which nothing was speech never counts as a strike of the ordinary hold. It counts in a row of its own: 3 in a row or 6 in the call (`VOICE_LOUD_STRIKES`, `VOICE_LOUD_STRIKES_TOTAL`) turn only this trigger off. With speech in it, it is an ordinary hold and counts as one, so a TV cannot use up both limits. A cut or a backchannel out of a hold it began starts both rows again.
      - **What is known:** the numbers come from one phone and 14 recorded calls. Replayed through the real detector it caught two attempts over the agent that got no hold before, began ten other holds 20 to 560 ms earlier, and never fired in about 150 s of agent speech with nobody talking, where the most sound that loud was 40 ms in 300 ms. It misses a voice when earlier scraps that did not score as speech have raised the echo floor (two of the recorded attempts, floor -31.5 and -26 dBFS).
    - **"Yes?" (2026-12-31, on trial):** `SPEAKER_HOLD_LINE` (`false` by default; needs `SPEAKER_HOLD=on`). In two of the owner's calls every talk-over silenced the agent at once, but 7 of 10 were understood only 2 s or later: the phone let through a scrap of the first word, and the caller waited in silence and then said it again. A short soft "Yes?" in the agent's voice tells them it is their turn.
      - **When:** once a hold, 0.8 s after the caller's last loud frame (`HOLD_LINE_AFTER_MS`), if neither listener has a word, no approval is waiting, and our detector scored at least 40 ms of the hold at 0.9. It never plays over the caller: a loud frame starts the wait again. After 2 in a row that got no answer (`HOLD_LINE_UNANSWERED`) the call has no more.
      - **Then:** the quiet wait of the hold starts again from the end of the line, within the same 8 s cap, and the answer goes on where it stopped.
      - **How:** the line is made once per call and language on a voice connection of its own when the agent first plays, and kept as sound. The pipeline speaks one thing at a time, and in a hold that is the paused answer. If it is not ready in time the hold stays silent. It is not in the captions or the transcript.
      - **Echo:** the agent is silent, so the phone may pick the line up. In a turn of either listener that began until 1 s after its end (`ECHO_TAIL_MS`), its words are taken off the front; nothing left means nothing was said. A lone "yes" is the caller's when our detector heard 100 ms of clear speech from 0.5 s after its end (`HOLD_LINE_LATE_MS`), and a "yes, ..." when the turn began after that. A word or two that began with the line and had no voice after it is the line misheard, unless it stops the agent ("wait") or is a "no".
      - **Cost:** a cough that scores as clear speech gets a "Yes?". It does not bring back the word the phone cut.
    - **`shadow`** logs each hold that would have started and changes no audio. Earpiece, Bluetooth, wired and iPhone calls are never held.
    - **Cost:** a cough or another talker near the phone costs about 3 s of silence, 4.5 s when it is clear speech and 8 s at the most, 3 times in a row or 6 times a call (twice that for clear speech, which counts half).
  - **Clicks (2026-12-05):** a false duck whose caller voice was loud for under 200 ms since its onset is a click: it is released as before but does not count toward `DUCK_FALSE_BUDGET` and its level is not learned as echo. On the same call two clicks (40 and 160 ms) used up the budget and turned ducking off.
  - **Quick release of clicks (2026-12-26):** a tap or a breath kept the agent 24 dB down for the whole 1.2 s. In 14 days of production (592 calls, 464 ducks) 284 ducks lifted by `timeout` and 232 of those were clicks; 119 of the 479 calls with agent audio had at least one. A duck now lifts as soon as the detector re-arms (300 ms of quiet since the onset, `QUIET_RESET_FRAMES`), if the sound was a click (under `VOICE_CUT_MS`) and STT has not heard a turn start.
    - **Why 300 ms:** it is exactly when the detector can fire again, so a caller who goes on talking ducks the agent again within 60 ms.
    - **Why clicks only:** for a longer sound, only 1.2 s without an STT turn start is evidence that it was not a turn, so longer sounds keep the timer, the hold while loud, the false budget and the echo learning unchanged.
    - **Pump guard:** a duck that starts within `DUCK_RELEASE_MS` of the last quick release waits for its 1.2 s timer, so repeated clicks do not swing the volume up and down.
    - **Cost:** an interruption that opens with under 200 ms of sound and then 300 ms of quiet has the agent back at full volume until its next word ducks it or STT cuts it. Once STT has heard the turn start nothing ducks again, so a single short word ("stop") is then heard over the agent at full volume until the voice pause or STT's cut. Watch `barge_in` with a small `since_quiet_ms`, and `echo_rejected` soon after a `quiet` release.
    - **Telemetry:** `duck_released` with reason `quiet` (always `click: true`); `since_quiet_ms` (time since the last quick release in the call) on `barge_in_ducked` and `barge_in`, to find releases that came too early.
  - **Telemetry:** `barge_in_ducked` (`generation_id`, `peak_dbfs`, `floor_dbfs`), `duck_released` (`reason`, `held_ms`, `held_loud`), `duck_disabled`, and `ducked_ms` on `barge_in`. A `barge_in` with no duck carries what the detector saw: `duck_armed`, `duck_frozen`, `duck_floor_dbfs`, `duck_caller_peak_dbfs` (loudest caller frame in the last 1.5 s), `duck_loud_frames` (longest run over the bar) and `duck_false`. An onset that must not duck logs `duck_skipped` with its `reason` (`stt_started`, `no_speech`, `muted`, `not_playing`, `answer_start`, `answer_end`, `unsupported`). Added 2026-12-05 after the first device test showed real barge-ins with no duck. Diagnostics only (2026-12-05): `caller_voice_episode` logs each stretch of caller voice over the bar (`generation_id`, `peak_dbfs`, `floor_dbfs`, `loud_ms`, `span_ms`, `gaps`, `longest_gap_ms`, `duck`, `stt_start_ms`, `barge_in_ms`, `cut`, `heard`) once final, and `caller_voice_summary` at call end (`episodes`, `episodes_heard`, `episodes_unheard`, `unheard_loud_ms_total`), to find interruptions STT never heard. Voice pause (2026-12-05): `voice_paused` (`generation_id`, `voice_ms`, `detect_ms`), `voice_pause_stt_started` (`stt_ms`), `voice_pause_backchannel` (`words`), `voice_resumed` (`generation_id`, `reason`: `quiet`, `cap`, `discarded`, `echo` or `backchannel`, `paused_ms`, `false_voice_pauses`), `voice_pause_disabled`, `voice_pause_skipped` (`reason`, `voice_ms`); `barge_in` carries `source` (`stt` or `voice`) and, after a pause, `voice_ms` and `pause_ms`; `duck_released` carries `click: true` for a click and reason `voice_paused` when a pause ends the duck; `duck_skipped` can carry `paused`; `caller_voice_episode` gains `cut_source` (`voice`, `stt` or null), `paused` and `resumed`.
  - **Trade-offs:** a cough or a loud noise over the agent dips it for up to 1.2 s (up to 3 s while it stays loud), twice a call at most. An onset in the last second of an answer whose length TTS has not yet reported still ducks (until the answer ends). A caller speaking softly under the agent's echo can raise the floor and be ducked later or not at all; they still cut the answer through STT as before. The first ducked frame fades down across its 20 ms rather than stepping (no click). A voice pause stops the answer on any sustained sound over the bar (a cough, someone nearby talking over the agent): it pauses until about 1 s after the sound ends, then resumes, up to 3 times a call (a "hmm" or a cough still does: the speech gate cannot tell them from words).

---

## ADR-016: CI within a fixed macOS budget

**Status:** Accepted (amends ADR-011)\
**Date:** 2026-09-26

- **Context:** by Milestone 4, 300 of the month's 500 free Codemagic macOS minutes were used. Every workflow ran on `mac_mini_m2` (Verify ~1.5 min, Android ~10 min, iOS ~21 min) and ran twice per milestone: on the PR and again on the push to `main`. The owner asked to finish Milestones 4–11 on the remaining 200 minutes. Moving Linux work to GitHub Actions was approved, but the account's Actions jobs are still refused before they start ("recent account payments have failed or your spending limit needs to be increased", checked 2026-09-26).
- **Decision:**
  - Codemagic runs only on PRs to `main`; the rerun on merge is removed.
  - `verify` runs on every PR.
  - `ios-build-check` runs only when native inputs change (mobile `package.json`, `app.config.ts`, root manifests and lockfile, `codemagic.yaml`) and compiles only the arm64 simulator slice.
  - `android-apk` is manual-only; phone testing uses local Gradle builds.
  - Amended 2026-09-26: `ios-build-check` is manual-only too. A changeset `when` still boots a Mac just to skip (~2.4 min billed on PR #5), so it is started by hand when native inputs change.
  - `.github/workflows/verify.yml` and `android.yml` exist but are manual-only until Actions billing works. Then they take over Verify and the APK, and Codemagic keeps only iOS.
- **Budget:** about 1.5 min of Verify per PR push, plus about 5–7 iOS runs at an estimated 10–12 min each, through Milestone 11: roughly 95 of the 200 minutes.
- **Revisit when:** GitHub Actions billing is cleared, or the Codemagic budget resets or changes.

**Amended 2026-11-03:** with the repository public, every CI job runs on GitHub Actions (Linux and macOS runners are free for public repositories), including the signed TestFlight build (protected environment, stored distribution certificate). Codemagic is retired.

**Amended 2026-12-28 (owner decision):** app builds no longer run on pull requests. In the week before, pull requests started 72 Android and 24 iPhone builds, about 30 hours of runner time. The Android APK and the iPhone simulator check now start only by hand, and each platform gets at most one build a day with all of that day's app changes in it. `verify` still runs on every pull request. A native break can therefore show up in the day's build instead of on the pull request.

---

## ADR-017: Floor-control words and short barge-in grace

**Status:** Accepted (amends ADR-015)\
**Date:** 2026-09-27

- **Context:** a device capture (2026-09-27, owner consented, since deleted), replayed through four Flux configurations, showed that the first word of an interruption is spoken while the agent's voice still plays on speakerphone, and AEC double-talk clips it: a lone "wait" was heard as "Rate", "Right?", "Rick", "late"; "stop" as "stuff". Repeated words ("Wait. Wait.", "Stop. Stop.", "Hold on. Hold on.") were recognized perfectly, because the agent had already stopped. Keyterms fixed "stuff" → "stop" only; no configuration fixed the first "wait". On the call the barge-in cut worked, but the agent was sent one-word nonsense turns ("Rate,", "Right?") and answered them.
- **Decision:**
  1. STT always favours the interruption words `INTERRUPTION_KEYTERMS` (wait, stop, hold on, hang on, one second). `DEEPGRAM_STT_KEYTERMS`, when set, comes first; the defaults are appended, deduped, within Deepgram's 50-term cap.
  2. A committed utterance that confirmed a barge-in (it started while the agent was audible and cut the answer) and consists only of `FLOOR_CONTROL_WORDS` (wait, stop, hold on, hang on, one second, one sec, pause, shh, sorry, excuse me; repetitions allowed) is not sent to the agent. The floor goes to listening; `floor_control` is logged with a word count. A still-running agent turn is **not** cancelled: the caller asked it to stop talking, not to stop working. It runs on muted (its text still reaches the phone) until it finishes, or the caller's next real turn supersedes it as usual.
  3. A barge-in utterance of 1–2 words that is not all floor-control words is held for `SHORT_BARGE_IN_GRACE_MS` (1500 ms). If the caller's next utterance commits, the held text is prepended to it (same `MAX_MERGED_TURN_CHARS` cap), even if the grace ran out while they were talking. Noise does not end the hold. With no new words by the end of the grace, the held text is sent alone. The floor shows listening / user_speaking during the grace, never agent_working. `short_turn_held` and `short_turn_released` {words, merged} are logged, counts only.
  4. Only barge-in utterances get (2) and (3).
  5. (Follow-up, 2026-09-27.) If the utterance that follows a held short text within the grace is only floor-control words ("Rate," then "Wait."), both are dropped: nothing is sent, the floor goes to listening, `floor_control` is logged.
  6. (Follow-up, 2026-09-27.) The "keep talking" merge of an unheard superseded turn into the next never re-sends a turn that may have acted: it is skipped when the superseded turn finished, reported activity or tool events, or its adapter does not declare tool events (AGENT_ADAPTER_SPEC §6). Never replay a non-idempotent action. A turn spoken while the agent is silent, such as a short "yes" to a question it finished asking, is sent at once as before.
  7. (Follow-up, 2026-11-12, owner decision.) When the skipped turn is one the agent finished answering while the caller kept talking, so nothing of it played, its answer is not lost: it is spoken at the start of the next turn, before the answer to the rest (up to 600 characters; a longer one stays in the chat only). The agent is not asked again, so nothing is replayed. Seen on Hermes calls, where the agent answers the first half of a paused request within the pause.
- **Consequences:** a caller who says only "stop" gets silence and the floor, not a reply. A real 1–2 word reply spoken over the agent is delayed by up to 1.5 s. The word list is English-only.
- **Revisit when:** Twring supports languages other than English, or device data shows the grace delays real replies noticeably.

**Amendment (2026-10-16):** Short normal turns of 1–2 words, excluding stop requests and floor-control-only words, are held for `SHORT_TURN_HOLD_MS` (default 800 ms; 0 disables it), so a breath after "okay" does not split a sentence. The barge-in grace remains unchanged.

---

## ADR-018: Auth deferred; file-backed store + app-level encrypted credentials until Supabase

**Status:** Accepted; decision 1 superseded by ADR-021**Date:** 2026-09-27

- **Context:** Milestone 7 needs saved agents, their credentials, and call history. The owner deferred auth. The gateway will first run as a single Node process on a Lightsail Ubuntu box, with no separate database server.
- **Decision:**
  1. Every request acts as one local user, `dev-user`, resolved on the server (never from the request body). Rows still carry `user_id` and every query is scoped by it.
  2. Storage sits behind provider-neutral repository interfaces (`AgentRepository`, `CredentialVault`, `CallHistoryRepository`). V1 implements them as JSON files under `CORD_DATA_DIR`, one per collection, written to a temp file and renamed, serialized by a per-process mutex. Tests use in-memory collections.
  3. Credentials are encrypted in the gateway with AES-256-GCM: key from `CORD_CREDENTIALS_KEY` (32 bytes, base64; required outside development, never generated automatically), random 12-byte IV per secret, `key_version` stored for rotation (`CORD_CREDENTIALS_OLD_KEYS` keeps old versions readable), AAD = user id + agent id. The API never returns a credential; deleting an agent deletes its credential first.
  4. A saved agent's credential is decrypted only inside the gateway process, when its call or connection test connects.
- **Consequences:** one gateway process only (the lock is per process); no multi-user access until auth lands; the data folder and the key must be backed up separately. The `/v1` API shapes do not change when Supabase replaces the files.
- **Revisit when:** auth lands (Supabase Auth + Postgres with RLS; move the key to a secret manager), or a second gateway process is needed.

---

## ADR-019: Background calling: own minimal Android foreground service; iOS `audio` background mode only

**Status:** Accepted**Date:** 2026-09-28

- **Context:** Milestone 8 needs a call to survive the screen turning off and the app going to the background. Until now the call screen kept the display awake as a workaround. LiveKit's React Native docs point Android apps at a foreground service (their example uses `@supersami/rn-foreground-service`) and iOS apps at the `audio` (and optionally `voip`) background modes.
- **Decision:**
  1. **Android:** a local Expo module, `apps/mobile/modules/cord-call-service` (about 150 lines of Kotlin, no config plugin: its own manifest merges in). It runs a foreground service of type `microphone` that owns no media. It only keeps the process allowed to capture audio with the screen off, and shows an ongoing notification ("Twring call in progress · agent name") whose End action hangs up through the same path as the on-screen button. Permissions: `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE`, `POST_NOTIFICATIONS` (asked once per app run, just before connecting; a denial only hides the notification).
  2. The controller starts the service when the call first reaches LISTENING and stops it on every end path (`release()`: hang-up, failure, server end, hang-up during connect), after any in-flight start settles. A refused start (Android will not start one from the background) is logged as `background_start_failed` and the call continues.
  3. **iOS:** `UIBackgroundModes: ['audio']` and nothing broader. LiveKit's default session (`playAndRecord` / `voiceChat`, speaker by default) keeps audio running while locked.
  4. The keep-awake workaround is removed: the screen may turn off during a call, like a phone call.
- **Amendment (2026-10-19):** Point 4 is replaced. During an active call, Android keeps the screen awake so it never times out and locks by itself. The proximity sensor turns the screen off at the ear and restores the call screen when moved away. The call screen shows over the lock screen while the call is active if the user locks the phone with the power button. Every call end path restores normal timeout, releases the proximity wake lock, and removes show-when-locked. iOS remains a no-op until the iOS milestone.
- **Amendment (2026-12-27):** The iPhone does the same: while a call is live the phone does not lock itself on its timer (`isIdleTimerDisabled`), and every end path gives the timer back. The proximity sensor still turns the screen off at the ear, and the side button still locks the phone with the call running.
- **Ruled out:** `@supersami/rn-foreground-service` (needs a headless task and manual manifest edits, little maintenance, no End action); notifee (large, more than we need); `phoneCall` service type and ConnectionService / CallKit (these need telecom integration; that belongs with incoming calls); the `voip` background mode (no PushKit yet, and App Review expects VoIP pushes with it); `mediaPlayback` type (not needed alongside `microphone`, and each type adds a Play declaration).
- **Consequences:** Play Console needs a foreground-service declaration for `microphone`. If a call connects while the app is already in the background, Android 14+ refuses the service and that call can drop when the screen goes off. The small module is ours to maintain across Expo SDK upgrades.
- **Hardening (verifier findings):**
  - Each background start gets a generation; a deferred stop from an older call is skipped once a newer call has started the shared service. The wait for the start and the stop itself are bounded (`backgroundStopMs`), so hang-up always reaches ENDED.
  - A refused `startForeground` is reported to JS (`onStartRefused` → `background_start_failed`), and a start refused while backgrounded is retried when the app is active again.
  - The service calls `startForeground` before any other work and never stops before entering the foreground (avoids the "did not then call startForeground" crash). The module stops the service in `OnDestroy`, JS stops any orphaned service at startup, and the notification's End with no active call stops the service.
  - Mute reaches the transport only after media connected once, is re-applied after connect, is reset per call, and each change is bounded (`muteMs`) with the view rolled back on failure or timeout.
  - Audio-route work from a finished call (generation bumped by `reset()`) never selects an output or sets state; polling stops once the call is ending and pauses in the background.
- **Revisit when:** incoming calls arrive (ConnectionService/CallKit + `phoneCall` type + `voip`), or device testing shows OEM battery managers killing the service.

---

## ADR-020: Cartesia Sonic as an optional second TTS provider (evaluation)

**Status:** Accepted
**Date:** 2026-09-29

- **Context:** Twring has 12 months of Cartesia Scale credits. The owner chose to try Cartesia voices, in particular for Indian English, while Deepgram Flux TTS stays the launch voice. The TTS interface (`TtsProvider`/`TtsSession`, generation ids, "a cancelled generation is never heard") was built to allow a second provider without touching the pipeline.
- **Decision:**
  1. `apps/gateway/src/voice/cartesia-tts.ts` implements `TtsProvider` over Cartesia's TTS WebSocket: one socket per session, one Cartesia `context_id` per Twring generation, `continue:true` for streamed text, an empty `continue:false` input to flush, and `{context_id, cancel:true}` to cancel. Cartesia's cancel does not stop a context that is already generating, so chunks for any context other than the active one are dropped locally. Output is raw `pcm_s16le` at 48 kHz, the rate LiveKit publishes.
  2. Optional `CARTESIA_API_KEY` and `CARTESIA_TTS_MODEL` (default `sonic-3.6`). Without the key, `GET /v1/voices` does not list Cartesia voices, and an agent saved with one speaks in the default Deepgram voice (logged once).
  3. Cartesia voices have Twring ids `cartesia-<name>-en`, mapped to Cartesia voice UUIDs server-side in `agents/voices.ts`; `isAllowedVoice` remains the only gate. Labels carry no provider name.
  4. `agents/tts-router.ts` picks the provider by voice id for calls and voice samples. The pipeline and call controller are unchanged. Deepgram Flux STT is unchanged.
  5. **Deepgram stays the default voice** until `scripts/tts-latency-probe.ts` shows Cartesia's time to first audio and interrupt behaviour are at least as good on the staging network; any default change is a new decision.
- **Voices:** the Indian English voices (Janvi and Devansh, accent `en-IN/indian-english`) and the American/British voices (Skylar, Daniel, Archie) were checked against the live `GET /voices` library on 2026-09-29. Devansh was removed on 2026-11-16 after Cartesia deleted it (404); Janvi is the one Indian English Cartesia voice.
- **Ruled out:** a speech-to-speech model (CLAUDE.md rule: cascaded only); switching STT (no reason to); a per-call provider switch in the pipeline (routing by voice id is enough).
- **Rollback:** unset `CARTESIA_API_KEY`. Cartesia voices disappear from the picker and saved agents fall back to the default Deepgram voice; no data migration.
- **Revisit when:** the probe numbers are in, or the credits end.

---

## ADR-021: Google sign-in via Supabase Auth

**Status:** Accepted
**Date:** 2026-09-29
**Supersedes:** ADR-018 decision 1 (the single `dev-user`) outside development. ADR-018's file-backed store and credential encryption are unchanged.

- **Context:** Milestone 10 needs real accounts before testers outside the team: SECURITY §11–12 require a proven auth provider and per-user data. TECH_STACK and BACKEND_SPEC already name Supabase Auth.
- **Decision:**
  1. **Flow (native, no browser redirect):** the app runs Google Sign-In on the device (`@react-native-google-signin/google-signin`, configured with the Google **Web** OAuth client id as `webClientId`), takes the Google ID token, and calls `supabase.auth.signInWithIdToken({ provider: 'google', token })`. Supabase returns a session; `@supabase/supabase-js` keeps it in `expo-secure-store` (Keychain / Android Keystore, chunked under the store's ~2 KB value limit), refreshes it while the app is in the foreground, and never reads sessions from URLs (`detectSessionInUrl: false`).
  2. **Every `/v1` request** carries `Authorization: Bearer <Supabase access token>`. The gateway (`AUTH_MODE=supabase`, `SUPABASE_URL`) verifies it in an `onRequest` hook before the body is read: signature against the project's JWKS (`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`, cached 10 minutes, refetched for an unknown key id at most every 30 s so rotation works), `alg` ES256 or RS256 only (`none` and HS256 refused), issuer `${SUPABASE_URL}/auth/v1`, audience `authenticated`, `exp`/`nbf` with 30 s skew. The user id is `sub`. Failures: 401 `auth_required` (no token), 401 `auth_invalid` (bad token), 503 `auth_unavailable` (JWKS unreachable: fail closed). `/health/*` is not gated. Call tokens are minted only inside the gated `POST /v1/calls`, for the verified user.
  3. **App:** signed out, the only screens are Sign in (one action, "Continue with Google") and Privacy; the splash stays up until the stored session is read, so protected screens never flash. On 401 `auth_invalid` the API clients refresh the session and retry once (safe: the gateway rejects before any handler runs), then sign out with "Your session ended". Signing out ends a live call first.
  4. **Dev mode:** `AUTH_MODE=dev` (default and only allowed in `CORD_ENV=development`) keeps every request as `dev-user`. The app runs signed out of Supabase when its `EXPO_PUBLIC_SUPABASE_*`/`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` values are not all set (development only; config refuses that elsewhere). Staging and production refuse to start without `AUTH_MODE=supabase` and an https `SUPABASE_URL`.
  5. **Data from the dev-user era** stays under `user_id = dev-user` in `CORD_DATA_DIR`. It is **not migrated** to any signed-in account and no signed-in user can reach it. Delete it on staging with the data folder, or keep it for `AUTH_MODE=dev`.
- **Nonce:** Supabase's nonce check stays on. The free Google Sign-In API used here issues Android ID tokens without a nonce and Twring sends none, which Supabase accepts. The iOS Google SDK adds a nonce the app cannot read, so iOS needs _Skip nonce checks_ or the library's paid Universal Sign-In; decided when iOS sign-in is tested.
- **Amendment 2026-10-20 (owner OK): Skip nonce checks is ON.** The first iPhone TestFlight sign-in failed with "Passed nonce and nonce in id_token should either both exist or not". The owner chose to turn on Supabase's _Skip nonce checks_ (Google provider) so iOS testing could start. Supabase still verifies the Google signature, the audience (our client ids, now including the iOS client `605371988164-38pec6tfak…`) and expiry; what is lost is replay protection for a Google ID token within its one-hour life. Applies to Android too. **Before the App Store release:** move iOS sign-in to the browser OAuth flow (Supabase `signInWithOAuth` with PKCE, which also opens the way to Sign in with Apple, App Store guideline 4.8) and turn the nonce check back on.
- **Amendment 2026-10-20 (later; owner OK): the nonce check is back ON** (plan kept in the private notes).
  - On the iPhone, Google sign-in now runs in Apple's sign-in sheet: Supabase `signInWithOAuth` with PKCE, `expo-web-browser` `openAuthSessionAsync`, and the return address `<scheme>://auth/callback`. ID tokens from the iOS Google SDK are no longer used.
  - Sign in with Apple sits beside it (App Store guideline 4.8): native `expo-apple-authentication`, with a random nonce whose SHA-256 Apple signs and whose raw value Supabase checks.
  - Android keeps the native Google flow, whose tokens carry no nonce, which Supabase accepts.
  - The PKCE challenge is plain, not S256: React Native has no `crypto.subtle`, and adding one would make other code assume full Web Crypto. Apple's sheet returns the code straight to the app. `crypto.getRandomValues` comes from `expo-crypto`, because LiveKit's `registerGlobals` creates a `crypto` without it.
  - Deleting an account made with Apple first ends its Apple sign-in. The gateway's `POST /v1/me/apple-revoke` exchanges a fresh authorization code with the "Twring sign in" key and revokes the token.
  - Tested on iPhone (TestFlight build 8) and Android on 2026-10-20: Google and Apple both signed in after "Skip nonce checks" was turned off.
- **Known limit:** an access token stays valid until it expires (Supabase default 1 hour) even after sign-out elsewhere; the gateway does not call Supabase per request. Revocation is therefore bounded by the token lifetime (SECURITY §12, §21).
- **Ruled out:** the browser OAuth redirect flow (`signInWithOAuth` + deep link: more moving parts, worse UX); verifying with the legacy shared JWT secret (HS256 would put a signing secret on the gateway); calling Supabase `getUser` on every request (latency and a hard dependency per call).
- **Rollback:** `AUTH_MODE=dev` is refused outside development by design, so rolling back means reverting this change and redeploying (the app then stops sending tokens and the gateway treats everyone as `dev-user` again). Data written by signed-in users stays under their Supabase ids and would be unreachable until sign-in returns.
- **Revisit when:** data moves from files to Supabase Postgres with RLS (ADR-018 revisit), or Apple sign-in is needed for the App Store.

---

## ADR-022: Cartesia Janvi is the default voice; per-answer TTS errors

**Status:** Accepted
**Date:** 2026-09-30
**Supersedes:** ADR-020 decision 5 ("Deepgram stays the default voice").

- **Context:** ADR-020 kept Deepgram the default until the latency probe proved Cartesia at least as good on the staging network. The staging run (DEVELOPMENT.md, 2026-09-29, 5×5 sentences) measured first audio p50/p90 of 339/350 ms for Deepgram, 66/75 ms for Cartesia Janvi and 70/83 ms for Skylar, each with a clean cancel (0 bytes after cancel). Two Cartesia weak spots had to be fixed first: idle sockets are closed after 5 minutes, and a per-context error was treated as a broken session.
- **Decision:**
  1. **Default voice (owner decision 2026-09-30):** a new agent created without `voice_id` gets `cartesia-janvi-en` when `CARTESIA_API_KEY` is set, otherwise `flux-haley-en`. `GET /v1/voices` `default_voice_id` reports the same value; the app preselects it. **Existing agents keep their saved voice.** A saved voice no longer on the list still falls back to `flux-haley-en` at call time (Deepgram is always configured).
  2. **Idle keepalive:** Cartesia documents no application-level keepalive (https://docs.cartesia.ai/api-reference/tts/websocket), so the Cartesia session sends a WebSocket ping control frame (RFC 6455 §5.5.2) every 90 s while no generation is active. Pings carry no text and cost nothing. If an idle close still happens, the pipeline's existing reconnect reopens the socket.
  3. **Generation-scoped TTS errors (internal gateway interface, not a phone contract):** `TtsEvent` gains `generation_error` ("this answer failed, the session is fine"). Cartesia emits it for an error naming the active context (e.g. 429, 400). The pipeline fails only that answer through its existing per-answer path (`onSpeech … failed`, with the usual user-safe notice) and does not close the session or spend a reconnect attempt. Session-level errors (auth, socket close, protocol, an error naming no context) keep the `error` event and today's reconnect/fatal behaviour. Deepgram is unchanged.
  4. **Amended 2026-11-16: answers that never make a sound end the call.** When two answers in a row fail with `generation_error` before any of their audio arrived, the pipeline reports a fatal TTS error and the call ends as `voice_failed`, so the phone says the voice isn't available instead of leaving the caller in silence. Audio from any answer resets the count. Cause: Cartesia deleted the Devansh voice, and three calls on a person's own Cartesia key went on with no sound at all (101 generation errors).
- **Ruled out:** proactively reopening the socket before 5 minutes (costs a handshake and risks racing a reply; kept only as the fallback via reconnect); switching every existing agent to Janvi (changes a voice users chose).
- **Rollback:** unset `CARTESIA_API_KEY` (default returns to Haley, Cartesia agents fall back as in ADR-020), or revert this change.
- **Revisit when:** a larger staging sample or tester feedback contradicts the latency or quality result, or Cartesia documents a keepalive message.

---

## ADR-023: Local agent connector (outbound relay)

**Status:** Accepted
**Date:** 2026-09-30

- **Context:** Owner decision (2026-09-30): the beta must let any user connect the agent they already use (Claude Code, Codex, Gemini CLI, Hermes, and so on). Those agents run on the user's computer and have no public address; asking users for a tunnel or a public `wss://` endpoint excludes almost everyone.
- **Decision:**
  1. **`cord-connect`** (working name, one constant: `CONNECTOR_CLI_NAME`; package `apps/connector`) runs on the user's computer and dials **out** to the gateway. No inbound port.
  2. **Pairing:** the signed-in app calls `POST /v1/connectors/pairings` for a one-time code (`XXXX-XXXX`, alphabet without 0/O/1/I/L, 10 minutes, single use, in memory). The connector trades it at `POST /v1/connectors/claim` (the only unauthenticated `/v1` route; rate limited per IP) for a long-lived token (`cct_` + 256 random bits). The gateway stores only its SHA-256, bound to the user and connector id. `GET`/`DELETE /v1/connectors` list and revoke; `DELETE /v1/me/data` revokes too.
  3. **Relay:** `wss://<gateway>/v1/connectors/socket`, token in `Authorization` on the upgrade (checked before any frame). Protocol `cord-relay/1`: the connector's `connector.hello` names its agents; each call is a channel (`channel.open` / `channel.message` / `channel.close`) carrying unchanged `cord-agent/1` frames with the connector as the agent end. One socket per connector (a newer one replaces the older, close 4409); revocation closes with 4403; server pings every 15 s (20 s until 2026-11).
  4. **`cord-connector` saved agents** have `endpoint_url = cord-connector://<connector id>/<local agent id>`. The gateway drives a relay channel with the ordinary `NativeWsAdapter` (a `ws`-shaped channel socket), so handshake, heartbeat, stream guard, size limits, cancel, and "a turn is sent exactly once" apply unchanged. A channel is only opened on a connector owned by the calling user; otherwise, or when the computer is offline, the adapter fails with the new stable code **`agent_offline`** (also a call end reason and a phone error code, `AGENT_OFFLINE`).
  5. **Local adapters** (one module each, one interface): Claude Code (stream-json, read/search tools only by default), ACP (Gemini CLI, Hermes; permission requests denied unless the user allowlists a tool kind), Codex (`codex exec --json`, read-only sandbox), and any command (stdin/stdout). The connector relays text and the agent's own events; it never calls an agent's tools (rule 2).
- **Scaling:** the `connectorId → socket` map is in memory, which fits the single gateway process (BACKEND_SPEC §1). Several gateway processes would need either sticky routing of a user's calls to the process holding their connector, or a pub/sub hop (e.g. Redis) between processes; pairing codes would move to shared storage too.
- **Ruled out:** asking users to expose their agent (tunnels, port forwarding); the gateway calling a local HTTP server; a new agent protocol (the relay reuses `cord-agent/1`).
- **Rollback:** stop mounting `/v1/connectors` (remove `connectors` from `buildApp`); saved `cord-connector` agents then report `agent_offline`.
- **Revisit when:** more than one gateway process is needed, or real-agent testing shows a local adapter's interface has changed.

---

## ADR-024: Agent rings owner (invites, push, resume)

**Status:** Accepted
**Date:** 2026-10-01

- **Context:** Owner goal: "WhatsApp but with agents". A coding agent on the owner's computer needs them (permission, a question, a finished job) and should ring their phone; the owner answers and talks to the same agent session. References for the feel: Callhome's protocol (ring burst, a missed call leaves a voicemail, quick-decline with a reason the agent sees, DND, hang-up marker with a lingering window) and OpenLive's session resume.
- **Decision:**
  1. **Ring:** the connector (connector token, the same Bearer as its socket) calls `POST /v1/connectors/ring` with `{local_agent, reason (1–140, control/bidi characters stripped, never HTML-rendered), session_ref?}`. The gateway resolves the user's saved `cord-connector` agent for that connector and local agent (else 404 `agent_not_saved`) and refuses with 409 `owner_unavailable` (DND or quiet hours), `owner_busy` (in a call), `ring_pending` (one invite at a time per user), or `ring_rate_limited` (over 6 rings per agent per hour). A ring refused with `owner_busy` can wait and ring once after the call (ADR-063). Success is `201 {invite_id, expires_at}`; invite ids are `inv_` + 130 random bits.
  2. **Invites** ring for 30 s and live in a file collection (`ring-invites.json`), so a restart keeps them; on start, stale pending invites become missed. An unanswered invite becomes `missed`, writes a `missed_invite` call-history item with the reason (the phone shows "Missed call · agent: reason"), and sends `cord.ring_cancel`. The connector follows the outcome by long-poll (`GET /v1/connectors/ring/:id?wait=25`) and may cancel (`DELETE`).
  3. **The phone** registers push tokens (`PUT`/`DELETE /v1/me/devices/:deviceId`, at most 5 per user; a token re-registered by another user moves to them), sets `GET`/`PUT /v1/me/ring-settings` (`dnd`, `quiet_hours` with an IANA time zone), and reads, answers, or declines invites (`/v1/invites…`). Answer returns the same body as `POST /v1/calls` and goes through the same rules (one call at a time, daily allowance, computer online); exactly one answer wins (409 `invite_already_handled`), and an answer after expiry is 410 `invite_expired`. A decline stores a short note (`busy`, `outside`, `text`, or ≤ 60 characters) that the connector's long-poll returns.
  4. **The agent speaks first:** the answered call's first user turn is `[The owner answered your call. You rang because: <reason>. Tell them, then let them talk. <STAY_ON_CALL_RULE>]` (every agent learns the hang-up marker this way; Claude Code's voice system prompt and the connector's call preamble say it on every call). `STAY_ON_CALL_RULE` (contracts) lets an agent hang up only after the owner says goodbye or asks it to: delivering its news is not the end of the call (amended 2026-10-08, after Hermes hung up right after giving its result), and `channel.open` carries `resume_ref` so the connector resumes that session (Claude Code `--resume`, `codex exec resume`, ACP `session/load` when advertised). A resume that fails falls back to a new session; the reason line is still sent.
  5. **Push:** FCM HTTP v1, data-only, Android priority HIGH, TTL 30 s, authenticated with the service account in `FCM_SERVICE_ACCOUNT_FILE` (RS256 JWT exchanged at Google's token endpoint, cached until 5 minutes before expiry). Payloads are `cord.ring` and `cord.ring_cancel`, all string values. An `UNREGISTERED` or invalid-token answer deletes that device. Without push configured, rings still create invites (the phone sees them by GET) and the gateway logs `push_unconfigured`.
  6. **Hang-up marker:** agent text containing `⟪hangup⟫` (or `[[hangup]]`) is stripped from speech and display. After that reply has played to the end, the call ends as `agent_hangup` after a 6 s lingering window unless the owner starts speaking. In a chat the marker ends nothing: it is stripped from typed replies, their live partials, delivered results and their pushes (2026-12-26; private chats are sealed, so the server cannot).
  7. **Connector CLI:** `cord-connect ring "<reason>" [--agent] [--session] [--wait]` (works without the daemon running), `ring --from-hook claude|codex`, and `hooks install|uninstall claude|codex` (Claude Code `Notification` hook; Codex `notify` only with `--on-turn-complete`).
     - Amended 2026-12-27 (owner): a hook's ring or message waits until the owner has not responded for about 2 minutes, since a phone ringing beside someone at the computer is a disturbance. The hook returns at once and starts a detached copy of the connector, which watches the size (never the content) of the session's transcript (for an idle prompt, its subagents' files too), or of the Codex thread's file. Any change ends it without a ring. So does the computer having slept past the moment. Without a file to watch it still waits, then rings. If the copy cannot start, nothing rings. Hook lines already installed keep working. Known limits: lines the desktop app adds to a transcript by itself (`pr-link` and the like) can cancel a ring, and a session closed during the wait can still ring once. `ring` and `message` run by hand or by an agent are not delayed.
- **Security:** one user's connector can only reach that user's saved agents and invites; the phone routes are owner-scoped (another user's invite is 404). Push tokens are personal data: never logged, removed with the device or with Delete my data.
- **Ruled out:** a VoIP/ConnectionService full-screen call in the gateway contract (the phone side decides presentation); S2S voice for the opening line (rule 1, the agent itself speaks first).
- **Rollback:** stop passing `ring` to `buildApp`; the connector's ring command then gets 404 and prints it.
- **Revisit when:** more than one gateway process is needed (timers and long-polls are in-process), or iOS needs APNs VoIP pushes.

---

## ADR-025: Computer-first linking

**Status:** Accepted
**Date:** 2026-10-01

### Context

Pairing a computer (ADR-023) started on the phone: it showed `npx cord-connect --code … --server …`,
which the user had to type on the computer. That is a long command with a server URL, the wrong way
round for a consumer ("WhatsApp Web" linking shows the code on the computer and the phone scans it).

### Decision

- `npx cord-connect` with no saved pairing and no `--code` asks the server for a link request
  (`POST /v1/connectors/link-requests`, unauthenticated, rate limited per IP, at most 5 open per IP
  and 1000 in all, 10-minute life) with its host name and detected agents. It gets an 8-character
  code and a secret poll token (32 bytes, stored hashed) and shows the code and a QR code holding
  `cord://link?code=…&server=…`.
- The computer long-polls `GET /v1/connectors/link-requests/:id` with its poll token. The connector
  token is handed out exactly once, on approval; otherwise it hears `expired` or `rejected`.
- The signed-in phone scans (expo-camera) or types the code, reads
  `GET /v1/link-requests/:code` to show "Link <computer>?" and its agents, then approves
  (`POST …/approve`, creating the connector like a claim) or cancels (`POST …/reject`). Wrong codes
  are rate limited per user and per address. Approving is idempotent for the user who approved,
  so a phone whose reply was lost can ask again. The phone then saves the chosen agents with the existing agents API.
- The phone refuses a QR code whose server is not its own API base URL; the code is the only thing
  it would send, but it never sends anything to a server it was not built for.
- The CLI's server defaults to `DEFAULT_SERVER` (`CORD_SERVER` overrides; staging for now).
- The phone-first flow stays as "Other ways to connect".
- After approval the computer prints which account it joined (`owner_name`: the display name, else
  the email masked as `g***@gmail.com`), so a computer linked into someone else's account by a
  photographed QR code is visible at once; `cord-connect --forget` undoes it.
- The approved answer is re-sent to the same poll token for 60 s, so a connection that drops as the
  token is delivered can poll again; other tokens still get 404.
- The computer cancels its own request on Ctrl+C or exit (`DELETE /v1/connectors/link-requests/:id`
  with the poll token). The phone then gets 410 `pairing_invalid` ("That code expired. Run
  cord-connect again."); expired or cancelled codes never count as wrong guesses.
- Per-address limits key IPv6 by /64 (IPv4 and IPv4-mapped by the full address).

### Alternatives

- Keep phone-first only: works, but the typed command is the hardest step of setup.
- Register the `cord://` scheme so the system camera opens the app: more surface (any app or web
  page could fire the link) for little gain over an in-app scanner.

### Consequences

- The app needs the camera permission, used only for scanning; the Android `CAMERA` permission is
  no longer blocked.
- Link requests live in gateway memory like pairing codes: a restart forgets them (the computer
  hears 404 and says to run the command again).

### Migration / rollback

Additive. Rolling back removes the routes; `--code` pairing keeps working.

### Revisit when

More than one gateway process runs (in-memory requests), or the brand domain replaces the staging
default server.

---

## ADR-027: Agents set themselves up

**Status:** Accepted
**Date:** 2026-10-06

### Context

Owner direction (2026-10-06): linking must have zero learning curve, as "one prompt with all
instructions in one shot; I forward it to my agent and it makes itself ready", with no technical
words on the consumer side. Many owners already chat with an agent that can run shell commands on
its own machine (Hermes on Telegram, OpenClaw, a coding agent on a VPS, home server, or laptop).
Scanning a QR code (ADR-025) needs a screen next to the phone, which a VPS does not have.

### Decision

- **"On my computer or server"** opens on **"Send a message to my agent"**. The phone creates a
  phone-first pairing code (`POST /v1/connectors/pairings`, ADR-023: single use, 10 minutes) and
  composes one message for the agent: download `<API base URL>/downloads/cord-connect.mjs` with
  `curl`, run `node cord-connect.mjs setup --code ABCD-EFGH`, and report the last line. The owner
  forwards it with Share or Copy; the phone counts down and waits for the claim, then shows the
  usual agent picker ("Choose your agents") with the machine's name. Scanning (ADR-025) and the
  code-entry wizard stay as secondary links. The command lives only inside the message.
- **The connector ships as one file**, `cord-connect.mjs`, bundled with esbuild
  (`pnpm --filter ./apps/connector bundle`, target node20) and served by Caddy from the Twring server.
  It checks for Node 20+ before anything else and says so in one line.
- **`cord-connect setup [--code]`** pairs (if not already linked), then installs itself as a
  background service running `<node> <this script>` in the current folder with the current PATH:
  a systemd system unit when root, else a systemd user unit (plus `loginctl enable-linger`), else
  a crontab `@reboot` line and a detached start; a LaunchAgent (KeepAlive, RunAtLoad) on macOS; a
  logon Scheduled Task on Windows that runs a hidden launcher which restarts the connector. It
  stops any copy already running for this config (pid file in the config folder), waits up to
  20 s for the running service to write `status.json` saying it is connected, and prints a line
  the agent relays: `Twring is ready. Your phone can call: Hermes. It keeps running in the
background.` or the reason it failed. Running it again replaces what it installed.
  `cord-connect uninstall [--forget]` removes the service (and with `--forget` the link).
- No service file ever holds the token; the service runs the plain daemon, which reads the saved
  pairing (mode 600). As a service (`CORD_CONNECT_SERVICE=1`) it never prompts or shows a QR code.
- **Verification amendments (2026-10-06):** the message's command also passes
  `--server <API base URL>` (the file's own default is the staging server), and the phone makes
  no message from a server URL a shell could misread. The file is a plain-syntax prelude that
  checks the Node version and then compiles the bundled connector held in a string (so the check
  runs on Node 12 to 18 too). `setup` copies the file into the config folder and runs that copy.
  Without a usable pairing the service exits 78, which no service manager restarts (systemd
  `RestartPreventExitStatus=78`, launchd `KeepAlive` on the pairing file's `PathState`, the
  Windows launcher's loop). A pid is stopped only while its command line still runs the recorded
  script.
- **Re-link amendment (2026-10-06):** a machine that is already linked and gets a new `--code`
  claims it with its existing token (`POST /v1/connectors/claim` with
  `Authorization: Bearer cct_…`) instead of silently keeping the old link while the phone waits.
  The gateway accepts it only when the pairing's account owns that connector: it marks the
  pairing claimed by that connector (no new row, no new token), updates the connector's name and
  agents from the body, and answers 200 `{connector_id, reused: true}`. Another account's code
  gets 403 `pairing_other_account` (the code stays open), and setup prints
  `This machine is linked to another Twring account. Run: node cord-connect.mjs uninstall --forget,
then send the message again.` and exits 2; an unknown or revoked token gets 401
  `connector_invalid`; a wrong, used, or expired code 400 `pairing_invalid`. Without a bearer the
  claim is unchanged. The phone's poll then reports that connector and moves to "Choose your
  agents"; agents of that computer already on the phone show checked and locked ("Already on your
  phone"), so none is added twice, and the button reads Continue when nothing is new. Setup's
  claim has a 20 s deadline; the systemd unit uses `WorkingDirectory=-<path>` so a removed folder
  does not stop the service at boot; on macOS without a GUI session (SSH) setup falls back from
  `launchctl bootstrap gui/<uid>` to `user/<uid>`.
- **Plain run amendment (2026-11-27):** the plain `node twring-connect.mjs --code XXXX-XXXX` run
  (the command the app shows) re-links an already linked computer the same way `setup` does, so
  its connector id, token and private-chat key are kept, and prints
  `Linked "<name>" again with your Twring account.` Before, it paired as a new computer and
  overwrote the saved link. Another account's code makes it exit 2 with the uninstall hint, and a
  saved link on another server than `--server` is refused as before. When the server answers
  401 `connector_invalid` (the computer was removed in the app), both the plain run and `setup`
  pair afresh with the same code on that server: the gateway refuses an unknown token before it
  uses the code. An unreadable `config.json` with `--code` is still replaced by a new pairing.

### Security

- The code in the chat message is single use, valid 10 minutes, and links only into the sender's
  account. Anyone who reads the message within those 10 minutes could link **their** machine into
  the owner's account; the phone then shows that machine's name before any agent is added, so the
  owner sees it and can remove it. Chat apps' own storage of the message outlives the code, which
  is harmless once used or expired.
- The service runs as the user who ran setup; it is a root system unit only when setup itself ran
  as root (common on a VPS where the agent is root).
- The agent downloads code from the Twring server over https; the phone only ever builds the URL from
  its own API base URL.

### Alternatives

- A hosted installer script (`curl | sh`): harder to read for the agent, and a second artifact per
  OS. One Node file covers Linux, macOS, and Windows.
- npm (`npx cord-connect`): needs publishing and an npm on the machine; kept for later.

### Consequences

- The gateway host serves `/downloads/cord-connect.mjs` (Caddy); the bundle is rebuilt and copied
  there on each connector release.
- The app gains `expo-clipboard` for Copy; a build without it falls back to the share sheet.
- Only agents the connector knows (Claude Code, Codex, Gemini CLI, Hermes) or `--command` are
  offered; other chat agents need an adapter first.

### Migration / rollback

Additive. Rolling back the phone restores scanning as the first screen; installed services keep
working (they are the plain daemon) and `uninstall` removes them.

### Revisit when

The brand domain replaces the staging server, the connector is published to npm, or a chat agent
we want cannot run Node 20.

---

## ADR template

```md
## ADR-NNN: Title

**Status:** Proposed | Accepted | Superseded
**Date:** YYYY-MM-DD

### Context

### Decision

### Alternatives

### Consequences

### Migration / rollback

### Revisit when
```

## ADR-026: A working agent is not interrupted by more talk

**Status:** Accepted
**Date:** 2026-10-06

### Context

Every committed user turn superseded the turn in progress and cancelled its agent run. When the
agent had already reported tool events, the old text was not merged into the new turn (it may have
acted, so re-sending could replay an action), so the owner's earlier request was simply lost. On a
staging call to Hermes (ACP), the owner talked while Hermes worked: each cancelled prompt was
recorded by Hermes as "not processed", and the owner had to repeat themselves. Rule 5 already
separates audible stop from action cancellation; this decision makes the cancellation side
policy-aware for working agents.

### Decision

- **Agent working and has started a tool (`tool.start`):** a newly committed turn does not cancel
  it. The text is queued and sent as the next turn once the current turn is over (agent done and
  its answer played out or cut). Several queued utterances merge into one, capped at
  `MAX_MERGED_TURN_CHARS` (most recent text kept). The current answer still plays normally. Logged
  as `turn_queued` and `queued_turn_sent`.
  (Amended 2026-11-12, owner decision.) The queue now goes as soon as the agent is done, while its
  answer still plays (`queued_turn_sent` with `early: true`); the next answer waits behind it, so
  nothing overlaps. Words over that first answer cut only the first answer and then join the
  queued request like any keep-talking follow-up; "stop" over it also stops the queued request. The
  queue still waits while the agent has text held behind its answer, an approval is open, or the
  owner is talking.
- **Agent working, no tool started yet:** unchanged. The turn is superseded and its unheard text
  merged ("keep talking"), since nothing has been acted on.
  (Amended 2026-12-24, ADR-060.) Only when the agent has reported nothing at all. Once it has
  reported an activity, its unheard text can't be merged, so the new words queue as they do after a
  tool.
- **Stop request:** a short utterance (at most 4 words) made only of stop words
  (`STOP_REQUEST_WORDS`: the STT interruption keyterms plus `cancel`, `never mind`, `nevermind`,
  `stop it`, `cancel that`), compared case- and punctuation-insensitively, cancels the running turn
  as before (speech cut, run aborted, `cancelTurn`) and drops the queue.
- **Agent speaking:** barge-in is unchanged; speech stops at once. If the agent is still running
  tools after its audio was cut, the committed text follows the queue-or-supersede rule above.
- A queued turn wins over a hang-up marker in the answer just heard: the queued turn is sent and the
  call does not hang up. If the working turn is already done when more talk is committed (its answer
  still playing), the queue and the new text are sent together, superseding the playout.
- The queue is dropped when the call ends (`queued_turn_dropped`).
- If the working turn ends while the owner is talking, the queue waits for them
  (`queued_turn_waiting`): their committed words are sent together with it, speech that turns out
  to be noise sends it alone, floor-control words that are a stop request drop it, and other
  floor-control words send it. Sending it under their words would start a prompt their commit
  cancels a moment later.
- A stop request is never merged ("keep talking") with the unanswered request it cancels; only the
  stop itself is sent.

### Alternatives

- Cancel and merge always: replays possibly non-idempotent actions. Rejected (security stance).
- Send the new text to the agent concurrently: most agents (ACP, Codex, Claude Code) accept one
  prompt per session at a time.

### Consequences

- An agent that asks a question mid-turn and keeps working gets the owner's answer only after its
  turn ends. Agents normally end their turn when they ask.
- The owner's way out of a long task is an explicit "stop" or "cancel".

## ADR-028: No dead air while the agent works

**Status:** Accepted (owner-approved)
**Date:** 2026-10-06

### Context

On a real Hermes call the agent's first word took p50 4–6 s, and 45 s and 132 s on tool-heavy
turns. Twring's own part (text to audio) is about 0.4 s. The owner heard silence and called the call
"very delayed". CLAUDE.md requires that long agent actions do not create dead air, with spoken
bridging only where product rules permit and never fabricated progress. VOICE_ARCHITECTURE §13
said Twring generates no filler; this decision makes a narrow, owner-approved exception.

### Decision

All of this is gateway-side (`conversation/presence.ts`, `ConversationController`), behind
`PRESENCE_CUES` (`on` by default, `off` disables the tone and the progress lines).

- **"Heard you" tone.** When a turn the owner just committed has no agent text 700 ms later
  (`PRESENCE_TONE_AFTER_MS`), the gateway plays one soft tone: two notes, 150 ms, peak -24 dBFS,
  generated in code (`PRESENCE_TONE`). Once per committed turn; never while the agent (or a Twring
  line) is speaking, never while the owner is speaking; not for queued turns or an answered ring's
  opening turn. It is queued on the outgoing audio like TTS, so a barge-in or the agent's first
  words drop it. It opens no speech generation, so it cannot start a barge-in or enter the echo
  window. Logged `presence_tone`.
- **Spoken progress lines.** (Timing amended by ADR-032's 2026-10-24 amendment: the generic line now waits 12 s.) While a turn works and the agent has produced no text for 4 s
  (`PROGRESS_LINE_AFTER_MS`, counted from the commit, its last text, or the end of its last audible
  speech), Twring speaks one line in the agent's voice through the normal TTS path:
  "Still working: <label>." when the open tool or activity has a label safe to speak (lowercase
  first letter, no tool-name shapes, digits, percentages, markup, or words like "almost"/"done"),
  else "Still working on it.". At most every 15 s (`PROGRESS_LINE_REPEAT_MS`), at most 4 per turn
  (`MAX_PROGRESS_LINES`); none in an opening turn's first 2 s (`OPENING_TURN_QUIET_MS`), none
  while anyone speaks (rechecked every `PROGRESS_LINE_RECHECK_MS`), none for a turn the owner
  silenced (barge-in or floor control), none once the agent is done (so none in the hang-up
  linger or a queued-turn handoff). The line is a speech generation like the agent's: echo
  matching covers it, and the owner talking over it stops it under the normal barge-in rules, but
  only the line: the turn keeps working (ADR-026) and its answer still plays. The agent's first
  text cuts the line and starts at once; the two never overlap. Lines are never sent to the agent,
  shown as agent text, or counted as turns or barge-ins. Logged `progress_line` with `label_kind`
  (`tool`, `activity`, `generic`).
  A turn speaks the generic line at most once and speaks a later specific line only when its safe spoken label differs from the last label spoken.
- **"Stop" always cuts a long wait.** A stop request now allows natural phrasing: up to 6 words
  (`MAX_STOP_REQUEST_WORDS`), at least one a stop word (ADR-026), the rest from
  `STOP_FILLER_WORDS` (please, no, ok, okay, just, hey) or the agent's display name ("Hermes,
  stop", "please stop", "no, cancel"; "stop the build after tests" is not one). It cancels the
  running turn whether or not a tool started, silences any line, drops the queue, and **is not
  sent to the agent**: Twring itself says "Okay, stopped." in the agent's voice. "Stop" is not work;
  handed to the agent as a new prompt it starts a new run that may re-plan or resume what it was
  told to stop. A stop request with nothing running is dropped (`stop_request_dropped`).

### Alternatives

- Agent-generated fillers only: most agents send nothing while a tool runs.
- Looping "thinking" audio: lies about activity and tires the ear.
- Sending "stop" to the agent (ADR-026 behaviour): the agent treats it as a new prompt.

### Consequences

- Twring now speaks a few fixed English lines of its own; they are limited to the strings above.
- A bare "wait" with nothing running no longer reaches the agent.
- TTS characters for the lines count in voice usage (they are real synthesis), not in agent turns.

### Amendment (2026-12-29, owner-approved): words that wait are answered

In 14 days of production, 6 of 17 waits after a barge-in whose words were queued behind a working
turn (ADR-026) lasted 10 s or longer, up to 310 s, in full silence, and callers hung up. A turn the
owner talked over got no Twring line at all.

- **The heard-line.** When the owner's words are queued behind a working turn and nothing is heard
  for 3 s (`HEARD_LINE_AFTER_MS`, from their last words), Twring says "Got it, still working on it."
  in the call's language, once per turn, also on a turn they talked over. While anyone speaks, or
  the phone is away, it waits and plays when that is over. During an approval there is none; once
  the approval settles, words still queued get it 3 s later.
- **Something heard first.** If the agent speaks, or another Twring line plays, after those words,
  the heard-line comes only after 45 s of silence since. Text that only the screen shows (a code
  block, a muted answer) is not something heard. If that other line is "Still working on it.", it
  takes the heard-line's place, and the gaps below count from it.
- **Quiet.** Floor-control words ("one second" over the agent, "sorry") stop it. A request queued
  after them is waited for like any other, so it lifts the quiet. A stop request ends the turn.
- **After it, progress lines go on**, though the turn is muted, while the owner's words still wait:
  up to 4 lines that name a new activity, with the gap above, and otherwise "Still working on it."
  45 s after the line before it, then 90 s, then every 180 s (`HEARD_GENERIC_GAPS_MS`). Outside
  English, where activities are not named, only that line. It does not count towards the cap of 4,
  so many quick tools never end in minutes of silence. "Hello?" within 45 s of a line gets the
  tone, not "One moment.".
- Unchanged: the muted answer itself is never spoken, a turn with no heard-line keeps the rules
  above, and a barge-in that was only noise stays silent.
- It is a Twring line like the others: echo-matched, cut by the owner or the agent's first words,
  never sent to the agent, not in captions or the transcript. Logged `heard_line` with `turn_id`,
  `muted` and `queued_turns`.
- `PRESENCE_HEARD` (`on` by default) turns it and the lines after it off; `PRESENCE_CUES=off` does too.

### Amendment (2027-01-01, owner-approved): a long wait is never all silence

In 14 days of production (513 calls) no voice was heard for over 30 s in 96 turns and for over 60 s in
34, up to 589 s. 41 calls ended during a wait of 20 s or more, 37 of them by the person. After one
"Still working on it." a wait in which the caller said nothing got no other line, unless the agent
named new work.

- **"Still working on it." goes on** in every silent turn, not only when words wait: after 12 s of
  silence as before, then 45 s after the line before it, then 90 s, then every 180 s
  (`HEARD_GENERIC_GAPS_MS`). It no longer counts towards the cap of 4, which now ends only lines that
  name an activity. Those keep their rules. Outside English only this line is said.
- Not while the phone is away, during an approval, after the caller talked over the turn or asked for
  quiet, or once the agent is done. A loud room alone does not hold it back.
- "Hello?" brings the line early, and gets only the tone within 45 s of one.
- **Limits.** `AGENT_TURN_MAX_S` is 1800 by default (was 600): staying on the line no longer allows a
  job less time than hanging up does (ADR-030). "About one minute left." is also said before the
  call's or the day's limit ends a call, not only before plan minutes do (ADR-057).
- Logged: `turn_silence` (`silence_max_ms`, turns with 10 s or more of it) and `ended_while_waiting`
  (`quiet_ms`) when a call ends while the agent works and nothing is heard.
- `PRESENCE_LONG_WAIT=off` says the line once, as before. `CALL_LIMIT_WARNING=off` keeps the minute
  warning to plan minutes.

### Amendment (2027-01-02, staging first): the person may hang up, when that is true

Once a call, the second "Still working on it." of a turn is "Still working on it. You can hang up, and
I'll ring you when it's done." ("I'll message you" for someone who chose messages after calls). It is a
promise, so the plain line is said unless all of this holds:

- The person's own agent on a computer that announced `after_call_jobs`. Every connector and Hermes
  plugin that says so also finishes and delivers a call's work after the hang-up (ADR-030, 2027-01-01).
- This turn used a tool, no words of the caller wait behind it, no permission is open, and the call is in
  English. The chat is not private.
- A phone is registered. For a ring also: no Do Not Disturb, no quiet hours now or 30 minutes on, minutes
  left, and the agent's hourly limit not reached.

Whether a ring could come is looked up 3 s before the line; no answer, or one older than 10 s, means the
plain line. The offer is cut by the answer like a line that names an activity. Logged: `offer` on
`progress_line`, and `hang_up_offer_taken` when the caller then ends the call.

Work that runs over 30 minutes or fails after the hang-up leaves a message, not a ring (ADR-030).
`HANG_UP_OFFER_ENABLED` is off by default.

## ADR-029: Approving agent actions on a call (2026-10-06)

- ACP agents can request one pending approval during a live turn; other adapters do not emit approvals in v0.01. The owner decides by a short yes/no voice response or an owner-scoped phone tap. The first decision wins.
- The gateway speaks only fixed phrases: change/delete/read files, run a command, open a web page, or do something that needs your OK. The agent's title and description are shown, never spoken. Unclear speech is not sent to the agent; Twring re-asks once.
- At 120 seconds without an answer, the gateway denies. Call end and turn cancellation also deny. The connected agent remains responsible for executing any approved action.
- **Amended by ADR-047 (2026-11-28):** "other adapters do not emit approvals" no longer holds for Hermes: a linked computer may also ask for an approval in the agent's chat outside a call.
- **Amendment (2026-12-27, owner rule):** a request made during a typed turn, shown as a card in the chat, now rings too: it notifies at once and rings once only if still unanswered after 2 minutes with the chat off screen.

**Amendment (2026-12-30): a spoken yes counts only once the caller heard what is asked.**

- The question's action part (all but its last sentence, how to answer) must have played. The words must
  begin at least 1.2 s after that: speech recognition notices a start late (ADR-015: 750 ms is the
  median), so words that seem to begin right after it began before it. Without a known start, or when the question
  could not be spoken, a yes never approves; the phone's buttons always do.
- For 2 s after speech recognition reconnects a yes does not count for a question heard shortly before:
  it is given the sound it missed then, and those words look new.
- A yes that does not count is asked again, at most three times. Unclear words are asked again once, as
  before. Asking again now says the whole question, so what is allowed is always named.
- A no, a stop, the timeout and a tap work as before.
- **2026-12-31:** a caller who was away and came back hears the question again before a yes counts: it may
  have been asked to an empty room. It is said once their phone plays our audio, or after 2 s.

**Amendment (2026-12-31, on trial): the question says what a command can do.** `APPROVAL_SPOKEN_FACTS`
(`false` by default).

- "Hermes wants to run a command" did not say which one. For `run_command` the question now adds
  fixed sentences before its last one: it runs as administrator, downloads something and runs it, can delete files, is
  more than one command, or is partly missing on the phone (Hermes cuts long titles). When none of the last four
  applies and the command is plain words only (no option, quote or sign, which could run something else), a known program
  is named with its first word from our own list ("It starts with git push.").
- The agent's text is still never spoken: it only picks sentences. What is not recognised adds nothing, so a
  disguised command gets the plain question, never a calmer one. A harmless command may get a warning too much.
- Overwriting a file (`>`) is not named. The log has the names of the sentences, never the command.

## ADR-030: A call continues the agent's conversation; work outlives the call (2026-10-08)

**Status:** Accepted (owner-approved: "fix it", after a real Hermes call)
**Date:** 2026-10-08

### Context

On a 4.5-minute call with Hermes (staging, 2026-10-08) the owner asked for a task to be done after
the call, then hung up while Hermes was working. The work stopped and no result arrived; on the
next call Hermes did not remember the request. The same agent in Telegram is fast and remembers.

The cause was the connector: every call created a new adapter, so a new `hermes acp` process and a
new session (cold start, empty memory), and the call's end closed the adapter, which cancelled
the running prompt and killed the process. Only an answered ring tried to resume a session.

Answering a ring also felt slow: the agent's opening words needed several seconds, so the owner's
"hello" talked over them.

### Decision

**The connector keeps one adapter per agent, across calls** (`pool.ts`):

- A call reuses the agent's live adapter: the same process and the same session, so the agent
  remembers earlier calls and starts warm.
- An idle adapter (no call, no running turn) closes after 30 minutes.
- The session reference is saved per agent (`sessions.json` beside the pairing, mode 600). A new
  adapter, after an idle close or a connector restart, resumes it where the agent supports that
  (ACP `session/load`), else starts a new session.

**Amendment (2026-10-19):** The owner can start a new conversation per connector agent. The
gateway persists that request and sends `fresh_session` on the next channel open. The connector
forgets the saved session and does not cut a running turn.

- Turns on one adapter run one at a time: a call's turn waits for a still-running background turn.

**Hanging up does not cancel the agent's work:**

- When a call ends (or the relay drops) during a turn the owner did not stop, the turn is detached.
  It keeps running for up to 30 minutes, pending approvals are denied (ADR-029: no approval
  without the owner), and its text is collected.
- When it finishes with text, the connector rings the owner (ADR-024). The reason is the reply's
  first sentence (sanitized, at most 140 characters), and the session reference is attached so
  answering continues the same conversation.
- No ring while a call to that agent is open (the agent already has the result in its session),
  for an empty reply, or for a turn that failed or was cancelled.
- An explicit "stop" or "cancel" from the owner still cancels at once (ADR-026).
- The call preamble tells the agent that if the call ends mid-task it should finish, and that its
  final reply reaches the owner as a call.

**An answered ring opens at once:** the gateway speaks the agent's own ring message in the agent's
voice as soon as the call is ready. The opening turn tells the agent that this was already said,
so it continues from there without repeating it.

### Consequences

- Calls and the agent's other conversations stay separate (Telegram is Hermes's own channel), but
  every Twring call to an agent is one continuing conversation.
- A warm agent process stays alive up to 30 minutes after a call (memory and CPU on the owner's
  machine).
- A background result can ring the owner up to ADR-024's ring limits; a missed ring shows on Home
  with Call back, so the result is never lost.
- The agent's own thinking time is unchanged. A warm, continuing session removes the per-call cold
  start, but a tool-heavy turn still takes as long as the agent takes.
- Amended 2026-10-13 (phone test): only work rings back. A call turn still running at hang-up is
  delivered only if it used a tool or ran 15 s or more after the call ended. A goodbye ("Okay,
  bye! ⟪hangup⟫") is talk; it is dropped, so it can't start a loop of ring-backs. Hang-up markers
  are removed before a result is saved as a chat message.
- Amended 2027-01-01 (nothing gets lost after hang-up). This replaces "no ring ... for a turn that
  failed" and "no ring while a call to that agent is open" above with a quiet chat message:
  - Work from a call that fails after the call, or that the 30 minute limit stops, leaves one chat
    message (origin `text_turn`, so never a ring): what it had said since the hang-up, then a fixed
    line. The agent's own error is never in it. A turn the owner stopped, talk, and typed turns leave
    none.
  - A turn is also work when the caller had waited 15 s or more without a word of answer at the
    hang-up. Once the answer had begun, its tail still does not ring.
  - If the owner has called back, the result is saved in the chat as `text_turn` instead of dropped.
    A server without messages still drops it: there is no ring over a call.
  - While the link is down a result waits in the connector's outbox until the next `connector.ready`.
  - In the Hermes plugin, Hermes itself tells the owner when a run fails, so the plugin adds no line:
    it only saves the words a failed run had brought. A failure that Hermes words as its answer is
    told apart by its `on_session_end` hook (`failed`) and is a message too. Hermes's status notes
    ("Waiting for network") are never part of an answer.

---

## ADR-031: Chats store conversation text (2026-10-13)

**Status:** Accepted (owner decisions, 2026-10-12; plan kept in the private notes)

### Context

Twring becomes a permanent channel per agent: you type to an agent, call it from the same chat, and its results land there. Until now the gateway stored no conversation text ("store less", SECURITY §23), and a background result reached the owner only as a ring; if the ring was refused or missed, only its first sentence survived.

### Decision

- One chat (thread) per user and saved agent. Typed messages and the agent's written replies are stored, sealed with AES-256-GCM under a key derived from the credential key, in `threads.db` (SQLite through `node:sqlite`) on the gateway host.
- Calls appear in the chat as a card only (length, outcome): no call transcript and no audio are stored (owner decision). Amended by ADR-050: a person who turns call transcripts on gets what was said on the card.
- Messages are kept until the owner clears the chat, deletes the agent, or deletes their data; at most 2,000 per agent.
- A typed message runs as one turn with `surface: 'text'` in the same agent session calls use (the connector pool, ADR-030). The gateway is the only entry for typed turns, at most one turn per agent (a declared command may run beside it, ADR-065); a turn that may have reached the agent is never resent (a restart marks it interrupted).
- Behind `THREADS_ENABLED` (default off) until the owner turns it on in production.

### Alternatives

- A Hermes-native channel first: two execution owners for one conversation. Rejected (plan §2).
- JSON collections: they rewrite the whole file on every change. Rejected for messages.
- Postgres now: a new service for a single-process gateway. Deferred until a second gateway process or server-side search.

### Consequences

- The privacy notice, the Data safety answers and SECURITY §9 now describe stored chats.
- Backups of `/var/lib/cord` hold sealed chat bodies; copy `threads.db` with SQLite's own backup, not a plain file copy, while the gateway runs.

### Migration / rollback

Additive. Turning `THREADS_ENABLED` off unmounts the routes and stops the service; `threads.db` stays on disk until deleted.

### Revisit when

A second gateway process is needed, or chats need server-side search.

## ADR-032: A short spoken acknowledgement while the agent is still silent (2026-10-23)

**Status:** Accepted (owner-approved: "Yes, add it")
**Date:** 2026-10-23

### Context

Production numbers for the 7 days to 2026-10-23 (222 turns): the agent's first text arrives p50 2.5 s
and p90 11.3 s after the owner's turn is committed; Twring turns that text into audio in p50 76 ms.
The wait people hear is the agent thinking, which Twring cannot shorten. ADR-028 already gives a soft
tone at 700 ms and a spoken "Still working" line at 4 s; between them the owner hears nothing they
recognise as an answer, and a call with a person never has that gap.

### Decision

- When an owner turn has no agent text 1.5 s after it was committed (`ACK_LINE_AFTER_MS`), Twring
  speaks one short line in the agent's voice: "Okay, one moment.", "Sure, let me see." or "Right,
  let me think." (`ACK_LINES`), taking turns through the call so two in a row never match.
- The lines acknowledge only; they never claim progress or describe the work. None is a
  stop-talking phrase ("one second", "hold on": ADR-017), so an echo of one cannot read as the
  owner asking to wait.
- Once per request: a turn that follows an acknowledged turn the owner has not heard answered
  (keep talking, merged or not) gets none. None for an answered ring's opening turn or a queued turn
  (ADR-026), none while an approval waits (ADR-029), none while anyone is speaking or another line
  plays. A moment missed is not made up later.
- It is a Twring line like ADR-028's: echo-matched, cut by a barge-in, never sent to the agent,
  shown as agent text or counted as a turn. The agent's first words cut it and start at once.
- Twring's lines (this one and ADR-028's) stay in the echo window for `ECHO_TAIL_MS` (1 s) after
  they end, not the 500 ms of a finished answer: a working turn is still open behind them.
- Twring's lines are timed from when they start, so `tts_first_audio` stays the agent's figure.
- It does not move the 4 s progress line, which still counts from the commit.
- Logged `ack_line` (with its `generation_id`); a cut line logs `presence_cue_cut` with
  `kind: 'ack'` and `played_ms`, so how often and how far in it is cut can be measured.
- `PRESENCE_ACK` (`on` by default) turns it off; `PRESENCE_CUES=off` turns it off too.

### Alternatives

- Do nothing: the measured gap is the agent's, and it is felt on most turns.
- Only the tone: ADR-028 has it; it reads as a sound, not as being heard.
- A filler model that writes a reply-specific opener: a second model speaking for the agent, against
  "voice is I/O, not intelligence".

### Consequences

- Twring speaks three more fixed English lines of its own; TTS characters for them count in voice
  usage.
- The line is about a second of audio, heard from about 1.6 s to 2.7 s. With the agent's first
  text at p50 2.5 s, roughly half of acknowledged turns hear it cut part way ("Okay, one mo-") before
  the answer. The owner asked for the cut; `played_ms` shows the real rate, and letting a nearly
  finished line end before the answer is the change to consider if it sounds abrupt.

### Migration / rollback

Set `PRESENCE_ACK=off` in `gateway.env` and restart the gateway.

### Revisit when

Agents' first text is usually under 1.5 s, or owners report the line as noise.

### Amendment (2026-10-24, owner-approved after the first day live)

The owner heard the lines as noise once agents answered faster (first text p50 2.9 s): "One
moment" was followed about 2 s later by "Still working on it", and 10 of 16 lines were cut part way.
Owner's rules: keep "One moment" / "Let me think" where it is; no "Still working on it" right after
it; keep "Still working: <what it is doing>" when the agent really works; "Still working on it" only
in a long silence.

- The generic line ("Still working on it.") now waits for 12 s of silence
  (`GENERIC_PROGRESS_LINE_AFTER_MS`); a line naming a real activity still comes at 4 s, and an
  activity that starts later is said when it starts.
- A Twring line (acknowledgement or progress) with at most 500 ms left (`CUE_FINISH_GRACE_MS`) now
  finishes before the agent's first words, which wait for it (at most 700 ms, then the line is cut
  as before). A line further from its end is still cut at once. Approval prompts and "Okay,
  stopped." are unchanged.
- "One moment" counts as speech the owner heard: a line about a real activity comes 4 s after it
  ends, and the generic line 12 s after it.
- `turn_committed` now logs `speech_ms` (from the start of speech to the commit) and `quiet_ms` (how
  long the words had stopped changing), and the runtime logs `caller_audio_stalled` /
  `caller_audio_resumed` when a caller's audio stops arriving for 5 s mid-call (not while muted or
  while the gateway reconnects).

### Amendment (2026-11-23): only when the wait will be long

Production: the agent's first text now arrives at about p50 2.5 s, so the 1.5 s line played on most
turns and was usually cut by the answer a moment later. The owner heard it as an interruption
(2026-10-24, again 2026-11-23).

- Per call, Twring keeps the agent's first-text latency (committed turn to first agent text) of its
  last 3 turns that produced text; failed or superseded turns with no text are not counted. The
  expected wait is their median.
- No history yet (the call's first owner turn): the line comes at 2.5 s (`ACK_LINE_FIRST_AFTER_MS`)
  instead of 1.5 s.
- With history: an expected wait under 4 s (`ACK_EXPECTED_WAIT_MS`) means no line for that turn,
  logged `ack_skipped` with `turn_id` and `expected_ms`; otherwise the line comes at 1.5 s as before.
- The tone, the progress lines, approvals and every other rule above are unchanged.

A related change the same day: when the agent's stream fails after part of its answer was already
spoken or queued, Twring says one short line in the call's language once that part has played
("I lost the rest of that answer."), logged `agent_reply_broken`. It says nothing about the agent's
work, is played like the other Twring lines (echo-matched, barge-in-able, never sent to the agent),
and is skipped if the owner talked over the answer. A failure before any answer is unchanged.

Changed 2026-12-25: when the agent runs out of time before any answer, Twring says so in the call's
language ("I didn't get an answer in time. You can ask me again."), logged `no_answer_line`.
Before, only the screen said it, and a caller waited 100 s in silence. The same rules apply: played
like the other Twring lines, never sent to the agent, skipped while the owner is talking.

Changed 2026-12-27: the same now holds when the agent fails before any answer ("Something went wrong
and I couldn't answer. You can ask me again."), which replaces "A failure before any answer is
unchanged" above. In production 43 such failures in 11 days were followed by silence.
`no_answer_line` carries `reason`: `timeout` or `failed`. Either line waits for a noise, or another
Twring line, to end; the caller's next words drop it. A failure is not announced after the caller
(or the approval timeout) refused the agent's request, or when the agent asked to hang up.

### Amendment (2027-01-01, owner-approved): one fixed moment, and heard to its end

The median of the last 3 waits misled the rule: one slow first answer (5.8 s) put "one moment" at 1.5 s
in the next two turns, whose answers came at 1.7 and 2.4 s and cut it. In production 67 of 642 lines
were cut by the answer. On the same 1,831 measured waits, always 5 s gives 782 lines instead of 1,038,
and every wait over 6 s still gets one.

- The line comes 5 s after the turn is committed (`PRESENCE_ACK_AFTER_MS`), whatever earlier answers
  took; a wait shorter than that gets only the tone. Not after a line about the work in that turn.
- An answer that arrives before the line is audible drops it: nothing of it is heard.
- Once it is audible, the answer waits for its end, at most 2 s (`CUE_WHOLE_MAX_MS`). The same holds
  for "Still working on it." and the heard-line. A line that names an activity can be long: it keeps
  the 500 ms rule. Barge-in and "stop" cut any line at once, as before.
- If the agent fails while it is heard, it ends and the line about the failure follows.
- `PRESENCE_ACK_AFTER_MS=0` restores the rules above.

### Amendment (2026-12-29, owner-approved): say why the agent failed

"Something went wrong" left callers asking again and again for something only they could fix.

- **A closed list.** `agentFailureReason` (`packages/contracts/src/agent.ts`) turns a stable code into
  one of five reasons: `sign_in_expired`, `usage_limit`, `agent_not_running`, `computer_offline`,
  `provider_error`. Only these reach the voice, the phone and the new log field. An agent's own text
  is never spoken or shown. An unknown code, or one that could mean two things, keeps the general line.
- **Reasons that speak of "your computer"** are used only for an agent that runs there
  (`cord-connector`), and never to someone it is shared with: they hear the general line. `usage_limit` and `provider_error` hold for any agent that sends
  `agent_usage_limit` or `agent_provider_error`.
- **One line per failed turn**, in the call's language, in place of the general line, and also in
  place of "I lost the rest of that answer." when part of it was heard. A timeout keeps its own line.
  When the line is said is as above. New: a failure after part of an answer now also waits out a
  noise instead of staying silent. Words queued behind the failed turn are sent, with no line between.
- **The notice** to the phone keeps its four codes and gains an optional `reason`. Apps built before
  it drop the field; a value an app does not know counts as absent.
- **What each agent can report.** Claude Code: sign-in, usage limit, AI service problem (from the
  `error` and `api_error_status` fields of its own error lines, captured from 2.1.332), not started.
  An OpenAI-compatible agent on the computer: HTTP 429 (usage limit) and 5xx (AI service problem). Codex: only
  "not found" (`codex exec --json` defines no codes for the rest). ACP: not started. Hermes and other
  agents: nothing yet. Any agent on a computer: the computer went away.
- Left general on purpose: Claude Code's `server_error` without a status (the computer may have no
  internet), `model_not_found` (a setting) and `invalid_request`; being out of credit (`billing_error`,
  "requires usage credits", HTTP 402, a 429 with `insufficient_quota`), because waiting does not help;
  a missing or refused API key and any 401 or 403 that is not Claude Code's own sign-in, because
  signing in does not help; an agent its computer no longer offers (`agent_not_on_computer`).
- Logged: `why` on `no_answer_line`; `reply_broken_line` when the line follows part of an answer.

## ADR-033: Open source for adoption, subscriptions for revenue (2026-10-27)

**Status:** Accepted (owner-approved: "yes add it to the ADR")
**Date:** 2026-10-27

### Context

People who run agents (Hermes, Claude Code, Codex) often already rent a VPS or a cloud sandbox, and
some already run their own speech models. They want Twring next to their agent, with their own
audio server and speech engines. The market pattern is to open-source for adoption with some
limits, while most users pay for the hosted service because self-hosting feels too complicated.
Two things tie a Twring install to us today: sign-in (our Supabase project) and rings on a locked
phone (Apple and Google deliver push only to our app, with our keys).

### Decision

- **License:** the server (gateway) is open source under **AGPL-3.0**: anyone can self-host it, and
  a hosted copy someone else sells must publish its changes. The phone app and the computer tool
  stay open too (license to choose before publishing; Apache-2.0 preferred). Adoption comes first.
- **Three ways to use Twring, one app:**

  | Who                                                               | Download | What they pay                                                                                                                                                         |
  | ----------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Subscription (hosted Twring)                                      | Free     | A monthly plan with included voice minutes, then per use                                                                                                              |
  | BYOK (hosted Twring, their own speech keys)                       | Free     | Dropped 2026-12-09: own keys are self-host only (ADR-055); no unlock                                                                                                  |
  | Self-hosted (their own server, LiveKit, speech-to-text and voice) | Free     | Free now; a possible later yearly charge for app upkeep and the ring service, sold on twring.com only, never in the apps (amended 2026-10-29 and 2026-12-09, ADR-034) |

- **The app is free to download for everyone.** App Store and Play charge one price per app, so the
  difference is an in-app purchase: "Use my own server / my own keys" unlocks self-hosted and BYOK
  modes. Without it the app connects only to Twring's servers. Subscriptions and unlocks are
  digital, so they go through Apple and Google billing (15% for small businesses and on Google
  subscriptions, 30% on Apple above US$1M a year); web payment links only where a store allows them.
  Amended 2026-12-09 (owner): there is no in-app unlock. "Use my own server" is free in the app,
  with no purchase, and BYOK on hosted Twring is dropped (own keys are self-host only, ADR-055).
  Store billing is only for hosted Twring's plans; anything sold for self-hosting is sold on
  twring.com only, never in the apps, and its notice goes by email only.
- **BYOK keeps the full app:** calls, rings, chats, files, approvals. Only the speech bill moves.
- **Limits live in the cloud, never in the code.** Self-hosted chats and approvals, and calls on a
  server's own audio, work without Twring. The natural limit is the **ring relay**: rings and
  notifications to a locked phone go through a relay Twring runs, covered by a possible later
  yearly charge sold on twring.com only (amended 2026-10-29 and 2026-12-09, ADR-034; free now).
  Calls through Twring's audio service need the relay too. Cloud speech as a fallback for their own
  engines may be billed by use.
- **Self-hosting must feel simple** even if few use it: one `docker compose up` (gateway, LiveKit,
  optional Kokoro or Piper voice and Whisper or Parakeet speech-to-text), the app pairs with the
  server by scanning a QR code, and agents that already run speech models can be pointed to with one
  setting. Local engines ship with a one-command latency check, because small CPU-only servers will
  answer and stop more slowly than Deepgram.
- **An open app can be rebuilt without the unlock.** Accepted: people who rebuild it are the
  builders who spread Twring.

### Consequences

- Self-hosted Twring needs its own sign-in (an admin token or a one-time pairing code) instead of our
  Supabase project, and a server-address setting in the app.
- The ring relay becomes a product: per-install keys, the yearly charge, abuse limits.
  Amended 2026-10-29 (ADR-034): each install has a relay key with a `paid_until` date and a verified
  email address; the yearly charge extends `paid_until`. Amended 2026-12-09
  (ADR-034): self-hosting is free now; a future yearly charge is sold only on twring.com, with at
  least 30 days' notice by email.
- Speech providers stay swappable behind adapters (ADR-004, ADR-020); BYOK stores each person's speech keys encrypted
  like agent keys and never logs them.
- Billing arrives with the first paid tier: store subscriptions and the unlock, plus usage metering
  for minutes and rings.

### Order

1. BYOK on hosted Twring (smallest change, first revenue, proves the speech adapters).
2. The self-host kit: Docker Compose, own sign-in, QR pairing in the app, the ring relay.
3. Open the repository: scan the git history for secrets, write a real self-hosting guide, publish
   under AGPL-3.0.

### Still open

Subscription and unlock prices, the BYOK platform fee, and the self-hosted yearly price
(the app and computer tool license: Apache-2.0, ADR-035).

### Revisit when

Self-hosted installs grow without paid add-ons, or the stores change their rules on in-app unlocks
or web payment links.

## ADR-034: Self-host kit: one image, pairing mode, ring relay (2026-10-29)

**Status:** Accepted (rulings taken during the build on the owner's behalf; record in
`.superpowers/sdd/2026-10-29-self-host-kit-server/progress.md`)
**Date:** 2026-10-29

### Context

ADR-033 chose to let people run Twring on their own server. The kit has to install in one command,
work with the same app, keep calls and chats on that server, and still ring a locked phone, which
only Twring's app keys can do.

### Decision

- **One image, a self-hosted mode.** The gateway image runs hosted or self-hosted by config. The
  server address is `CORD_PUBLIC_URL` (https required in production); the installer's own inputs
  never reach the gateway config. The server's own Deepgram or xAI key drives speech; on an
  xAI-only server, people's own keys still win per side and only voices nobody can speak fall back
  to the server's xAI voice.
- **Sign-in by QR pairing.** No Supabase: a one-time pairing code (QR) makes a person and a device.
  People, devices and spaces with admin and member roles; a removed device gets `device_removed`
  (401), member-only refusals `forbidden` (403), and the last admin cannot be removed (`last_admin`,
  409), though they may delete their own data (the shell can mint a new admin). Removing a person
  revokes their connectors, rings and devices; `?purge=1` runs Delete my data for them. Admin
  commands use a separate local admin listener, reached through the `twring` command.
- **Shared agents, private sessions.** A server agent is shared per space. Each non-owner caller
  gets an opaque `session_scope` (HKDF of the credentials key and the person id); a computer that
  advertises `scoped_sessions` keeps one agent session per person, and an outdated computer link
  refuses members. Approval prompts during a member's turn are auto-denied: only the person whose
  computer runs the agent can approve its actions. The agent's own memory
  on its computer is shared and is disclosed to operators.
- **The yearly charge.** Self-hosting may later have a yearly charge that pays for the ring relay
  and app upkeep. Amended 2026-12-09 (owner): self-host is free now; a future yearly charge is sold
  only on twring.com, never in the apps, with at least 30 days' notice by email; no founder or
  lifetime deal for self-host. Nothing is charged without the person's OK. It extends the install's
  `paid_until`. Without it (or without a confirmed email after 7 days) rings pause, and so do calls
  through Twring's audio service; chats and calls on a server's own audio keep working while the
  app is open.
- **Call audio is the server's own.** Amended 2026-12-31 (owner): Twring's audio service is not open,
  so the installer never chooses it. With 7881 and 7882 closed it still sets up the server's own
  audio and says calls start once they are open. `twring audio own` moves a server that was set up
  for Twring's audio, keeping its data. Behind `TWRING_PUBLIC_URL` (a sandbox, or another web server)
  rings and chats work and calls do not. Revisit with the plan for a machine per user.
- **Ring relay.** Rings and notifications for every self-hosted server go through a relay Twring
  runs (`relay.twring.com`). Each install registers with a server key, gets a relay key (stored
  hashed) and must verify an email; a 7-day grace covers the unverified start. Calls to the relay
  carry single-use signed proofs; phones get device tickets; relay handles are bound to one
  install and one device (duplicates refused). Notification contents are sealed on the server for
  the receiving device and the relay cannot read them. Sends that can never succeed return the
  outcome `unsupported` and are not retried; limits are per install, per handle and per push token,
  in the hosted token formats, with ring TTL capped at 60 s. Ring service state `unknown` is shown
  before the relay has answered. The relay uses its own Resend key and versioned SQLite migrations.
- **Audio.** A server with its media ports open runs its own LiveKit. Otherwise (most sandboxes)
  calls use Twring's LiveKit through the relay: short tokens, distinct refusal codes (paused,
  expired, limit) mapped to plain app copy, and minutes settled by LiveKit webhooks
  (`room_finished`), never by the server's word.
- **Deletion and retention.** `DELETE /v1/installs/self` (relay key) deletes an install with its
  phones, usage and audio records; `twring uninstall` calls it first (best effort, then points to
  support). Per-call audio records are pruned 90 days after the call ends.
- **Reachability probe.** The relay checks only the install's registered address (from its own
  `GET /v1/ip` or the domain given), HTTPS only on port 443, with a per-IP cap and fixed-time
  failure replies, so it cannot be used to scan other hosts.
- **Installer.** `curl -fsSL https://twring.com/install.sh | sh`: never installs Docker or pipes
  another script, uses digest-pinned images and a checksummed kit (`selfhost/versions.json`),
  keeps secrets out of command lines (use `sudo -E` with exported settings), writes keys into the
  data volume owned by uid 10001, links agents as the invoking user (never root silently), and
  leaves `TRUST_PROXY` unset in sandboxes unless `TWRING_TRUSTED_PROXIES` is given.

### Consequences

- Contracts gained `device_removed`, `forbidden`, `last_admin`, push outcome `unsupported` and ring
  service state `unknown`; paired-device routes live under `/v1/me/paired-devices/...`, and the
  hosted push-token routes answer 404 in self-hosted mode.
- Rotating `CORD_CREDENTIALS_KEY` starts members on new agent sessions.
- `/v1/server` `ring_service` gains state `unregistered` (no `paid_until`) when the relay answers
  401: the registration was deleted (often `twring uninstall` on a machine the server moved from).
  The gateway logs a warning at most hourly; `twring register` registers the same server key again.
  The relay keeps only a SHA-256 of each address in `email_sends`, pruned after a day.
  Amended 2026-12-31: these stay when a server deletes itself (before, they went with it), so that
  registering again does not reset the email limits. A privacy request to Twring drops them at once.
- Twring operates the relay and its LiveKit webhooks; a missing webhook logs
  `audio_webhooks_missing`.
- The app side (pairing, "Use my own server", the yearly charge) is Plan B, coming with the app
  update; the kit is announced when it ships.
  Amended 2026-12-09 (owner): the app side has no purchase; any yearly charge is sold on
  twring.com only (see ADR-033).

### Revisit when

The relay needs a second region, or self-hosters ask for HTTPS on a port other than 443.

**Amendment (2026-12-30):** removing one phone ends its person's live calls and closes their chat sockets
with 4401. Neither knows which phone it is on, so all of that person's end; their other phones connect
again at once, the removed one is refused, one whose connection was being set up meanwhile included. Before, a lost phone kept an open call and chat socket.

## ADR-035: Open-source layout (2026-11-03)

**Status:** Accepted (owner decisions, 2026-11-03)

### Decision

- The public repository `saasagelabs/twring` starts from a fresh history; the earlier history stays private as `saasagelabs/twring-history`.
- Licenses by folder: the server (`apps/gateway`), the ring relay (`apps/relay`), the self-host kit (`deploy/selfhost`) and `supabase/` are AGPL-3.0-only; the phone app, the computer tool, shared packages, the skill, examples, the site, docs and tooling are Apache-2.0; the site's fonts are OFL-1.1. `LICENSING.md` maps folders to licenses. (2026-11-26: renamed from `LICENSE.md`, and the root `LICENSE` now holds the Apache-2.0 text, so GitHub detects an OSI license for the repository; each AGPL-3.0 folder, `supabase/` included, has its own `LICENSE`. The licenses themselves did not change.)
- Contributions are signed off under the Developer Certificate of Origin; there is no contributor license agreement.
- Internal planning notes and the operations scripts and docs for Twring's own servers stay private.
- The Twring name, logo and icons are not licensed with the code (`TRADEMARKS.md`).
- Development happens in the public repository; the private notes live beside it in a git-ignored `private/` checkout.

### Consequences

- Contributions merged under DCO stay under their folder's license; a contributor agreement, if ever wanted, applies only to later contributions.
- Public CI runs on free GitHub Actions minutes.

## ADR-036: Per-person speaking language (2026-11-17)

**Status:** Accepted (owner decision, 2026-11-17)

### Decision

- Each person picks the language they speak: one of `en es fr de hi ru pt ja it nl`, the languages
  Deepgram `flux-general-multi` hears. It is stored per person (`languages.json`,
  `GET/PUT /v1/me/language`) and carried on the resolved speech of every call and voice note.
- Hearing is per person: English speakers stay on the configured English model and hints; only a
  non-English speaker is heard by `flux-general-multi` with their language as the hint. Multi costs
  $0.0078/min against $0.0065/min for English, so only the people who need it pay for it. Voice
  notes use `nova-3` with the person's language; xAI gets the language instead of `en`.
- Cartesia and Grok voices speak all ten languages. Deepgram voices speak English only, so a
  non-English speaker whose agent uses a Deepgram voice is spoken by the default Cartesia voice when
  Cartesia is available, else by the Deepgram voice as before. Voice samples stay in English.
- The connected agent is unchanged: it gets the text the person said and answers however it likes
  (voice is I/O, not intelligence).
- A missing or unreadable language reads as English: language never fails a call.
- Indonesian is a trial language on top of these ten, off by default (ADR-059).

### Consequences

- English speakers see no change: same models, hints, voices and provider requests.
- Twring's own spoken lines and spoken approvals in other languages come in a later change.

## ADR-037: A person's own voice key fails over except on a refusal (2026-11-17)

**Status:** Accepted (owner decision, 2026-11-17)

### Context

A call whose voice ran on the person's own key never moved to another voice: any failure left the
caller in silence until the call ended after two silent answers. On 2026-11-17 one person's own
Cartesia account answered 404 for the default voice (the same voice works on Twring's account), and
five calls in a row went silent while the phone said Twring's voice service was down.

### Decision

- A call voice on the person's own key fails over like one on Twring's key, with one exception: a
  refused key (`auth_failed`: 401, 402, 403) still ends the call, so the phone says the key was
  refused and the person can fix it.
- The fallback is the default voice of the other provider, on the person's own key for it when they
  saved one, else on Twring's.
- An answer the provider rejects because it cannot find the voice (404) now moves the call to the
  fallback too, on any key: every later answer would fail the same way. Other failed answers stay
  as they were (that answer is lost; two silent answers in a row end the call).
- Voice notes and Listen are unchanged: a refused own key there still stops without another voice.

### Consequences

- Some minutes of a person on their own keys may be spoken on Twring's account (only when they have
  no own key for the fallback provider). The failover is logged as `tts_failover` with `own_key`.

### Amendment (2026-11-24): the voice changes only when the primary is unusable

Following livekit/agents `tts/fallback_adapter.py` and pipecat `service_switcher.py`:

- A dropped primary session (any recoverable error, including Deepgram's unconfirmed Interrupt after
  a barge-in) is reopened on the primary for every caller, not only non-English ones. The call
  moves to the backup for good only when the primary cannot be opened, an error no reconnect
  cures, or a missing voice (404).
- One answer the primary cannot speak and the pipeline will not retry (a 429, the failed one-shot
  retry, or a retry that made no sound within 5 s of its last text) is spoken from its start on the
  backup; the next answer is the primary's again (`tts_primary_restored` once it speaks). The call
  ends as voice_failed only when the backup fails the answers too. An answer that made a sound is
  never moved.
- An answer whose voice fails after it began plays out what arrived, then Twring says the rest was
  lost (the #85 line), unless the owner is talking.
- Provider handshakes time out after 5 s, onto the reconnect schedule.

## ADR-038: An answer cut off by a voice drop goes on after the reconnect (2026-11-17)

### Context

On 2026-11-17 a Spanish speaker's 40 s wait for their agent ended with 4 s of the answer: the
voice connection dropped, the rest of the answer was thrown away, and they sat in silence for 84 s.
The call then moved to the Deepgram backup voice, which speaks English only (ADR-036), so their
Spanish answers were read by an English voice for the rest of the call.

### Decision

- When the voice connection drops while an answer is still arriving, the answer waits for the
  reconnect instead of failing. Once the voice is back it goes on from the start of the sentence
  the caller was hearing, judged conservatively from the audio already played (a short repeat is
  better than skipped words). An answer already delivered in full plays out untouched.
- Text that arrives during the reconnect, and an answer that starts during it, wait for it too.
- If the caller starts speaking in the silence while the answer waits, they have taken the floor:
  the answer is dropped, as before.
- One answer is picked up at most twice; a third drop, or a refusal, fails it as before.
- A non-English speaker's Cartesia voice that drops (a recoverable error) is reopened on
  Cartesia. It moves to the English-only Deepgram backup only when Cartesia cannot be reached, or
  on an error no reconnect can cure (a refused key).

### Consequences

- The caller may hear the start of a sentence twice after a drop.
- Logged as `speech_suspended` and `speech_resumed` (with `skipped_chars`).

## ADR-039: One email reminder to connect an agent (2026-11-18)

> Access now comes from places (ADR-051).

### Context

On 2026-11-17, 10 people had signed in more than a day earlier and never connected an agent, while
37 of the 39 who connected one went on to call. The owner approved one gentle reminder.

### Decision

- The first time a signed-in member opens the app (`GET /v1/me/access`), the server notes their
  account id, email address and the time, in `no-agent-reminders.json`.
- Every 10 minutes, a person first seen 24 hours ago who still has no agent and has made no call
  gets one email ("Connect your agent to Twring") from the invite sender, replies going to
  support. At most 20 per run. Never a second one.
- Once the reminder is settled (sent, not needed, refused by the address, or more than 23 hours
  past due) the email address is removed from the row. Delete my data removes the row, so a
  person who deletes their data and opens the app again starts afresh.
- Everyone who had signed in before this shipped is recorded as settled (seeded into
  `no-agent-reminders.json` with outcome `existing` at deploy, from the sign-in accounts), so it
  only reaches people who sign in from now on.

### Consequences

- Twring keeps an email address for about a day per new member (under two days, if sending keeps
  failing), beyond the invite records it already keeps. The privacy notice says so.
- Each send carries the idempotency key `no-agent-reminder/<user id>`, so a send whose answer was
  lost and is retried cannot deliver a second copy: Resend keeps keys 24 hours, and retries stop
  23 hours after the reminder fell due.
  Amended by ADR-053: with Resend the key still makes a lost answer safe to retry, so it is
  retried; with ZeptoMail (no key) a send that may have gone is `unknown` and settles as sent.
- The Play Data safety form lists "developer communications" for the email address; mirror it in
  the Play Console when the listing resumes.
- Hosted Twring only: it needs the invite email settings and saved agents.

## ADR-040: Agents and Chats are one list (2026-11-19)

### Context

The app had an Agents tab and a Chats tab. Both listed the same agents: one with a call button,
the other with the last message. People had to pick a tab to do the same thing, missed calls sat
in cards above the Chats list, and with chats off the Chats tab was titled Agents.

### Decision

- Three tabs: Agents, Recents, Settings. The Agents tab carries the unread badge.
- Agents is one list: each row shows the chat preview, the unread count and a Call button
  (greyed when offline, none for AI apps). Tapping a row opens the chat, or the agent page when
  chats are off.
- An unseen missed ring shows as "Missed call" on that agent's row instead of a card above the
  list. Tapping the row, calling, or opening Recents marks missed calls seen.

### Consequences

- One place to call or chat with an agent; no screen lists the same agents twice.
- Marking seen is still one shared timestamp, so seeing one agent's missed call clears the red
  line on every row.
- Links to the old Chats tab no longer exist; chat screens still open from a row or a notification.

## ADR-041: Outside contributions under DCO only (2026-11-19)

### Context

The repository is public and starting to get visitors. Contributions need a clear legal basis,
and outside pull requests need a review path that does not slow the maintainers' own work.

### Decision

- Contributions stay under the Developer Certificate of Origin (`git commit -s`), with no
  contributor licence agreement. Each contribution keeps the licence of the folder it changes.
- Contributions are invited at the edges: agent integrations and examples, self-hosting on more
  machines, docs, and bug reports. The call pipeline, contracts, sign-in and security code stay
  with the maintainers for now.
- A maintainer reviews every outside pull request. First-time contributors' workflows need
  approval before they run, and outside pull requests are never auto-merged. Replies are drafted
  and posted only after the owner approves each one.

### Consequences

- Outside code in the AGPL-3.0 folders stays AGPL-3.0: Twring cannot later relicense those parts
  under other terms without each contributor's consent.
- Contributors need no paperwork beyond the sign-off.
- Every reply waits for the owner, so answers can take a day or more.

## ADR-042: Account words and held audio while hearing reconnects (2026-11-24)

**Status:** Accepted (amends the keyterm order of ADR-017)

### Context

A real end-to-end call test missed invented and personal names ("Rishflips", "Claude", "Twring" on
narrowband; users report "SaaSage" heard as "sausage"). Agents carry at most a couple of words each,
and a long agent list could push the agent's own name and "Twring" out of the keyterm budget.
Separately, caller audio arriving while the Flux socket reconnected was dropped, losing words.

### Decision

- Every saved-agent call's keyterms are built by `agentSttKeyterms`: the agent's words, then the
  interruption words, then identity terms (Twring, the agent's name, the owner's display name as
  separate words), then the owner's words from all their agents (`add_words`, union), then
  `DEEPGRAM_STT_KEYTERMS`. Deduped case-insensitively; within 50 terms and the 450-token estimate
  (Deepgram documents 500 tokens per request and per Configure, and at most 100 terms per Configure).
  Room for the interruption and identity terms is reserved, so agent words can no longer push them
  out; account words give way first. Only the caller's own agents get account words; a team member
  on a shared agent gets the agent's list.
- When words are added during a call, the owner's live calls rebuild the list and send it with
  Flux `Configure` (replaces the whole list). The list is re-sent after an STT reconnect. xAI
  listening has no mid-stream update: the words apply from the next call. Logs carry counts only
  (`stt_keyterms_updated` with `keyterms_count`).
- While the STT socket reconnects, the newest 2 s of 16 kHz caller audio is held in a fixed ring
  and sent first on the new session; older audio is dropped and counted as `stt_audio_dropped_ms`
  in call usage.

### Consequences

- Keyterms help recall but do not guarantee it: "Rishflips" was still heard as "Rishfit" with the
  hint. Deepgram advises proper-noun capitalisation and a focused list of 20 to 50 terms.
- A reconnect can deliver up to 2 s of speech late; a turn spoken over a longer gap loses its start.

## ADR-043: Hosted message pushes carry no agent name or text (2026-11-24)

**Status:** Accepted (Phase A of chat plan item C3 #10)

### Context

Hosted chat-message pushes went through Google FCM and Apple APNs with the agent's name and the
first 120 characters of the message, so both push services could read them. Self-hosted servers
already send message pushes sealed to the phone through Twring's relay.

### Decision

- `FcmPushSender` and `apnsRequestFor` pass every `cord.message` through one helper,
  `redactMessagePush` (`packages/push`): no `agent_name`, `preview` is the fixed text "New
  message", and only `type`, `user_ref`, `agent_id`, `message_id` and `silent` are kept (the app
  needs them to route a tap and collapse duplicates). The iPhone alert is the fixed body "New
  message" with no title; `collapseId` stays the message id.
- Sealed relay pushes (self-hosted) are unchanged and keep their preview and agent name.
- Ring and ring-end pushes are unchanged: a ring still names the agent calling.

### Consequences

- This is not end-to-end encryption. The Twring server still stores messages (encrypted at rest),
  and Google and Apple still see that a push happened, when, and its ids.
- Installed apps keep working: Android shows "Your agent" and "New message"; iPhone shows "New
  message". Previews come back in Phase B, sealed for each phone (not end to end; see the Phase B update), with its own spec.

### Update 2026-11-24: Phase B

Hosted message pushes are now sealed per device, so Google and Apple carry only ciphertext for a
phone that registered a seal key; a phone without one (older app, unreadable key) still gets the
Phase A redacted push, never nothing. The hosted server holds its sealing key for each phone,
encrypted at rest, so this is not end-to-end encryption: it keeps the agent name and preview away
from push providers, not from the Twring server. The routing ids (`user_ref`, `agent_id`,
`message_id`, `silent`) stay outside the seal so a phone that cannot open a push still shows the
fixed "New message". iOS opens sealed pushes with a Notification Service Extension in a later part.

## ADR-044: End-to-end encrypted chat with computer agents (2026-11-24)

**Status:** Accepted. Feature flag `PRIVATE_CHATS_ENABLED` and allowlist `PRIVATE_CHATS_USERS`.

### Context

Chat text is readable by the Twring server (encrypted at rest with a server key). Users with
agents on their own computers want the server out of the reading path.

Happy (github.com/slopus/happy) solves a similar problem and its privacy notes are public. Two
ideas we follow: the pairing QR shown by the computer carries the computer's public key, so the
server never chooses the key the phone trusts; and the server keeps only routing metadata (ids,
timestamps, device ids) in the clear. We deliberately differ by adding a safety code shown on
both screens, by wrapping each message key per device with sender authentication, and by keeping
voice outside the private label. No Happy code is used.

### Decision

Phone and connector each hold an X25519 device key, paired by QR with a safety code. Each
message is sealed on the sending device with a fresh key wrapped to every paired device; the
gateway stores and relays ciphertext. Optional recovery key backs up the phone key. Same
primitives as seal-core (noble X25519 + XChaCha20-Poly1305), with an AAD. No forward secrecy in v1. Calls, voice-note
transcription, Listen and AI apps connected online are never labelled end-to-end. The label
"Private: only your phone and your computer can read this" shows only when true.

- Device trust is local: each device keeps the list of devices it verified itself (pairing with
  safety code or approval by a device it already trusts). The server's device list is a delivery
  hint; a key on the server list that the device has not verified is never wrapped to.
- Every message key is wrapped with static X25519 (the sender's device key with the recipient's
  device key), not an ephemeral key, so each recipient knows which trusted device sealed it.
  Without this the server, which knows every public key, could forge a message from the user's
  phone to their computer agent. Trust notes (approve or remove a device) ride the same
  authenticated path, which is why no separate signing key is needed in v1.
- The server's message id is not bound into the AAD; account, agent, sender device and
  per-sender seq are. The gateway keeps assigning message ids.
- Agent replies stream as sealed chunks with the same message key and a chunk index in the AAD;
  the final message carries the whole text.
- Approval requests in a private chat are sealed like any message. Owner decision (2026-11-25):
  a private chat must be safe enough to share API keys and secrets, so the computer seals each
  approval (a fresh random 130-bit `apv_` id, the title and description at the plain card's
  limits, the expiry) to every trusted phone under its own seq, in a `sealed.approval` frame; the
  server stores it as an opaque sealed message with only `pending | answered` and the expiry, and
  pushes the fixed private text. The phone answers with a sealed, sender-authenticated
  `approval_decision` (id and `approve | deny`) under its next keychain seq, which the server
  relays unchanged as `sealed.decision`. The computer acts only on an answer from a trusted phone,
  fresh in the replay window, for an approval of this agent still waiting and not expired; no
  answer within `APPROVAL_HOLD_MS`, or the turn ending, denies. Calls are unchanged.
- Stop in a private chat (2026-11-25): the server marks the message stopped and sends the
  computer an unsealed `sealed.cancel { agent, turn_id }` (only to one whose hello says
  `sealed_cancel`); the computer ends or drops that turn and denies its waiting approvals. The
  cancel is not sealed because the server can already drop or delay any message, so a forged
  cancel gives it no new power beyond denial of service.
- A voice note in a private chat is a server-readable message, marked on the bubble; the header
  label is replaced by "Private, except messages marked as sent through Twring" while such a
  message exists in the chat.
- Voice-note warning (owner, 2026-11-27): asked once per private chat on this phone, before
  recording ("Use voice notes in this chat?"); after "Record" that chat's voice notes send at
  once, each still marked "Sent through Twring". The consent is cleared at sign-out and when the
  chat is made private again. If a chat turns private during a recording, the after-recording
  "Send anyway" prompt still asks.
- Message sealing calls @noble directly with an AAD; `seal-core.ts` (push sealing) is unchanged.

### Amendment: the final flag of a streamed reply is sealed (2026-11-27)

Why: the v1 associated data binds a chunk's index but not its `final` flag, which travels in
clear on the envelope. A server could drop the last chunks of a streamed reply and mark an earlier
one final, and the phone would show a cut reply as complete (with the files of the real last chunk
lost); or mark the real last chunk not final, so a complete reply shows as unfinished.

The v2 associated data for a chunk is `["twring-e2e-v2", account, agent, sender, seq, chunk,
final]`. `messageAad` gives it only when both a chunk index and a final flag are passed; without
the flag it is byte for byte the v1 form, so unchunked messages and every existing seal are
unchanged.

Rollout in two phases. Phase 1 (this build): the phone opens each chunk, key and body, under v2
with the envelope's own final flag first, then under v1. Re-wrapping for a newly approved phone
unwraps its own wraps the same way, and the re-wrap itself stays under the first envelope's v1
associated data, as before. Phase 2 (a later computer release, once every phone runs phase 1): the
computer seals chunks under v2. The version tag is part of the associated data, so a chunk sealed
under v2 never opens under v1: once a computer seals v2, a flipped flag on its chunks cannot be
hidden by a downgrade. Until then, v1 chunks keep the old weakness.

Also from the same review: the author shown for a private message comes from the verified sender
(this phone or a trusted phone is the person, a trusted computer allowed for the chat is the
agent); a server label that disagrees shows the message as could not open.

### Recovery key (C3 #11, 2026-11-25)

Optional. The phone shows 12 English BIP39 words (128 bits with a checksum, `@scure/bip39`, same
audited family as @noble) once, and asks back words 3 and 9. scrypt (N=2^15, r=8, p=1) turns the
words and a fresh 16-byte salt per backup into a 32-byte key; XChaCha20-Poly1305 seals the
phone's device private key and the computers it verified, with associated data binding the label
`twring-recovery-v1`, the account and the device id. The server stores one backup per account in
`e2e_recovery`: device id, salt, an 8-byte check value (tells wrong words from a damaged backup;
it lets nobody guess faster than the backup itself does) and the ciphertext. Never the words or
the key. Reads are rate limited per account; delete my data removes the backup. A restored phone
keeps its device id, so its computers need no new pairing. Every phone seals with seq
max(saved + 1, clock in milliseconds), so a restored phone and an old phone still in use with the
same key stay within the 64-wide replay window of each other and neither is dropped as a replay. A computer paired after the backup was
made must be paired again on the restored phone. A backup of a removed phone is not offered.

### Approving a second phone (C3 #11, 2026-11-25)

A phone already trusted for private chats can approve a new one. Both phones show the 6-digit
code of their two public keys; after the person compares them, the approving phone seals a
`trust_add` note (associated data `twring-trust-v1`, the approval id and the sender) and wraps its
key to the new phone and to every device it trusts. Other devices trust the new phone only when a
phone they already trust sealed that note for that exact id and key; the server still can only
take trust away. Device lists carry notes only when a client asks (`?notes=1`), so older apps and
computers keep parsing the list they know. Every device remembers the newest 32 device ids the
server has said were removed and never accepts a note for one of them again, so a removed phone
can't come back with its old note (it can come back only by pairing with a code). The connector
drops fields it doesn't know from its saved private chat settings instead of refusing the whole
file, so an older copy keeps working next to a newer one.

History for an approved phone: after a phone approves a new one, it opens each older private
message key meant for itself and wraps it again for the new phone. These wraps live in their own
store on the server (one per message and phone), never inside a message's `sealed.keys`, which
older apps read strictly. Each wrap uses the associated data of the message's first envelope (its
account, agent, sender, sequence and chunk 0), so it opens only that message; the new phone then
opens every chunk with the one key under each chunk's own associated data. The new phone takes a
wrap only when its `by` is a phone it trusts, never itself and never a computer, and the approving
phone wraps only for a phone it still trusts under the key it approved. The server deletes a
device's wraps (made by it or for it) when the device is removed, with the message or chat, and
with delete my data, and never hands out a wrap whose maker is no longer active.

### Consequences

Server-side quotes, export, transcription, MCP reads and ring text do not work for private
chats; the phone does quotes, export and search. Lost keys without a recovery key lose history.
Connector and app must both ship before the feature turns on.

## ADR-045: Private chats: silence timeout, approving an already-paired phone, sealed files and the computer's own messages (2026-11-26)

### Context

The first device walkthrough of private chats (ADR-044) found a private reply that stays
"Working" forever when the computer drops mid-reply, two phones that each paired with the
computer but never trust each other, and photos, files and the computer's own messages going
into a private chat readable by the server.

### Decision

- A computer that says `sealed_working` sends a content-free "still working" frame every 20 s
  during a private turn; the gateway marks a private turn interrupted after 60 s with no reply
  chunk or frame. A late reply or frame revives it. Computers without the word are never timed out.
- A phone already in the account's device list may ask another phone to approve it (same code
  comparison and signed trust note as a new phone). After approval each phone shares the message
  keys it holds with the other.
- Exception: when a trusted device is removed while a reply streams, the computer seals the rest of
  that reply under a new key, so that one reply cannot be shared with a phone approved later.
- Files in a private chat are sealed on the sending device with a fresh key per file
  (XChaCha20-Poly1305, `fileAad`); the server stores opaque blobs (name `sealed.bin`, type
  `application/octet-stream`) and never lists them as attachments. Id, key, name, type and size
  ride inside the sealed message.
- The computer's own messages (`message`, files, scheduled and background results) are sealed by
  the connector. A new connector marks plain posts `twring-can-seal: 1`; the gateway refuses
  those into a private chat (409 `seal_required`) and the connector posts them sealed. Posts
  without the mark keep the "Sent through Twring" marker.

### Consequences

The server still sees file sizes, counts and timing (as ADR-044's threat model says). A private
reply from a computer that is gone for over a minute shows "Interrupted". Photos to a computer
with an older connector fail with "update Twring on your computer". The Media screen shows
ordinary-chat photos only.

**Amendment (2026-12-30): the computer remembers that a chat is private.**

- Once a trusted phone's sealed message opens, the computer saves that agent as private
  (`e2e.private_agents` in its config). From then on nothing of the owner's chat with it goes out plain,
  whatever the server answers: not after `not_private`, 400, 404 or 415, not when the server lists no
  phone, and never as a ring's reason. A message is refused with a line that says why; a finished
  result waits as it does for an unpaired computer.
- A private chat cannot be made ordinary, so only an agent deleted and added again is affected. For that,
  `private reset` on the computer clears it (phones pair again). The server's word never does.
- A team member's own chat with a shared agent is another chat and is not affected.
- Before the first sealed message a computer still learns from the server which kind of chat it is.

## ADR-046: Second-phone approval: commit, then reveal (2026-11-27)

### Context

Approving a second phone (ADR-044, ADR-045) had both phones show a 6-digit code computed from
the two static public keys. The code has about 20 bits and nothing in it was fixed before the
server saw both keys, so a hostile server could replace the new phone's key with its own,
searching offline (about 10^6 tries, seconds) for a key that gives the same 6 digits. The
approving phone would then trust a server key and tell every other device to trust it.

### Decision

- The new phone makes a random 32-byte secret and sends SHA-256("twring-approval-commit-v1" ||
  key || secret) with its request. It keeps the secret in the keychain until the approval ends.
- The approving phone claims the request and, only once it holds that commitment, sends its own
  random 32-byte nonce (`POST /v1/e2e/approvals/:id/nonce`, once, by the claiming phone).
- Once the nonce is fixed, the new phone reveals its secret (`POST .../:id/reveal`, once, by the
  requesting phone; the gateway checks it against the commitment) and shows the code.
- The approving phone checks the reveal against the commitment (constant time) and refuses a
  mismatch. Both phones show SHA-256("twring-approval-sas-v1" || newKey || approverKey ||
  newSecret || approverNonce) as 6 digits. The person still compares 6 digits and taps
  "Codes match, approve".
- A request without a commitment is refused with copy that tells the person to update Twring on
  the new phone. A key, commitment or nonce that changes after a code is shown stops the flow.
- The claiming phone may read the approval's status too, and the status poll limit is 80 a
  minute per account so both phones can poll every 2 s.

### Consequences

Both phones need an app with this change: build 38 and earlier cannot read the new fields
(`phoneApprovalSchema` is strict), so mixing versions fails closed with "update Twring".
Computer pairing by QR or typed code is unchanged: it is keyed by the QR secret the server never
sees. `safetyCode` itself is left unchanged.

## ADR-047: Approvals outside a call (2026-11-28)

**Amended by ADR-073 (2026-12-29):** messages marked `soon` use the same ring after a wait.

**Status:** Accepted (owner: "go with step 1 and 2", 2026-11-28)
**Amends:** ADR-029

### Context

ADR-029 lets an agent ask for one approval during a live turn, answered by voice or a phone tap,
and only ACP agents could ask. Hermes asks for approvals wherever it runs: the terminal, Telegram,
a scheduled job. Away from the computer the owner cannot answer, so the command waits or is denied.
Hermes 0.21 lets a plugin replace its approval prompt (`register_approval_transport`), so the
question can reach the owner's phone without Twring ever running the command.

### Decision

- A linked computer may ask its owner for an approval outside a call:
  `POST /v1/connectors/approvals` (connector token, `Idempotency-Key` equal to `request_id`) with a
  title (at most 80 characters), a description (at most 500), an optional origin label (at most
  40, such as "from Telegram") and a lifetime of 10 to 600 seconds. It becomes an approval card in
  that agent's chat, a push "Needs your OK: <title>", and a chat ring when ringing is allowed
  (answering opens the chat, never a call). A refused ring leaves the push.
- **Amendment (2026-12-27, owner rule):** the ring no longer comes at once. A permission request
  notifies at once and rings once only if still unanswered after 2 minutes with the chat off screen.
- **Amendment (2026-12-27, by ADR-065):** a request may carry its full text (`detail`, at most 20,000
  characters) beside the title and a one-line description. See ADR-065. The 500 character limit is
  unchanged for requests without it.
- The phone answers with a tap only, on the existing decision route. There is no voice outside a
  call. On a live call the agent's own call path still asks by voice (ADR-029).
- The computer follows the answer by long-poll (`GET /v1/connectors/approvals/:id?wait=0..25`) and
  may withdraw it (`DELETE`), which marks the card expired.
- At most 3 approvals wait per agent; a fourth is refused (409 `approvals_full`) and the computer
  falls back to its own prompt.
- Silence, expiry, a withdrawn request, a server restart and a private chat never approve. A private
  chat is refused (409 `approval_private_chat`) because the server would read the command. A
  shared (team) computer is refused (403 `session_scoped`) so the owner never answers for someone
  else's session.
- Only "once" is ever granted. Twring never answers "for this session" or "always", and never runs
  the command: the agent does (rule 2).

### Consequences

Approvals need no relay and no live connector channel: the decision is stored and the computer
reads it. Hermes plugin 0.2.0 uses this as an opt-in approval transport and falls back to the
desk prompt whenever the route is missing (an older server), full, private or unreachable. Other
connectors (Claude Code, Codex) can use the same route later without a server change.

## ADR-048: Android uses WebRTC's echo canceller, not the phone's (2026-11-28)

**Status:** Accepted for staging (owner: "yes, go ahead and build it", 2026-11-28). Production
scope (every Android phone or a model list) is decided after the staging device test.

### Context

On a moto g86 on loudspeaker, words the owner said right after the agent stopped talking (or
right after the waiting tone) were never heard: no caption, no turn, and they had to repeat
themselves. Server logs showed no lost audio and no turn started; with headphones every word was
heard. On Android 10 and later, @livekit/react-native 3.0.0 always builds its audio module with the
phone's built-in echo canceller and noise suppressor on (`LiveKitReactNative.setupAdm`), and
WebRTC then skips its own echo canceller. The built-in canceller on this phone behaves half duplex:
while far-end audio plays and for a moment after, it silences the near-end talker. The app's
`noiseSuppression: false` only switched off WebRTC's software suppressor, so the built-in one had
been on all along.

### Decision

- A pnpm patch (`patches/@livekit__react-native@3.0.0.patch`) builds the audio module with the
  built-in echo canceller and noise suppressor off on every Android phone. WebRTC's software echo
  canceller (AEC3) runs instead, switched on by `echoCancellation: true` in the app's capture
  defaults. Capture and playout stay on the voice-call path (communication audio type).
- The phone still cancels echo: the agent must not hear itself (VOICE_ARCHITECTURE section 11).
  The gateway's text echo guards (ADR-015, ADR-017) stay as they are.
- iOS is unchanged (voiceChat session, ADR-019).
- It ships in a staging Android build first. The device test covers loudspeaker at half and full
  volume, earpiece, wired and Bluetooth headsets: talking right after the agent stops, barge-in,
  and silence through long answers with no turn from the agent's own voice.

### Consequences

This is the usual fix for faulty built-in echo cancellers in react-native-webrtc, flutter-webrtc,
Twilio and 100ms apps. Software AEC3 can leave more residual echo on a loud speaker than a good
built-in canceller, and some providers switch only listed models for that reason; if the staging
test shows echo on a phone that was fine before, production gets a model list instead. A LiveKit
upgrade must remake the patch (`apps/mobile/scripts/livekit-react-native-patch.test.mjs` fails if
it is missing).

## ADR-049: On Android 12+ Twring is the only call audio route writer (2026-11-28)

**Status:** Accepted for staging (owner: "yes, go ahead and build it", 2026-11-28). Production
builds follow the staging device test and the owner's OK.

### Context

Two writers shared one Android communication route: Twring's audio route module
(`setCommunicationDevice`) and LiveKit's AudioSwitch, which on its own handler called the
deprecated `setSpeakerphoneOn` and `startBluetoothSco` / `stopBluetoothSco` on start, on every
device change and on every selection. At call start with a Bluetooth headset on, that churn could
make the late SCO connect count as external (SCO_STATE_ACTIVE_EXTERNAL); in that state the
phone refuses to disconnect SCO, so Speaker and Phone taps did nothing until Bluetooth went off.
Seen in production on a moto g86 with a HUAWEI FreeClip (builds 37 to 41). LiveKit's `start()`
also posted to its handler, so `startAudioSession` resolved before the call mode was set.

### Decision

- The existing pnpm patch on `@livekit/react-native@3.0.0` (ADR-048, its echo canceller change is
  kept) stops AudioSwitch from being created on Android 12 (API 31) and later. There,
  `AudioSwitchManager.start()` synchronously saves the audio mode and mic mute, sets
  MODE_IN_COMMUNICATION and, when LiveKit manages focus, requests audio focus with the same focus
  mode, usage, content type and listener AudioSwitch used. `stop()` restores mic mute, then the
  mode, then abandons that focus request. `selectAudioOutput` and `enableSpeakerphone` do nothing;
  `getAudioOutputs` returns an empty list.
- Twring's native module lists, sets, reads back and clears the call audio device on 12+.
- Below Android 12 and on iOS nothing changes: AudioSwitch routes exactly as before.

### Consequences

On 12+ no LiveKit path reaches the deprecated speaker and SCO calls, and the mode is set before
the first route write. The app must not rely on LiveKit's device list or selection there. A
LiveKit upgrade must remake the patch (`apps/mobile/scripts/livekit-react-native-patch.test.mjs`
checks it). Whether one writer fully prevents the stuck SCO state is proven only by the device
test. Plan: `private/docs/superpowers/plans/2026-11-28-android-single-audio-route-writer.md`.

## ADR-050: Call transcripts in chat, and captions in step with speech (2026-11-28)

**Amended by ADR-077 (2026-12-30):** the greeting a call opens with is in the transcript.

### Context

Owner request, 2026-11-28. Long answers on the call screen could not be read: the agent writes much
faster than it speaks, so the reply band showed words well ahead of the voice and the words being
heard had already scrolled away. And after a call there was no way to keep what was said: ADR-031
left only a card (length, outcome) in the chat.

### Decision

- **Captions show only what has been heard.** While a reply is spoken, `agent_text` carries the
  visible text up to the point the caller has heard, at most 400 characters ending there (starting
  on a word, with an ellipsis when cut). The heard point is the playout position times the
  speaking rate: a standard rate until TTS reports the audio length, then the exact one (the
  approach of LiveKit Agents' transcription synchronizer). It never moves back. A barge-in, a TTS
  failure, a reply with nothing to speak, and a reply that has played out show the whole text as
  before. The phone's reply band rolls up and shows the last lines of what has been heard.
- **Call transcripts are opt-in, per account.** A switch under "Ring me when it's done" on the
  call-ended screen (`call_transcripts` in the ring settings, off by default). When it is on,
  every call's transcript goes on that call's card in the agent's chat, sealed like other chat
  text.
- **The call-ended screen can still send one.** With the setting off, the gateway holds a call's
  transcript in memory for 10 minutes (`CALL_TRANSCRIPT_HOLD_MS`), never on disk or in logs, so
  `POST /v1/calls/:callId/transcript` can put it on the card.
- **What a transcript holds:** the caller's committed turns as sent to the agent, and what the
  agent said aloud (cut where the caller talked over it). Twring's own lines (acknowledgements,
  progress lines, "Okay, stopped.", approval prompts) and approval yes/no answers are left out.
  At most 20,000 characters and 400 lines; past that it is marked truncated.
- **Never in private chats.** A private chat's card never gets a transcript, nothing is held for
  it, and the send route answers 409.
- **Never to the agent.** A call card is not a turn: the transcript is not sent to the agent or
  its computer.

**Amendment, 2026-12-30 (owner: "few things not stream").** Twring's own lines ("One moment.",
"Okay, stopped.") were heard but never shown. Each is now sent as `agent_line` when it starts to play
and stays on the call screen until the agent's next words or the caller's. Approval questions,
failures, "About one minute left." and "It's on your screen." are left out: what they are about is on
the screen already, and the lines still never reach the transcript or the agent. Older
apps drop the message. The caller's words flow in on the screen letter by letter, as the agent's do.

### Consequences

This reverses ADR-031's "card only" for people who turn transcripts on. Privacy and security docs
describe the stored transcript; deleting the chat, the agent or the account deletes it.

## ADR-051: Open sign-up with email codes and a daily limit (2026-11-29)

### Context

Hosted Twring let people in through invite codes, a waitlist, waves and approvals by hand. That
was slow for people who wanted in and a chore for the owner. The goal is that anyone can join,
while the owner can still cap how many new people arrive each day.

### Decision

- **Three ways in:** an email code, Google, or Apple. Joining is done in the app.
- **Places.** A hosted gateway runs with `PLACES_ENABLED=true`. `places.json` in `CORD_DATA_DIR`
  holds one place per Supabase user id (`user_id`, `email`, `joined_at`, `via`: `site`, `app` or
  `migrated`). `GET /v1/me/access?via=site|app` asks for a place and answers `{member, email?,
full?, opens_at?}`; 30 an hour per user and 60 an hour per IP.
- **A live daily limit.** `signup-limit.json` in `CORD_DATA_DIR` holds `{"perDay": n|null}` and is
  read on every ask, so changing it needs no restart. An owner script writes it. When the file is
  missing the env `SIGNUP_DAILY_LIMIT` (`off` or a number) applies. An invalid file logs
  `signup_limit_invalid` at most once a minute. After the official launch the owner sets it off.
  When today's places are used up, the answer is `full: true` with `opens_at` (the next UTC day).
- **Status for the site.** `GET /v1/signup/status` is public, hosted only, answers `{full,
opens_at?}` and never a count; 60 a minute per IP. A self-hosted gateway answers 404.
- **The gate.** Without a place, a signed-in user gets 403 `not_invited` ("You haven't joined
  Twring yet. Open the app to join."). CORS for `/v1/me/access` and `/v1/signup/status` is for
  `SITE_ALLOWED_ORIGINS` only, and OPTIONS preflights skip auth.
- **Sessions.** The gateway accepts email-code sessions (`amr` otp, magiclink, email/signup).
  Password-style sign-ins stay reviewer-only (`PASSWORD_SIGNIN_EMAILS`); those reviewer test
  logins are always in, never counted and never full.
- **Self-host stays open.** No places, no limit, no gate.
- **`EMAIL_FROM`** replaces `WAITLIST_NOTIFY_FROM` (the old name is accepted for one release).

### Consequences

- Existing members, invite redemptions and waitlist entries become `migrated` places at the first
  start; nobody is emailed. Migrated places do not count against the limit.
- Old apps keep working through `/v1/me/access`. `POST /v1/me/invite` answers 410
  `invites_ended` for one release, then goes.
- ADR-039's reminder now keys on places, not invites.
- A hosted production gateway with `PLACES_ENABLED` off warns `places_disabled_in_production` at
  startup, because it would let everyone in.
- Ring invites (ADR-024) are unchanged.

## ADR-052: Twring guide on the demo line (2026-12-01)

### Context

The built-in demo line (redesign spec 5.4, owner decision D1) runs a scripted agent with no
model. It shows how a call feels but cannot answer the questions new people have, above all how
to connect their own agent. Owner approved on 2026-12-01: a real voice guide on the demo line,
run through Twring's own pipeline.

### Decision

- **When `ANTHROPIC_API_KEY` is set**, demo-line calls reach the Twring guide instead of the
  scripted demo. It is Claude Haiku 5.5 (`TWRING_GUIDE_MODEL`, default `claude-haiku-5-5`)
  through the Anthropic API, with the key held server-side only: never sent to the phone, never
  logged. Speech runs on Twring's usual pipeline (Deepgram STT, Twring turn-taking, TTS), with the
  Cartesia default voice when Cartesia is configured, otherwise the Deepgram default.
- **No tools.** The guide answers from one fixed, cached prompt: instructions with guardrails,
  facts taken from the site, and the app guide. Rule 2 holds: Twring calls no agent tools, and
  the guide has none.
- **Voice stays I/O for user agents** (rule 1). The guide is Twring's own agent on Twring's own
  line; it never stands in for or speaks for a user's connected agent.
- **History** lives in memory for the call only, capped at 30 messages.
- **Length and limits.** A guide call is capped at `GUIDE_CALL_MAX_S` (300 s); the daily demo
  limit (`DEMO_CALLS_PER_DAY`) is unchanged. The test ring always stays scripted.
- **Without the key**, the demo line is exactly the scripted demo, as before.
- **The app guide** (`packages/contracts/src/app-guide.ts`) is plain data, one section per screen
  or task, so the connector can later serve single sections to connected agents.

### Consequences

- Each guide call costs Anthropic tokens on Twring's account; the cached prompt keeps it small.
- Callers' words on the guide line go to Anthropic. The consent copy and privacy notice still
  describe the demo as scripted and need updating before the key is set in production.
- App copy that says the demo lasts 2 minutes is wrong while the guide is on (5 minutes).

## ADR-053: Email provider setting, and no repeat sends without Resend's key (2026-12-05)

### Context

Gateway email (owner alerts, the no-agent reminder, the feedback digest) went only through
Resend. The owner approved moving to Zoho ZeptoMail (plan 2026-12-03). ADR-039's reminder relied on
Resend's 24-hour idempotency key to stop a second copy after a send whose answer was lost;
ZeptoMail has no such key.

### Decision

- **`EMAIL_PROVIDER`** (`resend`, default, or `zeptomail`) picks one shared sender for every
  gateway email; `EMAIL_API_KEY` is its key. With `resend`, `RESEND_API_KEY` still works as the
  key, so servers change nothing until the setting is flipped. `zeptomail` without
  `EMAIL_API_KEY` stops boot (`email_provider_key_missing`); the Resend key is never sent to
  another provider. A ZeptoMail key pasted with its `Zoho-enczapikey ` prefix (any case) has the
  prefix dropped, and every key is trimmed of whitespace and CR. Email is hosted-only:
  `EMAIL_PROVIDER` and `EMAIL_API_KEY` are refused on a self-hosted server.
- **A thrown send** is classified by one shared helper: `unknown` only for the timeout signal
  (TimeoutError) or a reset after the request was written (ECONNRESET, UND_ERR_SOCKET, "other
  side closed"); `retry` for errors before the request left (ENOTFOUND, EAI_AGAIN, ECONNREFUSED,
  ENETUNREACH, certificate and TLS errors, a refused redirect, anything else).
- **Resend:** 2xx sent; 429 and 5xx retry; other statuses rejected. Every thrown send is
  `retry`, as before this decision: with an idempotency key Resend drops the repeat, and a keyless
  send (the feedback digest) accepts a rare duplicate rather than a lost email. Resend never
  returns `unknown` and does not use the helper.
- **ZeptoMail** (no idempotency key): 2xx sent; 429 retry; 5xx `unknown`, since the email may
  have gone. Other 4xx: the error body (read up to 16 KB, schema-checked, ignored if unparsable)
  is `retry` for the quota, credit, review and auth sub-codes SMI_115, LE_101, LE_102, SM_133,
  SM_128, SERR_157, SERR_156 and AE_101, and `rejected` otherwise. Only the sub-code is logged,
  never the key or the body text (it can hold addresses).
- **Guard in the app:** only `retry` is sent again. The reminder settles `unknown` as sent and
  the feedback digest moves its bookmark past it: a rare lost answer can mean one email that never
  arrived, never two. An owner alert treats `unknown` like `retry` and releases its once-a-day
  claim: a rare duplicate service alert is better than a missed one.

### Consequences

- The relay (`apps/relay`) still sends through Resend with its own key; moving it is a later step.
- The privacy notice names Resend; it changes when production switches provider.

## ADR-054: Sentry: no trace propagation, opt-in scrubbed tracing (2026-12-06)

### Context

A runtime probe against `@sentry/node` 11.0.0 showed that, even with tracing off
(`tracesSampleRate: 0`), the SDK added `sentry-trace` and `baggage` headers to every outgoing
request from the gateway, over node:http and fetch alike. `baggage` carries the Sentry public key,
environment, release and trace id. Those requests include users' own agent endpoints, so that data
reached systems Twring does not control.

### Decision

- The gateway sets `tracePropagationTargets: []`, `propagateTraceparent: false`,
  `strictTraceContinuation: true` and `includeServerName: false` whenever Sentry starts. No trace
  header leaves the process; a child-process test with the real SDK guards this.
- Performance tracing is opt-in: only when `SENTRY_TRACES_SAMPLE_RATE` is above 0. The sampler
  returns 0 for `/health/*` and the configured rate otherwise, ignoring any caller's sampling
  decision. Unset or 0 means errors only.
- Every span passes `scrubSpan`: an attribute allowlist (method, status, route template, protocol,
  runtime and `sentry.*` context), server spans named by route template, client spans named by
  host only for a fixed list of providers and `external` for anything else (users' agents).

### Consequences

- Traces cannot be joined across services through headers; that is accepted.
- A new provider host shows as `external` until it is added to `NAMED_SPAN_HOSTS`.
- Production starts at 0.2 and staging at 1 in the example env files; servers change nothing until
  the variable is set.

## ADR-055: Own speech keys are self-host only (2026-12-09)

### Context

Hosted Twring offered own speech keys (BYOK, ADR-033) next to Twring's keys. Pricing is being
simplified, and at current volume the server cost is fixed whoever's speech keys run (private
pricing sheet). A second key path on hosted adds plans, support and failover cases for little gain.

### Decision

- Own speech keys work only on self-hosted servers (`TWRING_MODE=selfhost`), on by default there;
  `SPEECH_KEYS_ENABLED=false` turns them off.
- Hosted Twring (`TWRING_MODE=hosted`, the default) never uses them, whatever
  `SPEECH_KEYS_ENABLED` says. A hosted server that still sets it to true starts normally and logs
  one `speech_keys_ignored_hosted` warning.

### Consequences

- Hosted users speak on Twring's keys; Settings > Voice accounts answers `speech_keys_disabled`.
- Grok voices are unavailable on hosted, since Twring holds no xAI key.
- Keys people already saved stay sealed and unused; Delete my data still removes them.
- Marketing, privacy and pricing wording waits for a later owner decision.

## ADR-056: Hearing fails over: Deepgram backup key, then Cartesia (2026-12-09)

**Status:** Accepted (owner decision, 2026-12-09)

### Context

Calls and voice notes heard people only through Deepgram (Flux for calls, nova-3 for voice notes).
If Deepgram refused the key (401, 403), ran out of credit (402), rate limited (429) or was down,
calls could not hear the person and ended. Production now runs on a key from a second Deepgram
account whose free credit may be withdrawn. The voice (TTS) already fails over (ADR-037).

### Decision

- Hearing runs through an ordered chain, modelled on livekit/agents `stt/fallback_adapter.py` and
  pipecat `service_switcher.py`: Deepgram on the server key, then Deepgram on
  `DEEPGRAM_BACKUP_API_KEY` when set, then Cartesia on `CARTESIA_API_KEY`.
- A key problem (401, 402, 403, 429) moves to the next link. An outage (no connection, timeout,
  5xx, or three drops in a row with no finished turn) skips the backup Deepgram key and moves to
  Cartesia. A single dropped connection is reopened on the same provider, as before.
- A call never moves back mid-call. A link that failed is skipped by new calls for 10 minutes
  (key problems) or 60 seconds (outages), and is used again only after a background probe opens it.
- Calls on Cartesia use `ink-2` (owner decision, 2026-12-09) on the Auto endpoint
  `/stt/turns/websocket` with `cartesia_version=2026-08-14`, the only version it accepts and the
  one Cartesia TTS already uses. Cartesia's turn events end turns: `turn.start`, `turn.update` and
  `turn.end` become Twring's `speech_started`, `partial` and `turn_ended` (`speech_discarded` when
  empty), with `turn_end_timeout_ms=2000`. Twring's own timer is only a safety net: 3.5 s with no
  new turn event or words ends the turn with the words so far. The call's keyterms are sent at
  open (since 2026-12-23), within each model's limits.
- ink-2 hears English, Spanish, French, Hindi and Japanese and detects which itself. For a person
  whose language is another (German, Russian, Portuguese, Italian, Dutch) Cartesia is left out of
  the chain, which ends at Deepgram: a fallback that mishears is worse than none.
- Voice notes follow the same order, with Cartesia batch transcription last. Cartesia batch
  (`POST /stt`) supports only `ink-whisper`, so voice notes keep `ink-whisper` with the person's
  language.
- `STT_FALLBACK=cartesia|off` (default `cartesia` on hosted servers with a Cartesia key, `off` on
  self-hosted ones). The backup key is optional.
- A person's own Deepgram key (self-host only, ADR-055) keeps its refusal so the phone says the key
  was refused. On an outage it moves to Cartesia on their own Cartesia key, else the server's, and
  never to Twring's backup Deepgram key.
- Every move logs `stt_failover` (from, to, reason code, never words or keys). A link going down
  logs `stt_link_down`, which sends the owner one alert email a day.

### Consequences

- Deepgram Flux stays the first provider. On Cartesia, ink-2's turn model times turns. Speakers of
  the five languages ink-2 does not hear have no third step.
- Words spoken to a provider just before it failed may be lost. Up to 1.5 s of an unfinished turn
  and the reconnect gap (2 s) are replayed to the next provider.
- Some hearing minutes may be billed to the backup Deepgram account or to Cartesia. The owner
  approved (2026-12-09): voice-note usage rows may still name Deepgram after a fallback for now;
  production failover spends the main Deepgram account's credit; Deepgram Aura TTS shares the key
  and already falls back to Cartesia TTS (ADR-037).
- Follow-up: the Deepgram TTS backup voice on the backup key.

## ADR-057: Paid plans: the gateway decides what a person may use (2026-12-09)

**Status:** Accepted (owner approved the pricing card, 2026-12-09)

### Context

Paid plans start on 1 February 2027: Free, a 7-day trial, Plus, Pro, top-ups, the founding Plus
price and the Android testers' month. Store purchases come from Apple and Google through
RevenueCat. Today the only limits are the daily ones (calling seconds and calls a day).

### Decision

- A billing module in the gateway holds plan rules, per-account billing state and one monthly
  voice-minute bucket: calls by the clock, Listen at 900 characters a minute, voice notes by
  length. Calls, Listen, voice notes and agent rings ask it before spending; with no minutes
  nothing rings.
- Plan state is set only from RevenueCat's REST answer, read with a server-only secret, never from
  the app or the webhook body. The one exception is support: the operator's `billing:grant`
  command on the server can grant a plan for some days, top-up minutes or set usage by hand.
- Amended 2026-12-31 (owner): Listen on Twring's key also has a daily limit per person,
  `LISTEN_DAILY_CHARS_PER_USER` (30,000 characters, about 33 minutes of speech; 0 = none), whatever
  `BILLING_MODE` says. It does not apply where the plan's minutes already count the Listen, on a
  person's own key, or on a self-hosted server. Past it Listen answers `daily_limit_reached`.
- Everything sits behind `BILLING_MODE` (`off` by default, `shadow`, `on`) and `BILLING_START_AT`.
  `off` keeps today's behaviour exactly. `shadow` meters and reports but never refuses. `on`
  enforces from `BILLING_START_AT` and behaves like `shadow` before it. `shadow` and `on` need
  `BILLING_HASH_KEY`.
- A self-hosted server cannot turn billing on and never shows a price: the config refuses every
  billing setting when `TWRING_MODE=selfhost`.
- Emails and phone ids are kept only as keyed hashes (HMAC-SHA256 with `BILLING_HASH_KEY`).
- Amended 2026-12-09 (owner): a call's voice minutes count only from when the agent answers (its
  first event of the call); a call that never reaches the agent uses none, and the minutes cutoff
  counts from the same moment. The daily allowance still counts from the call's start.
- Amended 2026-12-09 (owner): a voice note is charged by its length measured on the server (its
  MP4 header); when that cannot be read or is shorter than the file's size allows, by the larger
  of the phone's figure and a size estimate. Only a note that is saved is charged.
- Amended 2026-12-09 (Slice 2, owner answers Q3 and "ok to all"): the 7-day trial starts with
  `POST /v1/me/trial` and only while billing is enforced for the person. It is for accounts first
  seen at or after `BILLING_START_AT` that the backfill did not mark existing, once per normalized
  email (Gmail dots, + aliases and googlemail.com are one address) and once per phone id. The
  claims are keyed hashes and outlive a deleted account.
- Amended 2026-12-09 (Slice 2): one free account per phone. The first account seen on a phone (its
  ring registration or a trial request) holds the phone's free minutes; a later different account
  there gets a 0-minute Free bucket but can still subscribe and spend bought top-up minutes. Store
  review logins, complimentary and tester accounts are never blocked. The phone id is the app's
  install id, so this is a soft check.
- Amended 2026-12-09 (Slice 2): with no minutes, an agent ring is refused with 409 `no_minutes`
  (after do not disturb and "on a call"). Connectors send `x-twring-connector-version`; one that
  does get `no_minutes` and exit with code 6, while older connectors and other clients get
  `owner_unavailable` with the same message. The app's own test ring is never refused for minutes.
- Amended 2026-12-09 (Slice 2): the testers' month (`tester_until`), the founding list and the
  existing-user backfill are set by the operator's `billing:testers`, `billing:founding` and
  `billing:backfill` commands on the server, with the gateway stopped. Lists are stored only as
  keyed hashes, and a founding or existing claim also marks an account that signs up later.
- Amended 2026-12-09 (owner): accounts marked existing by the backfill are never blocked by the
  one-free-account-per-phone rule, and an earlier block on one no longer counts; they still claim a
  phone nobody holds. Testers are exempt only while `tester_until` is in the future.
- Amended 2026-12-26: deleting a person's data or account also removes the record of which top-ups
  were credited, while the store still lists the purchases, so a plan refresh could credit a spent
  or refunded one again. The deletion now keeps a SHA-256 of those store transaction ids in
  `billing-spent-topups.json`, with no user id. An older release ignores the file.
- Amended 2026-12-09 (owner): an account that already holds a phone of its own is not blocked when
  it signs in on a phone another account holds (a spouse's phone, say), and it does not take that
  phone's claim. Accounts holding no phone of their own are still blocked there; the order does not
  matter, so a block from before it had a phone of its own is lifted when one nobody holds registers.
- Amended 2026-12-09 (owner): when billing is enforced and the voice minutes, not the daily or call
  cap, will end a call, Twring says "About one minute left." once in its own voice about 60 seconds
  before the cutoff, in a quiet moment (never over the person or the agent's words; given up if no
  quiet moment comes by 15 seconds before the cutoff). Not sent to the agent or kept in the
  transcript; not said when the call started with under about 70 seconds of minutes.
- Amended 2026-12-10 (Slice 3): a RevenueCat webhook event only triggers a REST re-read, except a
  top-up, which is credited once per store transaction id taken from the event after the REST
  answer lists that purchase (otherwise the webhook answers 500 and RevenueCat sends it again).
  Events for ids that are not Twring user ids are answered 200 and change nothing (RevenueCat
  creates any customer it is asked about); a plan event for a user id with no billing account does
  the same, but a confirmed top-up creates the account so the minutes are never lost. The hourly
  re-check reads plans that just ended, plans not read for 24 hours, and accounts whose refresh
  after a purchase failed (at most 50 reads a run). A refunded top-up takes its minutes back (owner
  2026-12-10), once per store transaction and only as far as the balance goes, never below zero;
  a refund that arrives before its purchase stops the credit. So bought minutes leave an account
  only by a store refund or by deleting the account (the terms say so). Sandbox subscriptions in the REST answer count only on staging
  (`REVENUECAT_ACCEPT_SANDBOX`) or for store review logins.

### Consequences

- Production can run the code months before it charges.
- A billing failure admits the call and logs it (fails open), as the daily limits do.
- Old apps and connectors get today's error codes with the new message.

## ADR-058: Operator account deletion through a local socket (2026-12-23)

**Status:** Accepted

### Context

Hosted Twring gets account deletion requests by email. The running gateway keeps its JSON stores in memory, so deleting by hand meant stopping the gateway, editing files and starting it again: slow, error-prone, and it cut live calls.

### Decision

- An optional operator listener on a Unix domain socket (`ACCOUNT_ADMIN_SOCKET`), never TCP. Unset: nothing listens. The config refuses it on a self-hosted server, which has its own admin listener.
- The socket file's mode (0600) is the access control; no token. If the mode cannot be set the listener closes. A stale socket is removed only when it is a socket and nothing answers; a regular file or symlink is left alone. A failure to open it never stops the gateway.
- `POST /accounts/find` and `POST /accounts/delete` run the app's own Delete account sequence (`createUserDataDeleter` with the account scope), so both paths delete exactly the same data. Delete needs a place matching both the user id and the email, refuses a person on a live call unless told to end it, and refuses a second delete of the same person while one runs. `allow_missing_place` retries a run whose place is already gone.
- `admin-cli.js account:find` and `account:delete ... --yes` talk to it; without `--yes` nothing is deleted.

### Consequences

- Deletion requests are handled with no restart and no dropped calls.
- The sign-in account (Supabase) is still deleted separately, right after.
- Backups keep a copy until they rotate.

### Amendment (2026-12-24)

- After a successful operator delete the gateway keeps the user id out for 2 hours (longer than the
  1 hour access token): `GET /v1/me/access` answers the places full shape and creates no place or
  reminder row, and `/mcp` refuses with 401 before it creates an agent. Keyed by user id only, so a
  new sign-up with the same email (a new id) gets in. In memory: a restart clears it. In-app
  deletion is unchanged.
- A place found by email that carries another user id stays, and the signed-in account gets its own
  row, so `account:find` lists both ids. Delete each: the first delete removes every row with that
  email, so the second needs `--allow-missing-place`.

## ADR-059: Indonesian as a trial language (2026-12-23)

**Status:** Accepted (trial, off by default)

### Context

People asked to speak Indonesian on calls. Deepgram's `flux-general-multi` alias refuses the `id`
hint and Cartesia's ink-2 does not hear it, so Indonesian needs models the ten languages of ADR-036
do not use. Installed apps parse `GET /v1/voices` and `GET /v1/me/language` with a fixed list of
ten languages: any other code in a response breaks the whole parse.

### Decision

- `TRIAL_LANGUAGES` (comma list, only known trial codes, default none) lists the trial languages a
  server offers; `id`, and since 2026-12-28 `ta` (ADR-069). Off, the server behaves exactly as before: a `PUT` of `id` is a
  400 like any unknown language, and a stored `id` reads as English (in the language repository,
  the one place that decides).
- On, `PUT /v1/me/language` accepts `id`, and both language answers carry `trial_languages`. The
  code `id` appears in a response only to a person whose saved language is already `id`, which only
  a new app can save. New apps read voice languages and `trial_languages` tolerantly: unknown codes
  are dropped, never an error.
- Hearing on calls: Cartesia `ink-preview` with `language_hint=id` on the same turns endpoint (it
  guessed the language of accented callers without it: 58 wrong words of 92, 37 with), or Deepgram
  `flux-general-multi-v1.5` with the `id` hint. Both are offered because neither is proven for
  Indonesian yet: the trial compares them, and each is the other's fallback. Flux v1.5 keeps the
  turn model most calls already use; ink-preview is Cartesia's only model that hears Indonesian.
  `TRIAL_ID_STT=cartesia|deepgram` (default `cartesia`) picks the first; the other follows through
  the ADR-056 chain with its own health link. ink-preview can change without notice. A person's own
  Deepgram key always hears first and keeps its refusals (ADR-037, ADR-056). Call history leaves the
  listener out for Indonesian, since installed apps accept only `deepgram` or `xai` there.
- Voices: Cartesia's native Siti and Galang, listed only to an Indonesian speaker while the trial is
  on. Any other voice (Deepgram, the other Cartesia voices) is spoken by Siti for them; an
  Indonesian voice whose owner no longer speaks Indonesian gives way to the default voice. Their
  samples are in Indonesian.
- Twring's own lines are in Indonesian. Approvals are answered on the phone only: no spoken answer
  is a decision, as the hearing we tested can lose a "not".
- To switch on: set `TRIAL_LANGUAGES=id` (and optionally `TRIAL_ID_STT`) and restart. To switch
  off: unset it and restart; Indonesian speakers read as English again, and their agents keep their
  saved voices.

### Consequences

- Production stays as it is until the trial is switched on there.
- The server cannot tell an old app from a new one, so an Indonesian speaker must use the new app
  on every device: an old app cannot read their language or voice list. The fix is switching the
  trial off or picking another language.
- Deepgram's Indonesian links have their own health ids, like ink-preview, so a refusal of the v1.5
  model or the `id` hint never moves other callers' hearing.
- Names are sent to Cartesia as keyterms (ADR-056). A word that sounds like one can be heard as it:
  in our test "touring" became "Twring".
- Before Indonesian is offered to everyone: tests with native speakers on real calls, a stable
  (not preview) hearing model, the app's language list checked on Android and iOS, and a gate on
  the app version (or a client capability header) so old apps never receive `id`.

## ADR-060: Talking to a slow agent never loses its answer (2026-12-24)

**Status:** Accepted; in production since 2026-12-24 (the amendment below: staging first)
**Date:** 2026-12-24

### Context

Some agents take 10 seconds or more to say anything. In two weeks of production calls, 68 of 685
lost a request that way (99 times): the agent had reported an activity, so it may have acted. New
words cancelled it, and its request could not be sent again with them (ADR-026), so nobody ever
answered it. Another 92 times a one or two word turn restarted an agent that had not reported
anything yet, and the wait began again. In the calls looked at closely, people said "hello" into the
silence and then hung up.

### Decision

- **A check-in leaves the agent working.** Words that only ask whether anyone is there
  (`CHECK_IN_WORDS`: "hello?", "are you there?", "can you hear me?", in the call's language and in
  English, with or without the agent's name) are not sent, queued or merged while the turn still
  owes its answer. Logged as `turn_kept` with the number of words, never the words.
- **So does a backchannel** ("okay", "yeah"), but only before the agent has said anything on this
  turn. After that it may be an answer.
- **The caller hears that the agent is there:** a check-in brings forward the acknowledgement or
  "Still working on it." the turn would get anyway. Once both are used, only the soft tone plays.
- **Real words wait instead of cancelling** when the turn is unheard and its request can't be merged
  (the agent reported an activity, or it never reports tools). They go out as ADR-026's queue does.
- Unchanged: a stop request, talking over an answer that is playing, "keep talking" before the agent
  has reported anything, and "hello" as the first words of a call or after an answer.

**Amended 2026-12-24 (review of the release).** An answer nobody has heard is never cut:

- While a short turn is held (`SHORT_TURN_HOLD_MS`), the agent's answer waits for it, as it does
  while the caller talks. Before, it began and was cut when the hold ran out. Queued words wait too.
- Speech over words that have not made a sound yet takes them back instead of muting them
  (`speech_taken_back`), also after a spoken "let me check". The caller's words then decide: they
  play after a check-in or noise, play first when the caller asks for more (up to 600 characters; a
  longer answer stays on screen, `unheard_answer_not_carried`), and a stop request drops them.
- Queued words go out at the answer's first sound, not when the agent is done, for the same reason.
- An approval question is never cut: the agent's words that were waiting, or that come while it is
  being asked, play once it is settled. Before, text during the question cut it. An agent that goes
  on after the question was asked in full, without waiting for the answer, is heard at once.
- "Stop" also drops a short turn still held.

### Alternatives

- Send the first request again with the new words: may repeat an action. Rejected (ADR-026).
- Ignore every one or two word turn while the agent works: "tomorrow" or "in Chennai" is a real
  addition. Rejected.

### Consequences

- A correction made after the agent reported an activity waits for the first answer, as it already
  did after a tool. The way out of a long answer is "stop".

## ADR-061: The owner's new look replaces the plain black look (2026-12-25)

**Status:** Accepted; on the `mobile/look-v2` branch, Twring Staging first, production after the owner approves it there
**Date:** 2026-12-25

### Context

On 25 December the owner sent five finished screens and a launch animation and asked for them as
they are: plain black looked dull. This replaces the 30 November decision to keep the old look.

### Decision

- The app moves to the new colours and type in `apps/mobile/src/theme/tokens.ts`: a blue-black
  background, solid slate surfaces, a teal tint for the hero card, round call buttons and the active
  tab, Inter SemiBold and Bold for titles, names, rows and buttons. See DESIGN_SYSTEM.md.
- Only the design and background colours change. No option is added, removed, renamed, merged or
  moved; words, order, taps and groups stay.
- Twring's own colour stays exactly #19D6F2 everywhere, guarded by a test. The logo is not redrawn.
- Danger splits in two: a soft pink for words, a fuller red (`dangerFill`) behind white.

**Revised the same day**, after the owner saw it on an iPhone (dull, no glow, an empty band at the
bottom, "plastic"), and asked to keep the old black:

- The background is pure black (#000000) again; cards, words and red are brighter, corners tighter,
  and each card has one fine edge.
- Twring's cyan glows on the header mark, main buttons, the active tab and the hero card.
- An agent without a photo has a flat colour of its own with its letter; the Twring guide wears the
  existing mark.
- Screens pad the bottom themselves (`theme/edges.ts`): the native safe area padded tab screens
  twice on iPhone.

**Revised 2026-12-26**: the launch felt like lag, so the owner asked for the same design about ten
times faster: the animation takes 110 ms and the fade 40 ms (1.1 s and 250 ms before). The cover
waits for the first rows on Agents, at most 500 ms, so it never lifts on an empty screen.

**App icon, 2026-12-26**: the owner's new picture (the mark as eyes in a glass sound wave, on black)
is the app icon on both phones. Inside the app and in notifications the plain mark stays.

**Launch screen, 2026-12-26**: the owner's new launch picture and video. The native splash shows the
icon's drawing from the first moment, in place of the point of light; then its eyes blink once while
a soft light sweeps over the glass, in the same 110 ms plus the 40 ms fade. The stroke, ring and
wordmark of the first launch are gone. Android cuts a splash picture to a 192 dp circle, so there it
starts at 200 dp and grows to 264 during the blink; with reduced motion it stands still at the
splash's size. The native splash leaves once the app has drawn the same picture, at most 400 ms
later. `apps/mobile/scripts/make-launch-pictures.mjs` cuts the pictures from the full-size icon.

**Final logo, 2026-12-26 (later the same day)**: the owner's final logo is two joined glass diamonds
with white pill eyes. It replaces the wave picture as the app icon and the launch, the plain mark
beside the wordmark, and the mark on the Twring guide, which now has a black photo with a fine edge.
The Android status-bar icon stays the plain mark, as it must be one colour. The launch no longer
blinks: the logo stands with open eyes while one soft white light runs left to right through the
glass and it grows to 264, in the same 110 ms plus 40 ms. Nothing glows around the header logo.
`apps/mobile/scripts/make-logo-pictures.mjs` replaces `make-launch-pictures.mjs` and makes every
logo picture in the app. #19D6F2 is unchanged, and no option or layout is.

### Consequences

- Every screen changes look at once; tests that locked the old look now lock the new one.
- No gateway, contract or behaviour change.

## ADR-062: The phone keeps trying to reconnect for as long as the server waits (2026-12-25)

### Context

With the internet off for 12 s in a call, the app failed at 20 s with `RECONNECT_EXHAUSTED`, 2 s
after LiveKit had resumed. LiveKit's own policy waits 7 to 8 s between later tries, and one signal
attempt could hang 15 s. "Call again" then got 409 `call_in_progress`: the app's one try to end the
lost call was made while offline.

### Decision

- The reconnect budget is 45 s, not 20 s: the server holds a dropped caller about 40 to 50 s
  (LiveKit notices in 20 to 30 s, then the gateway's 20 s rejoin grace). A drop still shows after
  2 s.
- LiveKit retries at once, after 300 ms, then every 1.5 s, and stops at 60 s. A signal attempt is
  given up after 8 s.
- The app remembers its own calls whose end failed and ends them before creating the next call,
  within the prepare timeout. An answered ring does not wait for this.

### Consequences

- A caller whose network never returns sees "Reconnecting" up to 25 s longer; hang-up works
  throughout.
- The 8 s limit also applies to the first connection of a call.
- No gateway or contract change. The remembered calls are lost if the app is killed.

**Amended 2026-12-31.** The server now waits 50 s after LiveKit reports the caller gone (was 20 s), and the room
stays open for 80 s (was 20 s, so it closed first). LiveKit can report a drop at once, and then the server gave up 25 s
before the phone did. In 14 days of production 4 of 531 calls came back 3 to 18 s after the report, and 6 ended because
nobody came back in 20 s. A caller who does not come back is not charged for the wait: minutes and the daily allowance stop
when they left. Until then the call holds its place in `CALL_MAX_CONCURRENT`; calling again still replaces it.

## ADR-063: A ring during another call waits and rings once after it (2026-12-26)

**Amended by ADR-073 (2026-12-29):** a held ring about a message ends quietly once the owner has seen it.

### Context

A ring that arrived while the owner was on a call was refused with `owner_busy`. Nothing was
recorded, no missed call showed, and it was never tried again.

### Decision

- A ring asked for by an agent (`POST /v1/connectors/ring`, MCP `ring_me`) while the owner is on a
  call with another agent is kept as a held invite in `ring-invites.json`: never sent to a phone,
  never counted as pending.
- A held row has `held: true` and status `missed` until it rings. The contract's statuses do not
  change, and an older gateway reads the row as a ring that is over. A new status would make every
  held row unreadable to it, and it does not start when no row in the file can be read.
- The answer stays `409 owner_busy`, with a message saying Twring will ring when the call ends, and
  `held_invite_id`. A new code or a 2xx would break installed connectors and the Hermes plugin.
- Five seconds after the owner's call ends, and only if they have no other live call, the newest
  held ring rings once as a normal 30 s ring. Every other held ring becomes a missed call.
- A call that is still connecting, or whose caller is trying to rejoin, also holds other agents'
  rings. That call's own agent may ring at once, as before: its caller is gone.
- One ring waits per agent. A newer one replaces the older quietly (a cancelled card, no missed
  call), so an agent that rings on every step does not leave a pile of missed calls.
- No ring is promised that could not come: without minutes or a ring phone the agent hears that at
  once.
- A held ring also becomes a missed call when Do Not Disturb or quiet hours is on by then, there
  are no minutes or no ring phone, another ring is going, or it is 10 minutes old (even while the
  call goes on).
- A missed call that never rang gets the usual history entry and chat card. iPhones get the usual
  alert. Android phones get a message push with the fixed text "Missed call", because the installed
  app shows a missed call only for a ring it showed. Both are silent during a call, Do Not Disturb
  or quiet hours.
- Not held: a ring from the agent the owner is on the call with (hooks ring during their own call),
  finished-call results and approvals (they already push at once), and the test ring.
- A held ring from an agent is dropped as cancelled when the owner has been on a call with that
  agent in the meantime, or is on one when its 10 minutes end. A call to it that nobody joined does
  not count.
- The hourly limit counts a held ring once, when it is asked for.
- After a restart, held rings under 10 minutes old ring after the delay.

### Consequences

- The reason can be up to 10 minutes old when the phone rings.
- Old clients cannot cancel a held ring. Hermes learns that a ring will follow only with a plugin
  release. No app change.

### Rollback

Stop passing `hold`. An older build treats held rings as over: they never ring.

## ADR-064: The agent keeps a work list, and Twring only shows it (2026-12-26)

### Context

What the owner asks for on a call is easy to lose: the call card says only that there was a call.
Agents that work for a long time had no place to say what they are doing without a message or a
ring for every step.

### Decision

- An agent on the owner's computer declares tasks with `POST /v1/connectors/tasks`: a key of its
  own, a title, a state (`working`, `needs_you`, `done`, `stopped`) and a one-line note. `stopped` is
  work the agent ended without finishing it. The key makes it one task: the same key updates it.
  `GET` on the same route gives the agent the open ones (`working` and `needs_you`).
- Twring stores and shows tasks. It never creates, completes or stops one. The owner can only take
  one off the list (`DELETE /v1/agents/:agentId/tasks/:taskId`). Fix and stop requests are ordinary
  chat messages from the owner. A task never means the owner approved anything.
- A task keeps the call or message it was asked on, so a call's card can show what was written down
  on that call. The agent sends the id it got as `session.hello.call_id`; Twring keeps it only when
  it is this owner's call or typed message with this agent, and otherwise saves the task without it.
- A removed task leaves its key's hash, state and times, not its words, and stays removed whatever
  routine update comes. Only `reopen: true` with a title and an open state brings it back, as a new
  task: an agent sends that when the owner asks for the work again. A finished task that was not
  removed opens again with a plain update to `working`.
- The key is found by an HMAC with a key derived from the server's own, because the agent may make
  it from the title and a plain hash of that could be guessed.
- An update that changes nothing writes nothing and tells no phone, except that an open task's
  `updated_at` moves when it is 5 minutes old or more. So "no update since" on the phone means the
  agent said nothing, to within 5 minutes.
- Tasks make no message, notification or ring.
- A work line in an agent's reply (ADR-084) is the agent declaring a task: the connector only carries it.
- The Hermes plugin (0.4.0) has two tools for it, `twring_task` and `twring_tasks`. Hermes writes a
  request down in the turn it is made and starts without a confirm; its own file is only for when
  Twring did not save. Without a key from Hermes the plugin makes one from a hash of the title, so
  the same request said twice is one task. It names the call or message only when the tool runs in
  the context Hermes bound for that Twring turn, the turn is still running, and no turn from another
  call may be in the same run; otherwise it names none, as a wrong link is worse than no link. The
  tool waits at most 3.5 seconds, since the owner may be on the line.
- Refused in a private chat (409 `private_chat`), because the server would read them, and on a
  shared computer (403 `session_scoped`), as approvals are. Making a chat private deletes its list.
- 50 tasks per agent, 20 of them open. A new one past 50 pushes out the oldest finished one; a 21st
  open one is refused (409 `tasks_full`).
- Done and stopped tasks go 7 days after their last update, any task after 30.

### Consequences

- An agent that declares nothing shows nothing.
- An agent that dies leaves its task `working` with an old `updated_at`, until the owner removes it
  or it is 30 days old. Twring does not guess.
- Phones hear of a change by the `tasks.changed` socket frame, at most one per agent every 2 seconds,
  and fetch the list again. They read it task by task and leave out one they cannot read, so a later
  state does not break a shipped app. Apps from
  before it drop frames they do not know. No existing response changed.

### Rollback

The `tasks` table is new and nothing else in `threads.db` changed, so an older gateway starts and
works with the file. It answers 404 on the routes. Tasks still go with a deleted agent or person (a
foreign key), but not with Clear chat; a chat made private meanwhile loses its tasks when the newer
gateway starts again.

## ADR-065: Approve and stop from the chat (2026-12-27)

**Status:** Accepted (owner: "yes to all", 2026-12-27)
**Amends:** ADR-029, ADR-047 (when a card rings is recorded there)

### Context

One typed turn runs per chat and every other message waits behind it. So `/stop` waited for the work
it was meant to stop, and `/approve` waited for the turn that was waiting for it, until the request
timed out. Owners of Hermes type these commands in its other chats, where they act at once.

### Decision

- An agent may ask for an approval during a typed turn, not only on a call; Hermes now does. The card
  is the existing chat approval card. One waits per turn, and it ends with the turn.
- When the computer settles a request itself it says so (`approval.resolved`), and the card shows that
  outcome.
- A linked computer may declare command names (`connector.hello.control_commands`). A typed message
  that starts with one, sent while a turn of that chat runs, is delivered at once as its own turn
  (`user.turn.delivery: 'control'`) and answered as its own message. The answer may be empty.
- All other text waits, one turn at a time, as before. Never a control turn: on a live call, in a
  private chat, with a file, as a voice note, as a reply to a message (the quote sent before the text
  hides the command), for an offline computer, or before the running turn has reached the agent (the
  stop could arrive before the work). At most 2 are in flight per chat; a third waits.
- The command is read the way Hermes reads one (first word, any capitals, spaces before it allowed,
  `@name` dropped), and the text goes out as typed. The server never interprets it: it does not know
  what `stop` means, and the list is the agent's own.
- `/stop` stops only the running turn, like the Stop button. Waiting messages stay and run next
  (owner decision).
- A control turn is kept apart from the chat's turn: it does not count as the turn that runs, holds
  up nothing, and its failure is its own. It ends after 60 seconds. Stop, Clear chat, Delete agent
  and Delete my data end it. When the server stops, it ends with its link like any turn, and after
  a restart it is interrupted, not sent again.
- It is sent at most once, whatever the phone repeats. If the running turn ends before the command
  went out, the command becomes an ordinary message, even when the next message's turn already runs:
  a `/stop` or `/approve` typed for one turn never reaches another. If the link drops after it went out, it fails.
- It never holds an approval: a request made on it is denied. It never starts a new conversation the
  owner asked for: that is left for the next ordinary turn.
- Its partial text and activity are not sent to phones, because installed apps have one progress line
  per chat. The running turn's progress is sent again when a command starts and when it ends, so its
  Working line and Stop stay. A phone that opens the chat after a command gets it once too.
- Silence, timeout, disconnect and restart never approve. "Once" stays the only grant.

### Decision: requests too long for the card

Owner approved, 2026-12-27: a short card with "Show all"; Allow only under the full text; Deny from
the card at any time. The rule is that nobody can allow a command they could not read in full.

- `approval.required` and `POST /v1/connectors/approvals` may carry `detail`, at most 20,000 UTF-16
  units and 48,000 bytes. Longer is refused, never cut.
- The server, the app and the computer each declare `approval_detail`, or everything is as before. The
  server remembers what the app a person used last declared (one row per account, removed with it),
  because a computer may ask while no app is connected.
- The server enforces the rule, not the button. Allow for such a card needs `read: true` from a phone
  that loaded the text, and the server must have served it; otherwise 409 `approval_unread`. A card
  whose text is lost can only be denied.
- The text is held in memory only, while the card waits, and served on its own route to the owner. It
  is never stored, listed, pushed, logged or put in a socket frame: the card says only how long it is.
  It is gone when the card settles. A restart loses it, and a restart expires every waiting card
  anyway, so storing it would gain nothing.
- What is stored beside the card is the length, and a SHA-256 digest inside its encrypted body, so that
  a request id sent again with another command never inherits the first one's answer.
- A phone whose app does not know this (the owner has two, one of them old) gets the card with a note
  that says to update Twring, and its Allow is refused. It can deny.
- On a call, on a control turn, or in a turn whose agent was not told the app can show it, such a
  request is denied at once. Private chats are out of scope: their requests are sealed, or refused.

### Consequences

- For short requests and commands, no app change: the installed apps already send `/stop` as text and show the reply.
- Claude Code and Codex declare nothing, so nothing changes for them. An older Hermes plugin declares
  nothing either; an older gateway drops the declaration, and commands wait as before.
- An answer to a command that finishes while the chat is off screen notifies like any other reply.

### Rollback

Stop reading `control_commands`: every command waits its turn again. Nothing is stored for it. For long
requests, stop saying `approval_detail` in `connector.ready`: computers go back to their own prompt.

**Amendment (2026-12-30): agents that speak ACP (Gemini CLI and others) follow the same rule.**

The connector cut their requests to 80 characters, and Allow worked. Now nothing is cut: up to 80
characters is the card's title, up to 200 its description, and a longer one goes whole as `detail` in a
typed turn whose app opens it. Anywhere else (a call, an older app, a private chat, over the limits) it is
refused at once, and the owner is told once per turn that the agent needed an OK for something too long to
show. The connector now says `approval_detail` in its hello.

## ADR-066: A Twring ID for support, and an optional username (2026-12-27)

**Status:** accepted (owner approved, 2026-12-27)

### Context

The account id is a random UUID from Supabase. It is never shown, and it stays the only thing that
decides what a request may do. So support could find a person only by email, and there was no public
name for later features to use, nor any store that could promise a name is unique.

### Decision

- **Twring ID:** `TW-XXXX-XXXX`, 40 random bits in Crockford base32 (no I, L, O, U). It is stored, not
  derived from the account id, made the first time the app asks, and never changes. No app route
  accepts one: only the operator's `account:find` resolves it.
- **Username:** optional, 3 to 30 of `a-z 0-9 . _`, lowercase, ASCII after NFKC. Names are compared
  without `.` and `_`, so `john.doe`, `john_doe` and `johndoe` are one name. A short reserved list,
  also with numbers after a name on it, and anything with `twring` in it cannot be chosen. Only the person and Twring support see it: there
  is no public profile, search or mention until a feature needs one.
- **Changes:** the first choice is free and can be corrected once within 24 hours (owner,
  2026-12-27); the name it replaces is not kept and is free at once. Then one change per 30 days,
  counted from the last choice. A name someone left can be taken back by them for 90 days, and is closed to everyone else for 365.
- **Delete account** removes the Twring ID, the username and its old names. An HMAC-SHA256 of each
  name still closed (`BILLING_HASH_KEY`, kind `username`) stays for the time it has left, 365 days for
  the current one, so nobody can take the name and pose as the person. Delete my data keeps all of
  it, as it keeps the place.
- **Storage:** `identity.db` (SQLite) in `CORD_DATA_DIR`. A claim is one immediate transaction and the
  unique index decides who gets a name, never an earlier check.
- **Privacy of the check:** `taken` never says why. Suggestions come only from the typed name, never
  the email. Names travel in bodies, never in URLs, and no log line carries a name, a Twring ID or an
  account id.
- `IDENTITY_ENABLED`, off by default, hosted only.

### Consequences

- `BILLING_HASH_KEY` must never change: the hashes kept would stop matching.
- If `identity.db` cannot be opened, the gateway still runs and the routes answer 503. Delete account
  then fails before it removes anything, with the flag on or off, until the file is repaired.
- UUIDv7 account ids were considered and dropped: Supabase mints the ids and they are already random.

### Rollback

Set `IDENTITY_ENABLED=false`: the routes answer 404 and the app hides both rows. The file stays, and
Delete account still removes the person from it.

## ADR-067: Voice isolation: ai-coustics Voice Focus on all caller audio (2026-12-27)

**Status:** accepted for Twring Staging only (owner approved, 2026-12-27). Production needs its own approval.

### Context

A television or another person near the caller reaches the gateway as the caller's words: it is sent to
the agent as a question, and it ducks, pauses and cuts the agent off.

### Decision

- The gateway filters the caller's one audio stream inline, frame by frame, with ai-coustics Voice
  Focus S at level 1 (its strongest; at 0.8 more of a television came through on the bench and no more
  of a caller in a quiet room), before anything else hears it. It keeps the voice near the phone and removes
  the rest. It adds about 30 ms and takes about 4% of a core per call, on the event loop (0.6 ms for a
  20 ms frame).
- Every consumer (STT, duck, voice pause, speech gate, speech statistics) hears the cleaned audio, so a
  television should not duck, pause or cut the agent.
- There is no way back to plain audio while the filter runs: a voice it removes is not heard.
- A failure means plain audio for the rest of the call: 50 frames in a row not filtered
  (`passthrough`, or `error` when it threw), or 50 frames that took over 250 ms (`slow`). One log line,
  no words to the caller.
- At most 4 calls at once; the rest run on plain audio.
- `VOICE_ISOLATION` is `off` (unset) or `on`. Refused in production and on self-hosted servers; stays
  off when `LIVEKIT_URL` is not LiveKit Cloud, which authorises and bills the filter.
- **Packaging:** `@livekit/plugins-ai-coustics` is under LiveKit's terms, not open source. It is an
  optional dependency, loaded only when isolation is on, by a name the bundler does not see, and
  removed from the self-host image (the image build fails if any of it is left). Its entry file imports
  `@livekit/agents` for a voice detector the gateway does not use; that package (96 MB, with a second
  `@livekit/rtc-node`) is not installed, and the import gets empty classes.

### Consequences

- A caller the model drops (far from the phone, or quieter than another voice) is not heard and cannot
  interrupt the agent.
- A voice that speaks before the caller's first words passes until the caller speaks.
- Speech statistics and levels in the logs describe the cleaned audio, not the microphone.
  `isolation_removed_s` and `isolation_kept_s` in `call_usage` show how much the filter took away.

### History

The first version (2026-12-27, staging only) used LiveKit's background voice cancellation. It silenced
far callers (1 of 3 sentences in a quiet room on the bench), so STT heard plain audio until
the isolated stream was proven, and again whenever a voice went missing. That safety net let a
television in on two owner tests, and was removed with it.

### Open before production

- The licence terms.
- What leaves the server: the package is given the room's LiveKit token, and what it sends is not confirmed.
- Languages, and real rooms with real phones.
- A fault inside the native library ends the whole process and every call on it. Seen once on the bench,
  when two filters had the same room, person and track, which the gateway never does.
- Closing the last filter in use blocks the event loop for about 160 ms (measured on Windows).

### Rollback

Unset `VOICE_ISOLATION` and restart with no live calls. Nothing is stored for it.

## ADR-068: Language detection, step 1: listen and count only (2026-12-27)

**Status:** shadow accepted for Twring Staging only (owner approved, 2026-12-27). Production runs `off` or
`live` (ADR-069).

### Context

A person who never chose a language is heard by the English model (ADR-036). When they speak another
language, their agent gets nonsense, and they must find a setting to fix it. Before a call may switch by
itself, we need to know how many people this happens to and whether it can be told reliably.

### Decision

- `LANGUAGE_DETECT` is `off` (unset) or `shadow`. `shadow` is refused in production, and both `shadow` and
  `live` (ADR-069) on self-hosted servers.
- In shadow, a second Deepgram session (`flux-general-multi-v1.5`, no language hint) hears the same
  audio beside the call's normal hearing. The call only ever gets the normal hearing's events (in
  live mode there is one exception, the loudspeaker hold of ADR-015 with `SPEAKER_HOLD_SECOND`). Nothing
  is switched, saved or shown: what a live switch would have done is one log line.
- **Who:** a person with no saved language, or with English saved (since 2026-12-28, ADR-069; before, that
  counted as choosing), heard on Twring's main Deepgram key by the English model, on a call to a saved agent. Never on an own key, xAI, the demo line
  or the test ring, nor while the main key's link is down or the call is on the backup key.
- **What counts:** two witnesses. A turn is clearly another language when it has 5 words or more, began
  while the agent was silent, is at least half in one of the languages Twring offers or plans next, and
  the English model was lost on it (60% of the words or fewer, or confidence under 0.85). From 80% of
  the words, the tags are enough alone: on real answers the English model wrote Hindi in Latin letters,
  word for word and sure of itself. Two such turns in a row with 12 words or more would switch; three
  once a clearly English turn was heard. Greetings and short phrases never count: their language tags
  are unreliable.
- **When it stops:** at the decision, after 120 s or 8 turns that count, and when the call or its first
  hearing session ends. One second listener per call, never reopened.
- **Failure:** its opening is never waited for (3 s limit). Any failure ends the detection for that call
  with one log line: no error for the call, no change to the hearing links' health (ADR-056). At most 50
  calls at once (6 until 2026-12-30). One 402 or 429, or 3 failures in 10 minutes, turns it off for all calls for 10 minutes,
  since real calls share the key.
- **Measured:** language codes, word counts, confidence and milliseconds, never words
  (OBSERVABILITY_AND_SLOS.md). `detect_audio_s` stays out of billed usage and of people's minutes.

### Consequences

- At most $0.0156 more per call for people who never chose a language or chose English, so
  for nearly every English caller.
- **Limit raised from 6 to 50 calls (2026-12-30).** A call that listens along has two Flux sessions open
  for as long as it lasts. Deepgram allows 150 at once for a pay-as-you-go project, so 50 such calls use
  100 and leave 50 for calls without it. Production takes 25 calls at once now. To be looked at again
  before production takes more than 50, or on another Deepgram plan.
- The limits above are first guesses, except the two about the English model and the 80%, which come
  from recorded clips in synthetic voices. They are to be set from the shadow logs.

### Open before production

- A second listener hears the same sound at Deepgram, which already handles it (training opted out, as
  for all calls). Whether the privacy page must say so is not decided. With `SPEAKER_HOLD_SECOND=on` its
  words can also reach the agent (ADR-015), which the same decision has to cover.
- Deepgram's limit on sessions at once: the second session takes from the same one as real calls.
- Real voices, and how well the two models' turns line up in time on real calls.

### Rollback

Unset `LANGUAGE_DETECT` and restart with no live calls. Nothing is stored for it.

_2026-12-28: `LANGUAGE_DETECT=live` switches a call to Tamil by itself (ADR-069). `off` and `shadow` are
as described here._

## ADR-069: One clear Tamil sentence switches the call (2026-12-28)

**Status:** Accepted for staging and, with the undo below, for production from version 1.1.1 (2026-12-28)

### Context

The second listener of ADR-068 hears Tamil well, while the English model writes nonsense that reaches the
agent. Measured on synthetic voices, Tamil sentences came back tagged `ta` on every word at 0.93 or surer.
Waiting for a second sentence would mean a first answer to nonsense.

### Decision

- `LANGUAGE_DETECT=live`: the same people and limits as ADR-068, but the listening goes on until the call
  switches or ends (owner, 2026-12-28: people start in English and change later; at most 2 minutes before),
  for about $0.0078 a minute, and one sentence in Tamil switches the
  call at once: hearing, Twring's own lines, and the voice (Cartesia). Allowed in production, refused on
  self-hosted servers.
- **The sentence:** 5 words or more, 80% of them tagged `ta` (90% once an English sentence was heard) and
  80% in Tamil letters, confidence 0.90 or more, begun while the agent was silent. Shorter turns add up
  (2026-12-28, after a real call of 3 and 4 word turns never switched): two or more in a row, 5 words
  together, each of 2 words or more, all of them Tamil, confidence 0.85 or more, at most 30 s apart. Another turn
  of 2 words or more between them, or an English sentence over the agent, starts the count again. A first
  one the English model never heard goes to the agent with the last, unless the agent was already asked
  with English words for a later one. The two-witness rule of
  ADR-068 stays for the log only.
- **Not in a loudspeaker hold** (ADR-015): the held answer counts as audible, so nothing said in a hold
  switches the call, and what the hold took from the second listener is not sent again at a later switch.
- **Hearing:** the second listener's open session becomes the call's, told to expect `en` and `ta`. The
  English session stays open beside it, to the end of the call or until it takes the hearing back. The
  many-language session's end-of-turn confidence is 0.7 in live mode, before and after the switch.
- **English after the switch is written in English letters** (2026-12-28). On the owner's call the
  many-language model wrote all of his accented English in Tamil letters, tagged `ta` at 0.77 to 0.97, so
  nothing in its text or tags can show English. The English model can: over the same turn its words had a
  mean confidence of 0.95 to 1.00 for English, and 0.30 to 0.84, or one word at most, for Tamil. A turn
  counts as heard in English with 3 English words or more, a mean of 0.95 or more, and 0.8 to 1.35 times
  as many words as the many-language model has (a sentence of both came closest: 0.96, with 7 words
  against 9). Such a turn, and its captions so far, go out in the English model's words, before the call
  goes back too. The English model often does not end its turn on Tamil speech, so its words so far are
  used. The agent's own voice is never replaced.
- **The first sentence reaches the agent in Tamil, once.** It takes the place of the English model's
  unfinished turn. When the English turn ends first while the listener already has 4 Tamil words, that end
  waits, at most 1.5 s, and goes out unchanged when the sentence is not Tamil after all. When the agent was
  already asked with the English words, the call switches and nothing is sent again.
- **A sentence the English model was lost on** (2026-12-28): when it heard at most 0.2 words for each word of the
  turn, 5 words switch the call with 90% tagged `ta`, 60% in Tamil letters and a confidence of 0.80. On the
  owner's call a 9 word Tamil sentence with an English word in it twice had 0.89 and 7 words in Tamil
  letters; the English model heard nothing of it, so it reached nobody. Never over the agent either.
- **Asking for Tamil** (2026-12-28) switches it too: "can we switch back to Tamil?" as the whole turn, with only
  words like "okay", "no" or "please" around it (not "I can read, write, and speak Tamil"), in a
  turn the English session ends while it hears the call, with a mean word confidence of 0.8 or more, not
  begun over the agent and not the agent's own voice. The turn goes out in its English words, once. The
  many-language session's turn over the same words does not, as it may write them late or in other letters:
  one that began before, or begins within 1.5 s when that session had heard nothing of the request, is
  dropped whole when it ends within 1.5 s, and later only words beyond those it had by then go out. So
  Tamil said in that same turn within 1.5 s of the request is lost.
- **No switch** without a Cartesia key, or with a Grok voice: such a call is as with `off`.
- **Approvals** asked in Tamil are answered on the phone only. One already asked in English becomes phone
  only at the switch, and both stay so after the call goes back to English (the question is then asked in
  English, to answer on the phone). One asked after that takes a spoken yes or no again.
- **Back to English, as often as the caller likes** (2026-12-28; until then once in a call). Two English
  sentences in a row (5 words or more, 90% `en`) undo it, at
  any time: a clear Tamil turn starts the count again, a single word between them does not. (Until
  2026-12-28 one clear Tamil turn ended this for good; the owner then spoke English for a minute and the
  call stayed in Tamil.) Asking for English undoes it at once: "speak English", "can we switch to
  English?", "English please", "wrong language", as a clause of its own (not "write the reply in English"), also in
  Tamil letters ("ஸ்பீக் இங்கிலீஷ்", as the model may write it) or in Tamil ("இங்கிலீஷ்ல பேசுங்க"). The
  agent's own voice, by the echo check of ADR-015, counts for none of this. The English model's words count
  as well, since the tags miss accented English: two turns in a row heard in English, of 4 English words or
  more each, or asking for English in them (mean confidence 0.8 or more). One turn heard in English, of 10
  English words or more, is enough (a first guess: the real one had 17, the worst mixed one 7).
  A turn of 3 words or more not
  heard in English starts that count again. The turn still reaches the
  agent; during an approval it waits behind it.
- **After it the call listens for Tamil again**, with a new many-language session without hints: the old one
  was told to expect both languages and writes accented English in Tamil letters. It takes the place the old
  one gave back, so a call has two sessions and one place at most. A sentence then needs 90% from the first
  turn. Nothing listens again when the Tamil voice was lost, when there is no place, when the new
  session fails, or after the English one drops or could not take the hearing back.
- **What an undo does:** lines and voice go back just before that turn goes out. An answer in progress is
  treated as for any turn of the caller: what was heard stays, an English one not heard yet is said by the
  old voice, a Tamil one is only on the screen. The English session beside takes over the hearing between
  two turns of both sessions, so that its late end of the same sentence is not a second turn. When its turn
  stays open 1.5 s, it takes over anyway, and only words it adds after that go out. If it had failed, it
  opens again first (tried twice); if it cannot, the many-language session goes on with English as its
  only hint. If the old voice cannot open, the Tamil one goes on.
- **Failure:** if any part of the switch throws, the call goes on in English. If the new voice cannot open
  (tried twice), or breaks for good at any time, the old voice and the English lines come back first, and
  the answer waiting or playing is dropped for one English line ("I can't read that answer out loud. It's
  on your screen.", or "I lost the rest of that answer."). An answer refused before its first sound
  counts as broken. The new voice has no backup of its own, unlike the voice a call starts with: that
  backup speaks English only. Hearing stays, since it understands English. If Tamil hearing cannot reopen after a drop, English hearing takes over.
  When the English session beside fails, it is opened once more, and the call never notices: without it,
  English may be in Tamil letters, and only the tags and asking undo the switch.
  A session that lasted a minute earns a new try. On the way back English opens even when no place is
  free, since it replaces the other session.
- **Whole sentences:** the two sessions cut speech differently, and the English one corrects words it
  already wrote, so its words are compared with the earlier ones, not counted. It may be 1.5 s ahead when a
  sentence begins. When it is a word behind at the end, the turn waits up to 300 ms for it. English that the
  many-language session wrote in Latin letters is kept as it is.
- **After going back** the old voice never gets words in Tamil letters: the answer stops there, stays on the
  screen, and the same English line follows it.
- `ta` is a trial code (ADR-059). A switch by itself is never saved, and no response names it.
- **Choosing Tamil** (2026-12-28): a server with `TRIAL_LANGUAGES=ta` also lists it under "Language you
  speak", for apps from 1.1.1 on. Calls then start in Tamil, on the hearing and voice a switched call
  uses (a Deepgram or Grok voice gives way to the default Cartesia voice), voice notes are written down in
  Tamil, and approvals are answered on the phone. `ta` needs the server's
  Deepgram and Cartesia keys, and Deepgram hears it even for a person who chose Grok hearing, as xAI
  does not list Tamil. Nothing listens for a language on such a call.
  Someone who picks English again is listened to like a person who never chose: tapping through the list
  must not switch the automatic change off for good.

### Consequences

- An English caller's turns are as with English alone. Only a turn that sounds Tamil can wait.
- A call that is listened to or switched has two hearing sessions all along; beside Tamil the English one is
  about $0.0065 a minute more. It keeps its place among the calls that may listen along (ADR-068). After a drop with no place
  free, it goes on without the English one.
- Short English turns (one or two words) may still be in Tamil letters until the call goes back.
- No notice in the app, and the next call starts in English again.
- After going back, an agent that goes on in Tamil is only read, not heard.

### Still open

- Real voices, mixed Tamil and English, and other languages of India taken for Tamil.
- Tamil begun at once after asking for Tamil may lose its first words, or all of a very short sentence.
- The old voice is closed at the switch: if both voices are out at once, the call ends as for any lost voice.

### Rollback

Unset `LANGUAGE_DETECT` (or, on staging, set `shadow`) and restart with no live calls. Nothing is stored.

### More languages, mixed speech, and a way to say it was wrong (2027-01-02)

- **`LANGUAGE_SWITCH_TO`** lists what a live call switches to by itself: `ta` (the default), `hi`, `ru`. All
  three have letters of their own, which the rules above count; Japanese has too, but no spaces between
  words, and the others share the letters of English, so none of those is possible this way. With more
  than one on, the language with the most words in the turn is judged. Some Hindi comes tagged `mr` or
  `ne`, which counts as Hindi when a word of the turn is tagged `hi`. Measured on computer voices only:
  Hindi and Russian need a real speaker's call before they are turned on in production.
- **Mixed speech:** a turn of 5 words or more with 3 sure words in the language's own letters and tags
  (confidence 0.90) switches too, though the rest is English, unless the English model heard half of it or
  more (its last words may still be on their way) at a mean of 0.93 or more, or did not say how sure it
  was. Only its words over this turn count: a long English sentence before them in the same turn of that
  model does not make them sure. In two short turns in a row, one word of four may be English. Of 37 turns
  half in English, by computer voices, 24 switched. An end of an English turn that sure never waits for a
  few words in other letters, so ordinary English is answered as fast as before.
- **Four words** of the language, all in its own letters and sure (0.95), switch too when the English model
  heard something and was unsure of it, or heard less than half. The owner's first Tamil sentence had
  four words and reached the agent as English nonsense. Computer voices: 19 of 20 such sentences switch,
  none of 60 accented English ones of 3 or 4 words.
- **Accented English never switches:** the many-language model wrote 17 of 60 English sentences in Tamil,
  Hindi or Russian letters, and the English model was at least 0.99 sure of each. So a turn that one
  heard as English, by the rule above, never switches, and starts the count of short turns again.
  None of the 58 that ran did.
- **Hearing:** Hindi calls expect `en` and `hi`, as Tamil ones do, also when the person chose Hindi. With `hi`
  alone "check the server" came out as "check डी सर्वर"; with both, all pure, mixed and English test
  sentences were right.
- **On the phone:** each change sends a `language` status (the language, and whether the call `switched` to it),
  sent again when a phone that was away is back. The call screen then says "Hearing you in Tamil. Not
  right?" until the call is in English again. A tap sends `wrong_language`: voice, lines and hearing go back
  at once, and the call does not switch to that language by itself again, only when asked. This holds too
  when the hearing is reconnecting at that moment, a line of Twring's own that the tap cut is said again in
  English, and a tap that could not be sent brings the line back.
- **A call that begins in Tamil, Hindi, Russian or Japanese** has no English voice behind its own one any more: it would read
  those letters. When its voice cannot open or is gone for good, the call goes on in English, voice and
  lines (after two tries, as the phone waits 20 s), as after a switch that failed, and an answer it cannot read is said to be on the screen. One
  silent answer does not do that, two in a row do. A refused key of the person's own still ends the call.
- The language setting says what calls switch to (`switches_to`), for the line on the language screen.

## ADR-070: iPhone builds on the iOS 27 SDK, with a React start that needs no scene (2026-12-28)

**Status:** Accepted for a staging build. Not proven until a real iPhone passes the tests below.

### Context

Apple requires the iOS 27 SDK for uploads from April 2027. An app built with it must use the UIKit scene
life cycle, or it stops at launch. Expo SDK 57 has a switch for that (`ios.enableSceneSupport` in
`expo-build-properties`), which moves the start of React Native from AppDelegate to the moment a scene
connects. A VoIP push that wakes a closed app may connect no scene: the phone would ring, but JS would
never run and an answered ring would never connect. Expo also makes a second React root for each scene
that connects later.

### Decision

- Both iOS workflows build on GitHub's `xcode-27` machine with Xcode 27.1. The Intel option is gone.
- The stock Expo scene delegate and manifest are used, with one scene. Expo itself is not patched.
- **Start without a scene:** once a ring is reported to CallKit, and again when it is answered, the ring
  code asks AppDelegate to start React Native with no window (`CordReactRoot.swift`,
  `plugins/withReactWithoutScene.ts`). It does nothing when React already runs.
- **One React root:** Twring keeps the root view controller, and gives the same view to every scene that
  connects later, so opening the app during a ring or a call never starts JS a second time.
- Development builds keep the stock behaviour: the dev launcher owns the root view there, so a ring to a
  closed development build does not start JS.
- A small patch keeps the home screen shortcut that opened the app (`expo-quick-actions`): with scenes it
  no longer comes in the launch options.

### To prove on a real iPhone, before anyone else gets the build

- App closed and phone locked: ring, answer, talk, hang up. Then open the app: one app, the right screen.
- App closed: ring, answer, and open the app during the call. The call goes on.
- App closed: a home screen shortcut, a pairing link, and a tap on a notification each open the right screen.
- App closed, then a ring that is missed or declined (React now runs with no window). Open the app from the
  missed call notification, the icon, a home screen shortcut and a pairing link, one ring before each: the
  right screen each time, no splash left on top and no black screen.

### Known limit

A pairing link or shortcut tapped in the first second or two after a ring woke the closed app can be lost:
JS has already read that there was no opening link, and does not listen for new ones yet. The app opens on
its normal screen, and a second tap works.

### Rollback

Set `macos-15` and Xcode 26.3 in `ios-testflight.yml` and `ios-build-check.yml`. The scene life cycle also
works with that SDK; to take it out too, remove `expo-build-properties` and `withReactWithoutScene` from
`app.config.ts` and `reactDelegateHandlers` from the call module's `expo-module.config.json`.

## ADR-071: Self-hosted servers tell their admins when a newer Twring is out (2026-12-29)

**Status:** Accepted for 1.2.0.

### Context

People who run their own server had no way to learn about a new version, fixes for security included,
unless they looked at the site. `versions.json` is already public, and the app already shows one line on
the Agents screen from `GET /v1/me/notice`.

### Decision

- A self-hosted server reads `https://twring.com/selfhost/versions.json` 1 to 10 minutes after it starts
  and then about once a day. Hosted Twring never does, nor does a build that is not an `x.y.z` release.
- When a higher `x.y.z` is listed, the server's admins get a line in the app that says to run
  `twring update`. Members never see it. Dismissing it lasts until the next release.
- `twring status` prints an "Update ready" line when `twring update` would install a newer version.
- It never updates anything. `TWRING_UPDATE_CHECK=off` in `twring.env` stops both.
- The request says only that it comes from a Twring server (its IP address shows, as in any web request): two fixed headers, no version, id, cookie or query, and no
  redirects. We could count servers with it, and chose not to.
- Only numbers are taken from the file, compared as numbers. A failed check says nothing and keeps the
  last answer.

### Known limits

- The app's line does not know the version a server is held to. One held to an exact version, or to an
  older major, still hears of a newer release, and `twring update` stays on what was chosen.
- A server whose `twring` command is older than ADR-078 gets the app's line after its next update, but
  the line in `twring status` only once its command was renewed.

### Rollback

Set `TWRING_UPDATE_CHECK=off`, or publish an image without the check.

## ADR-072: Word and Excel files in chats (2026-12-29)

**Status:** Accepted for 1.2.0 (owner, 2026-12-29)
**Amends:** ADR-045 (what a chat's files may be); private chats are unchanged

### Context

People ask their agents for documents and spreadsheets, and send them their own. Chats carried photos,
PDFs and text files only. A .docx or .xlsx is a zip file: it can hold programs, other files, or a small
file that opens into a huge one. Older apps read a message page with a closed list of file types, so one
new type in it would make the whole chat fail to load, and an older computer drops the whole turn.

### Decision

- `.docx` and `.xlsx` are taken from the phone, from a computer, from Hermes and from AI apps, at most
  10 MB, as before. The type comes from the content, never from the name or the sender's word.
- **Refused, each with one plain sentence:** macros, ActiveX controls, files put inside (OLE objects,
  other documents), a password, templates, the old `.doc` and `.xls`, `.xlsb`, a damaged file, a name that
  says the other program, and a file over 150 MB or 2,000 parts once opened. The sentence travels in the
  `message` of `unsupported_file_type` (415), and the app, the connector and the Hermes plugin show it.
- **The check** (`apps/gateway/src/files/office.ts`) reads the zip's directory from memory, writes nothing
  to disk, and opens only what decides, each with its own cap and one for the whole file: the list of
  content types (512 KB), every list of relationships, links to other workbooks, and the workbooks Word
  keeps for its charts, which must pass the same check as a sent workbook (one level only). Every entry's
  own header must agree with the directory, entries may not overlap, and nothing may sit before, between
  or after them.
- **What a file brings in from outside** is refused: a template on the web or a server, objects, frames,
  sub-documents, and an Excel link to a program (`ddeLink`, `oleLink`, looked for in the whole part).
  Allowed, because ordinary files have them: web links, pictures on the web or the person's own disk,
  links to other workbooks (only from Excel's own link parts), the workbook a Word chart was linked to (on
  the web or their own disk), and on their own disk a template, mail-merge data and a pasted link.
- **The settings part is held to more:** Word takes its template from there without looking at the kind of
  link, so every outside link in it must be on the person's own disk.
- **Also refused:** rich text, web pages and other documents Word would read into this one (`altChunk`), and
  parts named like a program (`.exe`, `.js` and so on).
- **Looser than first planned, because ordinary programs need it:** sizes after the data (streamed zips),
  extra fields, a zip64 field in an entry's own header, folders written with a backslash (older .NET),
  a main part under another name (Word on the web), a type listed but not used (SheetJS), printer
  settings, and in Word one workbook per chart, where Word keeps the chart's numbers.
- **`office_files`** is the feature an app says in `x-twring-features` and a computer in
  `connector.hello`; the server says it in `connector.ready`. Without it:
  - an app gets the message without the file and with the line "[File: name. Update Twring to open it.]",
    the media page leaves the file out, and its own upload of one is refused;
  - a computer is never sent the turn: the message fails with `computer_files_update`.
- What an older app gets is a list with one entry per feature (`DOWNGRADES` in
  `threads/approval-details.ts`). A later kind of message adds its entry there.
- **Private chats take neither type.** The server cannot check a sealed file, and an older phone of the
  same person could not show it.

### Known limits

- Connections, web add-ins and `DDEAUTO` fields stay allowed: Office asks before running them.
- A picture on the web is fetched when the document is opened, which tells its server so.
- A path on the person's own disk may be a network drive with a letter; the check cannot tell.
- A document with more than 200 charts that keep their numbers is refused as too large.
- A workbook whose saved copy of other workbooks opens to more than 16 MB is refused as too large.
- Documents that a program made with `altChunk` are refused until Word has opened and saved them.
- The check does not read every part's content. Twring never opens a file itself: the person's own Word or
  Excel does, with its own protections.

### Rollback

`OFFICE_FILES_ENABLED=false` refuses new ones. Those already in chats stay, and still open.

An older server build works too. The type of such a file is in a column of its own (`files.newer_type`), and
the older columns say sealed, opaque bytes, which every server leaves out of its lists. The message's own
columns hold what an older app gets (the line of text), and the message itself is beside it in `meta.newer`,
which an older server ignores and keeps. On that build the file shows as that line, and is not in the media
list. It is not deleted, and is whole again on the newer build. A message still waiting to be sent goes to
the agent with the line instead of the file, and a file uploaded but not yet sent is refused.

## ADR-073: An agent says how soon a message is needed (2026-12-29)

**Status:** Accepted for 1.2.0 (owner, 2026-12-29)
**Amends:** ADR-047 (the ring after a wait is now shared: `FollowUpRings`), ADR-063 (what ends a held ring)

### Context

An agent could message its owner (a notification) or ring them (a call). Nothing sat between: news that
matters soon was either missed among notifications or rang at once.

### Decision

- A message can be `normal`, `soon` or `urgent`. A message with no word is announced exactly as before.
  - `normal`: a notification without a sound.
  - `soon`: a notification, and one ring later if the message is still unread. The owner sets the wait
    (`soon_ring_after_s`: 1, 2, 5, 10 or 30 minutes, 2 by default). The ring opens the chat.
  - `urgent`: a ring now, with the message's first sentence. Answering calls the agent. Where a ring is
    refused, the message is notified instead.
- **`urgent` overrides nothing.** Do Not Disturb, quiet hours, voice minutes, one ring at a time and six
  rings an hour per agent hold for both, and `soon` shares that same limit. A message's ring counts every
  ring of its agent, so messages never take an agent past six; an approval's ring does not count the rings about
  messages, so an agent that writes a lot cannot silence its own approvals. With its chat on screen an
  `urgent` message does not ring; if the chat is left with it unread, it rings once (looked at every 15
  seconds, for 30 minutes), and that ring opens the chat. During a call with another agent an `urgent` ring is held (ADR-063); its message is
  notified at once, so the ring sends no second notification.
- **The owner's setting comes first.** Someone who chose "Send a message" for finished work gets no ring
  for a call's result, whatever word the agent gives it.
- **No promise that cannot be kept.** Before a message waits, the server looks at the time its ring would go
  out: in Do Not Disturb, in quiet hours at that time, with no phone to ring, no voice minutes or no ring
  left in the hour, nothing waits and the answer is `no`. Quiet hours that end before then do not matter.
- **The ring is about the message, so it ends with it:** read on any phone, a message sent in that chat, a
  call started with that agent, the message, chat, agent or account deleted, or the last phone signed out
  or its notifications switched off. A wait ends, a held ring is dropped without a missed call, and a ring
  in progress stops on every phone. The ring service asks the store again while it saves the invite and once
  more before any push, so a message read in that same instant does not go on ringing.
- **One wait per agent.** A newer `soon` message takes the older one's place and the time it was first to ring, so an agent that
  writes every minute neither rings for each nor puts the ring off for ever. An `urgent` ring ends that wait.
- A call or the chat on screen puts a `soon` ring off (looked at again every 15 seconds), as does another
  agent's ring; the later ring of a permission request or a question waits for another agent's ring in the same way, but never
  rings straight after a ring of its own agent. It is given up 30 minutes after the message, or 10 minutes after its time when the
  owner chose 30 minutes. Any other refusal ends it.
- The urgency travels in the `twring-urgency` header, because older servers refuse an unknown body field:
  they ignore the header and the message is a plain one. The answer's `ring` (`now`, `later`, `no`) comes only
  to a client that sent the header, because older computers read the answer strictly. A word the server
  does not know counts as none.
- A request repeated with its `Idempotency-Key` never rings again; its `ring` says what the first one's ring
  is doing.
- **A private chat ignores the urgency:** it would tell the server something about a sealed message.
- `soon` waits are kept in memory only, like approval rings. A restart drops them; the notification was sent.
  Urgent and held rings are stored rings and survive it.

### Known limits

- "Read" is the chat's read marker, which the app moves when the message was on screen. A notification seen
  but not opened is not read, so `soon` still rings.
- What can change while a message waits (quiet hours switched on, the last phone signed out) still ends the
  wait after the agent was told `later`.

### Rollback

Deploy the older server: it ignores the header. The owner's wait is in its own file
(`ring-soon-wait.json`), because an older server sets aside a `ring-settings.json` row with a field it does
not know, and Do Not Disturb and quiet hours with it. That file never changes shape. The older server does
not read the wait, and Delete my data on it leaves that row (an account id and a number of seconds).

## ADR-074: Questions answered with a tap, and an agent's commands after "/" (2026-12-29)

**Status:** Accepted for 1.2.0 (owner, 2026-12-29)
**Amends:** ADR-065 (`app_features` also says `choices`), ADR-073 (`FollowUpRings` also rings for a question)

### Context

An agent that needed one of a few answers wrote a numbered list, and the owner typed a number. In the
meantime the turn said nothing, so Twring ended it after 2 minutes of silence while the agent still waited.
And nobody knew which commands an agent has.

### Decision

- **A question is an event of its turn:** `choice.required`, with 2 to 10 answers. It is a card in the chat
  (message kind `choice`), modelled on the typed-turn approval. It gives no permission: an approval stays an
  approval.
- **An answer reaches the agent at most once, for the question it was given to, from whoever is first.**
  Everything that can end a question (a tap, typed words, its time, a new question, the owner moving on, the
  agent, the turn's end) goes through one claim taken before anything is awaited. A later tap gets 409
  `choice_settled` with the card as it is. An answer that may not have reached the agent is not sent again:
  the card says the question ended. The app keeps no answer for later.
- One tap sends a single choice. With `multiple`, Send does. "Something else" is a field in the card, so
  the words can never be taken for a new message.
- **Words typed in the message box while a question waits** are its answer when they are a label, a number, or
  anything where the agent takes own words, as long as any message may be. The server decides, so every app version behaves the same. What
  cannot be an answer (a file, a quoted reply, a slash command) ends the question and follows as a message.
  A number or a label that comes just after another answer was given goes nowhere: it meant only that question.
  Before this, such a message waited behind a turn that only its own timeout ended.
- **The agent is always told.** `choice.cancel` says that no answer will come, so an agent that would wait an
  hour goes on. A question ends at the latest 1 minute before the turn's 30 minutes, which leaves the agent
  time to finish. The usual 2 minutes of silence start only when the question is over.
- It notifies like a message, with the first line of the question, and rings once with the approval's rules.
- **Used only when server, computer and app all say `choices`.** Otherwise the agent asks in text. An older
  app beside a newer one reads the card as text with the numbered answers. Calls and private chats never get
  one: the agent asks in words there.
- **Hermes:** the plugin shows only `send_clarify` this way, and falls back to Hermes's own numbered text for
  whatever does not fit. The model and session pickers stay text for now.
- **Commands:** a computer lists them in `connector.hello` (`commands`), for display only. A bad list counts as
  none. The app offers them after "/", and a tap fills the message box and never sends. They are held in memory
  while the computer is connected. Hermes offers a fixed list of 13 everyday ones, so that nothing which
  restarts it, changes its approvals or spends money is one tap away. Any other works when typed.
- `CHAT_CHOICES_ENABLED` (on by default) switches both off.

### Known limits

- A settled question does not take back a notification already on a phone, as for approvals. Its ring stops.
- Waits are in memory. A restart ends the turn, and its question shows as ended.
- A Hermes that waits less than 10 seconds, or a label over 80 characters, means a question in text.

### Rollback

Set `CHAT_CHOICES_ENABLED=false`: computers go back to asking in text, and old cards stay readable.

An older server build works too. A question is stored as the text an older app gets, an ordinary `agent_text`,
with the card beside it in `meta.newer` (its words sealed), which an older server ignores and keeps. Whatever
settles a card writes both. On that build an old question is text, and one that still waited can no longer be
answered. The newer build shows the cards again, and closes any that still waited. A later kind of message
gets the same from its entry in `DOWNGRADES`; one that needs its own column or table must do as much.

## ADR-075: The call microphone on Android: no automatic gain, and a setup per phone (2026-12-29)

**Status:** Accepted for staging. The default is confirmed or changed after the device bench.

### Context

ADR-048 (November) switched off the phone's echo canceller and noise suppressor. On 29 December, on a moto g86 on
loudspeaker, a caller's "wait, wait, wait" over the agent still arrived as pieces of 40 to 180 ms, and the last one
was read as "Great". The same voice at the same distance and volume was heard in full while the agent was silent.
Four measured tries: the agent stopped after 1.0, 2.9 and 3.0 s, and once not at all.

Android's effect list puts three effects on every VOICE_COMMUNICATION recording: echo canceller, noise suppressor
and automatic gain. `dumpsys media.audio_flinger` during a call showed the first two off and the gain on. WebRTC
manages only the first two. A gain that moves ahead of WebRTC's echo canceller changes the echo it has learned, which
makes it cut harder. The phone's sound driver also takes its own call path for that source. That either of them is
what cuts the voice is not proven yet: the bench decides.

### Decision

- The `@livekit/react-native` patch adds `TwringMic`: named setups `vc` (as before: the default), `vc_nogain` (as before,
  automatic gain off; it was the default for one day and made no difference on the moto g86, 30 December), `vr` (VOICE_RECOGNITION), `mic` and `raw` (UNPROCESSED). WebRTC's echo canceller runs in all.
- The gain is held off on our own recording session for as long as it runs. With another app recording the same way at
  that moment nothing is touched, and the log says so. Android lists recordings without names, so ours must be the
  only one with our source twice in a row.
- `MIC_PROFILES` on the gateway (`model=setup;*=setup`) picks a setup per phone model. The gateway sends it in a
  `mic_profile` message on every Android call, `default` when its list has none for that model. A server with no list
  sends nothing. The phone keeps one value for all its servers, the last one it was sent, and uses it from its next
  start. This is the way back without a new app: one call, then a restart of the app. To clear every phone, set
  `*=default` before the list is removed. Older apps ignore the message.
- Model names are written as in the `call_route` log. A name with more than four spaces, or with characters outside
  letters, digits and `._,()+-`, is not reported by the phone message and only `*` reaches it.
- The staging app also reads `debug.twring.mic`, `debug.twring.trials` (WebRTC field trials) and
  `debug.twring.miclog=1` (microphone level before echo cancelling, levels only), set over adb. Production never reads
  them.
- A change to this patch, the capture defaults, the duck rules or voice isolation goes out only after the listening
  bench: a fixed voice talks over the agent, and the server log gives the time to stop, the words that arrived, and
  turns while nobody spoke.

### Consequences

One phone proves nothing for other makers: watch `call_route` with the barge-in numbers per model. The other sources
follow Android's recording route, so Bluetooth must be checked before one of them becomes a default. They also lose
the priority Android gives a call's recording: another app in front that records could silence ours. Without the
automatic gain callers may arrive quieter, so compare the `audio_stats` level too. iPhone is unchanged.

## ADR-076: Stars on messages, and what the message menu holds (2026-12-30)

**Status:** Accepted for staging.

### Context

People want to come back to a message that matters, to copy a part of a long reply, and to see less under every
message: "Listen" stood under each agent reply. All three belong in the menu a long press opens.

### Decision

- A star is one row in its own table, `message_stars`, in `threads.db`. Its key is the message and it is deleted with
  the message, so clearing a chat, deleting an agent and Delete my data take stars along. The 2,000 message limit passes
  over the 500 newest starred messages of a chat.
  Older gateway code never reads the table, so going back needs no step.
- Only typed or written messages (`user_text`, `agent_text`) can be starred, and none in a private chat. Making a chat
  private deletes its stars: a list on the server of what matters in it would say more than a private chat should.
- Only a real change gives the message a new `rev`, so the person's other phones learn it from the socket or from
  catch-up. The socket frame goes only to apps that send the `stars` feature: an older one would put an old message
  on top of what it has loaded, and learns the star from catch-up. It never moves the chat up the list, marks it unread, sends a push or rings. The agent is not told.
- `starred: true` on a message and `stars: true` on the thread list are optional fields. An app shows Star and the
  Starred page only with the second; an older app ignores both.
- A phone that gets a change to a message older than what it has loaded only notes the `rev`. Added alone it would
  stand above a gap that loading older messages then skips.
- The menu is: Reply, Copy, Select text, Listen, Star or Unstar, Share, Delete, Report, each only where it applies.
  The player shows under a message only after Listen is chosen, or while a reply is read out by itself. Sealed
  messages get Select text once opened, on the phone alone, and still no Listen and no star.

### Consequences

Only the 500 newest starred messages of a chat are safe from the 2,000 message limit. Stars are not encrypted: the server knows
which message was starred and when, never more than it knows of the message itself.

## ADR-077: A call opens with a greeting in the agent's voice (2026-12-30)

**Status:** Accepted for staging.

**Amends:** ADR-050 (the greeting is the one line of Twring's that goes in the call transcript)

### Context

Owner: "when user calls the agent, the agent must speak out first". A call was silent until the person
said something, so nobody could tell whether it worked.

### Decision

- Twring says one short line itself, in the agent's voice: "Hey Gowri, it's Hermes. What's up?". It is a
  fixed line per language, not a request to the agent, so it is instant and costs no agent turn.
- The name is the first word of the caller's own profile name; on a shared agent the caller's, never the
  owner's. A name that is missing, an email, has digits or odd characters, is one initial or is very long
  is left out. The agent's saved name is cleaned of controls, markup and symbols, and bounded.
- It waits like an answered ring's opening: gateway ready, phone in the call, its audio flowing for 1 s,
  or 1.5 s without any. A phone that drops before the line starts that wait again when it is back.
- Said once per call, never once the caller's words were sent. While a voice (or a noise like one) is
  heard it waits, looked at every 500 ms for about 6 s, then given up. Never with an opening turn
  (answered ring, demo line, test ring) or on a line without a saved agent.
- It can be talked over like Twring's other lines. Its echo counts for 500 ms after it ends, as an
  answer's does, not the 1 s of the other lines: no work is open behind it, and "hey, what's up" said
  back is the caller's.
- The agent's first turn starts with a fixed note that it greeted the caller, only when they heard some
  of the line. The note has no name: on a shared agent it would go to the owner's computer. It is not in captions, the transcript or later turns. A turn that follows one with no answer
  heard or finished (merged, superseded, failed) carries it again.
- It starts no voice minutes, is no agent turn, and is not in the agent's latency.
- In the call transcript it is the agent's first line, once the caller has said something: without it
  their first words answer nothing. A call with only the greeting still has no transcript.

### Consequences

The caller's first name is sent to the voice provider (Deepgram, Cartesia or xAI) as part of the line.
Neither name is logged, and the agent is not given the caller's. The line's characters count in voice usage, also on
calls the agent never answers, which use none of the plan's minutes. An agent that titles its session by
the first message shows the note there.

### Migration / rollback

Set `PRESENCE_GREETING=off` in `gateway.env` and restart the gateway; `PRESENCE_CUES=off` turns it off too.

## ADR-078: `twring update` renews everything Twring installed (2026-12-30)

**Status:** Accepted for 1.2.0.

### Context

On a self-hosted server `twring update` replaced the Twring image only. Caddy, LiveKit and the `twring`
command itself stayed as they were on the day of the install.

### Decision

- `twring update` downloads the installer kit and checks it against its digest in `versions.json`, as the
  installer does. If the kit's `twring` command is another one, it takes its place and does the update.
  Any later change to an install can so be a step in that command.
- Caddy and LiveKit move to the versions and digests in the kit's `compose.own.yml`. Only a line as the
  installer wrote it changes, and never to an older version: an image the owner chose stays.
- They are part of the same roll back. When Caddy changes, it must also take connections for the update to
  count as good. The renewed command stays after a roll back.
- On a machine that has Twring already, the installer renews the `twring` command and nothing else. That is
  the one step for servers installed before this.
- The command carries a number (`COMMAND`). One with a lower number, or none, never takes its place, so a
  site published from an older branch cannot undo this.
- A new Caddy or LiveKit version goes out with the site deploy that publishes its kit. Publish a new Twring
  image version with it: the notice of ADR-071 looks at image versions only. CI checks that the pinned Caddy accepts our Caddyfile.

### Known limits

- `compose.yml` and the `Caddyfile` are not rewritten from the templates: owners may have changed them.
- LiveKit has no check of its own after its image changes: test a call before a kit with a new one goes out.
- Whoever controls twring.com can change what `twring update` runs as root, as with the installer. The
  update stays something the owner starts.

### Rollback

Publish a kit whose `twring` command has a higher number and no longer does these steps. Servers that updated
keep the newer Caddy and LiveKit.

---

## ADR-079: Which files Claude Code may open in a Twring session (2026-12-31)

**Status:** Accepted. Self-hosted servers and hosted Twring, connector only.

**Context.** Claude Code reads files without asking in Twring sessions. For shared agents the self-hosting guide
asked for a separate login; Twring set no limit of its own.

**Decision.** The connector passes Claude Code permission rules with every session (`--settings`):

- **Every session, the owner's too:** the connector's own folder is closed.
- **A team member's session:** only the agent's folder can be opened, plus a folder with the files that person
  sends. Hidden files in the home folder, and the app data of macOS and Windows, stay closed even when the agent
  runs in the home folder. When the owner allowed edits, a member's edits stay in the agent's folder too, outside
  `.claude`, `.git`, `CLAUDE.md` and `.mcp.json`.

Deny rules win over allow rules in the owner's Claude Code settings.

**Alternatives.**

- Only telling owners to use a separate login: still the advice, but it left the default open.
- A separate empty folder for members: safest, but a shared agent could no longer answer about its project.
- `--restricted`: also drops WebFetch and the owner's own settings, which can hold their sign-in.

**Consequences.**

- A member can still read everything else in the agent's folder, `.env` files in a project included.
- Claude Code's own memory for the folder is still loaded for everyone; the guide says it is shared.
- An allow rule in the owner's own Claude Code settings can widen a member's edits outside the agent's folder
  (not into the closed folders). So can extra folders the owner added in those settings, for reads too (not
  tested).
- The limit to the agent's folder is a Claude Code setting since 2.1.257. Older versions still refuse other
  folders, unless the owner's own settings allow them.
- Claude Code calls its `Read` rules best effort for Grep, Glob and files named with `@`.
- Windows, a shared agent that runs in the home folder: text and Office files a member sends cannot be opened
  (pictures and PDFs can). Run it in a project folder instead.
- **Only Claude Code.** Codex, Gemini CLI, Hermes and custom commands choose what they read themselves, so the
  guide's advice of a separate login stays.
- Tested with the real Claude Code 2.1.332 on Windows, with made-up files. The rules are the same on Linux and
  macOS, but were not run there.

**Rollback.** Publish the previous connector; no saved data changes.

## ADR-080: Measuring the early end of a turn (2026-12-31)

**Status:** Accepted for staging, measurement only.

**Context.** The caller waits about 0.5 s for the confirmed end of their turn. Flux can also send an early "probably
done" (`EagerEndOfTurn`) and take it back (`TurnResumed`). Starting the agent on it could save part of that wait, but
agents here do real things: a request started on half a sentence is worse than a short wait (rule 4).

**Decision.**

- `DEEPGRAM_STT_EAGER_EOT_THRESHOLD` (0.3 to 0.9, not above the real threshold; unset by default) turns the signal on for
  the English model. Flux sends none without it.
- Calls do not act on it. `turn_committed` carries `early_sent`, `early_taken_back`, `early_lead_ms` (the last one before
  the real end) and `early_same`.
- The time saved is `early_lead_ms`; the price is the share of turns with `early_taken_back` above 0.

**Consequences.** Deepgram does not say whether the setting moves the real end of a turn, so compare `quiet_ms` and
`speech_ms` before and after. Acting on the signal needs its own decision.

**Rollback.** Unset it and restart.

## ADR-081: "Ring me tomorrow", one ring at a time the person picks (2027-01-01)

**Status:** Accepted for staging.

**Context.** People whose agent rings them keep using Twring; most agents never do. After a good call the person can
now ask for one ring at a time they pick. Twring must not become a scheduler or a workflow builder for it.

**Decision.**

- The person picks the time, 5 minutes to 48 hours ahead, once, for one of their own agents on a computer. One planned
  ring per agent, five per person. No repeat, no topics, no conditions, no steps after it.
- About three minutes before, Twring sends the agent one fixed question in its usual session. Its last message,
  or the whole sentences of it that fit in 140 characters, is the ring's reason and its opening line. Twring never puts its own words there: no answer, no ring.
- That turn is not in the chat. Twring calls no tool (rule 2) and denies every approval the agent asks for in it.
- The ring is an ordinary one (ADR-024, ADR-063) with every rule: Do Not Disturb, quiet hours, minutes, six an hour.
  When it could not come, the agent is not asked. It may come up to 15 minutes late.
- It rings at most once. The row in `planned-rings.json` is claimed before the agent is asked, a claimed row never
  starts again after a restart, and only whoever removes the row may ring, leave a card or cancel.
- When it does not ring, a missed-call card says why. A call with that agent, a private chat or a removed computer ends
  it without one.
- The part of a longer reply that nobody heard goes to the chat, once, when the ring is missed or declined.

**Alternatives.**

- Sending the question as a chat message from the person: it shows words they did not write.
- Asking the agent to ring by itself at that time: most agents have no clock, and nobody would know that it failed.
- Ringing with a fixed line from Twring: it would speak for the agent.

**Consequences.**

- The computer must be on and linked at that time.
- The question is visible in the agent's own session on the computer.
- After a restart in the last three minutes the agent may already have been asked, so it does not ring; a card says so.
- Agents shared by a server's owner are left out for now, and so are agents behind an address and AI apps.

**Rollback.** Unset `PLANNED_RINGS_ENABLED` and restart. The routes answer 404 and the app hides the offer. What was
planned stays in its file, does not ring, and is still deleted with the agent or the person's data.

## ADR-082: One short line sends an agent to a page that sets it up (2027-01-01)

**Status:** Accepted for staging.

**Context.** The message a person gives their agent (ADR-027) is long, so it has to travel from the phone to the
computer. Many people stop there. A line short enough to type needs no copying.

**Decision.**

- The line is `Set up Twring: read twring.com/go/XXXX-XXXX`. `GET /go/:code` answers in plain text what Twring is, the
  one command that links this computer, and what that command does.
- The wording was tested on real agents. "Connect me to Twring: <address>" was refused by Claude Code in 1 of 5 runs.
  "Set up Twring: read <address>" was followed in 4 of 4. Hermes read the page and ran the setup. Codex is untested.
  A new wording needs a new test.
- The server decides who gets it. The pairing answer carries `go_url` and `go_agents`, from `GO_LINK_BASE` and
  `GO_LINK_AGENTS` (`claude-code,hermes` by default). Every other agent gets the long message, so an agent that starts
  refusing the line is taken off without an app build.
- The page never looks the code up, so it says nothing about which codes exist. Codes, their life and the claim are
  unchanged (ADR-023, ADR-027).
- Hosted Twring only.

**Alternatives.**

- Only shortening the message: any command is too long to type.
- A command to type in a terminal: many people with an agent have never opened one.

**Consequences.** The web server of `GO_LINK_BASE` must pass `/go/` to the gateway before the setting is turned on. An
agent without web access cannot use the line; "It's not working" leads to the long message.

**Rollback.** Unset `GO_LINK_BASE` and restart. The app shows the long message again; the page can stay.

## ADR-083: The app's link by email, and emails people ask for (2027-01-01)

**Status:** Accepted for staging.

**Context.** People who join on a computer often never install the app, and then got a reminder a day later that told
them to open it. People setting up an agent have the line on the phone and need it on the computer.

**Decision.**

- **One automatic email** an hour after someone joins on the website, if they have not signed in in the app, have no
  phone registered for rings, no agent and no call. It is sent once for an account and not later than a day after
  joining. Only people who get a new place on the website while `GET_APP_EMAIL_ENABLED` is on can be due it: turning it
  on mails nobody who joined before.
- `GET /v1/me/access` from anything but the website counts as having the app, so a doubt never mails.
- For the same people the 24 hours before the reminder to connect an agent now start when they first open the app.
  Everyone else's reminder is unchanged.
- **Two emails on request** (`EMAIL_ME_ENABLED`): the app's link from the join page, and the line or long message from
  the app. They go only to the address of the signed-in account, with words the server writes, within small limits.
  Someone who asked for the link does not get the automatic one too.
- They look like the other Twring emails: black, with Twring's mark on the blue card. That mark is one file, the same for
  everyone. No tracking (switched off for each email at ZeptoMail).
- A lost answer from the provider counts as sent (ADR-053), so it is not sent again. The one way to a second copy is the
  server stopping between the send and the note that it was sent. A person who asked is told that it could not be sent,
  since nobody knows.
- `email-stops.json`, a list of account ids kept by the owner, stops both automatic emails. When it cannot be read,
  none is sent.

**Alternatives.**

- An unsubscribe link: each automatic email comes at most once, so there would be nothing left to stop. A reply is
  read by a person, who adds the account to the list.
- A one-time ticket for the join page instead of keeping its sign-in in memory for 10 minutes: more state for the same
  promise.

**Consequences.** Bounces that arrive later are not seen. The limits are kept in memory, so a restart starts them
again.

**Rollback.** Unset both settings and restart. Rows already due are not mailed and lose their address after a day.

## ADR-084: One rule for the work list, and the jobs a call left open (2027-01-01)

**Status:** Accepted for staging.
**Amends:** ADR-064 (who can declare a task, and what follows from one)

**Context.** Only the Hermes plugin could keep the work list. And an agent that promised something on a call often did
not do it after the hang-up, because nothing starts it again. Both belong in Twring, the same for any agent.

**Decision.**

- **Any agent can keep the list.** One on a computer writes a work line in its reply, which the connector takes out and
  sends (`WORK_LINE_ENABLED`, on by default), or uses the connector's `note_work`. The line carries a tag only the
  agents on that computer are told, so text they read cannot make or close a job; at most five count in a turn. The tag
  stays the same after a new link: an agent copies it from earlier in its conversation, which goes on. A connected AI app has the MCP tool
  `note_work`, with the limits and the refusals of ADR-064. Its key is made from the name or title as the Hermes plugin
  makes one. With `WORK_LINE_ENABLED=false` it is not offered either (2027-01-02), so one setting covers every agent.
- **Also an agent Twring cannot give lasting instructions** (amended 2027-01-02): a custom command or an OpenAI address on
  a computer, and an agent behind a web address (`openai-chat`, `cord-rest`, `cord-native`), where the gateway does what
  the connector does. It may keep no conversation, so a note comes with every turn: how to write a job down and which
  ones are open. `openai-chat` gets it in the system message, every other one after the person's words. Its jobs are
  kept by the agent's own names, one list whatever the conversation. One that repeats its input word for word is never
  heard saying the note and is told no more until the process restarts.
- **A conversation from before is told.** Agents keep the instructions a conversation began with (Claude Code ignores new
  ones when it continues a session, Hermes stores them), so the first turn after such a start carries them, for new
  requests only.
- **After a call Twring gives the agent what it left open, once** (`AFTER_CALL_JOBS_ENABLED`, off by default). 20 seconds
  after a call the person was on, the tasks noted on it that are still `working` go to the agent as one message in the
  chat. It starts with "From Twring, after your call", names at most 10 and says how many more there are. `needs_you`
  waits for the person and is left alone.
- It is an ordinary typed turn: Stop, approvals, the queue and files are as they are. A note only the agent reads says
  that the message is not from the owner and is no approval, and that work already finished or running must not be
  started again.
- **Never on top of other work.** With another call to that agent, it waits for the end of that one and takes both
  together. A computer that is off is looked for every minute for 30 minutes. An agent that says `busy` in
  `session.ready`, because the call's own work still runs (ADR-030), is asked again every 30 seconds for 31 minutes.
- **Once per call** is a row written together with the message, so a restart, a second hang-up event or a deleted message
  makes no second one. After a restart, calls that ended in the last 30 minutes are taken up after a minute.
- Its answer is work finished after a call, so the person's own setting, Do Not Disturb and quiet hours decide whether it
  rings. When it fails, a silent message says that the jobs stopped. When the person stops it, nothing is said.
- Only a computer that announced `after_call_jobs` is asked. One from before cannot say `busy`, and could be told to do
  what it is doing.
- When only the line to the computer breaks during that turn, nothing is said: the work goes on there and its result
  comes later. If the computer never returns, the message itself shows that it failed.
- Not for private chats, shared computers, other people's agents or AI apps.
- Twring never changes a task. What it says about the list is what the agent wrote there.

**Alternatives.**

- Waiting inside the call until the work is done: it holds the line and costs minutes.
- Asking the model at the hang-up what it still has to do: one more turn for every call, mostly for nothing.
- Starting the jobs again when they fail: an action could happen twice.

**Consequences.**

- A script behind a custom command, or a REST or native agent, now reads a note after the words. One that compares
  the whole input with fixed words has to look at the first line.
- A web address has no work after the hang-up of its own: an answer still streaming then is cut off, and only a job whose
  line had arrived is given to the agent after the call.
- An agent that does the work but does not update its list is asked about it once. The note tells it not to repeat it.
- A job noted more than 20 seconds after the hang-up, by work that still runs, is seen only if another open job of that
  call kept Twring waiting.
- If the server stops during such a turn, the message shows as interrupted and nothing else is said, unless the computer
  delivers the result later.
- App versions that do not know `auto` show the message as the person's own. Its first words say who wrote it.

**Rollback.** Set `AFTER_CALL_JOBS_ENABLED=false` or `WORK_LINE_ENABLED=false` and restart. The `after_call_asks` table is
new, so an older gateway works with the file, and shows the messages as ordinary ones.

## ADR-085: A voice note is heard again when the chosen language does not fit (2027-01-02)

**Context.** 13% of voice notes on the live server were refused because no words were heard, and for most of those people
none ever worked. A voice note is heard in the chosen language, English until someone chooses. On synthetic speech, Spanish,
Portuguese, Russian, Arabic, Chinese and Tamil heard as English came back empty, and others as a few wrong words that went
to the agent.

**Decision.**

- When the first hearing is empty, under 0.95 sure, or has fewer words than seconds, the same note is heard again by the
  same provider with the same key, in `multi` and in Tamil at the same time.
- `voice/note-hearings.ts` chooses. Two models that heard the same words are right. `multi` is believed from 0.9. The Tamil
  model is believed from 0.75 when the first hearing was lost (under 0.9, or few words) and `multi` is not surer of another
  language. Otherwise the first one stands, and an empty note is still refused: an agent acts on words, so a guess is
  worse than asking again.
- The owner's first real Tamil note (2 January) was heard as unsure English letters, and the first version of this rule,
  which asked the Tamil model for 0.9, kept them. Hence the lower limit, and the confidence of each hearing in the log.
- The chosen language is not changed, and a sure first hearing costs no second request.
- The log says that a note was heard again or had no words, with lengths and language codes, never the words.
- An app that announces `voice_note_empty` gets that error code, says what to do, and offers Delete instead of Retry.

**Consequences.** A note that needs it takes one more request time and is sent to Deepgram up to three times. Korean, Hindi, and
some short sentences, are still often not heard without choosing the language. Malayalam and Telugu can come out in Tamil letters. Notes heard with a person's own xAI key are as before.

## ADR-086: A voice the speech-to-text missed is not a false alarm (2027-01-02)

**Context.** 30 days of live calls, counts only: a caller clearly spoke over the agent 590 times. 92 of those came after
ducking had switched itself off for the call (ADR-015, two ducks without words), and 25 of the 92 neither paused nor cut the
agent. In 26 of 65 such ducks the speech detector was sure of a voice. 26 more came in the first second of an answer, where
both the duck and the voice pause are blocked: the agent stayed loud for 0.5 s (middle) to 1.6 s (slowest tenth). That block
is older than the speech detector.

**Decision.**

- A duck that ends with no words, or with a turn speech-to-text discarded, is not a false duck when at least 100 ms of it
  scored 0.9 or more as speech. It counts only toward `DUCK_UNHEARD_BUDGET`: six ducks that came to nothing, of either
  kind, still turn ducking off, so a TV cannot duck the agent all call long. Words judged echo always count as false. The
  volume comes back, and the onset is learned as echo, exactly as before.
- In an answer's first second the voice pause is allowed after 200 ms of speech with the same 100 ms at 0.9 and the frame that completes it at 0.9 too, from 200 ms
  into the answer (`PAUSE_ANSWER_START_MS`). The duck stays blocked there. Without a speech detector, and on an Android
  loudspeaker with `SPEAKER_HOLD` in `shadow` or `on`, or once its holds turned themselves off, nothing changes.
- The last second stays as it is: 38 of 46 answers there ended by themselves.
- Checked with recorded voices through the real call code and detector: in the first second 48 of 48 voices paused the answer, and
  0 of 72 noises and knocks (4 of 72 before the last frame had to be sure as well).

**Consequences.** Replayed on the same logs (an estimate), clear voices left without a duck fall from 76 to about 31, for
about 20 more short dips in 617 calls. A false pause at an answer's start costs about a second of silence; three in a call turn
the pause off, as before. An answer after a long silence is not helped: the detector needs a second of the agent's voice first.
