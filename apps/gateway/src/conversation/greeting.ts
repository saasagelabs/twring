/**
 * The line a call opens with (ADR-077): Twring says it at once in the agent's voice, "Hey Gowri,
 * it's Hermes. What's up?". Names are cleaned for the voice and for the agent's note. Never logged.
 */

import { LINES, type LineLanguage } from './lines';

/** Longest names spoken (UTF-16 units). With the note around them they fit a turn's text limit. */
export const MAX_SPOKEN_FIRST_NAME = 24;
export const MAX_SPOKEN_AGENT_NAME = 40;

/** Control, bidi and invisible characters, but not the joiners Indian scripts are written with. */
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cs}\u{2028}\u{2029}]|(?![\u{200c}\u{200d}])\p{Cf}/gu;
/** Letters with their marks, and what stands inside a name ("Anne-Marie", "O'Neil"). */
const FIRST_NAME =
  /^\p{L}[\p{L}\p{M}\u{200c}\u{200d}]*(?:['’-]\p{L}[\p{L}\p{M}\u{200c}\u{200d}]*)*$/u;
/** Everything a voice should not get in an agent's name: markup, quotes, emoji, symbols. */
const NOT_SPOKEN = /[^\p{L}\p{M}\p{N}\u{200c}\u{200d}\s'’&+.-]/gu;

/**
 * The first word of a person's profile name, or undefined when it is nothing to greet them by: an
 * email, digits, other odd characters, a lone initial, or very long.
 */
export function spokenFirstName(name: string | undefined): string | undefined {
  const [first = ''] = (name ?? '')
    .normalize('NFC')
    .replace(UNSAFE_CHARACTERS, ' ')
    .trim()
    .split(/\s+/u);
  if (first.length > MAX_SPOKEN_FIRST_NAME || !FIRST_NAME.test(first)) return undefined;
  return /^[\p{Lu}\p{Ll}]$/u.test(first) ? undefined : first;
}

/** An agent's name as it is spoken, whole words up to the limit; undefined when nothing is left. */
export function spokenAgentName(name: string | undefined): string | undefined {
  const words = (name ?? '')
    .normalize('NFC')
    .replace(UNSAFE_CHARACTERS, ' ')
    .replace(NOT_SPOKEN, ' ')
    .split(/\s+/u)
    .filter((word) => /[\p{L}\p{N}&+]/u.test(word));
  let spoken = '';
  for (const word of words) {
    const next = spoken === '' ? word : `${spoken} ${word}`;
    if (next.length > MAX_SPOKEN_AGENT_NAME) break;
    spoken = next;
  }
  spoken = spoken.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}+]+$/gu, '');
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : undefined;
}

export function greetingLine(
  names: { firstName?: string | undefined; agentName?: string | undefined },
  language: LineLanguage = 'en',
): string {
  return LINES[language].greeting(names.firstName, names.agentName);
}

/**
 * Tells the agent the caller was greeted, so it does not greet them again. Not the line itself: it
 * has the caller's name, and on a shared agent that would go to its owner's computer.
 */
export const GREETING_NOTE =
  "[You opened this call: you greeted me aloud and asked what's up. Do not greet me again.]";
