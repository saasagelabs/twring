import { AgentStreamGuard, isAdapterError, type TwringAgentAdapter } from '@twring/agent-adapter';
import { INTERRUPTION_KEYTERMS } from '@twring/config/gateway';
import {
  AGENT_HANGUP_LINGER_MS,
  HANGUP_MARKERS,
  SWITCH_LANGUAGES,
  agentFailureReason,
  type AgentEvent,
  type AgentFailureReason,
  type CallTranscript,
  type FloorMessage,
  type StatusMessage,
  type UserTurn,
} from '@twring/contracts';

import { FRAME_MS } from '../audio/pcm';
import type { CallLogger } from '../calls/runtime';
import type { Scheduler } from '../calls/scheduler';
import { toSafeError } from '../redact';
import {
  DUCK_ANSWER_END_MS,
  DUCK_ANSWER_START_MS,
  DUCK_FALSE_BUDGET,
  DUCK_UNHEARD_BUDGET,
  ONSET_MS,
  PAUSE_ANSWER_START_MS,
  DUCK_HOLD_MAX_MS,
  DUCK_RECHECK_MS,
  DUCK_RELEASE_MS,
  BACKCHANNEL_WORDS,
  VOICE_CUT_MS,
  HOLD_CLEAR_THRESHOLD,
  HOLD_LINE_AFTER_MS,
  HOLD_LINE_LATE_MS,
  HOLD_LINE_ROOM_MS,
  HOLD_LINE_UNANSWERED,
  HOLD_SPEECH_MS,
  MAX_SECOND_TURNS,
  SECOND_BEFORE_ONSET_MS,
  SECOND_LATE_MS,
  SECOND_RECHECK_MS,
  SECOND_SETTLE_MS,
  VOICE_HOLD_CLEAR_MS,
  VOICE_HOLD_LOUD_MAX_MS,
  VOICE_HOLD_LOUD_MS,
  VOICE_HOLD_MAX_MS,
  VOICE_HOLD_MS,
  VOICE_HOLD_STRIKES,
  VOICE_HOLD_STRIKES_TOTAL,
  VOICE_LOUD_STRIKES,
  VOICE_LOUD_STRIKES_TOTAL,
  VOICE_PAUSE_FALSE_BUDGET,
  VOICE_PAUSE_MAX_MS,
  VOICE_RESUME_MS,
  VOICE_SURE_MS,
  VOICE_SURE_THRESHOLD,
  type CallerOnset,
  type DuckSnapshot,
  type SpeakerHold,
} from '../voice/duck';
import { splitWords, wordsOf } from '../voice/english-ear';
import { asksForEnglish, asksForLanguage, writtenIn } from '../voice/language-decider';
import type { SttEvent } from '../voice/types';
import {
  CallerVoiceDiagnostics,
  type EpisodeDuckOutcome,
  type SustainedVoice,
  type VoiceEpisodeStats,
} from '../voice/voice-episode';

import {
  ECHO_AFTER_TAIL_SHADOW_MS,
  ECHO_FINISHED_TAIL_MS,
  ECHO_TAIL_MS,
  audibleSpan,
  echoPrefixLength,
  echoWindow,
  echoWords,
  judgeCommit,
  judgeTail,
  newWords,
  spokenChars,
  type EchoWindow,
} from './echo';
import { CallTranscriptBuffer } from './transcript';
import {
  ACK_EXPECTED_WAIT_MS,
  ACK_LATENCY_SAMPLES,
  ACK_LINE_AFTER_MS,
  ACK_LINE_FIRST_AFTER_MS,
  CUE_FINISH_GRACE_MS,
  CUE_WHOLE_MAX_MS,
  GENERIC_PROGRESS_LINE_AFTER_MS,
  HANG_UP_OFFER,
  HANG_UP_OFFER_FRESH_MS,
  HANG_UP_OFFER_LEAD_MS,
  HEARD_GENERIC_GAPS_MS,
  HEARD_LINE_AFTER_MS,
  MAX_PROGRESS_LINES,
  OPENING_TURN_QUIET_MS,
  PRESENCE_TONE_AFTER_MS,
  PROGRESS_LINE_AFTER_MS,
  PROGRESS_LINE_RECHECK_MS,
  PROGRESS_LINE_REPEAT_MS,
  ackLine,
  expectedWaitMs,
  progressLine,
  spokenActivityLabel,
  type WorkReach,
} from './presence';
import {
  CHECK_IN_WORDS,
  LINES,
  PHONE_ONLY_APPROVALS,
  STOP_WORDS,
  type LineLanguage,
} from './lines';
import { GREETING_NOTE, greetingLine, spokenAgentName, spokenFirstName } from './greeting';
import { SpeechTextFilter } from './speech-text';
import { describeApproval, type ApprovalFacts } from './approval-describer';
import {
  APPROVAL_TIMEOUT_MS,
  MAX_APPROVAL_WORDS,
  UNKNOWN_AGENT_NAME,
  approvalPhonePrompt,
  approvalPrompt,
  approvalQuestionEnd,
  withApprovalFacts,
  approvalTitle,
  approvalVoiceDecision,
  cleanApprovalText,
} from './approvals';

/** Named agent budgets (CALL_STATE_MACHINE §10). Exceeding one ends the turn, never the call. */
export const AGENT_TIMEOUTS = {
  /** Committed turn → first agent event. */
  firstEventMs: 20_000,
  /** Longest silence between agent events once it has started. */
  idleMs: 30_000,
  /** Whole turn, however busy the agent is. */
  totalMs: 180_000,
} as const;

/** Visible reply text is sent to the phone at most this often while it streams. */
const TEXT_UPDATE_MS = 150;
/** A turn with a silence at least this long is logged with its length (`turn_silence`). */
const SILENCE_LOGGED_MS = 10_000;
/** "About one minute left." comes at least this long after another line of Twring's. */
const NOTICE_AFTER_LINE_MS = 2_000;
/**
 * How late speech recognition may say speech began: about 750 ms is the median (ADR-015), so more.
 * The question's last sentence, how to answer, lasts longer: who hears it out never meets this.
 */
const SPEECH_START_LAG_MS = 1_200;
/** The most missed sound speech recognition is given at once when it comes back (STT_BACKLOG_SAMPLES). */
const HEARING_REPLAY_MS = 2_000;
/** How often a playing approval question is checked for how far it got. */
const QUESTION_WATCH_MS = 100;
/** How often a question is asked again of a caller who answers before they heard what is asked. */
const MAX_UNHEARD_REASKS = 3;
/** Longest reply text shown on the phone; status packets are size-capped. */
const MAX_VISIBLE_CHARS = 1500;
/**
 * While a reply is spoken, the phone gets only what the caller has heard, at most this many
 * characters ending at the spoken position (ADR-050): captions in step with the voice.
 */
