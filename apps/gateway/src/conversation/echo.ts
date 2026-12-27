/**
 * Residual-echo rejection (ADR-015). On a loud speakerphone the phone's hardware AEC leaves enough
 * of the agent's own voice in the caller's audio for STT to transcribe it. The gateway knows what
 * the agent said and how much of it has played, so a transcript made of the words audible right
 * now (a window around the playout position) is treated as echo. Words not yet played, or played
 * long ago, never are.
 */

/** Echo window reaches this far back from the playout position. */
export const ECHO_LOOKBACK_MS = 4000;
/** …and this far ahead of it (jitter buffers, the phone's own playout delay). */
export const ECHO_LOOKAHEAD_MS = 1000;
/** A cut generation stays audible (as echo) this long after the cut. */
export const ECHO_TAIL_MS = 1000;
/**
 * A generation that played out in full stays audible this long after its last frame: short, so a
 * prompt answer to its closing question is the caller's.
 */
export const ECHO_FINISHED_TAIL_MS = 500;
/** Speaking rate assumed until TTS reports a generation's total audio length. */
export const DEFAULT_SPEECH_CHARS_PER_S = 14;
/** The window widens by this share of the playout position to absorb speaking-rate error. */
export const ECHO_RATE_SLACK = 0.15;
/** …but by at most this much audio, so late in a long answer the window stays narrow. */
export const ECHO_MAX_SLACK_MS = 2000;
/** Tails this long or longer must also match the agent's word order (word pairs). */
export const ECHO_BIGRAM_MIN_WORDS = 3;
/** …with at least this share of their word pairs in the window. */
export const ECHO_BIGRAM_RATIO = 0.6;
/** Words of the window STT may drop between two matched words of an echo run. */
const ECHO_MAX_SKIP = 2;
/**
 * Partial tails this long or longer may carry one misheard word in every four (issue 80): a near-miss
 * of the agent's word at that place (nearMiss).
 */
export const ECHO_SUBSTITUTION_MIN_WORDS = 4;
/** A commit of at least this many words is echo when this share of it follows the agent's words. */
export const ECHO_COVERAGE_MIN_WORDS = 3;
export const ECHO_COVERAGE_RATIO = 0.8;
/**
 * Speech starting this soon after an answer played out in full is judged at commit against that
 * answer as a shadow check only (issue 80): logged as `would_drop`, never dropped.
 */
export const ECHO_AFTER_TAIL_SHADOW_MS = 1500;

const UNITS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven',
  'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
]; // prettier-ignore
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

const NUMBER_WORDS: ReadonlySet<string> = new Set([
  ...UNITS,
  ...TENS.filter((t) => t !== ''),
  'hundred',
  'thousand',
  'million',
  'billion',
]);

// Words where one changed letter changes the meaning (am/pm, weekdays, months): like numbers,
// never tolerated as a misheard agent word.
const CLOSED_WORDS: ReadonlySet<string> = new Set([
  'am', 'pm', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december',
]); // prettier-ignore

const CONTRACTIONS: Readonly<Record<string, string>> = {
  "it's": 'it is',
  "that's": 'that is',
  "don't": 'do not',
  "doesn't": 'does not',
  "isn't": 'is not',
  "i'm": 'i am',
  "you're": 'you are',
  "we're": 'we are',
  "can't": 'can not',
  cannot: 'can not',
  "won't": 'will not',
};

function numberWords(digits: string): string[] {
  const n = Number(digits);
  if (digits.length > 2) return [digits];
  if (n < 20) return [UNITS[n]!];
  const tens = TENS[Math.floor(n / 10)]!;
  return n % 10 === 0 ? [tens] : [tens, UNITS[n % 10]!];
}

