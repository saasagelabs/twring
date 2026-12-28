import { wordConfidence } from './deepgram-stt';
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

/**
 * How many of `words` are the words of `before`, heard earlier in the same turn. The model corrects
 * what it already wrote (`The` became `Can you check`), so they are compared, not counted. In place of
 * a word that is gone stands its correction, not a new word; but when nothing of `before` is left, all
 * words are new.
 */
export function wordsOf(before: readonly string[], words: readonly string[]): number {
  const old = before.map(plain);
  const now = words.map(plain);
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) same += 1;
  if (same === old.length) return same;
  // The edit distance from the rest of `before` to each beginning of the rest of `words`.
  let costs = Array.from({ length: now.length - same + 1 }, (_, index) => index);
  for (let row = same; row < old.length; row += 1) {
    const next = [row - same + 1];
    for (let column = same; column < now.length; column += 1) {
      const at = column - same;
      const changed = costs[at]! + (old[row] === now[column] ? 0 : 1);
      next.push(Math.min(changed, costs[at + 1]! + 1, next[at]! + 1));
    }
    costs = next;
  }
  const least = Math.min(...costs);
  return same > 0 || least < old.length ? same + costs.lastIndexOf(least) : 0;
}

type TurnEvent = Exclude<SttEvent, { type: 'error' }>;

/** A turn still open when its session becomes the call's hearing: the words in `before` are not new. */
export class Tail {
  private out = false;

  constructor(
    readonly index: number,
    public before: string[],
    /** Its words may all be written anew, in other letters: then they are counted. */
    private readonly rewritten = false,
  ) {}

  /** What goes out of an event of this turn: its new words, and an end only when some did. */
  rest(event: TurnEvent): TurnEvent[] {
    const { type, turnIndex } = event;
    if (type === 'speech_started') return [];
    const words = type === 'speech_discarded' ? [] : splitWords(event.text);
    const same = wordsOf(this.before, words);
    const from = same === 0 && this.rewritten ? this.before.length : same;
    if (type === 'speech_discarded' || from >= words.length)
      return type !== 'partial' && this.out ? [{ type: 'speech_discarded', turnIndex }] : [];
    const { wordConfidences } = event;
    const sure = wordConfidences?.length === words.length ? wordConfidences.slice(from) : undefined;
    const start: TurnEvent[] = this.out ? [] : [{ type: 'speech_started', turnIndex }];
    this.out = true;
    const said = {
      turnIndex,
      text: words.slice(from).join(' '),
      ...(sure && { wordConfidences: sure }),
    };
    return type === 'partial'
      ? [...start, { type, ...said }]
      : [
          ...start,
          { type, ...said, ...wordConfidence(sure?.map((confidence) => ({ confidence }))) },
        ];
  }
}

function plain(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

interface Turn {
  index: number;
  words: string[];
  /** One for each word; undefined when they do not line up. */
  confidences?: readonly number[] | undefined;
  /** Its words so far, and since when; only the last moments are kept. */
  history: { at: number; words: string[] }[];
  /** Its words that belong to earlier turns of the many-language model. */
  before: string[];
  ended: boolean;
}

/** How far ahead of the other model it may hear a sentence begin. */
const AHEAD_MS = 1_500;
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

  /** The English session's turn that has not ended, and its words that are not new. */
  get open(): { index: number; before: string[] } | undefined {
    const last = this.turns.at(-1);
    return last === undefined || last.ended
      ? undefined
      : { index: last.index, before: this.old(last) };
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
    const { history } = turn;
    const now = this.now();
    history.push({ at: now, words: turn.words });
    while (history.length > 1 && history[1]!.at <= now - AHEAD_MS) history.shift();
  }

  /** The many-language model begins a turn; the English one may have heard its first words already. */
  begin(): void {
    for (const turn of this.turns) turn.before = this.old(turn);
    this.turns = this.turns.filter((turn) => !turn.ended || fresh(turn) < turn.words.length);
    this.inTurn = true;
  }

  /** The many-language model's turn is over, and so are the words heard with it. */
  end(): void {
    for (const turn of this.turns) turn.before = turn.words;
    this.lastEnd = this.now();
    this.inTurn = false;
  }

  /** The English words of the turn that goes on; undefined with none, or none to judge by. */
  heard(): EnglishHeard | undefined {
    if (!this.inTurn) return undefined;
    const words: string[] = [];
    const sure: number[] = [];
    for (const turn of this.turns) {
      const from = fresh(turn);
      const heard = turn.words.slice(from);
      if (heard.length === 0) continue;
      if (turn.confidences === undefined) return undefined;
      words.push(...heard);
      // Bare punctuation says nothing.
      sure.push(
        ...turn.confidences.slice(from).filter((_, index) => countWords(heard[index]!) > 0),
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

  /** The words it had when the last turn ended, or shortly after when no new turn came at once. */
  private old(turn: Turn): string[] {
    const now = this.now();
    const late = Math.min(this.lastEnd, now - 2 * DECIDER.spanMs) + DECIDER.spanMs;
    const from = Math.max(now - AHEAD_MS, this.lastEnd, late);
    return turn.history.findLast(({ at }) => at <= from)?.words ?? turn.before;
  }

  /** The turn an event is about; undefined when that turn is over. */
  private turn(index: number): Turn | undefined {
    const last = this.turns.at(-1);
    if (index < this.nextIndex) return last?.index === index && !last.ended ? last : undefined;
    this.nextIndex = index + 1;
    if (last !== undefined) last.ended = true;
    const turn: Turn = { index, words: [], history: [], before: [], ended: false };
    this.turns = [...this.turns.slice(1 - MAX_TURNS), turn];
    return turn;
  }
}

function fresh(turn: Turn): number {
  return wordsOf(turn.before, turn.words);
}