export const SPOKEN_WINDOW_CHARS = 400;
/** Bound on a turn's speech-to-text checkpoints; past it, every other one is dropped. */
export const MAX_CAPTION_CHECKPOINTS = 256;
/** Letters, marks, digits and joiners: inside a word for caption clipping. */
const WORD_CHAR = /[\p{L}\p{M}\p{N}'’_-]/u;
/** C0 controls other than tab and newline: meaningless on screen, 6 bytes each once JSON-escaped. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F]/g;
/** Half a surrogate pair on its own: renders as garbage and JSON-escapes to 6 bytes. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Shown while the agent works without saying what it is doing (UX_UI_SPEC §12). */
const GENERIC_ACTIVITY = 'Working…';

/**
 * Bound on a user turn's text after merging unanswered superseded turns into it ("keep talking");
 * past it, the most recent text is kept.
 */
export const MAX_MERGED_TURN_CHARS = 2000;
/**
 * An answer the agent finished while the caller kept talking is spoken before the next answer, up
 * to this long (about 40 s of speech); a longer one stays in the chat only.
 */
export const MAX_CARRIED_SPEECH_CHARS = 600;

/** Bound on any user turn's text sent to an agent; past it, the most recent text is kept. */
export const MAX_USER_TURN_CHARS = 8000;

/** The greeting is not said over a caller whose voice was heard this recently (ADR-077). */
const GREETING_VOICE_WINDOW_MS = 500;

export const MERGED_TURN_NOTE =
  '[Your last reply was cut off because I kept talking. Here is my full request:]';

/**
 * Adapters whose `streamingText: false` means a real agent that doesn't stream, so the caller gets
 * the one-time `agent_not_streaming` notice. Built-in test lines (the repeat agent) answer in one
 * piece on purpose and stay quiet.
 */
const NOT_STREAMING_NOTICE_ADAPTERS: ReadonlySet<string> = new Set(['cord-native', 'cord-rest']);

/** The most recent `max` UTF-16 units of `text`, never starting on half a surrogate pair. */
function keepRecent(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(-max);
  const first = kept.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? kept.slice(1) : kept;
}

/**
 * Words that only ask the agent to stop talking (ADR-017). A barge-in made of nothing else is not
 * sent to the agent: the cut already did what the caller asked. English; a call's language adds
 * its STOP_WORDS (isFloorControl).
 */
export const FLOOR_CONTROL_WORDS: readonly string[] = [
  'wait',
  'stop',
  'hold on',
  'hang on',
  'one second',
  'one sec',
  'pause',
  'shh',
  'sorry',
  'excuse me',
];

/**
 * A 1–2 word barge-in that is not all floor-control words is held this long (ADR-017): echo
 * cancellation clips the first word spoken over the agent ("wait" → "Rate"), so the caller's next
 * words likely say what they meant.
 */
export const SHORT_BARGE_IN_GRACE_MS = 1500;

const FLOOR_CONTROL_PHRASES = FLOOR_CONTROL_WORDS.map((w) => echoWords(w));

/**
 * Words that ask a working agent to stop what it is doing (ADR-026): the STT interruption keyterms
 * plus explicit cancels. Unlike other talk, a stop request cancels a turn that has started a tool.
 */
export const STOP_REQUEST_WORDS: readonly string[] = [
  ...new Set([
    ...INTERRUPTION_KEYTERMS,
    'stop',
    'cancel',
    'wait',
    'hold on',
    'never mind',
    'nevermind',
    'stop it',
    'cancel that',
  ]),
];

/**
 * A stop request is short: at most this many words, at least one a stop word and the rest from
 * STOP_FILLER_WORDS or the agent's display name ("Hermes, stop", "no, cancel", ADR-028).
 */
export const MAX_STOP_REQUEST_WORDS = 6;

/** Words allowed around a stop word without making it a real request ("please stop"). */
export const STOP_FILLER_WORDS: readonly string[] = ['please', 'no', 'ok', 'okay', 'just', 'hey'];

// Longest first: "stop it" must not be read as "stop" followed by a stray "it".
const STOP_REQUEST_PHRASES = STOP_REQUEST_WORDS.map((w) => echoWords(w)).sort(
  (a, b) => b.length - a.length,
);

const STOP_FILLERS: ReadonlySet<string> = new Set(STOP_FILLER_WORDS.flatMap((w) => echoWords(w)));

/**
 * `text` only asks the agent to stop ("Stop.", "Cancel that!", "never mind, wait", "Hermes,
 * stop"): stop words plus fillers or the agent's name, never a request ("stop the build").
 */
export function isStopRequest(text: string, agentName?: string): boolean {
  const words = echoWords(text);
  if (words.length > MAX_STOP_REQUEST_WORDS) return false;
  const name = new Set(agentName === undefined ? [] : echoWords(agentName));
  const rest = words.filter((w) => !STOP_FILLERS.has(w) && !name.has(w));
  return consistsOf(rest, STOP_REQUEST_PHRASES, false);
}

/** `words` is one or more floor-control phrases and nothing else ("stop stop", "hold on wait"). */
export function isFloorControl(words: readonly string[], language: LineLanguage = 'en'): boolean {
  return consistsOf(words, floorControlPhrases(language), true);
}

const FLOOR_CONTROL_BY_LANGUAGE = new Map<LineLanguage, readonly (readonly string[])[]>();
/** English floor-control phrases plus the call language's stop words. */
function floorControlPhrases(language: LineLanguage): readonly (readonly string[])[] {
  let phrases = FLOOR_CONTROL_BY_LANGUAGE.get(language);
  if (phrases === undefined) {
    phrases = [
      ...FLOOR_CONTROL_PHRASES,
      ...(STOP_WORDS[language] ?? []).map((w) => echoWords(w)),
    ].sort((a, b) => b.length - a.length);
    FLOOR_CONTROL_BY_LANGUAGE.set(language, phrases);
  }
  return phrases;
}

/** `words` is one or more of `phrases` and nothing else (and "shh", when `shush`). */
function consistsOf(
  words: readonly string[],
  phrases: readonly (readonly string[])[],
  shush: boolean,
): boolean {
  if (words.length === 0) return false;
  let i = 0;
  outer: while (i < words.length) {
    if (shush && /^sh+$/.test(words[i] ?? '')) {
      i += 1;
      continue;
    }
    for (const phrase of phrases) {
      if (phrase.length > 0 && phrase.every((w, k) => words[i + k] === w)) {
        i += phrase.length;
        continue outer;
      }
    }
    return false;
  }
  return true;
}

// Longest first: "mm-hmm" must not be read as "mm" followed by a stray "hmm".
const BACKCHANNEL_PHRASES = BACKCHANNEL_WORDS.map((w) => echoWords(w)).sort(
  (a, b) => b.length - a.length,
);

/** `words` only acknowledge ("yeah", "okay got it"), asking nothing. */
function isBackchannel(words: readonly string[]): boolean {
  return consistsOf(words, BACKCHANNEL_PHRASES, false);
}

const CHECK_IN_BY_LANGUAGE = new Map<LineLanguage, readonly (readonly string[])[]>();
/** English check-in phrases plus the call language's, longest first. */
function checkInPhrases(language: LineLanguage): readonly (readonly string[])[] {
  let phrases = CHECK_IN_BY_LANGUAGE.get(language);
  if (phrases === undefined) {
    phrases = [...(CHECK_IN_WORDS.en ?? []), ...(CHECK_IN_WORDS[language] ?? [])]
      .map((w) => echoWords(w))
      .sort((a, b) => b.length - a.length);
    CHECK_IN_BY_LANGUAGE.set(language, phrases);
  }
  return phrases;
}

/**
 * `words` only ask whether anyone is there ("hello?", "Hermes, can you hear me?"): check-in phrases
 * with or without the agent's name, or its whole name alone.
 */
export function isCheckIn(
  words: readonly string[],
  language: LineLanguage = 'en',
  agentName?: string,
): boolean {
  if (words.length === 0) return false;
  const name = agentName === undefined ? [] : echoWords(agentName);
  const rest = words.filter((w) => !name.includes(w));
  // One word of a longer name may be a request of its own ("build" to "Build Agent").
  if (rest.length === 0) return words.join(' ') === name.join(' ');
  return consistsOf(rest, checkInPhrases(language), false);
}

/** A voice pause in progress (ADR-015): the turn's speech waits, nothing cancelled. */
interface VoicePause {
  generationId: string;
  /** On an Android loudspeaker (ADR-015): the floor shows listening, and the times are longer. */
  hold: boolean;
  /** A hold begun by loud scraps (SPEAKER_HOLD_LOUD): short until speech shows up in it. */
  loud: boolean;
  /** The voice was reported again in it, no longer only as loud scraps. */
  spoke: boolean;
  at: number;
  /** The onset that started it. */
  onsetAt: number;
  voiceMs: number;
  /** STT is in a turn it heard start: only its words (or the cap) end the pause. */
  stt: boolean;
  /** When the caller's voice ended, unless they are talking now. */
  voiceEndedAt: number | undefined;
  cancelResume: (() => void) | undefined;
  cancelCap: () => void;
  /** The wait for the short line ("Yes?"), and when it was said. */
  cancelLine: (() => void) | undefined;
  lineAt: number | undefined;
  /** STT had words in it: the second listener's no longer count. */
  mainWords: boolean;
  second: SecondInHold;
}

/** What the second listener heard in a hold (SPEAKER_HOLD_SECOND). */
interface SecondInHold {
  /** Real words, in any letters: the caller spoke. */
  spoke: boolean;
  /** Real words in Latin letters: garbled echo can come out in others. */
  latin: boolean;
  /** Real words in its turn going on now. */
  open: boolean;
  /** Its finished turns that may be the caller's turn. */
  turns: SecondTurn[];
  cancelSettle: (() => void) | undefined;
  /** Lines logged once a hold. */
  logged: Set<string>;
}

interface SecondTurn {
  text: string;
  words: number;
  /** Wall clock. */
  startedAt: number;
  endedAt: number;
  confidence: number | undefined;
}

/** The second listener's words that were used: STT may still report the same ones. */
interface SecondUsed {
  at: number;
  /** The end of the last turn used: speech since then was not in it. */
  heardUntil: number;
  words: string[];
  /** STT was in a turn then: its end is judged whenever it comes. */
  mainOpen: boolean;
}

/** A letter that is not Latin. */
const OTHER_SCRIPT = /[^\P{L}\p{Script=Latin}]/u;

/** Words one listener hears and the other does not, and that say no more than a yes. */
const SMALL_WORDS: ReadonlySet<string> = new Set(
  'yes yeah yep yup sure ok okay right alright oh ah uh um hm hmm mm well so and hey please'.split(
    ' ',
  ),
);
const NO_WORDS: ReadonlySet<string> = new Set(['no', 'nope', 'nah']);

/**
 * How many of `words`, from the first, were already sent as `sent`. A new sentence that only shares a
 * word or two with it is no copy: most of what is taken off must be words that were sent. "Yeah, sure"
 * and "Sure, sure" are copies of "Sure": a yes sent twice could do something twice.
 */
function alreadySent(sent: readonly string[], words: readonly string[]): number {
  const known = new Set(sent.flatMap((word) => echoWords(word)));
  const all = (some: readonly string[], set: ReadonlySet<string>) =>
    some.flatMap((word) => echoWords(word)).every((word) => set.has(word));
  const small = all(sent, SMALL_WORDS);
  if (all(words, known) || (small && all(words, SMALL_WORDS))) return words.length;
  const same = sentFrom(sent, words, known);
  const lead = words.findIndex((word) => !all([word], SMALL_WORDS));
  if (small) return Math.max(same, lead);
  if (same > 0 || lead <= 0) return same;
  const after = sentFrom(sent, words.slice(lead), known);
  return after === 0 ? 0 : lead + after;
}

function sentFrom(
  sent: readonly string[],
  words: readonly string[],
  known: ReadonlySet<string>,
): number {
  const same = wordsOf(sent, words);
  const taken = words.slice(0, same).flatMap((word) => echoWords(word));
  return taken.filter((word) => known.has(word)).length * 2 >= taken.length ? same : 0;
}

/** The speech half of the voice pipeline, as the conversation drives it. */
export interface SpeechOutput {
  begin(committedAt: number): string;
  append(generationId: string, text: string): void;
  end(generationId: string): void;
  cancel(reason: 'barge_in' | 'superseded' | 'call_ended'): void;
  /** Scheduler time the caller's voice rose over the speech in progress, if it did (telemetry). */
  callerOnsetAt(): number | undefined;
  /** Lowers speech in progress under the caller's voice, cutting nothing (ADR-015 duck). */
  duck?(): void;
  /**
   * Brings ducked speech back up to full volume. `falseOnset`: what ducked it was not the caller
   * taking a turn (echo, noise, silence), so its level is echo to learn.
   */
  unduck?(falseOnset: boolean): void;
  /** What the duck detector saw just now (telemetry). */
  duckSnapshot?(): DuckSnapshot | undefined;
  /** The caller has stayed loud since the onset that ducked (holds the duck, capped). */
  callerActive?(): boolean;
  /** Stops publishing speech at once, holding the rest queued (ADR-015 voice pause). */
  pause?(): void;
  /** Plays held speech on from where it paused. */
  resume?(): void;
  /** Has the short line of a hold ready as sound (ADR-015). */
  prepareHoldLine?(language: LineLanguage, text: string): void;
  /** Says it in a voice pause: how long it is in ms, or undefined when it is not ready. */
  sayInHold?(language: LineLanguage): number | undefined;
  /** Scheduler time of the caller's last loud frame, with or without an onset (none fire in a pause). */
  callerLoudAt?(): number | undefined;
  /**
   * How much of the caller's audio since then was loud and scored as speech (at `minProb` or more
   * when given), in ms. Undefined when the call has no speech detector.
   */
  callerSpeechMs?(since: number, minProb?: number): number | undefined;
  /** Scheduler time speech recognition last came back after a drop, and was given the sound it missed. */
  hearingBackAt?(): number | undefined;
  /** Loud ms of the caller's voice since the latest onset (a duck that lifts under VOICE_CUT_MS was a click). */
  callerVoiceMs?(): number | undefined;
  /**
   * Plays the short "heard you" tone (ADR-028) on the outgoing audio. Twring's own audio like TTS,
   * but no generation: nothing to echo-match, nothing a barge-in has to cut.
   */
  playTone?(): void;
  /** Audio of this generation played out so far, in ms (echo window position). */
  playedMs(generationId: string): number;
  /** The generation's whole audio length, once TTS has delivered all of it. */
  totalAudioMs(generationId: string): number | undefined;
}

/** A generation's speakable text and when it stopped being audible (echo window, ADR-015). */
interface SpokenGeneration {
  id: string;
  text: string;
  /** Its first frame played. */
  played: boolean;
  /** Played out in full (the playout position is the end of its text). */
  finished: boolean;
  /** Scheduler time its last frame played, or it was cut or failed. */
  endedAt?: number;
  /**
   * Twring's own line (ADR-028, ADR-032): its echo counts for ECHO_TAIL_MS even when it played out,
   * because a working turn is still open behind it and an echoed "one moment" must not supersede it.
   * Not the greeting (ADR-077): nothing is open behind it, and a prompt "hey, what's up" is the caller's.
   */
  cue?: true;
}

/** Playing, or ended so recently that its echo may still arrive (`audibleGenerations`). */
function stillAudible(g: SpokenGeneration, now: number): boolean {
  return (
    g.endedAt === undefined ||
    now - g.endedAt < (g.finished && g.cue !== true ? ECHO_FINISHED_TAIL_MS : ECHO_TAIL_MS)
  );
}

/** A generation's text and the stretch of it an utterance may have heard. */
interface EchoSpan {
  text: string;
  start: number;
  end: number;
}

/** The caller's utterance in progress, from speech start to commit or discard. */
interface Utterance {
  /** It started while the agent was audible: only then can it be echo. */
  audibleStart: boolean;
  /** A partial proved it is not echo: its commit is never dropped. */
  real: boolean;
  /** Words of the previous partial (partials are cumulative). */
  lastWords?: string[];
  /**
   * Per generation, the one continuous stretch of its text audible at any point while the
   * utterance was live (min start, max end), so a long echo commit matches as a single run.
   */
  spans: Map<string, EchoSpan>;
  echoLogged: boolean;
  /** It confirmed a barge-in that cut the agent's speech. */
  cut: boolean;
  /**
   * It started shortly after an answer played out (not audible any more): that answer's text and
   * how long ago it ended, judged at commit as a shadow check, never dropped (issue 80).
   */
  afterTail?: { text: string; sinceEndMs: number };
  /** It started once a hold had kept the agent silent for longer than its echo lasts. */
  startedInHold?: boolean;
  /**
   * The caller spoke once a hold had kept the agent silent for longer than its echo lasts (without
   * a speech detector: it started then): its words are theirs, even when the agent said the same.
   */
  inHold?: boolean;
  /** Its speech start cancelled the agent's pending hang-up: an echo drop schedules it again. */
  cancelledHangup?: boolean;
  /** It started so soon after the second listener's words were used that it may repeat them. */
  afterSecond?: boolean;
  /** When it began (scheduler time). */
  at: number;
  /** Twring's short line in a hold was in the air during it: its words may begin with that. */
  line?: HoldLineSaid;
}

/** Twring's short line in a hold, as the phone may pick it up again. */
interface HoldLineSaid {
  words: readonly string[];
  at: number;
  /** Scheduler time its last frame played. */
  endsAt: number;
}

/** A turn starting this soon after an answer played out is logged with how much it repeats it. */
const ECHO_EVIDENCE_MS = 3000;

/** A short committed utterance waiting for the caller's next words (ADR-017). */
interface HeldShortTurn {
  text: string;
  words: number;
  reason: 'barge_in' | 'turn';
  startedAt: number;
  cancelTimer: () => void;
  /** The grace ran out while the caller was talking again: sent (or merged) once that settles. */
  expired: boolean;
}

export interface ConversationOptions {
  callId: string;
  /**
   * Makes turn ids unique across calls. Agents and connectors reuse a turn's id as an
   * Idempotency-Key, so two calls that both sent `turn_1` would lose the second call's result.
   */
  turnIdPrefix?: string;
  adapter: TwringAgentAdapter;
  speech: SpeechOutput;
  scheduler: Scheduler;
  logger: CallLogger;
  /** Reliable status channel to the phone. */
  send: (message: StatusMessage) => void;
  /** Wall clock for turn timestamps; the scheduler's clock is monotonic. */
  wallClock?: () => number;
  timeouts?: Partial<Record<keyof typeof AGENT_TIMEOUTS, number>>;
  /**
   * A turn failed in a way no later turn can recover from (the agent rejected Twring's credentials).
   * Request-per-turn agents (REST) only reveal this on the first turn; the runtime ends the call.
   */
  onAgentUnusable?: (code: string) => void;
  /**
   * The agent asked to hang up (its hang-up marker, ADR-024), its reply played out, and the owner
   * stayed quiet for AGENT_HANGUP_LINGER_MS: the runtime ends the call as `agent_hangup`.
   */
  onAgentHangup?: () => void;
  /** Holds came to nothing too often (`setHold`): there are no more in this call. */
  onHoldDisabled?: () => void;
  /** Whether `secondHeard` may give a hold the caller's words (SPEAKER_HOLD_SECOND). Default off. */
  holdSecond?: SpeakerHold;
  /** Whether loud scraps of a voice start a hold too (SPEAKER_HOLD_LOUD). Default off. */
  holdLoud?: SpeakerHold;
  /** Whether a hold in which the caller spoke but no words came says "Yes?" (SPEAKER_HOLD_LINE). */
  holdLine?: boolean;
  /**
   * The agent sent its first event of the call (the first proof it was reached). Once per call;
   * voice minutes count from here (ADR-057).
   */
  onAgentAnswered?: () => void;
  /** The agent's display name: "Hermes, stop" is still only a stop request (ADR-028). */
  agentName?: string;
  /** The language the owner speaks: Twring's own lines and spoken answers use it. Default 'en'. */
  language?: LineLanguage;
  /** The "heard you" tone and spoken progress lines while the agent works (ADR-028). Off unless set. */
  presenceCues?: boolean;
  /** A short spoken "one moment" while the agent is still silent (ADR-032). Needs `presenceCues`. */
  acknowledge?: boolean;
  /**
   * "One moment" comes after exactly this long, whatever earlier answers took, and a short line of
   * Twring's that is heard already ends before the answer starts (ADR-032, 2027-01-01). Unset: the
   * earlier rule, from the call's last answers.
   */
  ackAfterMs?: number;
  /** "Still working on it." goes on, at growing gaps, for as long as a turn is silent (ADR-028). */
  longWaitLines?: boolean;
  /**
   * Whether work that goes on after a hang-up reaches the person now, and how (ADR-028). Unset: the
   * line that says they can hang up is never said.
   */
  workReach?: () => Promise<WorkReach | undefined>;
  /**
   * "Got it, still working on it." when the caller's words wait behind a working turn (ADR-028).
   * Needs `presenceCues`.
   */
  heardLine?: boolean;
  /** A permission question also says what a command can do (APPROVAL_SPOKEN_FACTS). */
  approvalFacts?: boolean;
  /** The agent runs on someone else's computer: no line may speak of "your computer". */
  sharedAgent?: boolean;
  /** Whether the caller's phone is in the call now; unset means always. */
  callerPresent?: () => boolean;
  /** Grace for a short normal turn; absent or 0 sends it immediately. */
  shortTurnHoldMs?: number;
}

/** Any hang-up marker in any letter case (`⟪HANGUP⟫` must not be spoken either). */
const HANGUP_PATTERN = new RegExp(
  HANGUP_MARKERS.map((marker) => marker.replace(/[[\]]/g, '\\$&')).join('|'),
  'gi',
);

/**
 * Removes hang-up markers from `text`. Unless `flush`, a trailing piece that could still become a
 * marker once more text arrives is returned as `carry` instead of being released.
 */
export function stripHangupMarkers(
  text: string,
  flush: boolean,
): { text: string; carry: string; found: boolean } {
  const out = text.replace(HANGUP_PATTERN, '');
  const found = out.length !== text.length;
  if (flush) return { text: out, carry: '', found };
  for (let length = Math.min(out.length, 10); length > 0; length -= 1) {
    const tail = out.slice(-length);
    const lower = tail.toLowerCase();
    if (HANGUP_MARKERS.some((marker) => marker.length > length && marker.startsWith(lower))) {
      return { text: out.slice(0, -length), carry: tail, found };
    }
  }
  return { text: out, carry: '', found };
}

type Budget = 'firstEvent' | 'idle' | 'total';

type Floor = Pick<FloorMessage, 'floor' | 'turn_id' | 'activity'>;

interface Turn {
  id: string;
  controller: AbortController;
  committedAt: number;
  filter: SpeechTextFilter;
  visible: string;
  lastTextSentAt: number;
  textTimer?: () => void;
  /** The generation speaking this turn, from `begin` until the pipeline reports it finished/failed. */
  generationId?: string;
  /** The generation was ended (agent done, or a tool/activity boundary) and is playing out. */
  generationEnded: boolean;
  speaking: boolean;
  /** The caller barged in: nothing more from this turn is spoken; its text is still shown. */
  muted: boolean;
  /**
   * Speakable text held back while the caller talks over a working agent (ADR-015), or while the
   * previous generation, already ended, is still playing out.
   */
  heldSpeech: string;
  /** Everything this turn handed to speech (spoken or held), for an unheard answer to carry over. */
  spoken: string;
  /** The agent finished this turn's answer (not failed or timed out). */
  answered: boolean;
  /** An earlier unheard answer this turn speaks first; it travels on until it is heard. */
  carried: string;
  /**
   * The generation playing is the previous turn's answer, still finishing while this turn's agent
   * works (a queued turn sent early): this turn's own speech waits behind it.
   */
  inherited: boolean;
  /** Queued words sent while the previous answer still played (owner decision 2026-11-12). */
  sentEarly: boolean;
  /** Held text crossed a tool/activity boundary: once released, its generation is ended at once. */
  heldBoundary: boolean;
  speechDone: boolean;
  agentDone: boolean;
  activity?: string;
  firstEventLogged: boolean;
  firstTextLogged: boolean;
  timers: Map<string, () => void>;
  /** Owner text, including any merged unanswered turns, without the agent-only note. */
  userText: string;
  /** How many committed user turns that text spans. */
  mergedTurns: number;
  /** Some of this turn's speech was audible: the caller heard an answer to it. */
  heard: boolean;
  /**
   * The caller cut this turn off with floor-control words or a held short barge-in (ADR-017): it
   * runs on silently and the floor shows listening, not agent_working.
   */
  yielded: boolean;
  /** The agent reported a tool call or activity: it may have acted, so the turn is never re-sent. */
  mayHaveActed: boolean;
  /** The agent started a tool: more talk is queued behind this turn, not sent over it (ADR-026). */
  toolStarted: boolean;
  /** Agent text that may be the start of a hang-up marker, held until the next delta. */
  markerCarry: string;
  /** The agent's text carried a hang-up marker (ADR-024). */
  hangupRequested: boolean;
  /** An answered ring's opening turn (ADR-024): no tone, and a quiet start (ADR-028). */
  opening: boolean;
  /** Where `activity` came from, for the progress line's log. */
  activityKind?: 'tool' | 'activity';
  /** Scheduler time of the commit, the agent's last text, or its last speech ending (ADR-028). */
  lastTextAt: number;
  /** Progress lines spoken for this turn, and when the last one started (ADR-028). */
  progressLines: number;
  lastLineAt?: number;
  /** A due line was skipped; wait for the next repeat interval before checking again. */
  lastProgressCheckAt?: number;
  lastSpokenProgressLabel?: string;
  genericProgressSaid: boolean;
  /** How often it was said in this turn: in place of the second, the offer to hang up. */
  genericLines: number;
  /** What `workReach` answered last, and when. */
  reach?: { how: WorkReach | undefined; at: number };
  /** Progress lines that named an activity: after a heard-line, only these count to the cap. */
  activityLines: number;
  /**
   * When the heard-line, or a generic line in its place, was said for this turn (once). Progress
   * lines then go on though muted.
   */
  heardLineAt?: number;
  /** "Still working on it." said after another line: each waits longer than the one before. */
  heardGenerics: number;
  /** When the caller last heard this turn's speech, or a whole "one moment"; at first, its commit. */
  lastHeardAt: number;
  /** Since when nothing at all is heard in this turn; undefined while something is. */
  quietFrom: number | undefined;
  /** The longest such silence so far, for the log. */
  silenceMaxMs: number;
  /** Speech or "one moment" came after the words that wait: it began since they were queued. */
  heardSinceQueued: boolean;
  /**
   * The caller asked for quiet ("one second"): no heard-line, and nothing more after one, until a
   * request of theirs is queued.
   */
  quietAsked: boolean;
  /** The owner heard an acknowledgement for this request, here or in a turn it took in (ADR-032). */
  acked: boolean;
  /** The agent's stream failed after some of the answer was spoken: say so once it has played. */
  replyBroken: boolean;
  /** The agent ran out of time, or failed, before any words: once the turn is over, Twring says so. */
  noAnswer: 'timeout' | 'failed' | 'unread' | undefined;
  /** Why the agent failed, when its code says so: the line about it names the reason. */
  failureReason?: AgentFailureReason;
  /** The rest of this answer is only on the screen: the voice was lost or cannot read it (ADR-069). */
  unread: boolean;
  /** Twring already told the caller this turn's request was not approved. */
  saidNo: boolean;
  totalBudgetRemaining: number;
  totalBudgetStartedAt: number;
  approval?: PendingApproval;
  /** Where this turn's own generation starts in `spoken`, and how much went into it. */
  genStart: number;
  genChars: number;
  /** Characters of `spoken` the caller has heard (never moves back). */
  heardSpeech: number;
  /** (`spoken` length, `visible` length) as text arrived: maps heard speech onto visible text. */
  checkpoints: [number, number][];
  /** Visible characters the captions have reached (never moves back). */
  captionPos: number;
  /** The playout ticker that moves the captions on while speech plays. */
  captionTimer?: () => void;
  /** Captions show the whole visible text again (TTS failed). */
  captionsWhole: boolean;
  lastCaption?: string;
  lastCaptionFinal?: boolean;
  /** An unheard answer this turn speaks first: its visible text, and its length in `spoken`. */
  carriedVisible: string;
  carriedSpeech: number;
  /** What the owner said in this turn, merged turns included, for the transcript. */
  youText: string;
  /** This turn's line in the call transcript. */
  youLine?: number;
  /** What the agent said in this turn is in the transcript (or was carried on, or never heard). */
  agentRecorded: boolean;
}

/** The one approval a turn may be waiting on (ADR-029). */
type ApprovalMessage = Extract<StatusMessage, { type: 'approval' }>;

interface PendingApproval {
  id: string;
  cancelTimeout: () => void;
  /** How many times it was asked again. */
  reasks: number;
  /** Wall time it was asked: an answer the owner started before then was not to this question. */
  askedAt: number;
  /** The same on the scheduler's clock. */
  askedFrom: number;
  /** Scheduler time the caller had first heard what is asked (not yet: a spoken yes does not count). */
  heardAt?: number | undefined;
  /**
   * The language whose spoken answers count: the one it was asked in, or one the call switched to
   * since that takes none (ADR-069). It never goes back, so such an approval stays phone only.
   */
  language: LineLanguage;
  /** The question, in the language of Twring's lines now. */
  prompt: () => string;
  /** What the phone was shown, sent again when the phone rejoins. */
  message: ApprovalMessage;
}

/** A line Twring speaks itself in the agent's voice (ADR-028): never sent to the agent. */
interface Cue {
  generationId: string;
  kind:
    'progress' | 'heard' | 'stopped' | 'approval' | 'ack' | 'reply_broken' | 'notice' | 'greeting';
  /** The words, in the language of Twring's lines now. */
  line: () => string;
  /** The working turn a progress line is about. */
  turnId?: string;
  /** Its words went to the call screen. */
  shown?: true;
}

/** Who a committed turn comes from: the owner just now, the queue, or an answered ring. */
type TurnSource = 'owner' | 'queued' | 'opening';

/**
 * The conversation half of a call (VOICE_ARCHITECTURE §6–13): turns committed user speech into one
 * agent turn each, streams the agent's text into speech and onto the phone, and owns the floor the
 * phone mirrors (ADR-014). The agent keeps its own tools: Twring only relays what it says and does.
 */
export class ConversationController {
  private readonly timeouts: Record<keyof typeof AGENT_TIMEOUTS, number>;
  private readonly wallClock: () => number;
  private turn: Turn | undefined;
  private turnCount = 0;
  private userSpeaking = false;
  private speechStartedAt: number | undefined;
  /**
   * The caller started talking over speech in progress; the barge-in waits for the first partial
   * that is not echo of the agent's own voice (ADR-015).
   */
  private pendingBargeIn: { startedAt: number; onsetAt: number | undefined } | undefined;
  private utterance: Utterance | undefined;
  /**
   * The agent's speech is ducked under the caller's rising voice (ADR-015, 2026-12-05): until STT's
   * first word that is not echo cuts it, or it lifts (echo, noise, a click gone quiet, no word in
   * DUCK_RELEASE_MS).
   */
  private duck:
    | {
        generationId: string;
        startedAt: number;
        cancelTimer: () => void;
        /** Held past DUCK_RELEASE_MS because the caller stayed loud. */
        heldLoud?: boolean;
      }
    | undefined;
  /** Ducks no barge-in confirmed. At DUCK_FALSE_BUDGET the call stops ducking. */
  private falseDucks = 0;
  /** Ducks on a sure voice STT had no words for (DUCK_UNHEARD_BUDGET). */
  private unheardDucks = 0;
  /** When a click's duck last lifted on quiet (`callerQuiet`). */
  private quickReleaseAt: number | undefined;
  /** The turn's speech paused on the caller's voice, waiting for STT or a resume. */
  private voicePause: VoicePause | undefined;
  /** Voice pauses that resumed unconfirmed. At VOICE_PAUSE_FALSE_BUDGET the call stops pausing. */
  private falseVoicePauses = 0;
  private speakerHold: SpeakerHold = 'off';
  /** Holds in a row that came to nothing. At VOICE_HOLD_STRIKES the call stops holding. */
  private holdStrikes = 0;
  /** The last "Yes?" said in a hold, and how many in a row got no answer. */
  private holdLineSaid: HoldLineSaid | undefined;
  private holdLinesUnanswered = 0;
  /** The same over the whole call, never reset (VOICE_HOLD_STRIKES_TOTAL). */
  private holdStrikesTotal = 0;
  private holdDisabled = false;
  /** The same two counts for holds begun by loud scraps: at their limit only that trigger is off. */
  private loudStrikes = 0;
  private loudStrikesTotal = 0;
  private loudDisabled = false;
  /** The second listener's latest turn, also outside holds, and when it was first reported. */
  private secondTurn: { index: number; at: number; startedAt: number; over: boolean } | undefined;
  private secondUsed: SecondUsed | undefined;
  /** The words being taken as a turn are the second listener's. */
  private fromSecond = false;
  /** Caller voice episodes and what came of them (diagnostics only). */
  private readonly voiceDiag: CallerVoiceDiagnostics;
  private heldShort: HeldShortTurn | undefined;
  /**
   * A finished turn the caller talked over, still captioned with what they heard. If their speech
   * proves to be noise, its whole text follows: it never resumes, so its text is all they get.
   */
  private cutReply: Turn | undefined;
  /** Generations still playing, or still in their echo tail (echo window). */
  private generations: SpokenGeneration[] = [];
  /** The last answer that played out in full, for the after-tail echo evidence. */
  private lastFinished?: { text: string; endedAt: number };
  private floor: Floor = { floor: 'listening' };
  private floorSeq = 0;
  private closed = false;
  private readonly decidedApprovals = new Set<string>();
  private notStreamingNoticeSent = false;
  /**
   * Some turn got at least one event from the agent. Until then, failures that suggest the agent
   * can't be used at all (403, never reached) end the call instead of failing a turn.
   */
  private agentAnswered = false;
  /** Committed turn to the agent's first text, for the call's latest turns (ADR-032 amendment). */
  private firstTextLatencies: number[] = [];
  private readonly counts = { completed: 0, failed: 0, bargeIns: 0 };
  /** What was said on the call (ADR-050). Memory only; never logged. */
  private readonly transcriptLines = new CallTranscriptBuffer();
  /** Cancels the lingering window after the agent's hang-up (ADR-024). */
  private cancelHangup: (() => void) | undefined;
  /** The hang-up reply ended while the owner was talking: the window waits for their speech. */
  private hangupDeferred = false;
  /** A progress line, "Okay, stopped." (ADR-028) or an acknowledgement (ADR-032) playing. */
  private cue: Cue | undefined;
  /** A "no answer" line still owed: it waits for the caller's noise, or another line, to end. */
  private owedLine:
    | {
        turnId: string;
        reason: 'timeout' | 'failed' | 'unread' | 'broken';
        why?: AgentFailureReason;
      }
    | undefined;
  /** The line the call opened with (ADR-077), once it played, until an answer shows the agent knows. */
  private greeting: { text: string; heard: string; recorded: boolean } | undefined;
  /** The latest turn that told the agent about it. */
  private greetingTurn: Turn | undefined;
  /** Acknowledgements spoken this call, to take turns between the lines (ADR-032). */
  private acks = 0;
  /** The offer to hang up, once said: once a call. */
  private hangUpOffer: { turnId: string; how: WorkReach; at: number } | undefined;
  /** When Twring's own last line ended: a notice does not follow right on it. */
  private lastCueEndedAt = -Infinity;
  private language: LineLanguage;
  /** A language the call was in and left (ADR-069): its words are never given to the voice again. */
  private left: LineLanguage | undefined;
  /**
   * What the owner said while the agent was working with tools (ADR-026): sent as the next turn
   * once the current one finishes, instead of cancelling its work.
   */
  private queued:
    | {
        text: string;
        startedAt: number;
        turns: number;
        /** The turn it waited behind asked to hang up; the queued turn wins (logged when sent). */
        hangupSkipped?: boolean;
      }
    | undefined;

  constructor(private readonly options: ConversationOptions) {
    this.language = options.language ?? 'en';
    this.timeouts = { ...AGENT_TIMEOUTS, ...options.timeouts };
    this.wallClock = options.wallClock ?? Date.now;
    this.voiceDiag = new CallerVoiceDiagnostics(options.scheduler, (event, fields) =>
      this.log(event, fields),
    );
  }

  async connect(signal: AbortSignal): Promise<void> {
    const { callId } = this.options;
    await this.options.adapter.connect({ callId, sessionId: callId }, signal);
  }

  /**
   * STT heard the caller start talking (ADR-015). Over speech in progress (open, or still playing
   * out) this is only a pending barge-in: it may be the agent's own voice leaking past the phone's
   * echo canceller, so the first partial that is not echo confirms it, and then that speech stops
   * for good. Over a working agent the caller takes the floor at once and the answer is held until
   * the caller either commits a turn (which supersedes it) or turns out to have made only noise.
   * A silent tool call after a spoken preamble has no speech in progress: only held.
   */
  userSpeechStarted(): void {
    if (this.closed) return;
    let cancelledHangup = false;
    if (this.cancelHangup !== undefined) {
      // The owner started speaking in the lingering window: the call goes on.
      this.clearHangup();
      this.log('agent_hangup_cancelled');
      cancelledHangup = true;
    }
    this.speechStartedAt ??= this.wallClock();
    if (!this.userSpeaking) this.voiceDiag.sttStarted();
    const pause = this.voicePause;
    if (pause !== undefined && !pause.stt) {
      // STT heard the turn start: its words decide (barge-in, or resume on noise or echo).
      pause.stt = true;
      if (!this.onlyLoud(pause)) {
        pause.cancelResume?.();
        pause.cancelResume = undefined;
      }
      this.log('voice_pause_stt_started', {
        stt_ms: Math.round(this.options.scheduler.now() - pause.at),
      });
    }
    const used = this.secondUsed;
    if (used !== undefined) used.mainOpen = false; // that turn is over
    const utterance = this.startUtterance();
    if (cancelledHangup) utterance.cancelledHangup = true;
    if (used !== undefined && this.options.scheduler.now() <= used.at + SECOND_LATE_MS)
      utterance.afterSecond = true;
    this.updateFloor();
  }

  /** The caller is talking from here on, over the agent's speech if there is any. */
  private startUtterance(): Utterance {
    const pause = this.voicePause;
    this.userSpeaking = true;
    if (this.utterance === undefined) {
      const utterance: Utterance = {
        audibleStart: this.agentAudible(),
        at: this.options.scheduler.now(),
        real: false,
        spans: new Map(),
        echoLogged: false,
        cut: false,
      };
      if (pause?.hold === true && this.options.scheduler.now() - pause.at >= ECHO_TAIL_MS) {
        utterance.startedInHold = true;
      }
      if (this.holdLineInAir()) utterance.line = this.holdLineSaid!;
      if (utterance.audibleStart) this.extendSpans(utterance);
      else if (this.lastFinished !== undefined) {
        const sinceEndMs = this.options.scheduler.now() - this.lastFinished.endedAt;
        if (sinceEndMs <= ECHO_EVIDENCE_MS) {
          utterance.afterTail = { text: this.lastFinished.text, sinceEndMs };
        }
      }
      this.utterance = utterance;
    }
    const turn = this.turn;
    if (
      this.pendingBargeIn === undefined &&
      (turn?.generationId !== undefined || this.cue !== undefined)
    ) {
      this.pendingBargeIn = {
        startedAt: this.options.scheduler.now(),
        onsetAt: this.options.speech.callerOnsetAt(),
      };
    }
    return this.utterance;
  }

  /**
   * The caller's voice rose clearly over the agent's echo (the runtime's duck detector), well
   * before STT can name a word. Speech playing now ducks at once; it is cut only by the first
   * partial that is not echo, exactly as before, and comes back up otherwise.
   */
  callerOnset(onset: CallerOnset): void {
    if (this.closed) return;
    // The caller speaks again over a pause: it waits for their new end of speech.
    this.holdVoicePause();
    const skip = this.duckSkipReason();
    this.voiceDiag.onset(onset.peakDbfs, onset.floorDbfs, {
      generationId: this.audibleGenerationId(),
      duck:
        this.duck !== undefined
          ? 'already_ducked'
          : this.ducksOff()
            ? 'disabled'
            : (skip ?? 'ducked'),
      sttActive: this.pendingBargeIn !== undefined || this.userSpeaking,
    });
    if (this.duck !== undefined || this.ducksOff()) return;
    if (skip !== undefined) {
      this.log('duck_skipped', {
        reason: skip,
        peak_dbfs: round1(onset.peakDbfs),
        floor_dbfs: round1(onset.floorDbfs),
      });
      return;
    }
    const { speech, scheduler } = this.options;
    const generationId = this.turn?.generationId;
    if (generationId === undefined || speech.duck === undefined) return;
    speech.duck();
    this.duck = {
      generationId,
      startedAt: scheduler.now(),
      cancelTimer: scheduler.setTimeout(() => this.duckTimedOut(), DUCK_RELEASE_MS),
    };
    this.log('barge_in_ducked', {
      generation_id: generationId,
      peak_dbfs: round1(onset.peakDbfs),
      floor_dbfs: round1(onset.floorDbfs),
      ...this.sinceQuiet(),
    });
  }

  /**
   * The caller's voice held over the echo bar for VOICE_CUT_MS since an onset (ADR-015 voice
   * pause, LiveKit Agents' pattern): the turn's speech playing now pauses at once, without waiting
   * for STT. Nothing is cancelled. STT's first word that is not echo turns it into the barge-in;
   * with no word it resumes VOICE_RESUME_MS after the caller's voice ends. STT may already have
   * heard the turn start without a word yet (Cartesia, about 200 ms in): that pauses too.
   *
   * On an Android loudspeaker (`setHold`) the pause is a hold: it also starts on a short piece that
   * is surely speech (`sure`), and it lasts longer. `shadow` only logs those. Loud scraps (`loud`)
   * have a switch of their own (`holdLoud`) and need `setHold('on')`.
   */
  callerVoiceSustained(voice: SustainedVoice): void {
    if (this.closed) return;
    const hold = this.speakerHold === 'on' && !this.holdDisabled;
    const sure = voice.sure === true;
    const loud = voice.loud === true;
    const holdLoud = this.options.holdLoud ?? 'off';
    if (loud && (!hold || holdLoud === 'off' || this.loudDisabled)) return;
    const shadow = loud ? holdLoud === 'shadow' : sure && this.speakerHold === 'shadow';
    if (sure && !hold && !shadow) return;
    if ((shadow || loud) && this.voicePause !== undefined) return;
    if (this.voicePause !== undefined) {
      this.voicePause.spoke = true;
      this.holdVoicePause();
      return;
    }
    // Holds have their own limit.
    if (!hold && !shadow && this.falseVoicePauses >= VOICE_PAUSE_FALSE_BUDGET) return;
    // Never Twring's own lines, cues or approval prompts.
    if (this.cue !== undefined || this.turn?.approval !== undefined) return;
    const { scheduler, speech } = this.options;
    // In an answer's first second only a clear voice pauses it, and never on a loudspeaker hold's
    // route (the echo is loudest there), nor once the holds turned themselves off.
    const early =
      this.speakerHold === 'off' &&
      !this.holdDisabled &&
      (voice.speechProb ?? 0) >= HOLD_CLEAR_THRESHOLD &&
      this.clearSpeechSince(scheduler.now() - voice.detectMs - FRAME_MS / 2);
    const skip =
      this.duckSkipReason(true, early) ?? (speech.pause === undefined ? 'unsupported' : undefined);
    const generationId = this.turn?.generationId;
    if (skip !== undefined || generationId === undefined) {
      if (skip !== undefined && !shadow) {
        this.log('voice_pause_skipped', { reason: skip, voice_ms: voice.voiceMs });
      }
      return;
    }
    const heard = {
      generation_id: generationId,
      voice_ms: voice.voiceMs,
      detect_ms: voice.detectMs,
      ...(voice.speechProb !== undefined && { speech_prob: voice.speechProb }),
      ...(voice.marginDb !== undefined && { margin_db: voice.marginDb }),
      ...(sure && { sure: true }),
      ...((sure || loud) && { trigger: loud ? 'loud' : 'sure' }),
    };
    if (shadow) {
      this.voiceDiag.wouldHold();
      this.log('voice_hold_shadow', heard);
      return;
    }
    // The duck gives way to the pause: not a false duck.
    this.endDuck('voice_paused');
    speech.pause?.();
    this.voicePause = {
      generationId,
      hold,
      loud,
      spoke: false,
      at: scheduler.now(),
      onsetAt: scheduler.now() - voice.detectMs,
      voiceMs: voice.voiceMs,
      stt: this.pendingBargeIn !== undefined,
      voiceEndedAt: undefined,
      cancelResume: undefined,
      cancelCap: loud
        ? scheduler.setTimeout(() => this.loudCapOver(), VOICE_HOLD_LOUD_MAX_MS)
        : scheduler.setTimeout(
            () => this.resumeVoicePause('cap'),
            hold ? VOICE_HOLD_MAX_MS : VOICE_PAUSE_MAX_MS,
          ),
      cancelLine: undefined,
      lineAt: undefined,
      mainWords: false,
      second: {
        spoke: false,
        latin: false,
        open: false,
        turns: [],
        cancelSettle: undefined,
        logged: new Set(),
      },
    };
    this.voiceDiag.paused();
    if (hold) this.log('voice_hold', { ...heard, stt_open: this.voicePause.stt });
    else this.log('voice_paused', heard);
    this.updateFloor();
  }

  /** Whether the phone now plays the agent on an Android loudspeaker with SPEAKER_HOLD set. */
  setHold(mode: SpeakerHold): void {
    this.speakerHold = mode;
  }

  /** The caller is loud again: no resume until their voice ends again. */
  private holdVoicePause(): void {
    const pause = this.voicePause;
    if (pause === undefined) return;
    pause.voiceEndedAt = undefined;
    pause.cancelResume?.();
    pause.cancelResume = undefined;
    pause.cancelLine?.();
    pause.cancelLine = undefined;
  }

  /** Says "Yes?" once the caller has been quiet for a moment, unless their words come first. */
  private armHoldLine(pause: VoicePause): void {
    if (this.options.holdLine !== true || !pause.hold || pause.lineAt !== undefined) return;
    if (pause.voiceEndedAt === undefined) return;
    const quietMs = this.options.scheduler.now() - pause.voiceEndedAt;
    pause.cancelLine?.();
    pause.cancelLine = this.options.scheduler.setTimeout(
      () => {
        pause.cancelLine = undefined;
        this.holdLineDue(pause);
      },
      Math.max(0, HOLD_LINE_AFTER_MS - quietMs),
    );
  }

  /**
   * The phone let through only a scrap of what was said over the agent (ADR-015): the caller, met
   * by silence, waits 2 to 3 s and says it again. The line tells them at once that it is their turn.
   */
  private holdLineDue(pause: VoicePause): void {
    if (this.closed || this.voicePause !== pause || pause.voiceEndedAt === undefined) return;
    const { speech, scheduler } = this.options;
    // The agent is silent, so no onset fires for what the caller said since: ask for it.
    const loudAt = speech.callerLoudAt?.();
    if (loudAt !== undefined && loudAt > pause.voiceEndedAt) {
      pause.voiceEndedAt = loudAt;
      this.armHoldLine(pause);
      return;
    }
    // The hold must have time left for the line and an answer to it.
    if (scheduler.now() - pause.at > VOICE_HOLD_MAX_MS - HOLD_LINE_ROOM_MS) return;
    const { second } = pause;
    if (pause.mainWords || second.spoke || second.open || second.turns.length > 0) return;
    if (this.speakerHold !== 'on' || this.holdLinesUnanswered >= HOLD_LINE_UNANSWERED) return;
    if (this.heldShort !== undefined || this.turn?.approval !== undefined) return;
    const spokeMs = speech.callerSpeechMs?.(pause.onsetAt - FRAME_MS / 2, HOLD_CLEAR_THRESHOLD);
    if (spokeMs === undefined || spokeMs < VOICE_SURE_MS) return;
    const audioMs = speech.sayInHold?.(this.language);
    if (audioMs === undefined) {
      this.log('hold_line_skipped', { reason_code: 'not_ready' });
      return;
    }
    const now = scheduler.now();
    this.log('hold_line', {
      since_hold_ms: Math.round(now - pause.at),
      since_quiet_ms: Math.round(now - pause.voiceEndedAt),
      audio_ms: audioMs,
      speech_ms: spokeMs,
      stt_open: pause.stt,
    });
    pause.lineAt = now;
    this.holdLineSaid = {
      words: echoWords(LINES[this.language].goAhead),
      at: now,
      endsAt: now + audioMs,
    };
    if (this.utterance !== undefined) this.utterance.line = this.holdLineSaid;
    // The caller gets the whole quiet time to answer it, from its end.
    pause.voiceEndedAt = now + audioMs;
    if (!pause.stt) this.resumeWhenQuiet(pause, 'quiet');
  }

  /** The line may still reach us from the caller's phone. */
  private holdLineInAir(): boolean {
    const said = this.holdLineSaid;
    return said !== undefined && this.options.scheduler.now() <= said.endsAt + ECHO_TAIL_MS;
  }

  /**
   * What was heard, in a turn that began at `began`, without Twring's own "Yes?", which the phone may
   * pick up now that the agent is silent. '' when nothing else was heard.
   */
  private withoutLine(text: string, said: HoldLineSaid | undefined, began: number): string {
    if (said === undefined) return text;
    const quietFrom = said.endsAt + HOLD_LINE_LATE_MS;
    const heard = splitWords(text);
    let taken = 0;
    while (taken < heard.length) {
      const words = echoWords(heard.slice(0, taken).join(' '));
      if (words.length >= said.words.length) break;
      taken += 1;
    }
    const front = echoWords(heard.slice(0, taken).join(' '));
    if (front.length > 0 && front.join(' ') === said.words.join(' ')) {
      const rest = heard.slice(taken).join(' ');
      // The caller clearly spoke after it, or began after it: the "yes" is theirs.
      const theirs = rest === '' ? this.clearSpeechSince(quietFrom) : began > quietFrom;
      return theirs ? text : rest;
    }
    // A word or two that began with the line, while we heard no voice after it: the line, misheard.
    // Never a stop word or a "no", which are worth more than a pause that ends too early.
    const words = echoWords(text);
    const misheard =
      began >= said.at &&
      words.length > 0 &&
      words.length <= said.words.length + 1 &&
      !isFloorControl(words, this.language) &&
      !words.every((word) => NO_WORDS.has(word)) &&
      !this.mayHaveSpokenSince(quietFrom);
    return misheard ? '' : text;
  }

  /**
   * A hold begun by loud scraps in which no speech came yet, by the low bar an ordinary one starts
   * on: it ends early, and STT in a turn without words does not keep it.
   */
  private onlyLoud(pause: VoicePause): boolean {
    if (!pause.loud || pause.spoke || this.secondSpoke(pause)) return false;
    return !this.mayHaveSpokenSince(pause.onsetAt - FRAME_MS / 2);
  }

  /** A noise that never goes quiet does not keep a hold no speech came in; speech gets the full cap. */
  private loudCapOver(): void {
    const pause = this.voicePause;
    if (pause === undefined) return;
    if (this.onlyLoud(pause)) this.resumeVoicePause('cap');
    else {
      pause.cancelCap = this.options.scheduler.setTimeout(
        () => this.resumeVoicePause('cap'),
        VOICE_HOLD_MAX_MS - VOICE_HOLD_LOUD_MAX_MS,
      );
    }
  }

  /** How long the caller must be quiet before the answer goes on. */
  private quietNeededMs(pause: VoicePause): number {
    if (!pause.hold) return VOICE_RESUME_MS;
    if (this.onlyLoud(pause)) return VOICE_HOLD_LOUD_MS;
    return this.clearSpeechInHold(pause) || this.secondSpoke(pause)
      ? VOICE_HOLD_CLEAR_MS
      : VOICE_HOLD_MS;
  }

  /** Resumes `quietNeededMs` after the caller's voice ended, unless they talk again. */
  private resumeWhenQuiet(pause: VoicePause, reason: 'quiet' | 'discarded'): void {
    if (pause.voiceEndedAt === undefined) return; // still talking: their end of speech starts it
    const quietMs = this.options.scheduler.now() - pause.voiceEndedAt;
    pause.cancelResume?.();
    pause.cancelResume = this.options.scheduler.setTimeout(
      () => this.quietOver(pause, reason),
      Math.max(0, this.quietNeededMs(pause) - quietMs),
    );
  }

  private quietOver(pause: VoicePause, reason: 'quiet' | 'discarded'): void {
    // The agent is silent, so no onset fires for what the caller said since: ask for it.
    const loudAt = pause.hold ? this.options.speech.callerLoudAt?.() : undefined;
    const endedAt = pause.voiceEndedAt ?? 0;
    if (loudAt !== undefined && loudAt > endedAt) {
      pause.voiceEndedAt = loudAt;
      this.resumeWhenQuiet(pause, reason);
    } else if (pause.loud && pause.stt && !this.onlyLoud(pause)) {
      // Speech showed up since the short wait began, and STT is in a turn: its words decide.
      pause.cancelResume = undefined;
    } else if (
      (this.secondSpoke(pause) || pause.loud) &&
      this.options.scheduler.now() - endedAt < this.quietNeededMs(pause)
    ) {
      // Words of the second listener or speech since the wait began: it is the longer one now.
      this.resumeWhenQuiet(pause, reason);
    } else this.resumeVoicePause(reason);
  }

  /**
   * The pause came to nothing (no word, noise, echo, a backchannel, or the cap): the answer plays
   * on from where it paused. All but a backchannel count against the call's budget (a hold: its
   * strikes in a row, one of loud scraps without speech its own).
   */
  private resumeVoicePause(reason: 'quiet' | 'cap' | 'discarded' | 'echo' | 'backchannel'): void {
    const pause = this.voicePause;
    if (pause === undefined || this.closed) return;
    if (reason !== 'echo' && reason !== 'backchannel' && this.secondDecides(pause, reason)) return;
    const onlyLoud = this.onlyLoud(pause);
    if (pause.lineAt !== undefined && reason !== 'backchannel') {
      this.holdLinesUnanswered += 1;
      this.log('hold_line_unanswered', { reason, in_a_row: this.holdLinesUnanswered });
    }
    this.clearVoicePause();
    this.options.speech.resume?.();
    this.voiceDiag.resumed();
    const unconfirmed = reason !== 'backchannel';
    if (pause.hold && unconfirmed) {
      // Quiet after the caller clearly spoke: a voice STT missed, not a false alarm.
      const missed =
        (reason === 'quiet' || reason === 'discarded') &&
        (this.clearSpeechInHold(pause) || (this.secondSpoke(pause) && pause.second.latin));
      const strike = missed ? 0.5 : 1;
      if (onlyLoud) {
        this.loudStrikes += strike;
        this.loudStrikesTotal += strike;
      } else {
        this.holdStrikes += strike;
        this.holdStrikesTotal += strike;
      }
    } else if (pause.hold) this.voiceInHold(pause);
    else if (unconfirmed) this.falseVoicePauses += 1;
    // The agent is audible again: what STT hears from here on may be echo.
    if (this.utterance !== undefined) this.utterance.inHold = false;
    this.log('voice_resumed', {
      generation_id: pause.generationId,
      reason,
      paused_ms: Math.round(this.options.scheduler.now() - pause.at),
      false_voice_pauses: this.falseVoicePauses,
      ...(pause.hold && {
        hold: true,
        hold_strikes: this.holdStrikes,
        hold_strikes_total: this.holdStrikesTotal,
      }),
      ...(pause.loud && {
        trigger: 'loud',
        loud_strikes: this.loudStrikes,
        loud_strikes_total: this.loudStrikesTotal,
      }),
    });
    if (onlyLoud) this.checkLoudStrikes();
    else if (pause.hold) this.checkHoldStrikes();
    if (!pause.hold && unconfirmed && this.falseVoicePauses === VOICE_PAUSE_FALSE_BUDGET) {
      this.log('voice_pause_disabled', { false_voice_pauses: this.falseVoicePauses });
    }
    this.updateFloor();
  }

  /**
   * What the second listener of language detection hears (ADR-015, SPEAKER_HOLD_SECOND): STT has
   * missed whole sentences said over the agent that it heard. In a hold only, and until STT has words
   * itself, its words make the hold wait longer, and its finished turns may become the caller's turn
   * (`secondDecides`). Nothing else of the call ever hears of them.
   */
  secondHeard(heard: Exclude<SttEvent, { type: 'error' }>): void {
    if (this.closed || (this.options.holdSecond ?? 'off') === 'off') return;
    const now = this.options.scheduler.now();
    if (this.secondTurn === undefined || heard.turnIndex > this.secondTurn.index) {
      const { turnIndex: index } = heard;
      this.secondTurn = { index, at: now, startedAt: this.wallClock(), over: false };
    }
    const turn = this.secondTurn;
    // Twring's own "Yes?" is no word of the caller's. It may finish that turn long after the line.
    const said = this.holdLineSaid;
    const event =
      'text' in heard && said !== undefined && turn.at <= said.endsAt + ECHO_TAIL_MS
        ? { ...heard, text: this.withoutLine(heard.text, said, turn.at) }
        : heard;
    if (event.turnIndex < turn.index || turn.over) return;
    const ended = event.type === 'turn_ended';
    turn.over = ended || event.type === 'speech_discarded';
    const pause = this.voicePause;
    if (pause === undefined) return;
    const { second } = pause;
    if (!this.secondMayCount(pause)) {
      if (pause.hold && pause.mainWords && 'text' in event)
        this.logOnce(pause, 'second_ignored', 'main_words', echoWords(event.text).length);
      return;
    }
    second.open = false;
    if (ended || event.type === 'partial') {
      const words = echoWords(event.text);
      const ignored = this.secondIgnored(pause, turn.at, event.text, words);
      if (ignored !== undefined) this.logOnce(pause, 'second_ignored', ignored, words.length);
      if (ignored === undefined || ignored === 'other_script') {
        // Only "yeah", "okay" is no reason to wait longer.
        const real = words.length > 0 && !isBackchannel(words);
        second.open = real && !ended;
        if (real && ignored === undefined) second.latin = true;
        if (real && !second.spoke) {
          second.spoke = true;
          this.log('voice_hold_second', {
            phase: ended ? 'turn' : 'partial',
            words: words.length,
            since_hold_ms: Math.round(now - pause.at),
            began_ms: Math.round(turn.at - pause.onsetAt),
          });
        }
      }
      if (ended && ignored === undefined && words.length > 0) {
        const heard: SecondTurn = {
          text: event.text.trim(),
          words: words.length,
          startedAt: turn.startedAt,
          endedAt: now,
          confidence: event.confidence?.mean,
        };
        second.turns = [...second.turns.slice(1 - MAX_SECOND_TURNS), heard];
      }
    }
    this.settleSecond(pause);
  }

  /** The second listener is gone: what it finished in a hold still counts. */
  secondGone(): void {
    this.secondTurn = undefined;
    const pause = this.voicePause;
    if (pause === undefined) return;
    pause.second.open = false;
    if (this.secondMayCount(pause)) this.settleSecond(pause);
  }

  /** A hold on a loudspeaker of now, in which STT has given no word. */
  private secondMayCount(pause: VoicePause): boolean {
    return !this.closed && pause.hold && this.speakerHold === 'on' && !pause.mainWords;
  }

  /** The second listener heard the caller say real words in this hold (never in shadow). */
  private secondSpoke(pause: VoicePause): boolean {
    return this.options.holdSecond === 'on' && this.speakerHold === 'on' && pause.second.spoke;
  }

  /** Why these words of the second listener are not the caller's in this hold, if they are not. */
  private secondIgnored(
    pause: VoicePause,
    startedAt: number,
    text: string,
    words: readonly string[],
  ): 'began_before' | 'echo' | 'other_script' | undefined {
    if (words.length === 0) return undefined;
    if (startedAt < pause.onsetAt - SECOND_BEFORE_ONSET_MS) return 'began_before';
    if (this.isAgentEcho(text)) return 'echo';
    // The many-language model writes accented English in other letters: no agent gets that.
    return OTHER_SCRIPT.test(text) ? 'other_script' : undefined;
  }

  /** Judged as speech over the agent, whenever it began: STT's utterance is no measure for it. */
  private isAgentEcho(text: string): boolean {
    const said = {
      at: 0,
      audibleStart: true,
      real: false,
      spans: new Map(),
      echoLogged: false,
      cut: false,
    };
    return this.judgeEcho(text, said).echo;
  }

  private logOnce(pause: VoicePause, event: string, reason: string, words?: number): void {
    const key = `${event} ${reason}`;
    if (pause.second.logged.has(key)) return;
    pause.second.logged.add(key);
    this.log(event, { reason_code: reason, ...(words !== undefined && { words }) });
  }

  /** (Re)starts the wait after the second listener's last finished turn, once it is in no other. */
  private settleSecond(pause: VoicePause): void {
    const { second } = pause;
    second.cancelSettle?.();
    second.cancelSettle = undefined;
    const last = second.turns.at(-1);
    if (last === undefined || this.secondTurn?.over === false) return;
    second.cancelSettle = this.options.scheduler.setTimeout(
      () => {
        second.cancelSettle = undefined;
        // The caller said more, which it has not finished hearing: a new turn starts the wait again.
        if (this.voicePause !== pause || this.clearSpeechSince(last.endedAt)) return;
        this.secondDecides(pause, 'second_done');
      },
      Math.max(0, last.endedAt + SECOND_SETTLE_MS - this.options.scheduler.now()),
    );
  }

  /**
   * The hold is about to end without a word from STT, or the second listener is done. Two witnesses
   * make its turns the caller's: it heard them, and our own speech detector heard the caller clearly.
   * True when the hold must not resume now: it was cut, or waits for the sentence going on.
   */
  private secondDecides(
    pause: VoicePause,
    reason: 'quiet' | 'discarded' | 'cap' | 'second_done',
  ): boolean {
    const { second } = pause;
    if (!second.spoke && second.turns.length === 0) return false;
    if (!this.secondMayCount(pause)) return false;
    const on = this.options.holdSecond === 'on';
    if (on && second.open && (reason === 'quiet' || reason === 'discarded')) {
      pause.cancelResume?.();
      pause.cancelResume = this.options.scheduler.setTimeout(
        () => this.quietOver(pause, reason),
        SECOND_RECHECK_MS,
      );
      return true;
    }
    const words = second.turns.reduce((sum, turn) => sum + turn.words, 0);
    const unused =
      second.turns.length === 0
        ? 'no_turn'
        : this.turn?.approval !== undefined
          ? 'approval'
          : this.clearSpeechInHold(pause)
            ? undefined
            : 'not_clear';
    if (unused !== undefined) {
      if (reason !== 'second_done') this.logOnce(pause, 'second_turn_unused', unused, words);
      return false;
    }
    const now = this.options.scheduler.now();
    const sure = second.turns.filter((turn) => turn.confidence !== undefined);
    const sureWords = sure.reduce((sum, turn) => sum + turn.words, 0);
    const fields = {
      generation_id: pause.generationId,
      reason,
      turns: second.turns.length,
      words,
      hold_ms: Math.round(now - pause.at),
      since_last_ms: Math.round(now - second.turns.at(-1)!.endedAt),
      main: pause.stt ? 'open' : 'silent',
      ...(sureWords > 0 && {
        conf_mean: round2(
          sure.reduce((sum, turn) => sum + turn.confidence! * turn.words, 0) / sureWords,
        ),
      }),
    };
    if (!on) {
      if (!second.logged.has('shadow')) this.log('second_turn_shadow', fields);
      second.logged.add('shadow');
      return false;
    }
    this.log('second_turn_committed', fields);
    this.commitSecond(second);
    return this.voicePause !== pause;
  }

  /** The second listener's turns are the caller's turn, by the same rules as STT's (`userTurn`). */
  private commitSecond(second: SecondInHold): void {
    const { turns } = second;
    second.turns = [];
    const text = keepRecent(turns.map((turn) => turn.text).join(' '), MAX_MERGED_TURN_CHARS);
    const at = this.options.scheduler.now();
    const before = this.secondUsed;
    const recent = before !== undefined && at <= before.at + SECOND_LATE_MS ? before.words : [];
    const mainOpen = this.userSpeaking;
    this.speechStartedAt ??= turns[0]!.startedAt;
    this.startUtterance().real = true;
    this.fromSecond = true;
    try {
      this.userTurn(text);
    } finally {
      this.fromSecond = false;
      this.secondUsed = {
        at,
        heardUntil: turns.at(-1)!.endedAt,
        words: [...recent, ...splitWords(text)],
        mainOpen,
      };
    }
  }

  /**
   * STT's `text` may repeat what was sent from the second listener. `rest` is what is new in it;
   * `spoke`: the caller may have spoken since, by the low bar a hold starts on (what is said over the
   * new answer is cut short too). Undefined when it is a turn like any other.
   */
  private lateCopy(
    text: string,
    utterance: Utterance | undefined,
  ): { used: SecondUsed; words: number; sent: number; rest: string; spoke: boolean } | undefined {
    const used = this.secondUsed;
    if (used === undefined || this.fromSecond) return undefined;
    const late =
      utterance === undefined
        ? used.mainOpen || this.options.scheduler.now() <= used.at + SECOND_LATE_MS
        : utterance.afterSecond === true;
    if (!late) return undefined;
    const words = splitWords(text);
    const sent = alreadySent(used.words, words);
    const rest = words.slice(sent).join(' ');
    return {
      used,
      words: words.length,
      sent,
      rest,
      spoke: this.mayHaveSpokenSince(used.heardUntil),
    };
  }

  /** Any piece of a voice since then, by the bar a hold starts on. True without a speech detector. */
  private mayHaveSpokenSince(since: number): boolean {
    const spokeMs = this.options.speech.callerSpeechMs?.(since, VOICE_SURE_THRESHOLD);
    return spokeMs === undefined || spokeMs >= VOICE_SURE_MS;
  }

  /** Why nothing of a late copy goes on. Words that only stop the agent do, and a "no", however weak. */
  private nothingNew(
    copy: { sent: number; rest: string; spoke: boolean },
    text: string,
    utterance: Utterance | undefined,
  ): 'no_new_speech' | 'same_words' | undefined {
    const { rest, spoke } = copy;
    const { agentName } = this.options;
    if (rest !== '') {
      const stops =
        isStopRequest(rest, agentName) ||
        isFloorControl(echoWords(rest), this.language) ||
        echoWords(rest).every((word) => NO_WORDS.has(word));
      return spoke || stops ? undefined : 'no_new_speech';
    }
    if (!spoke) return 'no_new_speech';
    // Said again. "One second" with nothing to cut would go to the agent: then it stays a copy.
    const again =
      isStopRequest(text, agentName) ||
      (isFloorControl(echoWords(text), this.language) && this.cutsSpeech(utterance));
    return again ? undefined : 'same_words';
  }

  /** The utterance cut the agent's speech, or would on its first word. */
  private cutsSpeech(utterance: Utterance | undefined): boolean {
    if (utterance?.audibleStart !== true) return false;
    const { turn } = this;
    return (
      utterance.cut ||
      (this.pendingBargeIn !== undefined &&
        turn?.generationId !== undefined &&
        !turn.muted &&
        !this.speechUnheard(turn))
    );
  }

  /**
   * The part of STT's finished turn the agent was not sent yet (never the same request twice):
   * undefined when there is none, and then the turn was dropped as noise.
   */
  private withoutSent(text: string, utterance: Utterance | undefined): string | undefined {
    const copy = this.lateCopy(text, utterance);
    if (copy === undefined) return text;
    const { used, words, sent, rest } = copy;
    used.mainOpen = false;
    const approval = this.turn?.approval;
    const dropped =
      // Words from before the question answer nothing: with no start of its own, partly sent, or
      // with no voice since it was asked, they may be that.
      approval !== undefined &&
      (utterance === undefined || sent > 0 || !this.mayHaveSpokenSince(approval.askedFrom))
        ? 'approval'
        : // The turn has no utterance to be judged by: it was open when the words were used.
          utterance === undefined && rest !== '' && this.isAgentEcho(rest)
          ? 'echo'
          : this.nothingNew(copy, text, utterance);
    if (dropped !== undefined || (sent > 0 && rest !== '')) {
      this.log(dropped === undefined ? 'second_late_trimmed' : 'second_late_dropped', {
        reason_code: dropped ?? 'new_words',
        late_ms: Math.round(this.options.scheduler.now() - used.at),
        words,
        words_kept: dropped === undefined ? words - sent : 0,
      });
    }
    if (dropped === undefined) {
      const kept = rest === '' ? text : rest;
      // "One second" at the end of such a turn only takes the floor, as in any other.
      if (utterance === undefined && isFloorControl(echoWords(kept), this.language))
        this.startUtterance();
      return kept;
    }
    if (approval !== undefined) this.reaskApproval(approval);
    this.dropEchoCommit(text, utterance);
    return undefined;
  }

  /** Too many holds came to nothing: no more of them in this call. */
  private checkHoldStrikes(): void {
    const inARow = this.holdStrikes >= VOICE_HOLD_STRIKES;
    if (this.holdDisabled || (!inARow && this.holdStrikesTotal < VOICE_HOLD_STRIKES_TOTAL)) return;
    this.holdDisabled = true;
    this.log('voice_hold_disabled', {
      reason: inARow ? 'in_a_row' : 'total',
      hold_strikes: this.holdStrikes,
      hold_strikes_total: this.holdStrikesTotal,
    });
    this.options.onHoldDisabled?.();
  }

  /** Too many holds begun by loud scraps came to nothing: only that trigger is off for this call. */
  private checkLoudStrikes(): void {
    const inARow = this.loudStrikes >= VOICE_LOUD_STRIKES;
    if (this.loudDisabled || (!inARow && this.loudStrikesTotal < VOICE_LOUD_STRIKES_TOTAL)) return;
    this.loudDisabled = true;
    this.log('voice_hold_loud_disabled', {
      reason: inARow ? 'in_a_row' : 'total',
      loud_strikes: this.loudStrikes,
      loud_strikes_total: this.loudStrikesTotal,
    });
  }

  /** The hold was the caller's voice (a cut, "mm-hmm"): the strikes in a row start again. */
  private voiceInHold(pause: VoicePause): void {
    this.holdStrikes = 0;
    if (pause.loud) this.loudStrikes = 0;
    if (pause.lineAt === undefined) return;
    this.holdLinesUnanswered = 0;
    this.log('hold_line_answered', {
      after_ms: Math.round(this.options.scheduler.now() - pause.lineAt),
    });
  }

  /**
   * Playback was stopped outside the pause (a cut, a superseded answer, a lost voice): nothing is
   * left to resume.
   */
  playbackStopped(): void {
    if (this.clearVoicePause()?.hold === true) this.updateFloor();
  }

  /** Drops the pause's timers and state (no resume). */
  private clearVoicePause(): VoicePause | undefined {
    const pause = this.voicePause;
    if (pause === undefined) return undefined;
    this.voicePause = undefined;
    pause.cancelCap();
    pause.cancelResume?.();
    pause.cancelLine?.();
    pause.second.cancelSettle?.();
    return pause;
  }

  /** The caller's voice went quiet after an onset. */
  callerVoiceEnded(stats: VoiceEpisodeStats): void {
    this.voiceDiag.ended(stats);
    const pause = this.voicePause;
    if (pause === undefined || this.closed) return;
    // Counted from the caller's last loud frame, not from when the episode closed.
    pause.voiceEndedAt = this.options.scheduler.now() - stats.endQuietMs;
    if (!pause.stt || this.onlyLoud(pause)) this.resumeWhenQuiet(pause, 'quiet');
    this.armHoldLine(pause);
  }

  /**
   * The duck detector re-armed: 300 ms of quiet since the onset. A duck on a click (under
   * VOICE_CUT_MS of sound) lifts now instead of at DUCK_RELEASE_MS, unless STT heard a turn start.
   * A duck that began within DUCK_RELEASE_MS of the last quick release waits for its timer, so
   * repeated clicks never pump the volume (ADR-015, 2026-12-26).
   */
  callerQuiet(): void {
    const duck = this.duck;
    if (this.closed || duck === undefined) return;
    if (this.pendingBargeIn !== undefined || this.userSpeaking) return;
    const voiceMs = this.options.speech.callerVoiceMs?.();
    if (voiceMs === undefined || voiceMs >= VOICE_CUT_MS) return;
    if (
      this.quickReleaseAt !== undefined &&
      duck.startedAt - this.quickReleaseAt < DUCK_RELEASE_MS
    ) {
      return;
    }
    this.quickReleaseAt = this.options.scheduler.now();
    this.endDuck('quiet');
  }

  /** Time since the last quick release, for telling a click from the start of an interruption. */
  private sinceQuiet(): { since_quiet_ms?: number } {
    if (this.quickReleaseAt === undefined) return {};
    return { since_quiet_ms: Math.round(this.options.scheduler.now() - this.quickReleaseAt) };
  }

  /** The turn's generation, if it is audible now. */
  private audibleGenerationId(): string | undefined {
    const id = this.turn?.generationId;
    const generation = this.generations.find((g) => g.id === id);
    return generation?.played === true && generation.endedAt === undefined ? id : undefined;
  }

  /** Too many ducks came to nothing: no more of them in this call. */
  private ducksOff(): boolean {
    return (
      this.falseDucks >= DUCK_FALSE_BUDGET ||
      this.falseDucks + this.unheardDucks >= DUCK_UNHEARD_BUDGET
    );
  }

  /** Why an onset now must not duck, if it must not. */
  private duckSkipReason(
    voicePause = false,
    early = false,
  ): Exclude<EpisodeDuckOutcome, 'ducked' | 'already_ducked' | 'disabled'> | undefined {
    if (this.voicePause !== undefined) return 'paused';
    // STT already heard the start of a turn: the barge-in is being judged on its words now.
    // Until a word comes nothing is judged yet, so a sustained voice may still pause.
    const wordless = this.pendingBargeIn !== undefined && this.utterance?.lastWords === undefined;
    if ((this.pendingBargeIn !== undefined || this.userSpeaking) && !(voicePause && wordless)) {
      return 'stt_started';
    }
    const generationId = this.turn?.generationId;
    if (generationId === undefined) return 'no_speech';
    if (this.turn?.muted === true) return 'muted';
    // A voice pause needs no ducking.
    if (!voicePause && this.options.speech.duck === undefined) return 'unsupported';
    // Only the turn's own speech, audible now: never an ended sentence's tail (the duck would
    // land on the next sentence, which has not started).
    const generation = this.generations.find((g) => g.id === generationId);
    if (
      generation === undefined ||
      !generation.played ||
      generation.endedAt !== undefined ||
      generation.text.trim() === ''
    ) {
      return 'not_playing';
    }
    const { speech } = this.options;
    const played = speech.playedMs(generationId);
    if (played < (early ? PAUSE_ANSWER_START_MS : DUCK_ANSWER_START_MS)) return 'answer_start';
    const total = speech.totalAudioMs(generationId);
    if (total !== undefined && total - played < DUCK_ANSWER_END_MS) return 'answer_end';
    return undefined;
  }

  /**
   * No barge-in within DUCK_RELEASE_MS. While STT is still judging a turn it heard start, the duck
   * holds (its words will cut or release it). While the caller stays loud it holds too, rechecked
   * often, up to DUCK_HOLD_MAX_MS (STT can report the turn 1.5 s after the onset). Otherwise
   * nothing came of it. A click usually lifted before this (`callerQuiet`).
   */
  private duckTimedOut(): void {
    const duck = this.duck;
    if (duck === undefined) return;
    const { scheduler, speech } = this.options;
    if (this.pendingBargeIn !== undefined || this.userSpeaking) {
      duck.cancelTimer = scheduler.setTimeout(() => this.duckTimedOut(), DUCK_RELEASE_MS);
      return;
    }
    if (scheduler.now() - duck.startedAt < DUCK_HOLD_MAX_MS && speech.callerActive?.() === true) {
      duck.heldLoud = true;
      duck.cancelTimer = scheduler.setTimeout(() => this.duckTimedOut(), DUCK_RECHECK_MS);
      return;
    }
    this.endDuck('timeout');
  }

  /**
   * The duck is over. Only a barge-in (which cuts the speech) and the end of the call leave the
   * volume down; the rest bring it back. Echo, noise and silence count against the call's budget.
   */
  private endDuck(
    reason:
      | 'barge_in'
      | 'echo'
      | 'discarded'
      | 'timeout'
      | 'quiet'
      | 'speech_ended'
      | 'call_ended'
      | 'voice_paused',
  ): void {
    const duck = this.duck;
    if (duck === undefined) return;
    this.duck = undefined;
    duck.cancelTimer();
    const notTurn =
      reason === 'echo' || reason === 'discarded' || reason === 'timeout' || reason === 'quiet';
    // Loud under VOICE_CUT_MS since its onset: a click or bump, not echo and not a false duck.
    const voiceMs = notTurn ? this.options.speech.callerVoiceMs?.() : undefined;
    const click = voiceMs !== undefined && voiceMs < VOICE_CUT_MS;
    const unconfirmed = notTurn && !click;
    if (reason !== 'barge_in' && reason !== 'call_ended') this.options.speech.unduck?.(unconfirmed);
    // The onset came ONSET_MS into the voice. Words judged echo prove the agent's own voice.
    const voice =
      unconfirmed && reason !== 'echo' && this.clearSpeechSince(duck.startedAt - ONSET_MS);
    const wereOff = this.ducksOff();
    if (voice) this.unheardDucks += 1;
    else if (unconfirmed) this.falseDucks += 1;
    this.log('duck_released', {
      generation_id: duck.generationId,
      reason,
      held_ms: Math.round(this.options.scheduler.now() - duck.startedAt),
      ...(duck.heldLoud === true && { held_loud: true }),
      ...(click && { click: true }),
      ...(voice && { voice: true }),
    });
    if (!wereOff && this.ducksOff()) {
      this.log('duck_disabled', {
        false_ducks: this.falseDucks,
        unheard_ducks: this.unheardDucks,
      });
    }
  }

  /**
   * Live (uncommitted) words of the caller's speech. Only the words new since the previous partial
   * are judged; the first that are not echo of what the agent is audibly saying make the utterance
   * real and confirm a pending barge-in.
   */
  userPartial(heard: string): void {
    const utterance = this.utterance;
    if (this.closed || utterance === undefined) return;
    const text = this.withoutLine(heard, utterance.line, utterance.at);
    if (text === '' && heard.trim() !== '') return;
    // Late words of a sentence already sent must not cut the answer to it.
    const copy = this.lateCopy(text, utterance);
    if (copy !== undefined && this.nothingNew(copy, text, utterance) !== undefined) return;
    const words = echoWords(text);
    if (this.voicePause !== undefined && words.length > 0) this.voicePause.mainWords = true;
    const tail = newWords(utterance.lastWords, words);
    utterance.lastWords = words;
    if (utterance.real || tail.length === 0) return;
    if (this.mayBeEcho(utterance)) {
      const verdict = judgeTail(tail, this.extendSpans(utterance));
      if (verdict.echo) {
        this.endDuck('echo');
        this.resumeVoicePause('echo');
        if (!utterance.echoLogged) {
          utterance.echoLogged = true;
          this.log('echo_rejected', {
            phase: 'partial',
            words: verdict.words,
            overlap: round2(verdict.overlap),
          });
        }
        return;
      }
      this.log('echo_passed', {
        phase: 'partial',
        words: verdict.words,
        overlap: round2(verdict.overlap),
      });
    }
    // Only "yeah", "okay" so far over a paused answer: not an interruption yet.
    if (this.voicePause !== undefined && isBackchannel(words)) return;
    utterance.real = true;
    this.confirmBargeIn();
  }

  /** The started speech turned out to be nothing (noise), or STT lost it. */
  userSpeechDiscarded(): void {
    // A hang-up waiting on the owner's speech (ADR-024): it was noise, so the window starts now.
    const resumeHangup = this.hangupDeferred;
    this.hangupDeferred = false;
    try {
      this.discardSpeech();
    } finally {
      // Talk queued behind a turn that ended while the owner spoke goes now (ADR-026).
      this.sendQueued();
      if (resumeHangup && !this.closed && this.turn === undefined) this.scheduleHangup();
      this.sayOwedLine();
    }
  }

  private discardSpeech(): void {
    this.endDuck('discarded');
    const pause = this.voicePause;
    if (pause !== undefined) {
      // STT dropped a turn with no words, often the breath between two parts of a sentence: a
      // paused answer waits for the caller's voice to end, as if STT had heard nothing.
      pause.stt = false;
      this.resumeWhenQuiet(pause, 'discarded');
    }
    this.speechStartedAt = undefined;
    this.utterance = undefined;
    this.pendingBargeIn = undefined;
    if (this.heldShort?.expired === true) {
      this.userSpeaking = false;
      this.releaseShortTurn();
      return;
    }
    if (!this.userSpeaking) return;
    this.userSpeaking = false;
    if (this.turn !== undefined) this.releaseHeldSpeech(this.turn);
    this.updateFloor();
    const cut = this.cutReply;
    this.cutReply = undefined;
    if (cut !== undefined && !this.closed) this.sendText(cut, true, 'whole');
  }

  /** The caller holds the floor: talking, and not a barge-in still waiting to prove it is not echo. */
  private get callerHasFloor(): boolean {
    return this.userSpeaking && this.pendingBargeIn === undefined;
  }

  /**
   * The agent's next words wait: the caller holds the floor, a short turn of theirs is still held
   * (`userTurn`), or an approval is being asked. Begun now, an answer would be cut by that turn's
   * commit moments later, or would cut the question (ADR-060).
   */
  private get speechWaits(): boolean {
    return (
      this.callerHasFloor || this.heldShort?.reason === 'turn' || this.turn?.approval !== undefined
    );
  }

  /**
   * Twring's line is over: words that waited for it play, unless the caller is already talking over
   * where it was. Nothing is left for them to cut, so they have the floor and the words wait on.
   */
  private releaseAfterCue(turn: Turn): void {
    if (this.userSpeaking && turn.generationId === undefined && turn.heldSpeech.trim() !== '') {
      this.pendingBargeIn = undefined;
      this.updateFloor();
      return;
    }
    this.releaseHeldSpeech(turn);
  }

  /** The turn's own words are with the voice, and nothing of them has been heard yet. */
  private speechUnheard(turn: Turn): boolean {
    if (turn.inherited || turn.generationId === undefined) return false;
    return this.generations.find((g) => g.id === turn.generationId)?.played === false;
  }

  /** Returns whether the agent's speech was cut. */
  private confirmBargeIn(): boolean {
    const pending = this.pendingBargeIn;
    if (pending === undefined) return false;
    this.pendingBargeIn = undefined;
    // Twring's own line stops like agent speech, but cuts nothing of the turn: it keeps working and
    // its answer still plays (ADR-028).
    this.cutCue('barge_in');
    const turn = this.turn;
    let cut = false;
    if (turn !== undefined && turn.generationId !== undefined && !turn.muted) {
      if (this.speechUnheard(turn)) this.takeBackSpeech(turn, 'barge_in');
      else {
        this.bargeIn(turn, pending);
        cut = true;
        if (this.utterance !== undefined) this.utterance.cut = true;
      }
    }
    // Nothing left to cut (the ducked speech already ended): it must not stay quiet.
    this.endDuck('speech_ended');
    this.updateFloor();
    return cut;
  }

  /**
   * Generations still audible: playing, or ended under ECHO_FINISHED_TAIL_MS (played out) or
   * ECHO_TAIL_MS (cut, or Twring's own line) ago. Prunes the rest.
   */
  private audibleGenerations(): SpokenGeneration[] {
    const now = this.options.scheduler.now();
    this.generations = this.generations.filter((g) => stillAudible(g, now));
    return this.generations.filter((g) => g.played || g.finished);
  }

  private agentAudible(): boolean {
    return this.audibleGenerations().some((g) => g.text.trim() !== '');
  }

  /**
   * The caller speaks another language from now on (ADR-069): Twring's own lines and words follow. An
   * approval already asked is answered on the phone only, when the new language's are.
   */
  setLanguage(language: LineLanguage): void {
    this.language = language;
    // The voice of now reads it, whatever an earlier one could not.
    if (this.left === language) this.left = undefined;
    const approval = this.turn?.approval;
    if (approval === undefined || !PHONE_ONLY_APPROVALS.has(language)) return;
    approval.language = language;
    if (approval.message.tap_only === true) return;
    // The card on the phone must not go on asking for a spoken answer.
    approval.message = { ...approval.message, tap_only: true };
    this.options.send(approval.message);
  }

  /**
   * Back from `left` to `language` (ADR-069), whose voice cannot read `left`. When the voice failed,
   * whatever waits for it is dropped and one line says so. When the switch was undone, the caller's
   * turn comes right after this: only words in `left` are dropped, without a line. After a tap on the
   * phone no turn does, so a line of Twring's own that was cut is said again.
   */
  leaveLanguage(
    left: LineLanguage,
    language: LineLanguage,
    reason: 'voice_failed' | 'undone' | 'tapped',
  ): void {
    if (this.closed) return;
    this.language = language;
    this.left = left;
    const failed = reason === 'voice_failed';
    const { turn, cue } = this;
    const { speech } = this.options;
    /** Its audio has all arrived: it plays to its end. */
    const delivered = (id: string) => speech.totalAudioMs(id) !== undefined;
    const cueLost = cue !== undefined && !delivered(cue.generationId);
    if (cueLost) this.cutCue('superseded');
    if (turn !== undefined && !turn.muted) {
      if (turn.visible === '')
        turn.filter = new SpeechTextFilter({ codeNote: LINES[language].codeOnScreen });
      const id = turn.generationId;
      const waiting = id !== undefined && !delivered(id) ? this.generationText(id) : '';
      const lost = (text: string) => text.trim() !== '' && (failed || writtenIn(text, left));
      if (turn.inherited && lost(waiting)) {
        // The answer before this turn's: this turn still gets its own.
        this.dropGeneration(turn);
        if (failed && !this.userSpeaking)
          this.speakCue(() => LINES[this.language].replyBroken, 'reply_broken');
      }
      if (lost(turn.heldSpeech) || (!turn.inherited && lost(waiting))) {
        this.log('answer_unread', { turn_id: turn.id, reason });
        // The transcript keeps what was heard, as after a cut.
        if (turn.heard) this.recordAgent(turn, true);
        this.stopCaptionTicker(turn);
        if (!turn.inherited && turn.generationId !== undefined) this.dropGeneration(turn);
        turn.heldSpeech = '';
        this.leaveUnread(turn, turn.heard);
        this.sendText(turn, turn.agentDone);
        this.settleSpeech(turn);
      }
    }
    // The caller has not heard an approval's question in this language yet.
    const approval = this.turn?.approval;
    if (approval !== undefined && (cueLost || !failed)) {
      this.cutCue('superseded');
      this.speakCue(approval.prompt, 'approval', this.turn);
    } else if (cueLost && this.turn?.timers.has('cue') === true) {
      // The answer waited for the line that was just cut: it does not wait for another one.
      this.turn.timers.get('cue')?.();
      this.turn.timers.delete('cue');
      this.releaseAfterCue(this.turn);
    } else if (reason !== 'undone' && cueLost && this.cue === undefined && !this.userSpeaking) {
      this.speakCue(cue.line, cue.kind, cue.turnId === this.turn?.id ? this.turn : undefined);
    }
  }

  private generationText(id: string): string {
    return this.generations.find((g) => g.id === id)?.text ?? '';
  }

  /** The words the turn gave the voice stop, and nothing of them comes back. */
  private dropGeneration(turn: Turn): void {
    this.generationEnded(turn.generationId, false);
    this.clearGeneration(turn);
    this.options.speech.cancel('superseded');
    this.updateFloor();
  }

  /**
   * The rest of the turn's answer is only shown. Once the turn is over, Twring says that the rest was
   * lost, or, when nothing of it was `said`, that the answer is on the screen.
   */
  private leaveUnread(turn: Turn, said: boolean): void {
    turn.unread = true;
    turn.captionsWhole = true;
    if (said) turn.replyBroken = true;
    else turn.noAnswer = 'unread';
  }

  /** Words of a language the call left: the voice it went back to cannot read them (ADR-069). */
  private unreadable(text: string): boolean {
    return this.left !== undefined && writtenIn(text, this.left);
  }

  /** The same answer for an onlooker (language detection, ADR-068): changes nothing here. */
  agentIsAudible(): boolean {
    const now = this.options.scheduler.now();
    return this.generations.some(
      (g) => stillAudible(g, now) && (g.played || g.finished) && g.text.trim() !== '',
    );
  }

  /**
   * Widens the utterance's span of each audible generation to what is audible now (a window around
   * its playout), and returns the utterance's echo window: one run per generation span.
   */
  private extendSpans(utterance: Utterance): EchoWindow {
    const { speech } = this.options;
    for (const g of this.audibleGenerations()) {
      const now = audibleSpan(
        g.text,
        g.finished ? Number.POSITIVE_INFINITY : speech.playedMs(g.id),
        speech.totalAudioMs(g.id),
      );
      const span = utterance.spans.get(g.id);
      if (span === undefined) utterance.spans.set(g.id, { text: g.text, ...now });
      else {
        span.text = g.text;
        span.start = Math.min(span.start, now.start);
        span.end = Math.max(span.end, now.end);
      }
    }
    return echoWindow([...utterance.spans.values()].map((s) => s.text.slice(s.start, s.end)));
  }

  /** The generation stopped being audible now: it keeps its tail window for a while. */
  private generationEnded(id: string | undefined, finished: boolean): void {
    if (id !== undefined && this.duck?.generationId === id) this.endDuck('speech_ended');
    // Its speech ended while paused (cancelled, superseded, or its audio lost to a failed publish):
    // nothing is left to resume, but the output must not stay held for the next speech.
    if (id !== undefined && this.voicePause?.generationId === id) {
      this.clearVoicePause();
      this.options.speech.resume?.();
    }
    const generation = this.generations.find((g) => g.id === id);
    if (generation === undefined || generation.endedAt !== undefined) return;
    generation.endedAt = this.options.scheduler.now();
    if (generation.played && this.turn !== undefined) this.turn.quietFrom ??= generation.endedAt;
    generation.finished = finished;
    if (finished && generation.cue !== true && generation.text.trim() !== '') {
      this.lastFinished = { text: generation.text, endedAt: generation.endedAt };
    }
  }

  /**
   * A commit judged echo: dropped as if it were noise, re-asking a pending approval it answered and
   * restoring a hang-up its speech start cancelled (echo of the agent's goodbye).
   */
  private dropEchoCommit(text: string, utterance: Utterance | undefined): void {
    const approval = this.turn?.approval;
    if (
      approval !== undefined &&
      approvalVoiceDecision(text, this.options.agentName, approval.language) !== undefined &&
      this.reaskApproval(approval)
    ) {
      this.log('approval_reask_after_echo', { turn_id: this.turn?.id });
    }
    // Judged echo, so never a voice STT missed (ADR-086).
    this.endDuck('echo');
    this.userSpeechDiscarded();
    if (
      utterance?.cancelledHangup === true &&
      !this.closed &&
      this.turn === undefined &&
      this.cancelHangup === undefined
    ) {
      this.scheduleHangup();
    }
  }

  /** The caller clearly spoke since the onset that started the hold, over the agent or after it. */
  private clearSpeechInHold(pause: VoicePause): boolean {
    // Half a frame early: the clock was read again after the onset's frame came in.
    return this.clearSpeechSince(pause.onsetAt - FRAME_MS / 2);
  }

  private clearSpeechSince(since: number): boolean {
    const spokeMs = this.options.speech.callerSpeechMs?.(since, HOLD_CLEAR_THRESHOLD) ?? 0;
    return spokeMs >= HOLD_SPEECH_MS;
  }

  /** The caller spoke while nothing of the agent was left in the air: no echo can be that. */
  private spokeInHold(pause: VoicePause, utterance: Utterance): boolean {
    const spokeMs = this.options.speech.callerSpeechMs?.(pause.at + ECHO_TAIL_MS);
    // No speech detector: when STT heard the turn start is all there is.
    if (spokeMs === undefined) return utterance.startedInHold === true;
    return spokeMs >= HOLD_SPEECH_MS;
  }

  /** Only speech that started over the agent's voice, and not in the silence of a hold. */
  private mayBeEcho(utterance: Utterance | undefined): utterance is Utterance {
    const pause = this.voicePause;
    if (utterance !== undefined && pause?.hold === true) {
      if (this.spokeInHold(pause, utterance)) utterance.inHold = true;
    }
    return utterance?.audibleStart === true && utterance.inHold !== true;
  }

  private judgeEcho(
    text: string,
    utterance: Utterance,
  ): { echo: boolean; words: string[]; overlap: number } {
    const window = this.extendSpans(utterance);
    const words = echoWords(text);
    const matched = echoPrefixLength(words, window);
    const exact = !utterance.real && matched === words.length;
    const verdict = judgeCommit(words, window);
    return {
      echo: exact || verdict.echo,
      words,
      overlap: words.length === 0 ? 1 : round2(Math.max(matched / words.length, verdict.overlap)),
    };
  }

  /** Whether `userTurn` would drop these finished words as the agent's own voice, asked just before. */
  isOwnVoice(text: string): boolean {
    const { utterance } = this;
    if (
      utterance?.line !== undefined &&
      text.trim() !== '' &&
      this.withoutLine(text, utterance.line, utterance.at) === ''
    )
      return true;
    return this.mayBeEcho(utterance) && this.judgeEcho(text, utterance).echo;
  }

  /** A committed user turn: sent to the agent exactly once, superseding any turn in progress. */
  userTurn(heard: string): void {
    if (this.closed) return;
    // The second listener's words had the line taken off as they came.
    const line = this.fromSecond ? undefined : this.utterance?.line;
    const words = line === undefined ? heard : this.withoutLine(heard, line, this.utterance!.at);
    if (line !== undefined && heard.trim() !== '') {
      const loudAt = this.options.speech.callerLoudAt?.();
      this.log(words === '' ? 'echo_rejected' : 'echo_passed', {
        phase: 'hold_line',
        words: echoWords(heard).length,
        // How long after its end the phone last sent sound: checks HOLD_LINE_LATE_MS.
        ...(loudAt !== undefined && { after_line_ms: Math.round(loudAt - line.endsAt) }),
      });
      if (words === '') {
        // Only Twring's own "Yes?", picked up by the phone: the hold goes on as if nothing was heard.
        this.dropEchoCommit(heard, this.utterance);
        return;
      }
    }
    const text = this.withoutSent(words, this.utterance);
    if (text === undefined) return;
    const utterance = this.utterance;
    this.utterance = undefined;
    const afterTail = utterance?.afterTail;
    if (afterTail !== undefined) {
      // Issue 80: speech that began just after an answer played out is always the caller's. It is
      // judged against that answer only as a shadow check (counts only, never the words).
      const verdict = judgeCommit(echoWords(text), echoWindow([afterTail.text]));
      this.log('echo_passed', {
        phase: 'after_tail',
        since_end_ms: afterTail.sinceEndMs,
        words: verdict.words,
        overlap: round2(verdict.overlap),
        would_drop: verdict.echo && afterTail.sinceEndMs <= ECHO_AFTER_TAIL_SHADOW_MS,
      });
    }
    if (this.mayBeEcho(utterance)) {
      // An utterance that started over the agent's voice can be echo: it is, if nothing is left once
      // the leading run of the agent's audible words is stripped (never proved real by a partial),
      // or if it follows those words allowing for a misheard one (judgeCommit, even if proved real:
      // one misheard word in a partial must not let the echo through, issue 80).
      const { echo, words, overlap } = this.judgeEcho(text, utterance);
      if (!echo) {
        this.log('echo_passed', { phase: 'commit', words: words.length, overlap });
      } else {
        // The agent's own voice, committed by STT: dropped as if it were noise.
        this.log('echo_rejected', {
          phase: 'commit',
          words: words.length,
          overlap,
        });
        this.resumeVoicePause('echo');
        this.dropEchoCommit(text, utterance);
        return;
      }
    }
    if (this.turn?.approval !== undefined) {
      const spokenFrom = this.speechStartedAt;
      // The caller answered the approval prompt: a real turn, not a false duck.
      this.endDuck('speech_ended');
      this.pendingBargeIn = undefined;
      this.speechStartedAt = undefined;
      this.userSpeaking = false;
      this.cutReply = undefined;
      this.handleApprovalSpeech(text, spokenFrom);
      // A short turn whose hold ran out during this answer has no timer left: it goes on now.
      if (this.heldShort?.expired === true) this.releaseShortTurn();
      this.updateFloor();
      return;
    }
    if (
      this.voicePause !== undefined &&
      this.pendingBargeIn !== undefined &&
      isBackchannel(echoWords(text))
    ) {
      // A backchannel over a paused answer: the answer goes on, the words are not a turn.
      this.log('voice_pause_backchannel', { words: echoWords(text).length });
      this.resumeVoicePause('backchannel');
      this.userSpeechDiscarded();
      return;
    }
    const confirmed = this.pendingBargeIn !== undefined && this.confirmBargeIn();
    const cut = utterance?.audibleStart === true && (utterance.cut || confirmed);
    const startedAt = this.speechStartedAt ?? this.wallClock();
    this.speechStartedAt = undefined;
    this.userSpeaking = false;
    // The caller said something: the answer they cut stays on what they heard, and a line still owed
    // about an earlier failure is out of date.
    this.cutReply = undefined;
    this.owedLine = undefined;
    const held = this.heldShort;
    if (held === undefined && cut) {
      // ADR-017: a barge-in is often only "stop", or a clipped first word; the cut is done already.
      const words = echoWords(text);
      if (isFloorControl(words, this.language)) {
        this.log('floor_control', { words: words.length });
        this.yieldTurn();
        this.afterFloorControl(text);
        return;
      }
      if (words.length <= 2) {
        this.holdShortTurn(text, words.length, startedAt, SHORT_BARGE_IN_GRACE_MS, 'barge_in');
        return;
      }
    }
    const shortTurnHoldMs = this.options.shortTurnHoldMs ?? 0;
    if (held === undefined && !cut && shortTurnHoldMs > 0) {
      const words = echoWords(text);
      if (
        words.length >= 1 &&
        words.length <= 2 &&
        !isStopRequest(text, this.options.agentName) &&
        !isFloorControl(words, this.language)
      ) {
        this.holdShortTurn(text, words.length, startedAt, shortTurnHoldMs, 'turn');
        return;
      }
    }
    if (held !== undefined && isFloorControl(echoWords(text), this.language)) {
      // ADR-017: a held clipped word followed only by floor-control words ("Rate," then "Wait.")
      // was a request for the floor, not a request for the agent: both are dropped.
      this.clearHeldShort();
      if (held.reason === 'turn' && isStopRequest(text, this.options.agentName)) {
        // Nothing was playing when they spoke ("hello?", then "stop"): it stops the work.
        this.stopRequested();
        return;
      }
      this.log('floor_control', { words: echoWords(text).length });
      this.yieldTurn();
      this.afterFloorControl(text);
      if (held.reason === 'turn' && this.turn !== undefined && !this.turn.muted) {
        // Nothing was cut ("hello?", then "sorry"): the turn goes on, and an answer that waited for
        // the held word is still owed.
        this.turn.yielded = false;
        if (this.queued === undefined) this.turn.quietAsked = false;
        this.releaseHeldSpeech(this.turn);
        this.updateFloor();
      }
      return;
    }
    let userText = text;
    let turnStartedAt = startedAt;
    if (held !== undefined) {
      this.clearHeldShort();
      userText = `${held.text} ${text}`;
      if (userText.length > MAX_MERGED_TURN_CHARS)
        userText = userText.slice(-MAX_MERGED_TURN_CHARS);
      turnStartedAt = held.startedAt;
      this.log('short_turn_released', { words: held.words, merged: true, reason: held.reason });
    }
    this.commitTurn(userText, turnStartedAt);
  }

  /**
   * The caller's barge-in only took the floor (ADR-017): the floor shows listening. A running agent
   * turn is not cancelled (the caller asked it to stop talking, not to stop working) and runs on
   * muted until it finishes or the caller's next real turn supersedes it.
   */
  private yieldTurn(): void {
    if (this.turn !== undefined) this.turn.yielded = true;
    this.updateFloor();
  }

  /**
   * Floor-control words are never sent, but talk queued behind a turn that ended while the owner
   * spoke still waits (ADR-026): a stop request drops it, anything else lets it go now.
   */
  private afterFloorControl(text: string): void {
    const current = this.turn;
    if (current !== undefined) current.quietAsked = true;
    // "Stop" over the previous answer also stops the queued words already sent with it, working or
    // already answered but not yet heard: before the early send it would have dropped them unsent.
    if (
      current?.sentEarly === true &&
      !current.heard &&
      isStopRequest(text, this.options.agentName)
    ) {
      this.stopRequested();
      return;
    }
    if (this.queued === undefined || this.turn !== undefined) return;
    if (isStopRequest(text, this.options.agentName)) this.dropQueued('stop_request');
    else this.sendQueued();
  }

  private holdShortTurn(
    text: string,
    words: number,
    startedAt: number,
    graceMs: number,
    reason: 'barge_in' | 'turn',
  ): void {
    this.log('short_turn_held', { words, reason });
    const held: HeldShortTurn = {
      text,
      words,
      reason,
      startedAt,
      expired: false,
      cancelTimer: this.options.scheduler.setTimeout(() => {
        if (this.heldShort !== held) return;
        held.expired = true;
        // The caller is talking again: their commit merges it, a discard releases it.
        if (this.utterance === undefined && !this.userSpeaking) this.releaseShortTurn();
      }, graceMs),
    };
    this.heldShort = held;
    if (reason === 'barge_in') this.yieldTurn();
    else this.updateFloor();
  }

  /** The grace ran out with no more words: the held text goes to the agent alone. */
  private releaseShortTurn(): void {
    const held = this.heldShort;
    if (held === undefined || this.closed) return;
    this.clearHeldShort();
    this.log('short_turn_released', { words: held.words, merged: false, reason: held.reason });
    this.commitTurn(held.text, held.startedAt);
  }

  private clearHeldShort(): void {
    this.heldShort?.cancelTimer();
    this.heldShort = undefined;
  }

  /**
   * Why an unheard superseded turn must not be merged into the next one, if it must not: merging
   * re-sends its text, so it is only safe when the agent provably did nothing it could act on
   * (never replay a non-idempotent action). Without tool events Twring cannot know, so no merge.
   */
  private mergeSkip(turn: Turn): 'agent_done' | 'agent_acted' | 'no_tool_events' | undefined {
    if (turn.agentDone) return 'agent_done';
    if (turn.mayHaveActed) return 'agent_acted';
    if (!this.options.adapter.capabilities.toolEvents) return 'no_tool_events';
    return undefined;
  }

  /**
   * The turn still owes the caller its answer and `text` asks for nothing new (ADR-060): "hello?"
   * or "are you there?" into the silence, or an "okay" before the agent has said a word. The agent
   * carries on, and anything held while the caller spoke plays now. True when that was so.
   */
  private keepsWorking(turn: Turn, text: string): boolean {
    // An agent that failed owes nothing more: the caller's words go to it as a new turn.
    const owed =
      !turn.agentDone || (turn.answered && (!turn.heard || turn.heldSpeech.trim() !== ''));
    if (turn.muted || !owed) return false;
    const words = echoWords(text);
    const checkIn = isCheckIn(words, this.language, this.options.agentName);
    // Once the agent has spoken (this answer, or the one before it still playing), an "okay" may
    // answer what it said.
    if (!checkIn && (turn.heard || turn.sentEarly || !isBackchannel(words))) return false;
    this.log('turn_kept', {
      turn_id: turn.id,
      kind: checkIn ? 'check_in' : 'backchannel',
      words: words.length,
    });
    turn.yielded = false;
    this.releaseHeldSpeech(turn);
    this.sendQueued(); // the agent may have finished while the caller spoke
    if (checkIn) this.answerCheckIn(turn);
    this.updateFloor();
    return true;
  }

  /**
   * The caller asked whether anyone is there: one of the lines the turn would get anyway, now
   * instead of later, and only the soft tone once those are used up (ADR-060).
   */
  private answerCheckIn(turn: Turn): void {
    if (this.options.presenceCues !== true || this.turn !== turn || turn.agentDone) return;
    if (turn.approval !== undefined) return; // a question is open: no line over it
    if (turn.generationId !== undefined || turn.heldSpeech.trim() !== '' || this.cue !== undefined)
      return;
    const lined = turn.heardLineAt !== undefined;
    if (this.options.acknowledge === true && !turn.acked && turn.visible === '' && !lined) {
      this.acknowledge(turn);
      return;
    }
    // After a heard-line: a line said nearly the same a moment ago, or the caller asked for quiet.
    const sinceLine = this.options.scheduler.now() - (turn.lastLineAt ?? -Infinity);
    const saidEnough =
      lined || this.options.longWaitLines === true
        ? turn.quietAsked || sinceLine < HEARD_GENERIC_GAPS_MS[0]
        : turn.genericProgressSaid || turn.progressLines >= MAX_PROGRESS_LINES;
    if (saidEnough) {
      this.playTone(turn);
      return;
    }
    this.sayProgress(turn, undefined, 'generic');
  }

  /**
   * Must the caller's next words wait behind `turn`? Yes while it works with tools (ADR-026), and
   * while its answer is unheard but its request could not be sent again with the new words
   * (mergeSkip): cancelling it then would lose the request (ADR-060).
   */
  private mustWaitBehind(turn: Turn): boolean {
    if (turn.agentDone) return false;
    return turn.toolStarted || (!turn.heard && !turn.muted && this.mergeSkip(turn) !== undefined);
  }

  /**
   * Sends `text` to the agent as a new turn, superseding any turn in progress, unless that turn
   * must finish first (mustWaitBehind): then `text` waits, and only a stop request cancels it.
   * Words that ask for nothing new leave the turn alone (keepsWorking).
   */
  private commitTurn(
    text: string,
    startedAt: number,
    source: TurnSource = 'owner',
    openingLine?: string,
  ): void {
    this.clearHangup();
    this.owedLine = undefined;
    if (source === 'owner' && isStopRequest(text, this.options.agentName)) {
      this.stopRequested();
      return;
    }
    const current = this.turn;
    if (source === 'owner' && current !== undefined && this.keepsWorking(current, text)) return;
    if (current !== undefined && this.mustWaitBehind(current)) {
      this.queueTurn(current, text, startedAt);
      this.armHeard(current);
      this.releaseHeldSpeech(current); // what the agent said meanwhile waited for these words
      return;
    }
    const queued = this.queued;
    if (queued === undefined) {
      this.sendTurn(text, startedAt, 1, source, openingLine);
      return;
    }
    // The working turn is done (its answer may still be playing, or it ended while the owner was
    // talking): the queued words go first.
    this.queued = undefined;
    const merged = keepRecent(`${queued.text} ${text}`, MAX_MERGED_TURN_CHARS);
    this.log('queued_turn_sent', {
      queued_turns: queued.turns,
      text_chars: merged.length,
      ...(queued.hangupSkipped === true && { hangup_skipped: true }),
    });
    this.sendTurn(merged, queued.startedAt, queued.turns + 1, 'owner');
  }

  /**
   * A stop request (ADR-026, ADR-028): cancels the turn in progress, tools or not, and drops the
   * queue. It is never sent to the agent as a turn of its own: "stop" is not work, and an agent
   * handed it starts a new run (it may even re-plan what it was told to stop). Twring itself says
   * "Okay, stopped." when it cancelled work.
   */
  private stopRequested(): void {
    this.dropQueued('stop_request');
    this.clearHeldShort(); // a word said just before the stop must not go to the agent after it
    const current = this.turn;
    if (current === undefined) {
      this.log('stop_request_dropped');
      this.updateFloor();
      return;
    }
    const working = !current.agentDone;
    this.log('agent_stop_requested', {
      turn_id: current.id,
      working,
      tool_started: current.toolStarted,
    });
    this.supersede();
    this.updateFloor();
    if (working) this.speakCue(() => LINES[this.language].stopped, 'stopped');
  }

  /**
   * Sends the queue as the next turn once nothing runs. While the owner is talking (or a short turn
   * of theirs is held) it waits: their
   * commit takes it along (commitTurn), and speech that turns out to be noise sends it then. Sent
   * now, the owner's commit would cancel it a moment later (ADR-026).
   */
  private sendQueued(): void {
    const queued = this.queued;
    const current = this.turn;
    if (queued === undefined || this.closed) return;
    // Owner decision 2026-11-12: once the agent is done, the queue goes while its answer plays.
    // Not before its first sound (speechState sends it then): until then the caller's next words
    // take the answer back, which the next turn could no longer do.
    if (current !== undefined && (!this.canSendEarly(current) || this.speechUnheard(current)))
      return;
    if (this.userSpeaking || this.heldShort !== undefined) {
      this.log('queued_turn_waiting', { queued_turns: queued.turns });
      return;
    }
    this.queued = undefined;
    if (current?.hangupRequested === true) queued.hangupSkipped = true;
    this.log('queued_turn_sent', {
      queued_turns: queued.turns,
      text_chars: queued.text.length,
      ...(current !== undefined && { early: true }),
      ...(queued.hangupSkipped === true && { hangup_skipped: true }),
    });
    this.sendTurn(queued.text, queued.startedAt, queued.turns, 'queued', undefined, current);
  }

  /** The owner spoke while the agent works (mustWaitBehind): their words wait for the next turn. */
  private queueTurn(current: Turn, text: string, startedAt: number): void {
    const previous = this.queued;
    const queued = {
      text: keepRecent(
        previous === undefined ? text : `${previous.text} ${text}`,
        MAX_MERGED_TURN_CHARS,
      ),
      startedAt: previous?.startedAt ?? startedAt,
      turns: (previous?.turns ?? 0) + 1,
    };
    this.queued = queued;
    // A request after "one second" is waited for like any other.
    current.quietAsked = isFloorControl(echoWords(text), this.language);
    this.log('turn_queued', {
      turn_id: current.id,
      queued_turns: queued.turns,
      text_chars: queued.text.length,
    });
    this.updateFloor();
  }

  private dropQueued(reason: 'stop_request' | 'call_ended'): void {
    const queued = this.queued;
    if (queued === undefined) return;
    this.queued = undefined;
    this.log('queued_turn_dropped', { reason, queued_turns: queued.turns });
  }

  /** Sends `text` (spanning `turns` committed user turns) as a new turn, superseding any turn. */
  private sendTurn(
    text: string,
    startedAt: number,
    turns: number,
    source: TurnSource,
    openingLine?: string,
    inherit?: Turn,
  ): void {
    const superseded = inherit !== undefined ? this.handOver(inherit) : this.supersede();
    // "Keep talking": the caller paused mid-request and went on before hearing any answer. The
    // agent never answered the earlier part, so it goes along with this one rather than being lost.
    let userText = text;
    let mergedTurns = turns;
    let merged = false;
    const skip =
      superseded === undefined || superseded.heard ? undefined : this.mergeSkip(superseded);
    if (skip !== undefined) this.log('turn_merge_skipped', { reason: skip });
    if (superseded !== undefined && !superseded.heard && skip === undefined) {
      merged = true;
      userText = `${superseded.userText} ${text}`;
      if (userText.length > MAX_MERGED_TURN_CHARS)
        userText = userText.slice(-MAX_MERGED_TURN_CHARS);
      mergedTurns = superseded.mergedTurns + turns;
      this.log('turn_merged', { merged_turns: mergedTurns, text_chars: userText.length });
    }
    // "Keep talking" after the agent already answered: the answer it finished while the caller went
    // on was never heard. It plays first, then the answer to the rest (owner decision 2026-11-12);
    // the agent is not asked again, so nothing it did is repeated.
    // A turn still waiting for its own answer passes on only what it carried: its partial answer is
    // not one the agent finished.
    // Of an answer that was heard in part (a spoken "let me check"), the part still held.
    const heardPart = superseded?.heard === true;
    const carried =
      superseded === undefined || superseded.muted
        ? undefined
        : heardPart
          ? superseded.answered && superseded.generationId === undefined
            ? superseded.heldSpeech.trim()
            : undefined
          : (superseded.answered ? superseded.spoken : superseded.carried).trim();
    const carry =
      carried !== undefined &&
      carried !== '' &&
      carried.length <= MAX_CARRIED_SPEECH_CHARS &&
      superseded?.unread !== true &&
      !this.unreadable(carried)
        ? carried
        : undefined;
    // Too long to speak before the next answer, or unreadable for the voice: on screen only.
    if (carried !== undefined && carried !== '' && carry === undefined)
      this.log('unheard_answer_not_carried', { text_chars: carried.length });
    const carriedVisible =
      carry === undefined || superseded === undefined
        ? ''
        : heardPart
          ? superseded.visible
              .slice(visibleAt(superseded, superseded.spoken.length - superseded.heldSpeech.length))
              .trim() || carry
          : superseded.answered
            ? joinText(superseded.carriedVisible, superseded.visible)
            : superseded.carriedVisible;
    const youText =
      source === 'opening'
        ? ''
        : merged && superseded !== undefined
          ? joinText(superseded.youText, text)
          : text;
    if (userText.length > MAX_USER_TURN_CHARS) {
      const originalChars = userText.length;
      userText = keepRecent(userText, MAX_USER_TURN_CHARS);
      this.log('turn_text_capped', { text_chars: originalChars, sent_chars: userText.length });
    }
    const committedAtWall = this.wallClock();
    this.turnCount += 1;
    const turn: Turn = {
      id: `${this.options.turnIdPrefix ?? 'turn'}_${this.turnCount}`,
      controller: new AbortController(),
      committedAt: this.options.scheduler.now(),
      filter: new SpeechTextFilter({ codeNote: LINES[this.language].codeOnScreen }),
      visible: '',
      lastTextSentAt: Number.NEGATIVE_INFINITY,
      generationEnded: false,
      speaking: false,
      muted: false,
      heldSpeech: '',
      spoken: '',
      answered: false,
      carried: carry ?? '',
      inherited: false,
      sentEarly: inherit !== undefined,
      heldBoundary: false,
      speechDone: false,
      agentDone: false,
      firstEventLogged: false,
      firstTextLogged: false,
      timers: new Map(),
      userText,
      mergedTurns,
      heard: false,
      yielded: false,
      mayHaveActed: false,
      toolStarted: false,
      markerCarry: '',
      hangupRequested: false,
      opening: source === 'opening',
      lastTextAt: this.options.scheduler.now(),
      progressLines: 0,
      activityLines: 0,
      genericProgressSaid: false,
      genericLines: 0,
      heardGenerics: 0,
      lastHeardAt: this.options.scheduler.now(),
      // The answer before may still be playing: that is not silence.
      quietFrom: this.generations.some((g) => g.played && g.endedAt === undefined)
        ? undefined
        : this.options.scheduler.now(),
      silenceMaxMs: 0,
      heardSinceQueued: false,
      quietAsked: false,
      // One acknowledgement per request: a follow-up to a turn that was acknowledged and not yet
      // answered (merged or not) gets none.
      acked:
        (superseded !== undefined && !superseded.heard && superseded.acked) || carry !== undefined,
      replyBroken: false,
      noAnswer: undefined,
      unread: false,
      saidNo: false,
      totalBudgetRemaining: this.timeouts.totalMs,
      totalBudgetStartedAt: this.options.scheduler.now(),
      genStart: 0,
      genChars: 0,
      heardSpeech: 0,
      checkpoints: [[0, 0]],
      captionPos: 0,
      captionsWhole: false,
      carriedVisible,
      carriedSpeech: 0,
      youText,
      agentRecorded: false,
    };
    const greeted = this.greetedBefore(turn);
    // The owner's words, as sent: a merged turn replaces the line of the turn it took in.
    if (youText !== '') {
      if (merged && superseded?.youLine !== undefined) {
        this.transcriptLines.replace(superseded.youLine, youText);
        turn.youLine = superseded.youLine;
      } else {
        turn.youLine = this.transcriptLines.add('you', youText);
      }
    }
    if (inherit?.generationId !== undefined) {
      // The previous answer keeps playing; this turn's speech is held behind it (speak()).
      turn.generationId = inherit.generationId;
      turn.generationEnded = true;
      turn.speaking = inherit.speaking;
      turn.inherited = true;
    }
    this.turn = turn;
    this.updateFloor();
    this.startPresence(turn, source);
    if (carry !== undefined && superseded !== undefined) {
      this.log('unheard_answer_carried', {
        from_turn_id: superseded.id,
        turn_id: turn.id,
        text_chars: carry.length,
      });
      this.speak(turn, `${carry} `);
      turn.carriedSpeech = turn.spoken.length;
      this.checkpoint(turn);
    }
    if (openingLine !== undefined) {
      const line = openingLine.trim();
      if (line !== '') {
        this.log('opening_line', { text_chars: line.length });
        // Twring speaks the ring's line at once: not a measure of how fast the agent answers.
        this.onText(turn, `${line} `, false);
      }
    }
    void this.run(turn, {
      callId: this.options.callId,
      sessionId: this.options.callId,
      turnId: turn.id,
      role: 'user',
      text: [
        ...(greeted ? [GREETING_NOTE] : []),
        ...(merged ? [MERGED_TURN_NOTE] : []),
        userText,
      ].join(' '),
      startedAt: new Date(startedAt).toISOString(),
      committedAt: new Date(committedAtWall).toISOString(),
    });
  }

  /**
   * Whether the agent must hear with `turn` that the caller was greeted: the call's first turn, and
   * the next one while no answer came to it (merged, superseded, failed). Not when the caller heard
   * none of it. The greeting goes in the transcript once, before the caller's first words.
   */
  private greetedBefore(turn: Turn): boolean {
    const told = this.greetingTurn;
    if (told?.heard === true || told?.answered === true) {
      this.greeting = undefined;
      this.greetingTurn = undefined;
    }
    const { greeting } = this;
    if (greeting === undefined || greeting.heard.trim() === '') return false;
    this.greetingTurn = turn;
    if (!greeting.recorded) {
      greeting.recorded = true;
      this.transcriptLines.add('agent', greeting.heard, greeting.heard !== greeting.text);
    }
    return true;
  }

  /** Audio from the pipeline for a generation this controller started. */
  speechState(
    generationId: string,
    state: 'playing' | 'finished' | 'failed',
    cutOff = false,
    /** Failed because the caller spoke while it waited for its voice to come back. */
    callerSpoke = false,
  ): void {
    const waiting = this.turn;
    if (
      state === 'failed' &&
      callerSpoke &&
      waiting?.generationId === generationId &&
      this.speechUnheard(waiting)
    ) {
      this.takeBackSpeech(waiting);
      return;
    }
    if (state === 'playing') {
      const generation = this.generations.find((g) => g.id === generationId);
      if (generation !== undefined) generation.played = true;
      if (this.turn !== undefined) this.endQuiet(this.turn);
      if (this.options.holdLine === true && this.speakerHold === 'on') {
        // Ready before the first interruption: a hold has no time to make it.
        this.options.speech.prepareHoldLine?.(this.language, LINES[this.language].goAhead);
      }
      if (generation !== undefined && this.cue?.generationId === generationId) {
        const { text } = generation;
        if (this.cue.kind === 'greeting') this.greeting = { text, heard: text, recorded: false };
      }
      this.showCue(generationId, generation?.text);
      this.watchQuestion(generationId);
    } else {
      if (this.cue?.generationId === generationId) this.noteQuestionHeard(state === 'finished');
      this.generationEnded(generationId, state === 'finished');
    }
    if (this.cue?.generationId === generationId) {
      if (state !== 'playing') {
        const ended = this.cue;
        this.cue = undefined;
        this.lastCueEndedAt = this.options.scheduler.now();
        // "One moment" counts as speech the owner heard: a line about a real activity comes 4 s
        // after it ends, not right after it (owner, 2026-10-24). So does "About one minute left."
        const turnOfLine = this.turn;
        const ack = ended.kind === 'ack' && ended.turnId === turnOfLine?.id;
        const notice = ended.kind === 'notice' && this.options.longWaitLines === true;
        if (
          (ack || notice) &&
          state === 'finished' &&
          turnOfLine !== undefined &&
          !turnOfLine.agentDone
        ) {
          turnOfLine.lastTextAt = this.options.scheduler.now();
          turnOfLine.lastHeardAt = turnOfLine.lastTextAt;
          if (ack) turnOfLine.heardSinceQueued = true;
          this.scheduleProgress(turnOfLine);
        }
        // Words that waited for this line (or for the approval it was about) to end play now.
        const waiting = this.turn;
        if (waiting !== undefined && (waiting.timers.has('cue') || ended.kind === 'approval')) {
          waiting.timers.get('cue')?.();
          waiting.timers.delete('cue');
          this.releaseAfterCue(waiting);
        }
        this.sayOwedLine();
      }
      return;
    }
    const turn = this.turn;
    if (turn === undefined || turn.generationId !== generationId) return;
    if (state === 'playing' || turn.speaking) turn.lastHeardAt = this.options.scheduler.now();
    switch (state) {
      case 'playing':
        turn.speaking = true;
        turn.heardSinceQueued = true;
        // The previous answer playing is not this turn's: it still counts as unheard.
        if (!turn.inherited) {
          turn.heard = true;
          this.startCaptionTicker(turn);
        }
        this.updateFloor();
        this.sendQueued(); // waited for this first sound
        return;
      case 'finished':
        if (!turn.inherited) {
          turn.heardSpeech = Math.max(turn.heardSpeech, turn.genStart + turn.genChars);
          this.stopCaptionTicker(turn);
        }
        this.clearGeneration(turn);
        if (!turn.agentDone) this.sendText(turn, false);
        if (!turn.agentDone) {
          // Silence is counted from the end of what the owner heard, not from its text.
          turn.lastTextAt = this.options.scheduler.now();
          this.scheduleProgress(turn);
        }
        // With the agent done, the turn is over unless text held behind this generation is still
        // owed. Otherwise a preamble finished playing while the agent works on (a tool call): text
        // held behind it starts the next generation, and the floor shows what the agent is doing.
        if (turn.agentDone) this.settleSpeech(turn);
        else this.releaseHeldSpeech(turn);
        this.updateFloor();
        return;
      case 'failed': {
        this.log('speech_failed', { turn_id: turn.id });
        const inherited = turn.inherited;
        // The voice lost the end of an answer the owner was hearing, with all of it already sent:
        // once the turn is over, Twring says the rest was lost (as for an agent failure, #85).
        // Not while the owner talks: they have taken the floor.
        if (
          cutOff &&
          turn.agentDone &&
          turn.heard &&
          !turn.muted &&
          !turn.yielded &&
          !this.userSpeaking &&
          !turn.replyBroken
        ) {
          turn.replyBroken = true;
          this.log('voice_reply_broken', { turn_id: turn.id });
        }
        if (!inherited) {
          // What was heard before the voice failed still counts; the captions show it all again.
          this.updateHeard(turn);
          this.stopCaptionTicker(turn);
          turn.captionsWhole = true;
        }
        this.clearGeneration(turn);
        if (!inherited) this.sendText(turn, turn.agentDone);
        // With the agent still answering, nothing is audible now, and its later text (with anything
        // held) starts a fresh generation once TTS is back. Text held behind the previous turn's
        // answer (inherited) never reached the failed generation: it is tried now, not after a tool.
        if (turn.agentDone) this.settleSpeech(turn);
        else if (inherited) this.releaseHeldSpeech(turn);
        this.updateFloor();
        return;
      }
    }
  }

  /** Turn and barge-in counts for the call's usage summary. */
  usage(): { turns: number; completed: number; failed: number; bargeIns: number } {
    return {
      turns: this.turnCount,
      completed: this.counts.completed,
      failed: this.counts.failed,
      bargeIns: this.counts.bargeIns,
    };
  }

  /** What was said on the call (ADR-050), or undefined when nothing was. Never logged. */
  transcript(): CallTranscript | undefined {
    return this.transcriptLines.transcript();
  }

  /** Test/diagnostic view of per-call state that must stay bounded however long the call runs. */
  retainedState(): { generations: number; turnTimers: number; spans: number } {
    return {
      generations: this.generations.length,
      turnTimers: this.turn === undefined ? 0 : this.turn.timers.size,
      spans: this.utterance?.spans.size ?? 0,
    };
  }

  /** The caller rejoined: their phone gets the current floor again. */
  callerBack(): void {
    this.sendFloor();
    // A pending approval card was lost with the phone's connection: show it again (ADR-029). Its
    // question may have been asked to an empty room, so it is asked again before a yes counts.
    const approval = this.turn?.approval;
    if (approval === undefined || this.closed) return;
    this.options.send(approval.message);
    if (this.cue?.kind === 'approval') this.cutCue('superseded');
    // After the cut, which may note the old question as heard.
    approval.heardAt = undefined;
    approval.reasks = 0;
  }

  /** The caller who came back can hear again: a permission still waiting is asked again. */
  callerHears(): void {
    const approval = this.turn?.approval;
    if (approval === undefined || this.closed || this.cue?.kind === 'approval') return;
    this.cutCue('superseded');
    this.speakCue(approval.prompt, 'approval', this.turn);
  }

  /** `hungUpBy`: how the caller left, when it was they who ended the call. */
  close(hungUpBy?: 'hangup' | 'caller_left'): void {
    if (this.closed) return;
    this.endDuck('call_ended');
    this.clearVoicePause();
    this.voiceDiag.close();
    this.closed = true;
    this.cutReply = undefined;
    this.clearHeldShort();
    this.clearHangup();
    this.dropQueued('call_ended');
    const turn = this.turn;
    const offer = this.hangUpOffer;
    if (offer !== undefined && hungUpBy !== undefined)
      this.log('hang_up_offer_taken', {
        turn_id: offer.turnId,
        offer: offer.how,
        by: hungUpBy,
        after_ms: Math.round(this.options.scheduler.now() - offer.at),
        working: turn?.id === offer.turnId && !turn.agentDone,
      });
    if (turn?.approval !== undefined) this.resolveApproval(turn.approval.id, 'deny', 'call_end');
    this.turn = undefined;
    if (turn !== undefined) {
      if (!turn.agentDone && turn.quietFrom !== undefined)
        this.log('ended_while_waiting', {
          turn_id: turn.id,
          quiet_ms: Math.round(this.options.scheduler.now() - turn.quietFrom),
          turn_ms: this.since(turn),
        });
      this.stopTurn(turn, 'call_ended');
    }
    this.cue = undefined;
    void this.options.adapter.close().catch(() => undefined);
  }

  private async run(turn: Turn, userTurn: UserTurn): Promise<void> {
    const { adapter } = this.options;
    const guard = new AgentStreamGuard(turn.id);
    this.log('agent_request_started', { turn_id: turn.id, text_chars: turn.userText.length });
    this.timer(turn, 'total', this.timeouts.totalMs);
    this.timer(turn, 'firstEvent', this.timeouts.firstEventMs);
    // Diagnostics for a stream that fails or ends early: every event the adapter yielded.
    let eventsSeen = 0;
    const streamFields = () => ({
      adapter: adapter.name,
      elapsed_ms: this.since(turn),
      events_seen: eventsSeen,
    });
    try {
      for await (const event of adapter.sendTurn(userTurn, turn.controller.signal)) {
        eventsSeen += 1;
        // Superseded, or already finished by Twring (timeout): anything the agent sends now is ignored.
        if (this.turn !== turn || turn.agentDone) return;
        const result = guard.accept(event);
        if (result.kind === 'ignored') continue;
        if (result.kind === 'violation') {
          this.log('agent_protocol_violation', { turn_id: turn.id, reason: result.reason });
          this.finishAgent(turn, 'failed');
          return;
        }
        this.cancelTimer(turn, 'firstEvent');
        this.timer(turn, 'idle', this.timeouts.idleMs);
        this.onAgentEvent(turn, result.event);
        if (turn.agentDone) return;
      }
      // The stream ended without `done` or `error`: the agent never said it finished.
      if (this.turn === turn && !turn.agentDone) {
        this.log('agent_stream_incomplete', { turn_id: turn.id, ...streamFields() });
        this.finishAgent(turn, 'failed');
      }
    } catch (error) {
      // Superseded, call ended, or already finished (a timeout ends the turn itself).
      if (this.turn !== turn || turn.agentDone) return;
      this.options.logger.warn(
        {
          event: 'agent_stream_failed',
          call_id: this.options.callId,
          turn_id: turn.id,
          ...streamFields(),
          ...(isAdapterError(error) && { code: error.code }),
          err: toSafeError(error),
        },
        'agent stream failed',
      );
      let reason: AgentFailureReason | undefined;
      if (isAdapterError(error)) {
        // 401 always means the credentials are wrong. A 403 or an agent never reached ends the call
        // only while no turn has been answered yet (likely a bad setup); later it fails the turn.
        const unusable =
          (error.code === 'auth_failed' && (error.httpStatus !== 403 || !this.agentAnswered)) ||
          (error.code === 'connection_failed' && !this.agentAnswered);
        if (unusable) {
          this.options.onAgentUnusable?.(error.code);
          return;
        }
        reason = this.failureReason(error.code);
        if (error.code === 'connection_failed') {
          this.finishAgent(turn, 'failed', 'agent_unreachable', reason);
          return;
        }
      }
      this.finishAgent(turn, 'failed', undefined, reason);
    }
  }

  private failureReason(code: string): AgentFailureReason | undefined {
    const { adapter, sharedAgent } = this.options;
    return agentFailureReason(code, adapter.name === 'cord-connector' && sharedAgent !== true);
  }

  private onAgentEvent(turn: Turn, event: AgentEvent): void {
    if (!turn.firstEventLogged) {
      turn.firstEventLogged = true;
      if (!this.agentAnswered) {
        this.agentAnswered = true;
        this.options.onAgentAnswered?.();
      }
      this.log('agent_first_event', { turn_id: turn.id, duration_ms: this.since(turn) });
      this.noticeIfNotStreaming();
    }
    switch (event.type) {
      case 'run.started':
      case 'text.start':
      case 'text.end':
        return;
      case 'text.delta':
        this.onText(turn, event.delta);
        return;
      case 'activity':
        turn.mayHaveActed = true;
        this.closeGeneration(turn);
        turn.activityKind = 'activity';
        this.setActivity(turn, event.label);
        return;
      case 'tool.start':
        turn.mayHaveActed = true;
        turn.toolStarted = true;
        this.log('agent_tool_started', { turn_id: turn.id, tool: event.tool_name });
        this.closeGeneration(turn);
        turn.activityKind = 'tool';
        this.setActivity(turn, event.display_label ?? GENERIC_ACTIVITY);
        return;
      case 'tool.end':
        turn.mayHaveActed = true;
        this.log('agent_tool_ended', { turn_id: turn.id, status: event.status });
        this.setActivity(turn, undefined);
        return;
      case 'approval.required':
        this.requireApproval(turn, event);
        return;
      case 'approval.resolved':
        // The agent settled its own request (it timed out, was cancelled, or was answered on the
        // computer): the card goes away, and nothing is sent back as if the owner had decided.
        if (turn.approval?.id === event.approval_id)
          this.resolveApproval(event.approval_id, event.decision, 'call_end', false);
        return;
      case 'error':
        this.log('agent_error', { turn_id: turn.id, code: event.code });
        this.finishAgent(turn, 'failed', undefined, this.failureReason(event.code));
        return;
      case 'done':
        this.finishAgent(turn, event.status === 'failed' ? 'failed' : 'completed');
        return;
      case 'file':
        // Files belong in the chat, not a call.
        return;
      case 'choice.required':
        // Questions to tap belong in the chat too, and no call says it shows them (ADR-074).
        void this.options.adapter.cancelChoice?.(turn.id, event.choice_id).catch(() => undefined);
        return;
      case 'choice.resolved':
        return;
    }
  }

  private requireApproval(
    turn: Turn,
    event: Extract<AgentEvent, { type: 'approval.required' }>,
  ): void {
    if (turn.approval !== undefined || this.decidedApprovals.has(event.approval_id)) {
      // One approval at a time (ADR-029): a second request, or an id already answered, is denied
      // at once so the agent is not left waiting on a question nobody was asked.
      if (turn.approval?.id === event.approval_id) return;
      this.log('approval_extra_denied', { turn_id: turn.id, action: event.action });
      void this.options.adapter
        .decideApproval?.(turn.id, event.approval_id, 'deny')
        .catch(() => undefined);
      return;
    }
    if (event.detail !== undefined) {
      // A caller cannot read a long request, so nobody could know what they allow.
      this.log('approval_long_denied', { turn_id: turn.id, action: event.action });
      void this.options.adapter
        .decideApproval?.(turn.id, event.approval_id, 'deny')
        .catch(() => undefined);
      return;
    }
    turn.mayHaveActed = true;
    turn.toolStarted = true;
    this.closeGeneration(turn);
    // The prompt must be heard, so it cuts the agent's speech still playing. The pipeline would cut
    // it anyway when the prompt begins, without reporting it finished: cut it here so the turn does
    // not wait forever for that generation and later replies are still spoken.
    if (this.speechUnheard(turn)) {
      this.takeBackSpeech(turn, 'superseded');
    } else if (turn.generationId !== undefined) {
      this.generationEnded(turn.generationId, false);
      this.clearGeneration(turn);
      this.options.speech.cancel('superseded');
    }
    turn.timers.get('progress')?.();
    turn.timers.delete('progress');
    // Words still waiting (for the caller, or for Twring's line to end) wait on until the question
    // is settled (speechWaits): released now they would cut it.
    turn.timers.get('cue')?.();
    turn.timers.delete('cue');
    this.cancelTimer(turn, 'idle');
    this.cancelTimer(turn, 'total');
    turn.totalBudgetRemaining = Math.max(
      1,
      turn.totalBudgetRemaining - (this.options.scheduler.now() - turn.totalBudgetStartedAt),
    );
    this.cutCue('superseded');
    const cancelTimeout = this.options.scheduler.setTimeout(() => {
      if (this.resolveApproval(event.approval_id, 'deny', 'timeout'))
        this.speakCue(() => LINES[this.language].approvalTimeout, 'approval');
    }, APPROVAL_TIMEOUT_MS);
    const agentName = this.options.agentName || UNKNOWN_AGENT_NAME;
    const askedAt = this.wallClock();
    const description = event.description === undefined ? '' : cleanApprovalText(event.description);
    const message: ApprovalMessage = {
      v: 1,
      type: 'approval',
      call_id: this.options.callId,
      approval_id: event.approval_id,
      agent_name: agentName,
      action: event.action,
      title: approvalTitle(event.title, event.action),
      ...(description !== '' && { description }),
      expires_at: new Date(askedAt + APPROVAL_TIMEOUT_MS).toISOString(),
      ...(PHONE_ONLY_APPROVALS.has(this.language) && { tap_only: true }),
    };
    const facts: ApprovalFacts =
      this.options.approvalFacts === true
        ? describeApproval(event.action, event.title, event.description)
        : { warnings: [] };
    const prompt = () =>
      turn.approval !== undefined && this.phoneOnlyInEnglish(turn.approval)
        ? withApprovalFacts(approvalPhonePrompt(agentName, event.action), facts, 'en')
        : withApprovalFacts(
            approvalPrompt(agentName, event.action, this.language),
            facts,
            this.language,
          );
    turn.approval = {
      id: event.approval_id,
      cancelTimeout,
      reasks: 0,
      askedAt,
      askedFrom: this.options.scheduler.now(),
      language: this.language,
      prompt,
      message,
    };
    this.log('approval_required', {
      turn_id: turn.id,
      action: event.action,
      // Names from our own lists, never the command.
      ...(this.options.approvalFacts === true && {
        warnings: facts.warnings.join(','),
        ...(facts.start !== undefined && { starts_with: facts.start }),
      }),
    });
    this.options.send(message);
    this.updateFloor();
    this.speakCue(prompt, 'approval', turn);
  }

  /** Returns false for unknown or already decided approvals. */
  resolveApproval(
    id: string,
    decision: 'approve' | 'deny',
    by: 'voice' | 'tap' | 'timeout' | 'call_end' | 'stop',
    /** False when the agent settled it itself: nothing goes back to it. */
    notifyAgent = true,
  ): boolean {
    const turn = this.turn;
    if (turn?.approval?.id !== id || this.decidedApprovals.has(id)) return false;
    turn.approval.cancelTimeout();
    turn.approval = undefined;
    this.decidedApprovals.add(id);
    if (this.cue?.kind === 'approval') this.cutCue('superseded');
    if (notifyAgent)
      void this.options.adapter.decideApproval?.(turn.id, id, decision).catch(() => undefined);
    this.options.send({
      v: 1,
      type: 'approval_resolved',
      call_id: this.options.callId,
      approval_id: id,
      decision,
      by,
    });
    this.log('approval_decided', { turn_id: turn.id, decision, by });
    if (decision === 'deny' && (by === 'voice' || by === 'tap' || by === 'timeout'))
      turn.saidNo = true;
    if (!turn.agentDone) {
      this.timer(turn, 'idle', this.timeouts.idleMs);
      turn.totalBudgetStartedAt = this.options.scheduler.now();
      this.timer(turn, 'total', turn.totalBudgetRemaining);
    }
    turn.lastTextAt = this.options.scheduler.now();
    turn.lastHeardAt = turn.lastTextAt;
    this.scheduleProgress(turn);
    // Words that wait, from before the question or during it, are answered as if said now.
    if (this.queued !== undefined) this.armHeard(turn);
    if (decision === 'deny' && (by === 'voice' || by === 'tap'))
      this.speakCue(() => LINES[this.language].approvalDenied, 'approval');
    // Words that waited for the question play now; after a no, once Twring's line has ended
    // (speechState), and never on a stop.
    else if (decision === 'approve' || !notifyAgent) this.releaseAfterCue(turn);
    return true;
  }

  approvalStatus(id: string): 'pending' | 'decided' | 'unknown' {
    if (this.turn?.approval?.id === id) return 'pending';
    return this.decidedApprovals.has(id) ? 'decided' : 'unknown';
  }

  private handleApprovalSpeech(text: string, spokenFrom: number | undefined): void {
    const turn = this.turn;
    const approval = turn?.approval;
    if (approval === undefined || turn === undefined) return;
    const words = echoWords(text);
    const hasStopWord = words.some(
      (word, index) =>
        word === 'stop' ||
        word === 'cancel' ||
        word === 'nevermind' ||
        (word === 'never' && words[index + 1] === 'mind'),
    );
    if (hasStopWord && isStopRequest(text, this.options.agentName)) {
      this.resolveApproval(approval.id, 'deny', 'stop');
      this.stopRequested();
      return;
    }
    let decision = approvalVoiceDecision(text, this.options.agentName, approval.language);
    // A yes begun before the caller had heard what is asked answered something else (the agent's own
    // "shall I go on?") or nothing they know: it must not approve this. A no is still a no.
    const unheard = decision === 'approve' && !this.answersHeardQuestion(approval, spokenFrom);
    if (unheard) {
      this.log('approval_answer_unheard', {
        turn_id: turn.id,
        reason_code: approval.heardAt === undefined ? 'not_asked_yet' : 'too_early',
      });
      decision = undefined;
    }
    if (decision !== undefined) {
      this.resolveApproval(approval.id, decision, 'voice');
      return;
    }
    // A long new request waits behind the turn (ADR-026); a long answer that opens with a yes or a
    // no ("yes, go ahead and make it") is an answer, too long to trust: ask for a short one.
    const opensWithAnswer = words
      .slice(0, MAX_APPROVAL_WORDS)
      .some(
        (_, end) =>
          approvalVoiceDecision(
            words.slice(0, end + 1).join(' '),
            this.options.agentName,
            approval.language,
          ) !== undefined,
      );
    // Around a switch (ADR-069) "speak English" or "speak Tamil" is for the agent too, however short.
    if (
      (words.length > MAX_APPROVAL_WORDS && !opensWithAnswer) ||
      (this.left !== undefined && asksForEnglish(text)) ||
      asksForLanguage(text, SWITCH_LANGUAGES) === this.language
    ) {
      this.queueTurn(turn, text, spokenFrom ?? this.wallClock());
      return;
    }
    this.reaskApproval(approval, unheard);
  }

  /** Asks again, always naming the action: once, or more often for a caller who has not heard it. */
  private reaskApproval(approval: PendingApproval, unheard = false): boolean {
    const most = unheard ? MAX_UNHEARD_REASKS : 1;
    if (approval.reasks >= most) return false;
    approval.reasks += 1;
    this.cutCue('superseded');
    this.speakCue(approval.prompt, 'approval', this.turn);
    return true;
  }

  /**
   * Whether words that began at `spokenFrom` (wall time) came after the caller heard what is asked.
   * The start of speech is noticed late, so words that seem to begin right after it began before it.
   * After speech recognition reconnects it is given up to 2 s of older sound at once, whose words then
   * seem new: they may be from before the question.
   */
  private answersHeardQuestion(approval: PendingApproval, spokenFrom: number | undefined): boolean {
    this.noteQuestionHeard();
    const { heardAt } = approval;
    if (heardAt === undefined || spokenFrom === undefined) return false;
    const { scheduler, speech } = this.options;
    const began = scheduler.now() - (this.wallClock() - spokenFrom);
    const back = speech.hearingBackAt?.();
    const replayed =
      back !== undefined && heardAt > back - HEARING_REPLAY_MS && began < back + HEARING_REPLAY_MS;
    return !replayed && began >= heardAt + SPEECH_START_LAG_MS;
  }

  /** Notes that the approval question playing now has got past what is asked, once it has. */
  private noteQuestionHeard(finished = false): void {
    const approval = this.turn?.approval;
    const { cue } = this;
    if (approval === undefined || approval.heardAt !== undefined || cue?.kind !== 'approval')
      return;
    const text = this.generationText(cue.generationId);
    const { speech, scheduler } = this.options;
    const spoken = spokenChars(
      text.length,
      speech.playedMs(cue.generationId),
      speech.totalAudioMs(cue.generationId),
    );
    if (finished || spoken >= approvalQuestionEnd(text)) approval.heardAt = scheduler.now();
  }

  /** Looks every 100 ms while the question plays, so that the time it was heard is right. */
  private watchQuestion(generationId: string): void {
    if (this.closed || this.cue?.generationId !== generationId || this.cue.kind !== 'approval')
      return;
    this.noteQuestionHeard();
    if (this.turn?.approval === undefined || this.turn.approval.heardAt !== undefined) return;
    this.options.scheduler.setTimeout(() => this.watchQuestion(generationId), QUESTION_WATCH_MS);
  }

  /** No spoken answer counts for it, though Twring's lines are English (again). */
  private phoneOnlyInEnglish(approval: PendingApproval): boolean {
    return this.language === 'en' && PHONE_ONLY_APPROVALS.has(approval.language);
  }

  /**
   * ADAPTERS §12: an agent that doesn't stream (it said so at connect, or a REST agent answered with
   * final JSON) gets one heads-up per call, on its first answered turn, that replies may be slower.
   * It rides alongside the reply; it is not a failure. Built-in test lines never get it.
   */
  private noticeIfNotStreaming(): void {
    if (this.notStreamingNoticeSent) return;
    const { adapter } = this.options;
    if (!NOT_STREAMING_NOTICE_ADAPTERS.has(adapter.name)) return;
    if (adapter.capabilities.streamingText) return;
    this.notStreamingNoticeSent = true;
    this.log('agent_not_streaming');
    this.options.send({
      v: 1,
      type: 'notice',
      call_id: this.options.callId,
      code: 'agent_not_streaming',
    });
  }

  private onText(turn: Turn, raw: string, measured = true): void {
    const stripped = stripHangupMarkers(turn.markerCarry + raw, false);
    turn.markerCarry = stripped.carry;
    if (stripped.found) turn.hangupRequested = true;
    const delta = stripped.text;
    if (delta === '') return;
    if (!turn.firstTextLogged) {
      turn.firstTextLogged = true;
      const latency = this.since(turn);
      this.log('agent_first_text', { turn_id: turn.id, duration_ms: latency });
      if (measured) {
        this.firstTextLatencies.push(latency);
        if (this.firstTextLatencies.length > ACK_LATENCY_SAMPLES) this.firstTextLatencies.shift();
      }
    }
    turn.lastTextAt = this.options.scheduler.now();
    this.scheduleProgress(turn);
    turn.visible += delta;
    this.speak(turn, turn.filter.push(delta));
    this.checkpoint(turn);
    this.scheduleText(turn);
  }

  /**
   * Speaks `text` after anything held, or holds it: while the caller talks over a working agent, and
   * while an ended generation is still playing out (appending to it would be lost).
   */
  private speak(turn: Turn, text: string): void {
    // Words held from before the unreadable part still play: left there, the turn would never end.
    if (turn.muted || (turn.unread && text !== '')) return;
    if (this.unreadable(turn.heldSpeech + text)) {
      if (this.unreadable(turn.heldSpeech)) turn.heldSpeech = '';
      const begun = turn.generationId !== undefined && !turn.inherited;
      this.leaveUnread(turn, turn.heard || begun || turn.heldSpeech.trim() !== '');
      return;
    }
    turn.spoken += text;
    // New words after an approval question was asked in full: the agent went on without its answer
    // (some never say so). They are spoken; words from before the question still wait for it.
    const wentOn =
      turn.approval !== undefined &&
      text.trim() !== '' &&
      this.cue === undefined &&
      !this.userSpeaking &&
      this.heldShort === undefined;
    if (turn.generationEnded || (this.speechWaits && !wentOn && turn.generationId === undefined)) {
      turn.heldSpeech += text;
      return;
    }
    const held = turn.heldSpeech;
    const pending = held + text;
    turn.heldSpeech = '';
    if (pending === '' || (pending.trim() === '' && turn.generationId === undefined)) return;
    if (turn.generationId === undefined) {
      // A Twring line about to end finishes first: a chopped "One mo-" sounds broken. The words
      // wait at most a moment (ADR-032 amendment).
      if (this.cueAlmostDone()) {
        turn.heldSpeech = pending;
        this.waitForCue(turn);
        return;
      }
      // The agent's own words win over Twring's line: it is cut, never overlapped (ADR-028).
      this.cutCue('superseded');
      turn.generationId = this.options.speech.begin(turn.committedAt);
      turn.genStart = turn.spoken.length - pending.length;
      turn.genChars = 0;
      this.audibleGenerations(); // prunes generations no longer audible
      this.generations.push({ id: turn.generationId, text: '', played: false, finished: false });
    }
    // The held text now belongs to a generation: its boundary must not end a later one.
    if (held !== '') turn.heldBoundary = false;
    this.options.speech.append(turn.generationId, pending);
    if (!turn.inherited) turn.genChars += pending.length;
    const generation = this.generations.find((g) => g.id === turn.generationId);
    if (generation !== undefined) generation.text += pending;
  }

  /**
   * The agent paused speaking to act (tool call, activity): the words so far go out as one finished
   * generation, so the floor can show the activity once they have played, and caller noise in the
   * silence that follows is not a barge-in on speech that is already over.
   */
  private closeGeneration(turn: Turn): void {
    this.speak(turn, turn.filter.end());
    this.checkpoint(turn);
    if (
      (turn.generationId === undefined || turn.generationEnded) &&
      turn.heldSpeech.trim() !== ''
    ) {
      turn.heldBoundary = true;
    }
    this.endGeneration(turn);
  }

  /** No more text for the open generation; it stays the turn's until it has played out. */
  private endGeneration(turn: Turn): void {
    if (turn.generationId === undefined || turn.generationEnded) return;
    turn.generationEnded = true;
    // May report 'finished' synchronously (nothing was sent): the flag is set first.
    this.options.speech.end(turn.generationId);
  }

  private clearGeneration(turn: Turn): void {
    turn.inherited = false;
    turn.speaking = false;
    turn.generationId = undefined;
    turn.generationEnded = false;
  }

  /**
   * Once the agent is done and no generation is playing: speaks what is still held (unless the
   * caller is talking; their discard releases it, their commit drops it), or marks speech done.
   */
  private settleSpeech(turn: Turn): void {
    if (!turn.agentDone || turn.generationId !== undefined) return;
    if (this.unreadable(turn.heldSpeech)) this.speak(turn, '');
    if (!turn.muted && turn.heldSpeech.trim() !== '') {
      if (this.speechWaits) return;
      turn.heldBoundary = false;
      this.speak(turn, '');
      // The released text's generation finishing settles the turn again.
      this.endGeneration(turn);
      return;
    }
    turn.heldSpeech = '';
    turn.heldBoundary = false;
    turn.speechDone = true;
    this.maybeComplete(turn);
  }

  private setActivity(turn: Turn, activity: string | undefined): void {
    turn.activity = activity;
    this.updateFloor();
    // Something real to say: it need not wait for the long silence a generic line waits for.
    if (spokenActivityLabel(activity) !== undefined) this.scheduleProgress(turn);
  }

  private finishAgent(
    turn: Turn,
    outcome: 'completed' | 'failed' | 'timeout',
    failureNotice: 'agent_failed' | 'agent_unreachable' = 'agent_failed',
    failureReason?: AgentFailureReason,
  ): void {
    if (turn.agentDone) return;
    if (failureReason !== undefined) turn.failureReason = failureReason;
    if (turn.approval !== undefined) this.resolveApproval(turn.approval.id, 'deny', 'call_end');
    turn.agentDone = true;
    turn.answered = outcome === 'completed';
    turn.activity = undefined;
    if (outcome === 'completed') this.counts.completed += 1;
    else this.counts.failed += 1;
    this.clearTimers(turn);
    // Text held back as a possible marker start was not one after all.
    const rest = stripHangupMarkers(turn.markerCarry, true).text;
    turn.markerCarry = '';
    if (rest !== '') {
      turn.visible += rest;
      this.speak(turn, turn.filter.push(rest));
    }
    this.speak(turn, turn.filter.end());
    if (outcome !== 'completed' && !turn.muted && !turn.yielded) {
      // Judged on what is spoken, last held words included: text only the screen shows is silence.
      if (turn.spoken.trim() !== '') {
        // Part of the answer was spoken (or is queued to be) and the rest will never come: once that
        // part has played, Twring says the rest was lost. A Twring timeout leaves the same silence.
        turn.replyBroken = true;
        this.log('agent_reply_broken', { turn_id: turn.id });
      } else if (!turn.hangupRequested && !(outcome === 'failed' && turn.saidNo)) {
        // Nothing was said and nothing will be: without a line the caller waits in silence. Not
        // after "Okay, I said no.": an agent that gives up then did what the caller chose.
        turn.noAnswer = outcome;
      }
    }
    this.checkpoint(turn);
    this.sendText(turn, true);
    this.log('agent_turn_done', { turn_id: turn.id, outcome, duration_ms: this.since(turn) });
    if (outcome !== 'completed') {
      this.options.send({
        v: 1,
        type: 'notice',
        call_id: this.options.callId,
        // An app too old to read `reason` must not ask for the words again while the computer is off.
        code:
          outcome === 'timeout'
            ? 'agent_timeout'
            : failureReason === 'computer_offline'
              ? 'agent_unreachable'
              : failureNotice,
        ...(failureReason !== undefined && { reason: failureReason }),
      });
      // Stop the agent working on a turn Twring has given up on.
      // A timeout goes on the wire as turn.cancel reason `timeout`.
      if (!turn.controller.signal.aborted)
        turn.controller.abort(new Error(outcome === 'timeout' ? 'timeout' : 'turn finished'));
    }
    this.endGeneration(turn);
    // Nothing is working any more: a progress line about it would no longer be true. Unless the
    // answer is waiting for that line's last moment: then the line ends and the answer follows.
    // (clearTimers above dropped the wait, but the speak() calls just above armed it again.)
    // "One moment" says nothing about the work: heard already, it ends before what comes next.
    const endsFirst = this.cue?.kind === 'ack' && this.cueHeardWhole();
    if (this.cue?.turnId === turn.id && !turn.timers.has('cue') && !endsFirst)
      this.cutCue('superseded');
    // Held speech still has to be released (or superseded) before the turn is over.
    this.settleSpeech(turn);
    // Words the owner said meanwhile go now, while the answer plays (sendQueued).
    if (this.turn === turn) this.sendQueued();
  }

  /**
   * The caller started talking over this turn's speech: it stops now and never resumes, even if the
   * caller's speech proves to be noise. The agent keeps running until the caller commits a turn
   * (which supersedes it): a backchannel is not a reason to throw its work away.
   */
  private bargeIn(turn: Turn, pending: { startedAt: number; onsetAt: number | undefined }): void {
    const { startedAt, onsetAt } = pending;
    // A paused answer becomes the real barge-in: its held audio goes with the cancel below.
    const pause = this.clearVoicePause();
    const now = this.options.scheduler.now();
    const ducked = this.duck;
    // Not ducked: what the detector saw, to tell a quiet caller from a disarmed detector.
    const seen = ducked === undefined ? this.options.speech.duckSnapshot?.() : undefined;
    this.endDuck('barge_in');
    const source = pause === undefined ? 'stt' : 'voice';
    this.voiceDiag.bargeIn(source);
    if (pause?.hold === true) this.voiceInHold(pause);
    this.log('barge_in', {
      turn_id: turn.id,
      generation_id: turn.generationId,
      source,
      ...(this.fromSecond && { heard_by: 'second' }),
      ...(pause !== undefined && {
        voice_ms: pause.voiceMs,
        pause_ms: Math.round(now - pause.at),
        ...(pause.hold && { hold: true }),
        ...(pause.loud && { trigger: 'loud' }),
      }),
      ...(onsetAt !== undefined && { detect_ms: Math.round(startedAt - onsetAt) }),
      confirm_ms: Math.round(this.options.scheduler.now() - startedAt),
      // How long the caller had the agent ducked before the cut (ADR-015 duck).
      ...(ducked !== undefined && {
        ducked_ms: Math.round(this.options.scheduler.now() - ducked.startedAt),
      }),
      ...(seen !== undefined && {
        duck_armed: seen.armed,
        duck_frozen: seen.frozen,
        duck_floor_dbfs: round1(seen.floorDbfs),
        duck_caller_peak_dbfs: round1(seen.callerPeakDbfs),
        duck_loud_frames: seen.longestLoudFrames,
        duck_false: this.falseDucks,
      }),
      ...this.sinceQuiet(),
    });
    if (turn.inherited) {
      // The owner talked over the previous answer: only it stops. This turn's agent keeps working and
      // its answer waits for the owner (held while they talk, dropped if they commit).
      this.counts.bargeIns += 1;
      this.generationEnded(turn.generationId, false);
      this.clearGeneration(turn);
      this.options.speech.cancel('barge_in');
      return;
    }
    // What the caller heard goes in the transcript, cut; the captions stay on what was heard.
    this.recordAgent(turn, true);
    this.stopCaptionTicker(turn);
    turn.muted = true;
    this.counts.bargeIns += 1;
    this.generationEnded(turn.generationId, false);
    this.clearGeneration(turn);
    turn.heldSpeech = '';
    turn.heldBoundary = false;
    this.options.speech.cancel('barge_in');
    this.sendText(turn, turn.agentDone);
    this.maybeComplete(turn);
  }

  /**
   * The caller spoke, or an approval is asked, before any of these words was heard: their audio is
   * dropped, and their text is held as if it had arrived meanwhile (ADR-060). They play after a
   * check-in or the approval, go first when the caller asks for more (up to
   * MAX_CARRIED_SPEECH_CHARS), and a stop request drops them.
   */
  private takeBackSpeech(turn: Turn, reason?: 'barge_in' | 'superseded'): void {
    const id = turn.generationId;
    if (id === undefined) return;
    this.log('speech_taken_back', { turn_id: turn.id, generation_id: id });
    const text = this.generations.find((g) => g.id === id)?.text ?? '';
    // The words were complete (the agent went on to act): they end their own generation again.
    turn.heldBoundary ||= turn.generationEnded && !turn.agentDone;
    turn.heldSpeech = text + turn.heldSpeech;
    this.generationEnded(id, false);
    this.clearGeneration(turn);
    // No reason: the voice pipeline already dropped the audio.
    if (reason !== undefined) this.options.speech.cancel(reason);
  }

  /**
   * Nothing is holding speech back any more (the caller's speech was noise, or the previous
   * generation finished playing): what was held plays now.
   */
  private releaseHeldSpeech(turn: Turn): void {
    if (turn.muted || this.speechWaits || turn.generationId !== undefined) return;
    if (turn.agentDone) {
      this.settleSpeech(turn);
      return;
    }
    const boundary = turn.heldBoundary;
    turn.heldBoundary = false;
    this.speak(turn, '');
    if (boundary) this.endGeneration(turn);
  }

  /** The turn is over once the agent is done and its speech has played out (or was cut off). */
  private maybeComplete(turn: Turn): void {
    if (this.turn !== turn || !turn.agentDone || !(turn.speechDone || turn.muted)) return;
    this.turn = undefined;
    this.logSilence(turn);
    this.stopCaptionTicker(turn);
    // Played out (or never spoken): the whole reply, for good, and in the transcript.
    this.sendText(turn, true);
    this.recordAgent(turn, false);
    this.cutReply = turn.muted && this.callerHasFloor ? turn : undefined;
    const queued = this.queued;
    if (queued !== undefined && !this.closed) {
      // ADR-026: what the owner said while the agent worked goes now (or with their next words, if
      // they are talking). It also wins over a hang-up marker in the answer just heard: the owner
      // still has something to say.
      if (turn.hangupRequested) queued.hangupSkipped = true;
      this.sendQueued();
      this.updateFloor();
      return;
    }
    this.updateFloor();
    if (!turn.muted && !turn.yielded && !this.closed) {
      const reason = turn.noAnswer ?? (turn.replyBroken ? 'broken' : undefined);
      if (reason !== undefined) {
        const why = turn.failureReason;
        this.owedLine = { turnId: turn.id, reason, ...(why !== undefined && { why }) };
        this.sayOwedLine();
      }
    }
    // Hang up only after a reply the owner heard to the end; a barge-in means they want to talk.
    if (turn.hangupRequested && !turn.muted && !turn.yielded) this.scheduleHangup();
  }

  /**
   * Says that no answer, or no more of it, is coming, and why when that is known, once nobody is
   * talking and no other Twring line plays. A noise at the moment the agent failed must not leave the
   * caller in silence; their next words drop it.
   */
  private sayOwedLine(): void {
    const owed = this.owedLine;
    if (
      owed === undefined ||
      this.closed ||
      this.turn !== undefined ||
      this.userSpeaking ||
      this.heldShort !== undefined ||
      this.cue !== undefined
    )
      return;
    this.owedLine = undefined;
    const { reason, why } = owed;
    this.speakCue(() => {
      const lines = LINES[this.language];
      if (reason === 'timeout') return lines.noAnswer;
      // Not a reason for text that is on the screen: that answer did come.
      if (reason === 'unread') return lines.answerOnScreen ?? lines.agentFailed;
      if (why !== undefined) return lines.failed[why];
      return reason === 'broken' ? lines.replyBroken : lines.agentFailed;
    }, 'reply_broken');
    this.log(reason === 'broken' ? 'reply_broken_line' : 'no_answer_line', {
      turn_id: owed.turnId,
      reason,
      ...(why !== undefined && { why }),
    });
  }

  /**
   * Speaks one of Twring's own notices (ADR-057: "About one minute left.") in a quiet moment:
   * nobody speaking, no agent words playing or waiting, no other Twring line, no approval asked.
   * False when now is not such a moment; the caller tries again later. Never sent to the agent
   * and never in the transcript.
   */
  sayNotice(kind: 'minuteLeft'): boolean {
    if (this.closed) return false;
    const turn = this.turn;
    if (
      this.userSpeaking ||
      this.utterance !== undefined ||
      this.heldShort !== undefined ||
      this.cue !== undefined ||
      this.pendingBargeIn !== undefined ||
      this.options.speech.callerActive?.() === true ||
      turn?.generationId !== undefined ||
      (turn !== undefined && turn.heldSpeech.trim() !== '') ||
      turn?.approval !== undefined ||
      this.options.scheduler.now() - this.lastCueEndedAt < NOTICE_AFTER_LINE_MS
    )
      return false;
    return this.speakCue(() => LINES[this.language][kind], 'notice') !== undefined;
  }

  /**
   * The line a call opens with (ADR-077), in the agent's voice. The agent is not asked: this is no
   * turn and no answer of its. Never once the caller's words were sent. While a voice is heard it is
   * not said: false, to be tried again, unless this is the `last` try.
   */
  greet(callerName: string | undefined, last = true): boolean {
    if (this.closed) return true;
    const { speech, scheduler } = this.options;
    // The duck detector knows no onset before the agent's first audio: ask the speech detector.
    const since = scheduler.now() - GREETING_VOICE_WINDOW_MS;
    const voiceMs = speech.callerSpeechMs?.(since, VOICE_SURE_THRESHOLD) ?? 0;
    const reason =
      this.turnCount > 0
        ? 'turn'
        : this.userSpeaking ||
            this.utterance !== undefined ||
            this.heldShort !== undefined ||
            speech.callerActive?.() === true ||
            voiceMs >= VOICE_SURE_MS
          ? 'caller_speaking'
          : undefined;
    if (reason !== undefined) {
      if (reason === 'caller_speaking' && !last) return false;
      this.log('greeting_skipped', { reason });
      return true;
    }
    const firstName = spokenFirstName(callerName);
    const agentName = spokenAgentName(this.options.agentName);
    const generationId = this.speakCue(
      () => greetingLine({ firstName, agentName }, this.language),
      'greeting',
    );
    this.log('greeting_line', {
      generation_id: generationId,
      caller_named: firstName !== undefined,
    });
    return true;
  }

  /**
   * The agent speaks first (an answered ring, ADR-024): `text` goes to the agent as the call's
   * first user turn. Ignored once any turn exists.
   */
  openingTurn(text: string, openingLine?: string): void {
    if (this.closed || this.turn !== undefined || this.turnCount > 0) return;
    this.log('opening_turn', { text_chars: text.length });
    this.commitTurn(text, this.wallClock(), 'opening', openingLine);
  }

  private clearHangup(): void {
    this.cancelHangup?.();
    this.cancelHangup = undefined;
    this.hangupDeferred = false;
  }

  /**
   * The agent's hang-up reply played out: the call ends after the lingering window. When the owner
   * is already talking (they started over the reply's tail), the window waits for them: their turn
   * cancels the hang-up, and speech that turns out to be noise starts the window then.
   */
  private scheduleHangup(): void {
    this.clearHangup();
    if (this.userSpeaking) {
      this.hangupDeferred = true;
      this.log('agent_hangup_deferred');
      return;
    }
    this.log('agent_hangup_requested', { linger_ms: AGENT_HANGUP_LINGER_MS });
    this.cancelHangup = this.options.scheduler.setTimeout(() => {
      this.cancelHangup = undefined;
      if (this.closed) return;
      this.log('agent_hangup');
      this.options.onAgentHangup?.();
    }, AGENT_HANGUP_LINGER_MS);
  }

  /**
   * A queued turn goes out early: the agent of `turn` is done and only its answer is still playing.
   * Nothing is cancelled; the next turn takes over the playing generation (sendTurn).
   */
  private handOver(turn: Turn): undefined {
    this.turn = undefined;
    this.clearTimers(turn);
    this.logSilence(turn);
    // Its answer plays on under the next turn: its captions and transcript line are whole now.
    this.stopCaptionTicker(turn);
    this.sendText(turn, true, 'whole');
    this.recordAgent(turn, false);
    if (this.cue?.turnId === turn.id) this.cutCue('superseded');
    return undefined;
  }

  /** May the queue go to the agent now, while `turn`'s finished answer is still playing? */
  private canSendEarly(turn: Turn): boolean {
    return (
      turn.agentDone &&
      !turn.muted &&
      turn.approval === undefined &&
      turn.generationId !== undefined &&
      turn.generationEnded &&
      turn.heldSpeech.trim() === ''
    );
  }

  /** A new committed turn replaces the one in progress: its speech stops, its agent run too. */
  private supersede(): Turn | undefined {
    const turn = this.turn;
    if (turn === undefined) return undefined;
    this.turn = undefined;
    this.log('agent_turn_superseded', { turn_id: turn.id });
    // Heard: what was heard goes in the transcript. Unheard: it is carried on, or was never said.
    if (turn.heard) this.recordAgent(turn, !turn.speechDone);
    // A finished answer whose rest is still held: the next turn says it, or it is only read.
    const restUnheard =
      turn.answered &&
      !turn.muted &&
      turn.generationId === undefined &&
      turn.heldSpeech.trim() !== '';
    this.stopTurn(turn, 'superseded');
    // Heard: the captions stay on what was heard. Never heard: its whole text, as before.
    this.sendText(turn, true, turn.heard && !restUnheard ? 'heard' : 'whole');
    return turn;
  }

  private stopTurn(turn: Turn, reason: 'superseded' | 'call_ended'): void {
    if (turn.approval !== undefined) this.resolveApproval(turn.approval.id, 'deny', 'call_end');
    if (reason === 'call_ended' && turn.heard) this.recordAgent(turn, true);
    this.stopCaptionTicker(turn);
    this.clearTimers(turn);
    this.logSilence(turn);
    if (this.cue?.turnId === turn.id) this.cutCue(reason);
    this.generationEnded(turn.generationId, false);
    if (turn.generationId !== undefined) this.options.speech.cancel(reason);
    if (!turn.agentDone) {
      turn.controller.abort(new Error(reason));
      const { adapter } = this.options;
      if (adapter.capabilities.cancellation && adapter.cancelTurn !== undefined) {
        adapter.cancelTurn(turn.id, reason).catch(() => undefined);
      }
    }
  }

  private endQuiet(turn: Turn): void {
    if (turn.quietFrom === undefined) return;
    const quietMs = this.options.scheduler.now() - turn.quietFrom;
    turn.silenceMaxMs = Math.max(turn.silenceMaxMs, quietMs);
    turn.quietFrom = undefined;
  }

  /** The longest time in this turn in which neither the agent nor Twring was heard, if long. */
  private logSilence(turn: Turn): void {
    this.endQuiet(turn);
    if (turn.silenceMaxMs < SILENCE_LOGGED_MS) return;
    this.log('turn_silence', {
      turn_id: turn.id,
      silence_max_ms: Math.round(turn.silenceMaxMs),
      turn_ms: this.since(turn),
    });
  }

  /**
   * ADR-028: arms the "heard you" tone (owner turns only) and the first progress line; ADR-032:
   * the spoken acknowledgement (owner turns only).
   */
  private startPresence(turn: Turn, source: TurnSource): void {
    if (this.options.presenceCues !== true) return;
    if (source === 'owner') {
      this.presenceTimer(turn, 'tone', PRESENCE_TONE_AFTER_MS, () => this.playTone(turn));
      if (this.options.acknowledge === true && !turn.acked) this.scheduleAck(turn);
    }
    this.scheduleProgress(turn);
  }

  /**
   * ADR-032 amendment: the acknowledgement only when the wait is likely long. With no measured
   * wait yet it comes later; once the agent's recent answers came quickly, not at all.
   */
  private scheduleAck(turn: Turn): void {
    const { ackAfterMs } = this.options;
    if (ackAfterMs !== undefined) {
      this.presenceTimer(turn, 'ack', ackAfterMs, () => {
        // A line about the work was said already: "one moment" after it would only be noise.
        if (turn.lastLineAt === undefined) this.acknowledge(turn);
      });
      return;
    }
    const expected = expectedWaitMs(this.firstTextLatencies);
    if (expected === undefined) {
      this.presenceTimer(turn, 'ack', ACK_LINE_FIRST_AFTER_MS, () => this.acknowledge(turn));
      return;
    }
    if (expected < ACK_EXPECTED_WAIT_MS) {
      this.log('ack_skipped', { turn_id: turn.id, expected_ms: Math.round(expected) });
      return;
    }
    this.presenceTimer(turn, 'ack', ACK_LINE_AFTER_MS, () => this.acknowledge(turn));
  }

  /**
   * One short "one moment" in the agent's voice, once, while the agent is still silent (ADR-032).
   * A moment missed (someone speaking, a line playing) is not made up later.
   */
  private acknowledge(turn: Turn): void {
    if (this.closed || this.turn !== turn || turn.agentDone || turn.muted || turn.yielded) return;
    if (turn.acked || turn.approval !== undefined || turn.visible !== '') return;
    if (this.options.callerPresent?.() === false) return;
    if (
      turn.generationId !== undefined ||
      turn.heldSpeech.trim() !== '' ||
      this.userSpeaking ||
      this.utterance !== undefined ||
      this.heldShort !== undefined ||
      this.cue !== undefined
    )
      return;
    turn.acked = true;
    const { acks } = this;
    this.acks += 1;
    const generationId = this.speakCue(() => ackLine(acks, this.language), 'ack', turn);
    this.log('ack_line', { turn_id: turn.id, generation_id: generationId });
  }

  /** The soft tone, once, if the agent has said nothing yet and nobody is speaking. */
  private playTone(turn: Turn): void {
    if (this.closed || this.turn !== turn || turn.agentDone || turn.muted) return;
    if (turn.visible !== '' || turn.generationId !== undefined || turn.heldSpeech !== '') return;
    if (this.userSpeaking || this.heldShort !== undefined || this.cue !== undefined) return;
    this.log('presence_tone', { turn_id: turn.id });
    this.options.speech.playTone?.();
  }

  /**
   * Arms the turn's next progress line: after the silence, the repeat gap, and the cap. Where the
   * generic line goes on, the cap ends only the lines that name an activity (progressDue).
   */
  private scheduleProgress(turn: Turn): void {
    if (turn.approval !== undefined) return;
    if (this.options.presenceCues !== true || turn.agentDone) return;
    if (!this.linesGoOn(turn) && turn.progressLines >= MAX_PROGRESS_LINES) return;
    let due = this.silentSince(turn) + PROGRESS_LINE_AFTER_MS;
    if (turn.lastLineAt !== undefined)
      due = Math.max(due, turn.lastLineAt + PROGRESS_LINE_REPEAT_MS);
    if (turn.lastProgressCheckAt !== undefined)
      due = Math.max(due, turn.lastProgressCheckAt + PROGRESS_LINE_REPEAT_MS);
    if (turn.opening) due = Math.max(due, turn.committedAt + OPENING_TURN_QUIET_MS);
    const wait = Math.max(0, due - this.options.scheduler.now());
    this.presenceTimer(turn, 'progress', wait, () => this.progressDue(turn));
  }

  /**
   * The caller's words now wait behind `turn`: unless something is heard first, one line says so
   * (ADR-028). More words start the wait again. Once it was said, the progress lines go on.
   */
  private armHeard(turn: Turn): void {
    if (this.options.presenceCues !== true || this.options.heardLine !== true) return;
    if (turn.quietAsked || turn.agentDone) return;
    if (turn.heardLineAt !== undefined) {
      this.scheduleProgress(turn);
      return;
    }
    turn.heardSinceQueued = false;
    const armedAt = this.options.scheduler.now();
    this.presenceTimer(turn, 'heard', HEARD_LINE_AFTER_MS, () => this.heardDue(turn, armedAt));
  }

  /**
   * "Got it, still working on it.", once per turn, also on a turn the caller talked over: its
   * answer stays silent, but they must not wait for it in silence. Waits for a quiet moment with
   * the phone in the call. An approval settled, or a request after "one second", arms it again.
   */
  private heardDue(turn: Turn, armedAt: number): void {
    if (this.closed || this.turn !== turn || turn.agentDone || turn.approval !== undefined) return;
    if (turn.heardLineAt !== undefined || turn.quietAsked || this.queued === undefined) return;
    const now = this.options.scheduler.now();
    // The agent, or another line, was heard after the caller's words: due only if a long silence
    // follows. Speech that was already playing over them and has ended since is no answer to them.
    const lastLineAt = turn.lastLineAt ?? 0;
    const heardAt = Math.max(turn.lastHeardAt, lastLineAt);
    if (heardAt > armedAt) {
      const answered = turn.heardSinceQueued || lastLineAt > armedAt;
      const due = heardAt + (answered ? HEARD_GENERIC_GAPS_MS[0] : HEARD_LINE_AFTER_MS);
      const wait = Math.max(0, due - now);
      this.presenceTimer(turn, 'heard', wait, () => this.heardDue(turn, heardAt));
      return;
    }
    if (this.lineMustWait(turn) || this.callerBusyOrAway()) {
      this.presenceTimer(turn, 'heard', PROGRESS_LINE_RECHECK_MS, () =>
        this.heardDue(turn, armedAt),
      );
      return;
    }
    turn.heardLineAt = now;
    turn.heardGenerics = 0;
    turn.lastLineAt = now;
    this.log('heard_line', {
      turn_id: turn.id,
      muted: turn.muted,
      queued_turns: this.queued.turns,
    });
    this.speakCue(() => LINES[this.language].heardWorking, 'heard', turn);
    this.scheduleProgress(turn);
  }

  /**
   * Since when the turn's silence counts. Where the lines go on, from what the caller really heard:
   * the text of a muted answer, or a code block only the screen shows, ends no silence.
   */
  private silentSince(turn: Turn): number {
    return this.linesGoOn(turn) ? turn.lastHeardAt : turn.lastTextAt;
  }

  /** Someone is speaking, or words wait to be spoken: no line of Twring's now. */
  private lineMustWait(turn: Turn): boolean {
    return (
      turn.generationId !== undefined ||
      turn.heldSpeech.trim() !== '' ||
      this.userSpeaking ||
      this.utterance !== undefined ||
      this.heldShort !== undefined ||
      this.cue !== undefined
    );
  }

  /** The caller is loud, or their phone is away, or the last words are still in the air. */
  private callerBusyOrAway(): boolean {
    return (
      this.options.speech.callerActive?.() === true ||
      this.options.callerPresent?.() === false ||
      this.agentAudible()
    );
  }

  /** "Still working on it." comes back at growing gaps (HEARD_GENERIC_GAPS_MS), without a cap. */
  private linesGoOn(turn: Turn): boolean {
    return turn.heardLineAt !== undefined || this.options.longWaitLines === true;
  }

  /**
   * One short line about what the agent is really doing, in its voice (ADR-028). Waits while
   * anyone is speaking; never once the agent is done, or for a turn the owner silenced, unless
   * their words wait behind it and the heard-line already said so.
   */
  private progressDue(turn: Turn): void {
    if (turn.approval !== undefined) return;
    if (this.closed || this.turn !== turn || turn.agentDone) return;
    const heardAt = turn.heardLineAt;
    const goesOn = this.linesGoOn(turn);
    if (heardAt === undefined) {
      // Answering a "hello?" may have used the last one up after this was armed.
      if (!goesOn && turn.progressLines >= MAX_PROGRESS_LINES) return;
      if (turn.muted || turn.yielded) return;
    } else if (turn.quietAsked || (turn.muted && this.queued === undefined)) return;
    // An agent without activity events only falls silent: what it said so far ends here, or it would
    // count as speaking for as long as it works.
    if (
      goesOn &&
      !turn.inherited &&
      this.options.scheduler.now() - turn.lastTextAt >= PROGRESS_LINE_AFTER_MS
    )
      this.endGeneration(turn);
    // A loud room alone does not hold back a plain wait's line: it would be all silence there.
    const away = goesOn && this.options.callerPresent?.() === false;
    if (this.lineMustWait(turn) || away || (heardAt !== undefined && this.callerBusyOrAway())) {
      this.presenceTimer(turn, 'progress', PROGRESS_LINE_RECHECK_MS, () => this.progressDue(turn));
      return;
    }
    const now = this.options.scheduler.now();
    const silentSince = this.silentSince(turn);
    if (now - silentSince < PROGRESS_LINE_AFTER_MS) {
      this.scheduleProgress(turn);
      return;
    }
    let label = spokenActivityLabel(turn.activity);
    let genericDue = silentSince + GENERIC_PROGRESS_LINE_AFTER_MS;
    if (goesOn) {
      // Nothing new to name (or enough was named, or a language that never names it): the wait may
      // be minutes long, so the generic line still comes, at growing gaps.
      const named =
        label === turn.lastSpokenProgressLabel || turn.activityLines >= MAX_PROGRESS_LINES;
      if (named || this.language !== 'en') label = undefined;
      const last = HEARD_GENERIC_GAPS_MS.length - 1;
      const gap = HEARD_GENERIC_GAPS_MS[Math.min(turn.heardGenerics, last)] ?? 0;
      const lineAt = turn.lastLineAt ?? heardAt;
      if (lineAt !== undefined) genericDue = Math.max(genericDue, lineAt + gap);
    }
    if (label === undefined && now < genericDue) {
      // Nothing real to say yet: "Still working on it." only after a long silence.
      if (this.mayOfferHangUp(turn)) {
        const lead = Math.max(0, genericDue - now - HANG_UP_OFFER_LEAD_MS);
        this.presenceTimer(turn, 'reach', lead, () => this.lookUpReach(turn));
      }
      this.presenceTimer(turn, 'progress', genericDue - now, () => this.progressDue(turn));
      return;
    }
    if (
      !goesOn &&
      ((label === undefined &&
        (turn.genericProgressSaid || turn.lastSpokenProgressLabel !== undefined)) ||
        (label !== undefined && label === turn.lastSpokenProgressLabel))
    ) {
      turn.lastProgressCheckAt = now;
      this.scheduleProgress(turn);
      return;
    }
    const labelKind = label === undefined ? 'generic' : (turn.activityKind ?? 'activity');
    if (label !== undefined) turn.lastSpokenProgressLabel = label;
    this.sayProgress(turn, label === undefined ? undefined : turn.activity, labelKind);
  }

  /**
   * Whether this turn's next "Still working on it." may offer to hang up: the second one of the turn,
   * once a call, in English. Only an agent that used a tool is sure to deliver what it does after the
   * hang-up (ADR-030), and words that wait behind the turn would be lost.
   */
  private mayOfferHangUp(turn: Turn): boolean {
    return (
      this.options.workReach !== undefined &&
      this.hangUpOffer === undefined &&
      turn.genericLines === 1 &&
      turn.toolStarted &&
      !turn.agentDone &&
      turn.approval === undefined &&
      this.queued === undefined &&
      this.language === 'en'
    );
  }

  /** Asks shortly before the line is due. No answer, or a late one: the plain line is said. */
  private lookUpReach(turn: Turn): void {
    if (this.closed || this.turn !== turn || !this.mayOfferHangUp(turn)) return;
    void this.options
      .workReach?.()
      .catch(() => undefined)
      .then((how) => {
        turn.reach = { how, at: this.options.scheduler.now() };
      });
  }

  /** How the work reaches the person once they hang up, when that may be said right now. */
  private offerNow(turn: Turn): WorkReach | undefined {
    const { reach } = turn;
    if (reach === undefined || !this.mayOfferHangUp(turn)) return undefined;
    const age = this.options.scheduler.now() - reach.at;
    return age <= HANG_UP_OFFER_FRESH_MS ? reach.how : undefined;
  }

  /** Speaks one progress line, counts it, and arms the next. */
  private sayProgress(turn: Turn, activity: string | undefined, labelKind: string): void {
    const offer = labelKind === 'generic' ? this.offerNow(turn) : undefined;
    turn.progressLines += 1;
    const first = turn.lastLineAt === undefined;
    turn.lastLineAt = this.options.scheduler.now();
    if (labelKind === 'generic') {
      turn.genericProgressSaid = true;
      turn.genericLines += 1;
      if (!first && this.linesGoOn(turn)) turn.heardGenerics += 1;
    } else turn.activityLines += 1;
    // The heard-line, still to come, would say these words again: this line takes its place. (Its
    // timer runs only with the feature on.)
    const sameWords = labelKind === 'generic' || this.language !== 'en';
    const pending = turn.timers.has('heard') && this.queued !== undefined && !turn.quietAsked;
    if (sameWords && pending) {
      turn.heardLineAt = turn.lastLineAt;
      turn.heardGenerics = 0;
      turn.timers.get('heard')?.();
      turn.timers.delete('heard');
    }
    this.log('progress_line', {
      turn_id: turn.id,
      label_kind: labelKind,
      line: turn.progressLines,
      ...(offer !== undefined && { offer }),
    });
    if (offer !== undefined)
      this.hangUpOffer = { turnId: turn.id, how: offer, at: this.options.scheduler.now() };
    this.speakCue(
      () =>
        offer !== undefined && this.language === 'en'
          ? HANG_UP_OFFER[offer]
          : progressLine(activity, this.language),
      'progress',
      turn,
    );
    this.scheduleProgress(turn);
  }

  /** Speaks `line` as Twring's own line through the normal TTS path: echo-matched, barge-in-able. */
  private speakCue(line: () => string, kind: Cue['kind'], turn?: Turn): string | undefined {
    // The agent's own words win over Twring's line (ADR-028). Beginning a line would also cut that
    // speech in the pipeline without the turn ever hearing it finished.
    if (this.turn?.generationId !== undefined) {
      this.log('presence_cue_skipped', { kind });
      return undefined;
    }
    const { speech, scheduler } = this.options;
    // Timed from now: the pipeline's first-audio figure is about the agent's answer, not this line.
    const generationId = speech.begin(scheduler.now());
    const text = line();
    this.audibleGenerations(); // prunes generations no longer audible
    this.generations.push({
      id: generationId,
      text,
      played: false,
      finished: false,
      ...(kind !== 'greeting' && { cue: true as const }),
    });
    this.cue = { generationId, kind, line, ...(turn !== undefined && { turnId: turn.id }) };
    speech.append(generationId, text);
    speech.end(generationId);
    return generationId;
  }

  /**
   * Twring's line, on the call screen as it starts to play. Not a line about something that is on the
   * screen already (an approval, a failure, the minute left, an answer to read): it would hide that.
   */
  private showCue(generationId: string, text: string | undefined): void {
    const { cue } = this;
    if (cue?.generationId !== generationId || cue.shown === true || text === undefined) return;
    if (cue.kind === 'approval' || cue.kind === 'reply_broken' || cue.kind === 'notice') return;
    cue.shown = true;
    this.options.send({
      v: 1,
      type: 'agent_line',
      call_id: this.options.callId,
      line_id: generationId,
      text,
    });
  }

  /**
   * With `ackAfterMs`: a short line of a working turn is heard whole once it is heard at all, and
   * the answer waits for it (ADR-032, 2027-01-01). One that names an activity can be long.
   */
  private cueHeardWhole(): boolean {
    const { cue } = this;
    if (cue === undefined || this.options.ackAfterMs === undefined) return false;
    const short =
      cue.kind === 'ack' ||
      cue.kind === 'heard' ||
      (cue.kind === 'progress' && cue.line() === LINES[this.language].progress);
    return short && this.options.speech.playedMs(cue.generationId) > 0;
  }

  /** Twring's line (not an approval or "Okay, stopped.") is playing and has at most a moment left. */
  private cueAlmostDone(): boolean {
    if (this.cueHeardWhole()) return true;
    const cue = this.cue;
    if (
      cue === undefined ||
      (cue.kind !== 'ack' &&
        cue.kind !== 'progress' &&
        cue.kind !== 'heard' &&
        cue.kind !== 'notice' &&
        cue.kind !== 'greeting')
    )
      return false;
    const { speech } = this.options;
    const total = speech.totalAudioMs(cue.generationId);
    const played = speech.playedMs(cue.generationId);
    return total !== undefined && played > 0 && total - played <= CUE_FINISH_GRACE_MS;
  }

  /** The agent's words wait for the line's end, or are released (and the line cut) a moment later. */
  private waitForCue(turn: Turn): void {
    if (turn.timers.has('cue')) return;
    const waited = this.cue?.generationId;
    const longest = this.cueHeardWhole() ? CUE_WHOLE_MAX_MS : CUE_FINISH_GRACE_MS + 200;
    this.presenceTimer(turn, 'cue', longest, () => {
      // Only the line it waited for: never a later one, such as an approval question.
      if (this.cue?.generationId === waited) this.cutCue('superseded');
      this.releaseHeldSpeech(turn);
    });
  }

  /** Stops Twring's own line now, if one is playing. */
  private cutCue(reason: 'barge_in' | 'superseded' | 'call_ended'): void {
    const cue = this.cue;
    if (cue === undefined) return;
    this.noteQuestionHeard();
    this.cue = undefined;
    const { speech } = this.options;
    const playedMs = speech.playedMs(cue.generationId);
    const { greeting } = this;
    if (cue.kind === 'greeting' && greeting !== undefined) {
      const { text } = greeting;
      const chars = spokenChars(text.length, playedMs, speech.totalAudioMs(cue.generationId));
      greeting.heard = text.slice(0, wordEnd(text, chars));
    }
    this.generationEnded(cue.generationId, false);
    this.options.speech.cancel(reason);
    this.log('presence_cue_cut', { kind: cue.kind, reason, played_ms: playedMs });
  }

  private presenceTimer(
    turn: Turn,
    name: 'tone' | 'progress' | 'ack' | 'heard' | 'cue' | 'reach',
    ms: number,
    callback: () => void,
  ): void {
    turn.timers.get(name)?.();
    turn.timers.set(
      name,
      this.options.scheduler.setTimeout(() => {
        turn.timers.delete(name);
        callback();
      }, ms),
    );
  }

  private scheduleText(turn: Turn): void {
    if (turn.textTimer !== undefined) return;
    const wait = turn.lastTextSentAt + TEXT_UPDATE_MS - this.options.scheduler.now();
    if (wait <= 0) {
      this.sendText(turn, false);
      return;
    }
    turn.textTimer = this.options.scheduler.setTimeout(() => {
      turn.textTimer = undefined;
      if (this.turn === turn) this.sendText(turn, false);
    }, wait);
  }

  /**
   * Sends the reply text. While its speech plays, only what the caller has heard (captions in step
   * with the voice, ADR-050); otherwise the whole visible text. `mode` forces one or the other.
   */
  private sendText(turn: Turn, final: boolean, mode: 'auto' | 'whole' | 'heard' = 'auto'): void {
    turn.textTimer?.();
    turn.textTimer = undefined;
    const whole = mode === 'whole' || (mode === 'auto' && this.captionsWhole(turn));
    const text = whole ? wholeCaption(turn.visible) : this.caption(turn);
    if (text === undefined || (text === '' && !final)) return;
    if (text === turn.lastCaption && final === turn.lastCaptionFinal) return;
    turn.lastTextSentAt = this.options.scheduler.now();
    turn.lastCaption = text;
    turn.lastCaptionFinal = final;
    this.options.send({
      v: 1,
      type: 'agent_text',
      call_id: this.options.callId,
      turn_id: turn.id,
      text,
      final,
    });
  }

  /**
   * The whole reply is shown: its voice failed, it has played out, it has nothing to speak, or the
   * caller's words over it turned out to be noise (it never resumes, so its text is all they get).
   * While the caller talks over it, it keeps what they heard (ADR-050).
   */
  private captionsWhole(turn: Turn): boolean {
    if (turn.muted) return !this.callerHasFloor;
    return (
      turn.captionsWhole ||
      turn.speechDone ||
      (turn.agentDone && !turn.heard && turn.spoken.trim() === '')
    );
  }

  /** The heard window of the reply; undefined until its first audio has played. */
  private caption(turn: Turn): string | undefined {
    if (!turn.heard) return undefined;
    return spokenWindow(turn.visible, this.captionEnd(turn));
  }

  /** How far into `visible` the caller has heard, to the end of the word in progress. */
  private captionEnd(turn: Turn): number {
    const heard = this.updateHeard(turn);
    const pos = wordEnd(turn.visible, Math.min(turn.visible.length, visibleAt(turn, heard)));
    turn.captionPos = Math.max(turn.captionPos, pos);
    return turn.captionPos;
  }

  /** Moves the turn's heard position on to the playout of its own generation, if it plays. */
  private updateHeard(turn: Turn): number {
    const id = turn.generationId;
    if (id !== undefined && !turn.inherited) {
      const generation = this.generations.find((g) => g.id === id);
      if (generation?.played === true) {
        const { speech } = this.options;
        const chars = spokenChars(turn.genChars, speech.playedMs(id), speech.totalAudioMs(id));
        turn.heardSpeech = Math.max(turn.heardSpeech, turn.genStart + chars);
      }
    }
    return turn.heardSpeech;
  }

  /** Records where the turn's speech stands against its visible text. */
  private checkpoint(turn: Turn): void {
    const points = turn.checkpoints;
    const last = points[points.length - 1];
    const next: [number, number] = [turn.spoken.length, turn.visible.length];
    if (last !== undefined && last[0] === next[0] && last[1] === next[1]) return;
    points.push(next);
    if (points.length > MAX_CAPTION_CHECKPOINTS) {
      // Coarser, but bounded: keep the first, the last, and every other one between.
      turn.checkpoints = points.filter((_, i) => i === 0 || i === points.length - 1 || i % 2 === 0);
    }
  }

  /** Moves the captions on as the speech plays, even while the agent sends nothing new. */
  private startCaptionTicker(turn: Turn): void {
    if (turn.captionTimer !== undefined) return;
    const tick = (): void => {
      turn.captionTimer = undefined;
      if (this.closed || this.turn !== turn || this.captionsWhole(turn)) return;
      if (turn.generationId === undefined || turn.inherited) return;
      if (this.options.scheduler.now() - turn.lastTextSentAt >= TEXT_UPDATE_MS) {
        const text = this.caption(turn);
        if (text !== undefined && text !== '' && text !== turn.lastCaption)
          this.sendText(turn, turn.agentDone);
      }
      turn.captionTimer = this.options.scheduler.setTimeout(tick, TEXT_UPDATE_MS);
    };
    turn.captionTimer = this.options.scheduler.setTimeout(tick, TEXT_UPDATE_MS);
  }

  private stopCaptionTicker(turn: Turn): void {
    turn.captionTimer?.();
    turn.captionTimer = undefined;
  }

  /**
   * Puts what the agent said in this turn in the call transcript, once: all of it, or with `cut`
   * only what the caller heard (ADR-050). An unheard answer carried into this turn comes first.
   */
  private recordAgent(turn: Turn, cut: boolean): void {
    if (turn.agentRecorded) return;
    turn.agentRecorded = true;
    const whole = joinText(turn.carriedVisible, turn.visible);
    if (!cut) {
      this.transcriptLines.add('agent', whole);
      return;
    }
    const heard = this.updateHeard(turn);
    let carried = turn.carriedVisible;
    if (turn.carriedSpeech > 0 && heard < turn.carriedSpeech) {
      const share = heard / turn.carriedSpeech;
      carried = carried.slice(0, wordEnd(carried, Math.round(share * carried.length)));
    }
    const own = heard > turn.carriedSpeech ? turn.visible.slice(0, this.captionEnd(turn)) : '';
    const text = joinText(carried, own);
    this.transcriptLines.add('agent', text, text !== whole);
  }

  private updateFloor(): void {
    const turn = this.turn;
    const next: Floor =
      turn === undefined ||
      this.callerHasFloor ||
      turn.yielded ||
      this.heldShort !== undefined ||
      this.voicePause?.hold === true
        ? { floor: this.callerHasFloor ? 'user_speaking' : 'listening' }
        : turn.speaking
          ? { floor: 'agent_speaking', turn_id: turn.id }
          : {
              floor: 'agent_working',
              turn_id: turn.id,
              ...(turn.activity !== undefined && { activity: turn.activity }),
            };
    if (
      next.floor === this.floor.floor &&
      next.turn_id === this.floor.turn_id &&
      next.activity === this.floor.activity
    ) {
      return;
    }
    this.floor = next;
    this.floorSeq += 1;
    this.sendFloor();
  }

  private sendFloor(): void {
    if (this.closed) return;
    this.options.send({
      v: 1,
      type: 'floor',
      call_id: this.options.callId,
      seq: this.floorSeq,
      ...this.floor,
    });
  }

  private timer(turn: Turn, budget: Budget, ms: number): void {
    this.cancelTimer(turn, budget);
    turn.timers.set(
      budget,
      // Ends the turn directly: an adapter that ignores its abort signal cannot hold the floor.
      this.options.scheduler.setTimeout(() => {
        turn.timers.delete(budget);
        if (this.turn !== turn || turn.agentDone) return;
        this.log('agent_timeout', { turn_id: turn.id, budget });
        this.finishAgent(turn, 'timeout');
      }, ms),
    );
  }

  private cancelTimer(turn: Turn, budget: Budget): void {
    turn.timers.get(budget)?.();
    turn.timers.delete(budget);
  }

  private clearTimers(turn: Turn): void {
    for (const cancel of turn.timers.values()) cancel();
    turn.timers.clear();
    turn.textTimer?.();
    turn.textTimer = undefined;
  }

  private since(turn: Turn): number {
    return Math.round(this.options.scheduler.now() - turn.committedAt);
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.options.logger.info({ event, call_id: this.options.callId, ...fields });
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Two pieces of text, with one space between them when both are there. */
function joinText(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  return left === '' ? right : right === '' ? left : `${left} ${right}`;
}

/** Controls dropped and lone surrogates replaced: every UTF-16 unit is then at most 3 JSON bytes. */
function cleanCaption(text: string): string {
  return text.replace(CONTROL_CHARS, '').replace(LONE_SURROGATE, '\uFFFD');
}

/** The whole visible reply, its start clipped to MAX_VISIBLE_CHARS (one status packet). */
function wholeCaption(raw: string): string {
  // With controls gone and lone surrogates replaced, every UTF-16 unit is at most 3 bytes in
  // JSON, so a full-length caption fits one status packet (MAX_STATUS_MESSAGE_BYTES).
  const visible = cleanCaption(raw);
  if (visible.length <= MAX_VISIBLE_CHARS) return visible;
  let start = visible.length - MAX_VISIBLE_CHARS + 1;
  // Clip on a code-point boundary: never start with the low half of a surrogate pair.
  if (/[\uDC00-\uDFFF]/.test(visible[start] ?? '')) start += 1;
  return `…${visible.slice(start)}`;
}

/**
 * At most SPOKEN_WINDOW_CHARS of `visible` ending at `end`, starting on a word, with an ellipsis
 * when it does not start at the beginning.
 */
function spokenWindow(visible: string, end: number): string {
  if (end <= SPOKEN_WINDOW_CHARS) return cleanCaption(visible.slice(0, end));
  const earliest = end - SPOKEN_WINDOW_CHARS + 1;
  let start = earliest;
  while (start < end && !/\s/.test(visible[start - 1] ?? '')) start += 1;
  while (start < end && /\s/.test(visible[start] ?? '')) start += 1;
  // One word longer than the window: cut inside it.
  if (start >= end) start = earliest;
  if (/[\uDC00-\uDFFF]/.test(visible[start] ?? '')) start += 1;
  return `…${cleanCaption(visible.slice(start, end))}`;
}

/** `pos` moved on to the end of the word it falls in (and never onto half a surrogate pair). */
function wordEnd(text: string, pos: number): number {
  let end = Math.max(0, Math.floor(pos));
  if (end > 0) {
    while (
      end < text.length &&
      WORD_CHAR.test(text[end - 1] ?? '') &&
      WORD_CHAR.test(text[end] ?? '')
    )
      end += 1;
  }
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end] ?? '')) end += 1;
  return Math.min(end, text.length);
}

/**
 * The visible length the turn's speech reached at `heard` speech characters: interpolated inside a
 * checkpoint interval; a stretch of text with no speech (code, a link) is passed once speech
 * reaches its end.
 */
function visibleAt(turn: Turn, heard: number): number {
  const points = turn.checkpoints;
  let i = 0;
  while (i + 1 < points.length && points[i + 1]![0] <= heard) i += 1;
  const [s0, v0] = points[i]!;
  const next = points[i + 1];
  if (next === undefined || next[0] <= s0) return v0;
  return v0 + ((next[1] - v0) * (heard - s0)) / (next[0] - s0);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
