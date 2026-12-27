import { DECIDER, countWords } from './language-decider';
import type { SttEvent } from './types';

/**
 * When the English model's words show that a turn was English (ADR-069), whatever the many-language
 * model wrote: it puts accented English in Tamil letters, tagged `ta` at up to 0.97. Measured on real
 * calls at that model's end of turn, the English model's words over the same turn: English at a mean
 * of 0.95 to 1.00, about as many words; Tamil at 0.30 to 0.84, or one word at most. A sentence of
 * both languages came closest: 0.96, with 7 words against 9.
 */
export const HEARD = {
  minWords: 3,
  mean: 0.95,
  minRatio: 0.8,
  maxRatio: 1.35,
  /** Enough to believe that English was asked for. */
  askedMean: 0.8,
} as const;

/** What the English model heard over one turn of the many-language model. */
export interface EnglishHeard {
  text: string;
  /** Without bare punctuation. */
  words: number;
  mean: number;
  min: number;
  /** Words under 0.5. */
  lowWords: number;
}

export function heardAsEnglish(manyWords: number, english: EnglishHeard): boolean {
  const ratio = english.words / manyWords;
  return (
    english.words >= HEARD.minWords &&
    english.mean >= HEARD.mean &&
    ratio >= HEARD.minRatio &&
    ratio <= HEARD.maxRatio
  );
}

export function splitWords(text: string): string[] {
  return text.split(/\s+/).filter((word) => word !== '');
}

interface Turn {
  index: number;
  words: string[];
  /** One for each word; undefined when they do not line up. */
  confidences?: readonly number[] | undefined;
  /** How many words it had, and since when; only the last moments are kept. */
  counts: { at: number; words: number }[];
  /** Words before this one belong to earlier turns of the many-language model. */
  from: number;
  ended: boolean;
}

/** English turns kept; more than this never fall in one turn of the many-language model. */
const MAX_TURNS = 16;

/**
 * The English model's words since the many-language model's turn began. The two cut speech into turns
 * differently: an English turn may be open since Tamil speech long ago, or several may be over by now.
 */
export class EnglishEar {
  private turns: Turn[] = [];
  /** It listened from the start of the many-language turn that goes on now. */
  private inTurn = false;
  private lastEnd = Number.NEGATIVE_INFINITY;
  /** Above every turn index of the English session so far. */
  nextIndex = 0;

  constructor(private readonly now: () => number) {}

  /** The English session's turn that has not ended. */
  get open(): { index: number; words: number } | undefined {
    const last = this.turns.at(-1);
    return last === undefined || last.ended
      ? undefined
      : { index: last.index, words: last.words.length };
  }

  /** An event of the English session. */
  hears(event: SttEvent): void {
    if (event.type === 'error') return;
    const turn = this.turn(event.turnIndex);
    if (turn === undefined || event.type === 'speech_started') return;
    if (event.type !== 'partial') turn.ended = true;
    turn.words = event.type === 'speech_discarded' ? [] : splitWords(event.text);
    const confidences = event.type === 'speech_discarded' ? [] : event.wordConfidences;
    turn.confidences = confidences?.length === turn.words.length ? confidences : undefined;
    const { counts } = turn;
    const now = this.now();
    if (counts.at(-1)?.words !== turn.words.length)
      counts.push({ at: now, words: turn.words.length });
    while (counts.length > 1 && counts[1]!.at < now - DECIDER.spanMs) counts.shift();
  }

  /** The many-language model begins a turn; the English one may have heard its first words already. */
  begin(): void {
    const now = this.now();
    const from = Math.max(now - DECIDER.spanMs, Math.min(this.lastEnd + DECIDER.spanMs, now));
    for (const turn of this.turns)
      turn.from = Math.max(turn.from, turn.counts.findLast(({ at }) => at < from)?.words ?? 0);
    this.turns = this.turns.filter((turn) => !turn.ended || turn.from < turn.words.length);
    this.inTurn = true;
  }

  /** The many-language model's turn is over, and so are the words heard with it. */
  end(): void {
    for (const turn of this.turns) turn.from = Math.max(turn.from, turn.words.length);
    this.lastEnd = this.now();
    this.inTurn = false;
  }

  /** The English words of the turn that goes on; undefined with none, or none to judge by. */
  heard(): EnglishHeard | undefined {
    if (!this.inTurn) return undefined;
    const words: string[] = [];
    const sure: number[] = [];
    for (const turn of this.turns) {
      const fresh = turn.words.slice(turn.from);
      if (fresh.length === 0) continue;
      if (turn.confidences === undefined) return undefined;
      words.push(...fresh);
      // Bare punctuation says nothing.
      sure.push(
        ...turn.confidences.slice(turn.from).filter((_, index) => countWords(fresh[index]!) > 0),
      );
    }
    if (sure.length === 0) return undefined;
    return {
      text: words.join(' '),
      words: sure.length,
      mean: sure.reduce((sum, one) => sum + one, 0) / sure.length,
      min: Math.min(...sure),
      lowWords: sure.filter((one) => one < 0.5).length,
    };
  }

  /** The turn an event is about; undefined when that turn is over. */
  private turn(index: number): Turn | undefined {
    const last = this.turns.at(-1);
    if (index < this.nextIndex) return last?.index === index && !last.ended ? last : undefined;
    this.nextIndex = index + 1;
    if (last !== undefined) last.ended = true;
    const turn: Turn = { index, words: [], counts: [], from: 0, ended: false };
    this.turns = [...this.turns.slice(1 - MAX_TURNS), turn];
    return turn;
  }
}
