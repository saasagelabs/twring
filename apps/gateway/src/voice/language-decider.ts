import type { SttEvent } from './types';

/**
 * Decides whether a caller who never chose a language speaks another one than English (ADR-068),
 * from two witnesses: a many-language model's word tags, and an English model lost on the same
 * words. Pure: the clock is given, and nothing here acts on a decision.
 */

/** Twring's open languages, and the next ones planned. Any other tag never counts. */
export const DECIDABLE_LANGUAGES: ReadonlySet<string> = new Set([
  ...['es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl'],
  ...['ta', 'te', 'kn', 'bn', 'mr'],
]);

/** First guesses, except the English model's two limits and `clearShare`, measured on recorded clips. */
export const DECIDER = {
  /** Shorter turns never count: their tags are unreliable. */
  minWords: 5,
  minConfidence: 0.8,
  foreignShare: 0.5,
  /** This share is enough alone: the English model writes Hindi in Latin letters, and is sure of it. */
  clearShare: 0.8,
  /** The English model is lost at this share of the words or fewer, or under this confidence. */
  lostShare: 0.6,
  lostConfidence: 0.85,
  englishShare: 0.9,
  englishHeardShare: 0.8,
  /** How far apart the two models may hear the same words. */
  spanMs: 500,
  runTurns: 2,
  runTurnsAfterEnglish: 3,
  runWords: 12,
  englishCallWords: 25,
  englishCallTurns: 3,
} as const;

/** English turns remembered for the comparison; a turn is judged half a second after it ends. */
const MAX_ENGLISH_TURNS = 16;

/** One finished turn of the many-language model, to be judged once the English one caught up. */
export interface DetectorTurn {
  startedAt: number;
  endedAt: number;
  words: number;
  /** The provider's own list of languages, for the log. */
  listed: readonly string[];
  byCode: Readonly<Record<string, number>>;
  confidence?: number;
  /** The agent could be heard when the turn began: it may be the agent's own voice. */
  agentAudible: boolean;
}

export interface Judgement {
  /** What the English model heard over the same time. */
  englishWords: number;
  /** Absent when it heard nothing, or its turn has not ended yet. */
  englishConfidence?: number;
  /** Its turn over these words is still open: English speech it knows usually ends sooner. */
  englishPending: boolean;
  /** Long, clear and quiet enough to count at all. */
  countable: boolean;
  /** Clearly this other language. */
  foreign?: string;
  /** Clearly English. */
  english: boolean;
  decision?: Decision;
}

export interface Decision {
  type: 'takeover' | 'english' | 'mixed' | 'window_end';
  language?: string;
}

interface EnglishTurn {
  index: number;
  startedAt: number;
  /** Words so far, each time they changed. */
  counts: { at: number; words: number }[];
  ended: boolean;
  confidence?: number;
}

export class LanguageDecider {
  private readonly englishTurns: EnglishTurn[] = [];
  private current: { startedAt: number; agentAudible: boolean } | undefined;
  private lastEnded = -1;
  private replay: { at: number; ms: number } | undefined;
  /** Up to here the English model's words belong to a turn already judged. */
  private judgedTo = Number.NEGATIVE_INFINITY;
  private run: { language: string; turns: number; words: number } | undefined;
  private countableTurns = 0;
  private englishWords = 0;
  private lastForeign: string | undefined;
  foreignTurns = 0;
  englishTurnsHeard = 0;

  constructor(private readonly now: () => number) {}

  /** An event of the English model. */
  english(event: SttEvent): void {
    switch (event.type) {
      case 'speech_started':
        this.englishTurn(event.turnIndex);
        return;
      case 'partial':
        this.heard(this.englishTurn(event.turnIndex), event.text);
        return;
      case 'turn_ended': {
        const turn = this.englishTurn(event.turnIndex);
        if (turn.ended) return;
        this.heard(turn, event.text);
        turn.ended = true;
        if (event.confidence !== undefined) turn.confidence = event.confidence.mean;
        return;
      }
      case 'speech_discarded': {
        // It heard those words before it dropped them, so it was not lost on them.
        const turn = this.englishTurns.find((known) => known.index === event.turnIndex);
        if (turn !== undefined) turn.ended = true;
        return;
      }
      case 'error':
        return;
    }
  }

  /** The many-language model now gets `ms` of older audio at once: a turn in it began earlier. */
  replayed(ms: number): void {
    this.replay = { at: this.now(), ms };
  }

  /** An event of the many-language model; returns the turn it finished, for `judge`. */
  detector(event: SttEvent, agentAudible: () => boolean): DetectorTurn | undefined {
    if (event.type === 'error' || event.turnIndex <= this.lastEnded) return undefined;
    if (event.type === 'speech_discarded') {
      this.lastEnded = event.turnIndex;
      this.current = undefined;
      return undefined;
    }
    const current = (this.current ??= { startedAt: this.began(), agentAudible: agentAudible() });
    if (event.type !== 'turn_ended') return undefined;
    this.lastEnded = event.turnIndex;
    this.current = undefined;
    return {
      ...current,
      endedAt: this.now(),
      words: event.languages?.words ?? countWords(event.text),
      listed: event.languages?.codes ?? [],
      byCode: event.languages?.byCode ?? {},
      ...(event.confidence !== undefined && { confidence: event.confidence.mean }),
    };
  }