function normalizeToken(token: string): string[] {
  if (token.includes('-')) {
    const parts = token.split('-');
    // "e-mail" is written "email" by STT; "follow-up" is "follow up".
    // "3-5" is spoken "three to five".
    if (parts.length === 2 && parts.every((p) => /^[0-9]+$/.test(p)))
      return [...normalizeToken(parts[0]!), 'to', ...normalizeToken(parts[1]!)];
    if (parts.some((p) => /^\p{L}$/u.test(p))) return normalizeToken(parts.join(''));
    return parts.flatMap(normalizeToken);
  }
  const expanded = CONTRACTIONS[token];
  if (expanded !== undefined) return expanded.split(' ');
  const word = token.replace(/'/g, '');
  if (word === 'ok') return ['okay'];
  const out: string[] = [];
  for (const run of word.matchAll(/\p{N}+|[\p{L}\p{M}]+/gu)) {
    out.push(...(/^[0-9]+$/.test(run[0]) ? numberWords(run[0]) : [run[0]]));
  }
  return out;
}

/**
 * Words of `text` in one canonical spoken form, so TTS input and STT output compare: lowercase,
 * apostrophes unified, 0–99 as words, ok/okay, a.m./p.m., % as "percent", hyphen variants, common
 * contractions expanded.
 */
export function echoWords(text: string): string[] {
  const s = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\b([ap])\.\s?m\b\.?/g, '$1m')
    .replace(/%/g, ' percent ')
    // Some Tamil vowel signs can be written as one character or two; both are the same word.
    .replace(/[\u0BC6\u0BC7][\u0BBE\u0BD7]/g, (sign) => sign.normalize('NFC'));
  const words: string[] = [];
  for (const match of s.matchAll(/[\p{L}\p{M}\p{N}]+(?:['-][\p{L}\p{M}\p{N}]+)*/gu)) {
    for (const part of splitUnspaced(match[0])) words.push(...normalizeToken(part));
  }
  return words;
}

/** Japanese and Chinese characters (with any marks on them), written without spaces. */
const UNSPACED_CHAR = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]\p{M}*/gu;

/**
 * Japanese has no spaces between words, so each of its characters is compared on its own (ADR-036):
 * a partial of Twring's own line then matches the line it echoes. Other text stays whole.
 */
function splitUnspaced(token: string): string[] {
  if (!/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(token)) return [token];
  const parts: string[] = [];
  let last = 0;
  for (const char of token.matchAll(UNSPACED_CHAR)) {
    if (char.index > last) parts.push(token.slice(last, char.index));
    parts.push(char[0]);
    last = char.index + char[0].length;
  }
  if (last < token.length) parts.push(token.slice(last));
  return parts;
}

/**
 * Speaking rate of a generation, in characters per ms of audio: exact once TTS has reported its
 * whole audio length, DEFAULT_SPEECH_CHARS_PER_S until then.
 */
export function speechCharsPerMs(textLength: number, totalAudioMs?: number): number {
  return totalAudioMs !== undefined && totalAudioMs > 0 && textLength > 0
    ? textLength / totalAudioMs
    : DEFAULT_SPEECH_CHARS_PER_S / 1000;
}

/**
 * How many characters of a generation's `textLength` have been spoken after `playedMs` of its
 * audio (Infinity once it played out in full).
 */
export function spokenChars(textLength: number, playedMs: number, totalAudioMs?: number): number {
  if (playedMs === Number.POSITIVE_INFINITY) return textLength;
  return Math.min(textLength, Math.max(0, playedMs) * speechCharsPerMs(textLength, totalAudioMs));
}

/** Character offsets [start, end) of a generation's text. */
export interface TextSpan {
  start: number;
  end: number;
}

/**
 * The span of a generation's text audible now: `playedMs` of its audio has played (Infinity once
 * it played out in full), the whole generation is `totalAudioMs` long once TTS has said so.
 * Expanded to whole words. A played-out generation is judged at its end, looking back only.
 */
export function audibleSpan(text: string, playedMs: number, totalAudioMs?: number): TextSpan {
  if (text === '') return { start: 0, end: 0 };
  const perMs = speechCharsPerMs(text.length, totalAudioMs);
  const finished = playedMs === Number.POSITIVE_INFINITY;
  const position = Math.min(text.length, playedMs * perMs);
  const slack = finished ? 0 : Math.min(position * ECHO_RATE_SLACK, ECHO_MAX_SLACK_MS * perMs);
  let start = Math.max(0, Math.floor(position - ECHO_LOOKBACK_MS * perMs - slack));
  let end = Math.min(text.length, Math.ceil(position + ECHO_LOOKAHEAD_MS * perMs + slack));
  const inWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{M}\p{N}'’-]/u.test(c);
  while (start > 0 && inWord(text[start - 1])) start -= 1;
  while (end < text.length && inWord(text[end])) end += 1;
  return { start, end };
}

/** The text of `audibleSpan`. */
export function audibleText(text: string, playedMs: number, totalAudioMs?: number): string {
  const { start, end } = audibleSpan(text, playedMs, totalAudioMs);
  return text.slice(start, end);
}

/** What the agent is audibly saying: word sets plus ordered runs (one per stretch of speech). */
export interface EchoWindow {
  words: Set<string>;
  bigrams: Set<string>;
  runs: string[][];
}

export function echoWindow(texts: readonly string[] = []): EchoWindow {
  const window: EchoWindow = { words: new Set(), bigrams: new Set(), runs: [] };
  for (const text of texts) addToWindow(window, echoWords(text));
  return window;
}

function addToWindow(window: EchoWindow, run: string[]): void {
  if (run.length === 0) return;
  window.runs.push(run);
  run.forEach((word, i) => {
    window.words.add(word);
    if (i > 0) window.bigrams.add(`${run[i - 1]} ${word}`);
  });
}

/**
 * Words of `next` that are new since `prev` (Flux partials are cumulative). A partial that is not
 * an extension of the previous one is new as a whole.
 */
export function newWords(prev: readonly string[] | undefined, next: readonly string[]): string[] {
  if (prev === undefined || prev.length > next.length) return [...next];
  for (let i = 0; i < prev.length; i += 1) if (prev[i] !== next[i]) return [...next];
  return next.slice(prev.length);
}

/** Japanese or Chinese: more than half the words are single unspaced characters (ADR-036). */
function mostlyUnspaced(words: readonly string[]): boolean {
  const unspaced = words.filter((w) => /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]/u.test(w));
  return unspaced.length * 2 > words.length;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row.push(
        Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    }
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * STT mishearing the agent's `said` as `heard` ("parish" for "paris", issue 80): a small edit
 * distance, and never a number (a caller changing "three" to "four" means it).
 */
export function nearMiss(said: string, heard: string): boolean {
  const isNumber = (w: string) => NUMBER_WORDS.has(w) || CLOSED_WORDS.has(w) || /\p{N}/u.test(w);
  if (said === heard || isNumber(said) || isNumber(heard)) return false;
  const maxLen = Math.max(said.length, heard.length);
  return editDistance(said, heard) <= Math.max(1, Math.floor(maxLen / 3));
}

/** `words[i]` is a near-miss of a window word that sits next to `words[i]`'s neighbour in a run. */
function nearMissAt(words: readonly string[], i: number, window: EchoWindow): boolean {
  return window.runs.some((run) =>
    run.some(
      (said, p) =>
        nearMiss(said, words[i]!) &&
        ((p > 0 && run[p - 1] === words[i - 1]) ||
          (p + 1 < run.length && run[p + 1] === words[i + 1])),
    ),
  );
}

export interface EchoVerdict {
  echo: boolean;
  /** Words judged. */
  words: number;
  /** Share of those words (short) or word pairs (longer) in the window, 0–1. */
  overlap: number;
}

/**
 * A partial's new words are echo iff all are in the window and, 3+ words, 60% of their pairs. A tail
 * of 4+ words may also carry one word in every four that is not, if each is a near-miss of the
 * agent's word at that place (STT mishearing it), its first and last words are the agent's, and 60%
 * of the pairs between the agent's words are in the window. Japanese and Chinese stay exact.
 */
export function judgeTail(words: readonly string[], window: EchoWindow): EchoVerdict {
  const n = words.length;
  if (n === 0) return { echo: true, words: 0, overlap: 1 };
  const known = words.filter((w) => window.words.has(w)).length;
  if (
    known < n &&
    n >= ECHO_SUBSTITUTION_MIN_WORDS &&
    n - known <= Math.floor(n / 4) &&
    !mostlyUnspaced(words)
  ) {
    const misheard = words.every((w, i) => window.words.has(w) || nearMissAt(words, i, window));
    if (!window.words.has(words[0]!) || !window.words.has(words[n - 1]!) || !misheard)
      return { echo: false, words: n, overlap: known / n };
    let pairs = 0;
    let judged = 0;
    for (let i = 1; i < n; i += 1) {
      if (!window.words.has(words[i - 1]!) || !window.words.has(words[i]!)) continue;
      judged += 1;
      if (window.bigrams.has(`${words[i - 1]} ${words[i]}`)) pairs += 1;
    }
    const overlap = judged === 0 ? 0 : pairs / judged;
    return { echo: overlap >= ECHO_BIGRAM_RATIO, words: n, overlap };
  }
  if (known < n || n < ECHO_BIGRAM_MIN_WORDS)
    return { echo: known === n, words: n, overlap: known / n };
  let pairs = 0;
  for (let i = 1; i < n; i += 1) if (window.bigrams.has(`${words[i - 1]} ${words[i]}`)) pairs += 1;
  const overlap = pairs / (n - 1);
  return { echo: overlap >= ECHO_BIGRAM_RATIO, words: n, overlap };
}

/**
 * A whole commit judged against the window (issue 80): the share of its words that follow one of
 * the window's runs in order, starting on its first word, where STT may drop agent words and also
 * mishear one: a caller word that is a near-miss of the agent's next word takes its place (not
 * counted as matched). Any other word ends the match, and so do two unmatched words in a row, so at
 * most one stands between matched words. Japanese and Chinese allow no unmatched word. Echo when it has
 * ECHO_COVERAGE_MIN_WORDS+ words, ECHO_COVERAGE_RATIO of them match, and it ends on a matched word
 * (a caller's "stop" after echo is theirs).
 */
export function judgeCommit(words: readonly string[], window: EchoWindow): EchoVerdict {
  const n = words.length;
  let best = 0;
  let endsMatched = false;
  const tolerant = !mostlyUnspaced(words);
  for (const run of window.runs) {
    for (let s = 0; s < run.length && n > 0; s += 1) {
      if (run[s] !== words[0]) continue;
      let matched = 1;
      let last = 0;
      let j = s + 1;
      for (let i = 1; i < n && i - last <= 2; i += 1) {
        let found = -1;
        for (let k = j; k < run.length && k <= j + ECHO_MAX_SKIP; k += 1) {
          if (run[k] === words[i]) {
            found = k;
            break;
          }
        }
        if (found >= 0) {
          matched += 1;
          last = i;
          j = found + 1;
        } else if (tolerant && j < run.length && nearMiss(run[j]!, words[i]!)) {
          j += 1;
        } else {
          break;
        }
      }
      const ends = last === n - 1;
      if ((ends && !endsMatched) || (ends === endsMatched && matched > best)) {
        best = matched;
        endsMatched = ends;
      }
    }
  }
  const overlap = n === 0 ? 0 : best / n;
  return {
    echo: n >= ECHO_COVERAGE_MIN_WORDS && endsMatched && overlap >= ECHO_COVERAGE_RATIO,
    words: n,
    overlap,
  };
}

/**
 * How many leading words of `words` follow one of the window's runs in order (STT may drop up to
 * two of the agent's words between them). A commit is echo when this is all of it.
 */
export function echoPrefixLength(words: readonly string[], window: EchoWindow): number {
  let best = 0;
  for (const run of window.runs) {
    for (let s = 0; s < run.length && best < words.length; s += 1) {
      if (run[s] !== words[0]) continue;
      let i = 1;
      let j = s + 1;
      while (i < words.length) {
        let found = -1;
        for (let k = j; k < run.length && k <= j + ECHO_MAX_SKIP; k += 1) {
          if (run[k] === words[i]) {
            found = k;
            break;
          }
        }
        if (found < 0) break;
        i += 1;
        j = found + 1;
      }
      best = Math.max(best, i);
    }
  }
  return best;
}

/** Whole-transcript convenience: judged as one tail. */
export function isEcho(text: string, window: EchoWindow): boolean {
  return judgeTail(echoWords(text), window).echo;
}
