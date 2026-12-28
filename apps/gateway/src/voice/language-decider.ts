import type { SpeakerLanguage } from '@twring/contracts';

import type { SttEvent, TurnLanguages } from './types';

/**
 * Decides whether a caller who chose no language, or English, speaks another one than English (ADR-068),
 * from two witnesses: a many-language model's word tags, and an English model lost on the same
 * words. Pure: the clock is given, and nothing here acts on a decision. A live switch (ADR-069) has
 * its own rule, `takeoverNow`: one clear sentence, by the first witness alone, with no waiting.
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

/** The languages a live call may switch to by itself (ADR-069), and the letters each is written in. */
const LIVE_SCRIPTS = { ta: /\p{Script=Tamil}/u } as const satisfies Partial<
  Record<SpeakerLanguage, RegExp>
>;
type LiveLanguage = keyof typeof LIVE_SCRIPTS;
export const LIVE_LANGUAGES = Object.keys(LIVE_SCRIPTS) as LiveLanguage[];

/**
 * One turn like this switches a live call. Measured on synthetic voices: every word was tagged `ta`,
 * at 0.93 or surer, in Tamil letters, and the model joins words, so 5 is a sentence.
 */
export const ONE = {
  minWords: 5,
  share: 0.8,
  shareAfterEnglish: 0.9,
  confidence: 0.9,
  scriptShare: 0.8,
  /** An unfinished turn like it so far, from this many words, makes the English turn wait. */
  holdWords: 4,
} as const;

/**
 * One turn the English model was lost on is enough with less, the two together being sure. Measured on the
 * owner's call (2026-12-28): 9 words with an English one twice, all tagged `ta` at a mean of 0.89, 7 of
 * them in Tamil letters. The English model heard no word of it, so the sentence reached nobody.
 */
export const ONE_UNHEARD = {
  /** Most words the English model heard, for each word of the turn. */
  englishWords: 0.2,
  share: 0.9,
  confidence: 0.8,
  scriptShare: 0.6,
} as const;

/**
 * Short turns switch it too, a sentence's worth of them in a row: real callers say 3 or 4 joined Tamil
 * words at a time, which the English model often does not hear at all. Every word must be the language's.
 */
export const RUN = {
  turns: 2,
  minWords: 2,
  words: 5,
  confidence: 0.85,
  /** Longest from the end of one to the start of the next. */
  gapMs: 30_000,
} as const;

/** The share of words with a letter of the language's own script. */
export function scriptShare(text: string, language: LiveLanguage): number {
  const words = text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  const own = words.filter((word) => LIVE_SCRIPTS[language].test(word)).length;
  return words.length === 0 ? 0 : own / words.length;
}

/** The live language that has at least `share` of the words, by its tags and its letters. */
function liveLanguage(
  text: string,
  languages: Pick<TurnLanguages, 'words' | 'byCode'> | undefined,
  minWords: number,
  share: number,
  ownLetters: number = ONE.scriptShare,
): LiveLanguage | undefined {
  if (languages === undefined || languages.words < minWords) return undefined;
  return LIVE_LANGUAGES.find(
    (code) =>
      (languages.byCode[code] ?? 0) / languages.words >= share &&
      scriptShare(text, code) >= ownLetters,
  );
}

/** Whether any of the text is in the letters of a live language: an English voice cannot read it. */
export function writtenIn(text: string, language: SpeakerLanguage): boolean {
  return LIVE_LANGUAGES.some((live) => live === language && LIVE_SCRIPTS[live].test(text));
}

const LEAD = '(?:(?:ok|okay|now|so|hey|hi|hello|please|just|sorry|and|but|yes|no) )*';
const TAIL =
  '(?: (?:please|now|again|only|instead|ok|okay|thanks|thank you|to me|with me|from now on))*';
