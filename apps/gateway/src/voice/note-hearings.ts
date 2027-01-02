import type { SpeakerLanguage } from '@twring/contracts';

import { scriptShare } from './language-decider';

/**
 * Which hearing of a voice note to believe (ADR-085). Someone who speaks another language than the
 * chosen one (English until they choose) is heard as nothing, or as a few wrong words. Limits measured
 * 2 Jan 2027 on synthetic speech, clean and noisy, and the English ones on a real voice (ADR-069).
 */
export interface Hearing {
  transcript: string;
  /** 0 to 1; 0 when nothing was heard. */
  confidence: number;
  /** The languages `multi` heard; empty for the others. */
  languages: readonly string[];
  /** The recording's length; 0 when not known. */
  seconds: number;
}
export type HearingName = 'first' | 'multi' | 'ta';

export const NOT_HEARD: Hearing = { transcript: '', confidence: 0, languages: [], seconds: 0 };

/** The right language scores this or more. */
const SURE = 0.95;
/** Under this the first hearing was lost: English said and heard as English never was. */
const LOST = 0.9;
/** `multi` is believed from here; what it makes up scores less. */
const MULTI_SURE = 0.9;
/** In Tamil letters the many-language model is right from here. */
const MULTI_TAMIL_SURE = 0.8;
/** The Tamil model writes other languages in Tamil letters too, mostly under this. */
const TAMIL_SURE = 0.75;
const TAMIL_VERY_SURE = 0.9;
/** Two hearings with this share of words in common heard the same thing. */
const SAME_WORDS = 0.8;

/**
 * Few words for a long recording: the English model picks the English words out of a Tamil
 * sentence, and is sure of them.
 */
const sparse = (hearing: Hearing): boolean =>
  hearing.seconds > 2 && words(hearing.transcript).length < hearing.seconds;

export const needsSecondHearing = (first: Hearing): boolean =>
  first.confidence < SURE || sparse(first);

export function chooseHearing(
  language: SpeakerLanguage,
  hearings: Readonly<Record<HearingName, Hearing>>,
): HearingName {
  const { first, multi, ta } = hearings;
  const unsure = first.confidence < LOST;
  // Two models heard the same words: it was said so, however quietly. Unless those are the sounds
  // of a Tamil word, which the Tamil model is then very sure of.
  if (
    sameWords(first.transcript, multi.transcript) &&
    !(unsure && ta.confidence >= TAMIL_VERY_SURE && inTamil(ta))
  )
    return 'first';
  const lost = unsure || sparse(first);
  const tamil = lost && ta.confidence >= TAMIL_SURE && inTamil(ta);
  // Written in Tamil by both: `multi` keeps the English words in it in English letters.
  if (lost && inTamil(multi) && multi.confidence >= (tamil ? MULTI_SURE : MULTI_TAMIL_SURE))
    return 'multi';
  const multiSure = multi.confidence >= MULTI_SURE;
  const multiEnglish = multi.languages.every((code) => code === 'en');
  if (multiSure && !(multiEnglish && language === 'en'))
    return tamil && ta.confidence > multi.confidence ? 'ta' : better(multi, first, lost);
  // Two English hearings that disagree say nothing for English.
  if (tamil) return 'ta';
  return multiSure && !first.transcript ? 'multi' : 'first';
}

const better = (multi: Hearing, first: Hearing, lost: boolean): HearingName =>
  lost || multi.confidence > first.confidence ? 'multi' : 'first';

const inTamil = (hearing: Hearing): boolean => scriptShare(hearing.transcript, 'ta') >= 0.5;

function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function sameWords(a: string, b: string): boolean {
  const left = words(a);
  const right = words(b);
  if (left.length === 0 || right.length === 0) return false;
  const rest = [...right];
  let shared = 0;
  for (const word of left) {
    const at = rest.indexOf(word);
    if (at < 0) continue;
    rest.splice(at, 1);
    shared++;
  }
  return (2 * shared) / (left.length + right.length) >= SAME_WORDS;
}
