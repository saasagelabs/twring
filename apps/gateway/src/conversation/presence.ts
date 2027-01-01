/**
 * Presence cues while the agent works (ADR-028): no dead air between the owner's turn and the
 * agent's first word. Only what the agent's own events support is ever said; never progress
 * figures or promises ("almost done").
 */

import { LINES, type LineLanguage } from './lines';

/** A committed turn with no agent text this long gets the soft "heard you" tone. */
export const PRESENCE_TONE_AFTER_MS = 700;
/** A working turn with no agent text (or progress line) this long gets a spoken progress line. */
export const PROGRESS_LINE_AFTER_MS = 4_000;
/**
 * With nothing the agent's events name, "Still working on it." waits this long (owner, 2026-10-24):
 * a short wait has already had "One moment.", and a second line soon after is noise.
 */
export const GENERIC_PROGRESS_LINE_AFTER_MS = 12_000;
/** A Twring line this close to its end finishes before the agent's first words, instead of being cut. */
export const CUE_FINISH_GRACE_MS = 500;
/** A short line that is heard to its end anyway (`ackAfterMs`) holds the answer back at most this long. */
export const CUE_WHOLE_MAX_MS = 2_000;
/** Shortest gap between two progress lines of one turn. */
export const PROGRESS_LINE_REPEAT_MS = 15_000;
/** Most progress lines one turn ever gets; after a heard-line, most that name an activity. */
export const MAX_PROGRESS_LINES = 4;
/** A due progress line that cannot play yet (someone is speaking) is looked at again this soon. */
export const PROGRESS_LINE_RECHECK_MS = 1_000;
/**
 * The caller's words wait behind a working turn: after this much silence one line says they were
 * heard ("Got it, still working on it."), once per turn.
 */
export const HEARD_LINE_AFTER_MS = 3_000;
/**
 * On a turn with a heard-line, or any silent turn with `longWaitLines`, "Still working on it." comes
 * this long after the line before it: the first time, the second, and every later one. A wait of
 * minutes is never all silence.
 */
export const HEARD_GENERIC_GAPS_MS = [45_000, 90_000, 180_000] as const;
/**
 * How Twring reaches the person with work that goes on after they hang up: what they chose for it
 * (`after_call_result`), when that can reach them now.
 */
export type WorkReach = 'ring' | 'message';
/**
 * Said once a call in place of a turn's second "Still working on it.", only when it is true (ADR-028,
 * 2027-01-02). English only.
 */
export const HANG_UP_OFFER: Record<WorkReach, string> = {
  ring: "Still working on it. You can hang up, and I'll ring you when it's done.",
  message: "Still working on it. You can hang up, and I'll message you when it's done.",
};
/** Whether it is true is looked up this long before the line is due, so the line never waits. */
export const HANG_UP_OFFER_LEAD_MS = 3_000;
/** An answer older than this is not used: the plain line is said. */
export const HANG_UP_OFFER_FRESH_MS = 10_000;
/** No progress line in an answered ring's opening turn before this (the agent speaks first). */
export const OPENING_TURN_QUIET_MS = 2_000;

/** An owner turn with no agent text this long gets one short spoken acknowledgement (ADR-032). */
export const ACK_LINE_AFTER_MS = 1_500;
/**
 * The call's first owner turn, with no measured wait yet, gets its acknowledgement this late
 * (ADR-032 amendment, 2026-11-23): most agents answer first within about 2.5 s.
 */
export const ACK_LINE_FIRST_AFTER_MS = 2_500;
/**
 * A turn is acknowledged only when the agent's recent first-text latency (median of the call's
 * last few turns) is at least this long: a quick answer needs no "one moment" before it.
 */
export const ACK_EXPECTED_WAIT_MS = 4_000;
/** How many of the call's latest first-text latencies set the expected wait. */
export const ACK_LATENCY_SAMPLES = 3;

/** The median of `samples` (the expected wait), or undefined with none yet. */
export function expectedWaitMs(samples: readonly number[]): number | undefined {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
/** Twring's acknowledgements, in the agent's voice: they say "heard you", never anything about the work. */
// None of them is a stop-talking phrase (FLOOR_CONTROL_WORDS): an echo of one must never read as
// the owner asking to wait.
export const ACK_LINES: readonly string[] = LINES.en.ack;

/** The call's `n`th acknowledgement: they take turns, so two in a row never match. */
export function ackLine(n: number, language: LineLanguage = 'en'): string {
  const lines = LINES[language].ack;
  return lines[n % lines.length] ?? lines[0];
}

/** Spoken when the agent's events name nothing safe to say. */
export const GENERIC_PROGRESS_LINE = LINES.en.progress;
/** Spoken by Twring (not the agent) once a stop request cancelled a working turn. */
export const STOPPED_LINE = LINES.en.stopped;

/** Longest activity label spoken; a longer one falls back to the generic line rather than be cut. */
export const MAX_SPOKEN_LABEL_CHARS = 40;

/** Control, bidi and invisible characters (as the phone's activity line drops them). */
const UNSAFE_CHARACTERS =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\x00-\x1f\x7f-\x9f\u{61c}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}\u{2028}\u{2029}\u{2060}\u{feff}]/gu;

/** Words that would claim progress the events don't support. */
const PROGRESS_CLAIM = /\b(almost|nearly|done|finished|complete|completed|percent)\b/i;

/** snake_case, dotted, camelCase, paths, or call-shaped words: a tool name, not a phrase. */
function looksLikeIdentifier(text: string): boolean {
  return text.split(' ').some((word) => /_|\(|\)|^[a-z]+[A-Z]|\w\.\w|\/|::/.test(word));
}

/**
 * The activity label as a phrase safe to speak, or undefined when there is none: generic
 * ("Working…"), tool-name shaped, markup, digits or progress claims, or too long to say whole.
 */
export function spokenActivityLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const text = label
    .replace(UNSAFE_CHARACTERS, ' ')
    .replace(/[<>`*#[\]{}|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.,;:!?…-]+$/u, '');
  if (text === '' || /^working$/i.test(text)) return undefined;
  if (looksLikeIdentifier(text) || /[\d%]/.test(text) || PROGRESS_CLAIM.test(text))
    return undefined;
  if (!/^[\p{L}][\p{L}\s',-]*$/u.test(text)) return undefined;
  if (Array.from(text).length > MAX_SPOKEN_LABEL_CHARS) return undefined;
  // "Running a command" → "running a command"; an acronym ("NPM install") keeps its case.
  const second = text.charAt(1);
  return second !== '' && second === second.toUpperCase() && /\p{L}/u.test(second)
    ? text
    : text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The progress line for what the agent is doing now. Outside English it is always the generic
 * line: agent activity labels are English.
 */
export function progressLine(label: string | undefined, language: LineLanguage = 'en'): string {
  if (language !== 'en') return LINES[language].progress;
  const spoken = spokenActivityLabel(label);
  return spoken === undefined ? GENERIC_PROGRESS_LINE : `Still working: ${spoken}.`;
}