const WANTED = [
  '(?:can|could|shall|will|would|may|should) (?:you|we|i) ',
  "let(?:'?s| us) ",
  "i(?: want| need|'d like| would like)(?: you)? to ",
].join('|');
const VERB = [
  '(?:speak|talk|switch)(?: (?:to|with) me)?(?: back)?(?: only)?(?: (?:in|to|into))?',
  '(?:continue|reply|respond|answer|change|go|come|get)(?: (?:to|with) me)?(?: back)?(?: the language)? (?:in|to|into)',
  'back to',
].join('|');
/**
 * What asks for a language, as a whole clause: "can we switch to English now". Anything else in it
 * makes it work for the agent ("write the reply in English") or a fact ("they speak English").
 */
const asked = (name: string) =>
  `^${LEAD}(?:(?:${WANTED})?${LEAD}(?:${VERB}) ${name}${TAIL}|(?:in )?${name} please|please (?:in )?${name})$`;
const ENGLISH_ASKED = new RegExp(`${asked('english')}|^${LEAD}wrong language$`);
const TAMIL_ASKED = new RegExp(`^(?!.*\\bshould i )${asked('(?:tamil|tamizh|thamizh)')}`);
/** Says nothing by itself around a request. */
const FILLER =
  '(?:ok|okay|alright|right|yes|yeah|no|hey|hi|hello|sorry|please|thanks|thank you|now|so|well|actually|oh|um|uh|and|but)';
const ONLY_FILLER = new RegExp(`^${FILLER}(?: ${FILLER})*$`);
const LEADING_FILLER = new RegExp(`^(?:${FILLER} )+`);
/** The same asked in Tamil, where the verb comes last. */
const ENGLISH_ASKED_IN_TAMIL =
  /^(?:please |you |now |to me )*(?:in )?english (?:to me )?(?:speak|switch)(?: please)?$/;

/**
 * The many-language model writes English said with a Tamil accent in Tamil letters ("ஸ்பீக் இங்கிலீஷ்",
 * the owner's call, 2026-12-28), with the vowels long or short. The Tamil words for it are here too.
 */
const TAMIL_LETTERS: readonly (readonly [RegExp, string])[] = [
  [/^(?:(?:இங்|இன்)(?:கி|க்|கு)?ல[ீி](?:ஷ்|ஸ்|ச்|ஷு|ஸு|சு)|ஆங்கிலம்)$/u, 'english'],
  [
    /^(?:(?:இங்|இன்)(?:கி|க்|கு)?ல[ீி](?:ஷ்|ஸ்|ச்)?(?:ல|லே|லில்|ஷில்|ஸில்)|ஆங்கிலத்(?:தில்|துல|தில))$/u,
    'in english',
  ],
  [/^(?:ஸ்ப[ீி]க்(?:கு)?|பேசு(?:ங்க|ங்கள்|ங்களேன்)?)$/u, 'speak'],
  [/^(?:(?:ஸ்|சு)வ[ிீ](?:ட்)?ச்|மா(?:த்து|ற்று)(?:ங்க|ங்கள்)?)$/u, 'switch'],
  [/^இன்$/u, 'in'],
  [/^(?:என்கிட்ட|என்னிடம்|என்னோட|என்னுடன்)$/u, 'to me'],
  [/^(?:நீ|நீங்க|நீங்கள்)$/u, 'you'],
  [/^(?:இனி|இனிமே|இப்போ|இப்ப|இப்போது)$/u, 'now'],
  [/^ட[ுூ]$/u, 'to'],
  [/^ப[்ி]ள[ீி]ஸ்$/u, 'please'],
];

function inLatinLetters(word: string): string {
  return TAMIL_LETTERS.find(([letters]) => letters.test(word))?.[1] ?? word;
}

/** A turn that asks for English: "speak English", "Okay, can we switch to English?". */
export function asksForEnglish(text: string): boolean {
  return clauses(text).some(
    (phrase) => ENGLISH_ASKED.test(phrase) || ENGLISH_ASKED_IN_TAMIL.test(phrase),
  );
}

/**
 * A turn that asks for Tamil and says nothing else, in the English model's words: "Okay. Can we switch
 * back to Tamil?". In a longer one the words may be about anything ("I can read, write, and speak Tamil").
 */