  /** Judges a finished turn, `spanMs` after it ended. */
  judge(turn: DetectorTurn): Judgement {
    const { words: n, byCode, confidence } = turn;
    const {
      words: englishWords,
      confidence: englishConfidence,
      pending: englishPending,
    } = this.englishOver(turn);
    const e = byCode.en ?? 0;
    const [language, x] = topForeign(byCode);
    const mostlyForeign = x / n >= DECIDER.foreignShare;
    const countable =
      n >= DECIDER.minWords &&
      !turn.agentAudible &&
      confidence !== undefined &&
      confidence >= DECIDER.minConfidence &&
      (language === undefined || !mostlyForeign || DECIDABLE_LANGUAGES.has(language));
    const lost =
      englishWords <= DECIDER.lostShare * n ||
      (englishConfidence !== undefined && englishConfidence < DECIDER.lostConfidence);
    const proven = lost || x / n >= DECIDER.clearShare;
    const foreign = countable && mostlyForeign && proven ? language : undefined;
    const english =
      n >= DECIDER.minWords &&
      e / n >= DECIDER.englishShare &&
      englishWords >= DECIDER.englishHeardShare * n &&
      englishConfidence !== undefined &&
      englishConfidence >= DECIDER.lostConfidence;
    if (countable) {
      this.countableTurns += 1;
      this.englishWords += e;
    }
    if (english) this.englishTurnsHeard += 1;
    const decision = this.decide(foreign, n, (countable || english) && !mostlyForeign);
    return {
      englishWords,
      ...(englishConfidence !== undefined && { englishConfidence }),
      englishPending,
      countable,
      ...(foreign !== undefined && { foreign }),
      english,
      ...(decision !== undefined && { decision }),
    };
  }

  /** The listening window is over without a decision. */
  windowEnd(): Decision {
    return this.foreignTurns > 0 && this.englishTurnsHeard > 0
      ? { type: 'mixed', ...(this.lastForeign !== undefined && { language: this.lastForeign }) }
      : { type: 'window_end' };
  }

  /**
   * Only a turn that counts and is mostly English breaks a run. One that does not count (too short,
   * over the agent), or is mostly foreign without proof, leaves it as it was.
   */
  private decide(foreign: string | undefined, n: number, breaks: boolean): Decision | undefined {
    if (foreign === undefined) {
      if (breaks) this.run = undefined;
      return this.foreignTurns === 0 &&
        this.countableTurns >= DECIDER.englishCallTurns &&
        this.englishWords >= DECIDER.englishCallWords
        ? { type: 'english' }
        : undefined;
    }
    this.foreignTurns += 1;
    this.lastForeign = foreign;
    if (this.run?.language !== foreign) this.run = { language: foreign, turns: 0, words: 0 };
    this.run.turns += 1;
    this.run.words += n;
    const needed = this.englishTurnsHeard > 0 ? DECIDER.runTurnsAfterEnglish : DECIDER.runTurns;
    return this.run.turns >= needed && this.run.words >= DECIDER.runWords
      ? { type: 'takeover', language: foreign }
      : undefined;
  }

  private began(): number {
    const now = this.now();
    const { replay } = this;
    this.replay = undefined; // only the first turn can have begun in the kept audio unseen
    return replay !== undefined && now - replay.at <= replay.ms ? replay.at - replay.ms : now;
  }

  private englishTurn(index: number): EnglishTurn {
    const known = this.englishTurns.find((turn) => turn.index === index);
    if (known !== undefined) return known;
    const turn: EnglishTurn = { index, startedAt: this.now(), counts: [], ended: false };
    this.englishTurns.push(turn);
    if (this.englishTurns.length > MAX_ENGLISH_TURNS) this.englishTurns.shift();
    return turn;
  }

  private heard(turn: EnglishTurn, text: string): void {
    if (turn.ended) return;
    const words = countWords(text);
    if (turn.counts.at(-1)?.words !== words) turn.counts.push({ at: this.now(), words });
  }

  /** What the English model heard over the turn's time; its confidence only once its turns ended. */
  private englishOver(turn: DetectorTurn): {
    words: number;
    confidence?: number;
    pending: boolean;
  } {
    const from = Math.max(turn.startedAt - DECIDER.spanMs, Math.min(this.judgedTo, turn.endedAt));
    const to = turn.endedAt + DECIDER.spanMs;
    this.judgedTo = to;
    let words = 0;
    let weighted = 0;
    let known = true;
    let pending = false;
    for (const english of this.englishTurns) {
      const upTo = english.counts.findLast((count) => count.at <= to)?.words ?? 0;
      const before = english.counts.findLast((count) => count.at < from)?.words ?? 0;
      const heard = Math.max(0, upTo - before);
      if (heard === 0) continue;
      words += heard;
      if (!english.ended) pending = true;
      if (!english.ended || english.confidence === undefined) known = false;
      else weighted += english.confidence * heard;
    }
    return { words, pending, ...(known && words > 0 && { confidence: weighted / words }) };
  }
}

/** Words of a text, without bare punctuation. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

function topForeign(byCode: Readonly<Record<string, number>>): [string | undefined, number] {
  let top: [string | undefined, number] = [undefined, 0];
  for (const [code, count] of Object.entries(byCode))
    if (code !== 'en' && count > top[1]) top = [code, count];
  return top;
}