export function asksForTamil(text: string): boolean {
  const said = clauses(text).filter((phrase) => phrase !== '' && !ONLY_FILLER.test(phrase));
  return (
    said.length > 0 && said.every((phrase) => TAMIL_ASKED.test(phrase.replace(LEADING_FILLER, '')))
  );
}

function clauses(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/,(?= ?please)|(?<=please),/g, ' ')
    .split(/[.,!?;:]+/)
    .map((clause) => (clause.match(/[\p{L}\p{M}\p{N}']+/gu) ?? []).map(inLatinLetters).join(' '));
}

/** When a switch is undone by itself, and what shows that it was right (ADR-069). */
export const UNDO = {
  englishTurns: 2,
  confirmWords: 2,
  confirmConfidence: 0.8,
  /** A turn the English model heard as English counts from this many of its words. */
  heardWords: 4,
  /** One it did not, of this many words or more, starts that count again. */
  notHeardWords: 3,
  /** One turn heard as English is enough from this many of its words: a sentence of both is shorter. */
  longWords: 10,
} as const;

/** What the English session beside the many-language one made of a finished turn. */
export interface EnglishWitness {
  words: number;
  mean: number;
  min: number;
  /** The turn was English. */
  heard: boolean;
  /** It asked for English. */
  asked: boolean;
  /** It would have been one of these, but it was the agent's own voice. */
  ownVoice: boolean;
}

/**
 * The turns after a switch: two English sentences in a row undo it, and so does asking for English,
 * by the many-language model's tags or by what the English model heard, each with its own count. One
 * long sentence the English model heard is enough. The caller may have really changed to the new
 * language and back (the owner's call, 2026-12-28), so a clear turn in it (`confirmed`) is only for
 * the log.
 */
export class SwitchWatch {
  confirmed = false;
  turns = 0;
  englishTurns = 0;
  /** Which model's words undid it. */
  heardBy: 'english' | 'many' = 'many';
  private run = 0;
  private heardRun = 0;
  private last = -1;

  constructor(readonly language: SpeakerLanguage) {}

  /** A finished turn; `ownVoice` says whether it was the agent's own voice, which never counts. */
  turn(
    event: Extract<SttEvent, { type: 'turn_ended' }>,
    ownVoice: () => boolean,
    witness?: EnglishWitness,
  ): 'english' | 'asked' | 'long' | undefined {
    if (event.turnIndex <= this.last) return undefined; // the same end again
    this.last = event.turnIndex;
    if (witness?.ownVoice === true || ownVoice()) return undefined;
    this.turns += 1;
    const heard = witness?.heard === true;
    const { words = 0, byCode = {} } = event.languages ?? {};
    const own = byCode[this.language] ?? 0;
    const english = words >= DECIDER.minWords && (byCode.en ?? 0) / words >= DECIDER.englishShare;
    if (english || heard) this.englishTurns += 1;
    if (witness?.asked === true) {
      this.heardBy = 'english';
      return 'asked';
    }
    if (asksForEnglish(event.text)) return 'asked';
    if (heard) this.heardRun += witness.words >= UNDO.heardWords ? 1 : 0;
    else if (countWords(event.text) >= UNDO.notHeardWords) this.heardRun = 0;
    if (this.heardRun >= UNDO.englishTurns) {
      this.heardBy = 'english';
      return 'english';
    }
    if (heard && witness.words >= UNDO.longWords) {
      this.heardBy = 'english';
      return 'long';
    }
    if (
      !heard &&
      words >= UNDO.confirmWords &&
      own === words &&
      (event.confidence?.mean ?? 0) >= UNDO.confirmConfidence
    ) {
      this.confirmed = true;
      this.run = 0;
      return undefined;
    }
    // One word ("yes" in Tamil letters) or a short turn in no clear language leaves the run as it was.
    if (english) this.run += 1;
    else if (words >= DECIDER.minWords || (words > 1 && own * 2 > words)) this.run = 0;
    return this.run >= UNDO.englishTurns ? 'english' : undefined;
  }
}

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
  /** The turn in progress sounds like a live language so far. */
  private live = false;
  /** Short turns in a live language, one after another. */
  private short:
    | { language: LiveLanguage; since: number; endedAt: number; turns: number; words: number }
    | undefined;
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

  constructor(
    private readonly now: () => number,
    /** The many-language model heard an English sentence, or the call came back to English. */
    private englishSentence = false,
  ) {}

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
      this.live = false;
      return undefined;
    }
    const current = (this.current ??= { startedAt: this.began(), agentAudible: agentAudible() });
    this.live =
      event.type === 'partial' &&
      !current.agentAudible &&
      liveLanguage(
        event.text,
        event.languages,
        this.short === undefined ? ONE.holdWords : RUN.minWords,
        ONE.share,
      ) !== undefined;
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

  /** The many-language model is in the middle of a turn that sounds like a live language. */
  liveSoFar(): boolean {
    return this.live;
  }

  /**
   * The language a live call switches to on this finished turn, decided at once (ADR-069). `since` is
   * when the first of a run of short turns began, if it took more than one.
   */
  takeoverNow(
    turn: DetectorTurn,
    text: string,
  ): { language: LiveLanguage; since?: number } | undefined {
    const language = this.sentence(turn, text);
    return language === undefined ? this.shortTurns(turn, text) : { language };
  }

  private sentence(turn: DetectorTurn, text: string): LiveLanguage | undefined {
    const share = this.englishSentence ? ONE.shareAfterEnglish : ONE.share;
    // Over the agent it may be the agent's own English.
    if (!turn.agentAudible && englishSentence(turn)) this.englishSentence = true;
    if (turn.agentAudible || turn.confidence === undefined) return undefined;
    const clear =
      turn.confidence >= ONE.confidence ? liveLanguage(text, turn, ONE.minWords, share) : undefined;
    if (
      clear !== undefined ||
      turn.confidence < ONE_UNHEARD.confidence ||
      this.englishOver(turn).words > ONE_UNHEARD.englishWords * turn.words
    )
      return clear;
    return liveLanguage(text, turn, ONE.minWords, ONE_UNHEARD.share, ONE_UNHEARD.scriptShare);
  }

  private shortTurns(
    turn: DetectorTurn,
    text: string,
  ): { language: LiveLanguage; since: number } | undefined {
    // One word says nothing either way, nor does speech over the agent unless it is an English sentence.
    if (turn.words < RUN.minWords) return undefined;
    if (turn.agentAudible) {
      if (englishSentence(turn)) this.short = undefined;
      return undefined;
    }
    const language =
      (turn.confidence ?? 0) >= RUN.confidence
        ? liveLanguage(text, turn, RUN.minWords, 1)
        : undefined;
    if (language === undefined) {
      this.short = undefined;
      return undefined;
    }
    const { startedAt, endedAt } = turn;
    if (this.short?.language !== language || startedAt - this.short.endedAt > RUN.gapMs)
      this.short = { language, since: startedAt, endedAt, turns: 0, words: 0 };
    const { short } = this;
    short.endedAt = endedAt;
    short.turns += 1;
    short.words += turn.words;
    return short.turns >= RUN.turns && short.words >= RUN.words
      ? { language, since: short.since }
      : undefined;
  }

  /** Judges a finished turn, `spanMs` after it ended. */
  judge(turn: DetectorTurn): Judgement {
    const { words: n, byCode, confidence } = turn;
    const {
      words: englishWords,
      confidence: englishConfidence,
      pending: englishPending,
    } = this.englishOver(turn);
    this.judgedTo = turn.endedAt + DECIDER.spanMs;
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

  /** What the English model heard over the turn's time, as far as it is now; its confidence only once its turns ended. */
  private englishOver(turn: DetectorTurn): {
    words: number;
    confidence?: number;
    pending: boolean;
  } {
    const from = Math.max(turn.startedAt - DECIDER.spanMs, Math.min(this.judgedTo, turn.endedAt));
    const to = turn.endedAt + DECIDER.spanMs;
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

function englishSentence({ words, byCode }: Pick<DetectorTurn, 'words' | 'byCode'>): boolean {
  return words >= DECIDER.minWords && (byCode.en ?? 0) / words >= DECIDER.englishShare;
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
