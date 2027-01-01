import type { Scheduler } from '../calls/scheduler';

import { STT_SAMPLE_RATE } from './deepgram-stt';
import { EnglishEar, Tail } from './english-ear';
import { sttReasonCode } from './failover-stt';
import {
  HEARD,
  asksForEnglish,
  countWords,
  heardAsEnglish,
  type EnglishWitness,
} from './language-decider';
import { SttBacklog } from './stt-backlog';
import {
  VoiceProviderError,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type VoiceError,
} from './types';

type EndedTurn = Extract<SttEvent, { type: 'turn_ended' }>;

/** Audio since the last turn ended, for a word begun while the English session opens. */
const RECENT_SAMPLES = STT_SAMPLE_RATE;
/** Longest the way back waits for the English session to end the sentence that was already sent. */
export const BACK_WAIT_MS = 1_500;
/**
 * Longest a finished turn waits for the English session's last words, which come up to one update
 * (240 ms) later. Only a turn that is about to go out in its words waits.
 */
const LAST_WORDS_MS = 300;
/** Letters no English text has. */
const OTHER_LETTERS = /(?!\p{Script=Latin})\p{L}/u;
/** An English session that lasted this long earns another try when it fails. */
const STEADY_MS = 60_000;

/** What the hearing needs from its call. */
export interface SwitchedCall {
  emit(event: SttEvent): void;
  /** Above every turn index sent so far. */
  nextTurn(): number;
  /** A finished turn, just before it goes out: it may undo the switch (`goBack`). Never throws. */
  check(event: EndedTurn, english: EnglishWitness | undefined): void;
  ownVoice(text: string): boolean;
  /** A place for a second session. */
  enter(): { leave: () => void } | { refused: string };
  /** Audio the English session got while it only listens beside. */
  besideAudio(samples: number): void;
  /** Nothing listens beside, for now or for good. */
  besideLost(reason: string): void;
  /** English hears the call again, or `error` says why not. Something may listen along from then on. */
  back(error?: VoiceError): ListensAlong | undefined;
  /** An event of the English session, numbered on, while it hears the call again. */
  english(event: SttEvent): void;
}

/** A second listener while English hears the call. */
export interface ListensAlong {
  audio(samples: Int16Array): void;
  keyterms(keyterms: readonly string[]): void;
  stop(reason: 'call_ended'): void;
}

/**
 * The call's hearing after a switch (ADR-069): the many-language session, with the English one beside
 * it. That model writes accented English in Tamil letters, so a turn the English one heard clearly
 * goes out in its words. After an undo the English session takes over between two turns, so no turn is
 * cut or heard twice. Without an English session everything goes out as the many-language one has it.
 * The next switch begins it all again (`again`), with the same English session.
 */
export class SwitchedHearing implements SttSession {
  private way: 'none' | 'going' | 'failed' | 'back' = 'none';
  /** The English session until it takes over, and what it hears. */
  private beside: SttSession | undefined;
  private ear: EnglishEar | undefined;
  private opening = false;
  private retried = false;
  private besideSince = 0;
  private reported = false;
  private leave: (() => void) | undefined;
  private readonly controller = new AbortController();
  private readonly recent = new SttBacklog(RECENT_SAMPLES);
  /** What listens for the next switch, after the way back. */
  private along: ListensAlong | undefined;
  closed = false;
  /** The many-language session is in a turn. */
  private speaking = false;
  private ended = -1;
  private cancelWait: (() => void) | undefined;
  /** A finished turn that waits for the English session's last words. */
  private held: { event: EndedTurn; cancel: () => void } | undefined;
  /** After the way back: English turns from `floor` on go out, `base` added to their index. */
  private floor = 0;
  private base = 0;
  /** The English turn open at the takeover. */
  private tail: Tail | undefined;
  private readonly onAbort = () => closeQuietly(this);

  constructor(
    private current: SttSession,
    private readonly english: SttProvider,
    private readonly signal: AbortSignal,
    private readonly scheduler: Scheduler,
    private readonly call: SwitchedCall,
    /** The English session that heard the call so far; without one it opens in the background. */
    first?: { session: SttSession; ear: EnglishEar; leave: () => void },
    private keyterms?: readonly string[],
  ) {
    signal.addEventListener('abort', this.onAbort, { once: true });
    if (first === undefined) {
      this.openEnglish();
      return;
    }
    this.beside = first.session;
    this.ear = first.ear;
    this.leave = first.leave;
    this.besideSince = this.scheduler.now();
    first.ear.end();
  }

  sendAudio(samples: Int16Array): void {
    if (this.opening) this.recent.push(samples);
    this.current.sendAudio(samples);
    this.sendBeside(samples);
    this.along?.audio(samples);
  }

  updateKeyterms(keyterms: readonly string[]): void {
    this.keyterms = keyterms;
    this.current.updateKeyterms?.(keyterms);
    this.beside?.updateKeyterms?.(keyterms);
    this.along?.keyterms(keyterms);
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.signal.removeEventListener('abort', this.onAbort);
      this.controller.abort();
      this.along?.stop('call_ended');
      this.held?.cancel();
      this.held = undefined;
      this.dropBeside();
      this.leavePlace();
    }
    return this.current.close();
  }

  /** An event of the many-language session, numbered on. */
  many(event: SttEvent): void {
    if (this.closed || this.way === 'back') return;
    if (event.type !== 'error' && event.turnIndex <= this.ended) return; // a repeat
    this.release();
    if (this.closed) return; // that turn ended the call
    if (event.type === 'error') {
      this.call.emit(event);
      return;
    }
    if (!this.speaking) {
      this.speaking = true;
      this.endWait();
      this.ear?.begin();
    }
    if (event.type === 'turn_ended') {
      this.ended = event.turnIndex;
      const cancel = this.scheduler.setTimeout(() => this.release(), LAST_WORDS_MS);
      this.held = { event, cancel };
      if (!this.behind(event)) this.release();
      return;
    }
    this.pass(event);
  }

  /** The held turn goes out. */
  private release(): void {
    const { held } = this;
    if (held === undefined) return;
    this.held = undefined;
    held.cancel();
    this.pass(held.event);
  }

  /** The English session heard this turn clearly but may not have all of it yet. */
  private behind(event: EndedTurn): boolean {
    const english = this.ear?.open && this.ear.heard();
    return (
      english !== undefined &&
      OTHER_LETTERS.test(event.text) &&
      english.words >= HEARD.minWords &&
      english.mean >= HEARD.mean &&
      english.words < countWords(event.text)
    );
  }

  private pass(event: Exclude<SttEvent, { type: 'error' }>): void {
    const out =
      event.type === 'partial' || event.type === 'turn_ended' ? this.inItsLetters(event) : event;
    if (event.type === 'turn_ended' || event.type === 'speech_discarded') {
      this.speaking = false;
      this.ended = event.turnIndex;
      this.ear?.end();
      this.recent.clear();
    }
    this.call.emit(out);
    this.takeOver();
  }

  /** An event of the English session that `ear` belongs to. */
  fromEnglish(event: SttEvent, ear: EnglishEar): void {
    if (this.closed || ear !== this.ear) return;
    if (this.way === 'back') {
      ear.hears(event);
      this.emitEnglish(event);
    } else if (event.type === 'error') this.lost(event.error, 'session');
    else {
      ear.hears(event);
      if (this.held !== undefined && !this.behind(this.held.event)) this.release();
      this.takeOver();
    }
  }

  /** The switch was undone: in the middle of an event, which goes out first, unless `atOnce`. */
  goBack(atOnce = false): void {
    if (this.way !== 'none' || this.closed) return;
    this.way = 'going';
    this.retried = false;
    if (this.beside === undefined && !this.opening) this.openEnglish();
    this.current.updateLanguageHints?.(['en']);
    if (atOnce) this.takeOver();
  }

  /** The call switched again, while English heard it: `many` hears it, and English listens beside. */
  again(many: SttSession, leave: () => void): void {
    this.beside = this.current;
    this.besideSince = this.scheduler.now();
    this.current = many;
    this.leave = leave;
    this.along = undefined;
    this.tail = undefined;
    this.way = 'none';
    this.retried = this.reported = false;
    this.ear?.end();
  }

  /** The event in the English session's words when it was English; a finished turn is checked. */
  private inItsLetters(event: Extract<SttEvent, { type: 'partial' | 'turn_ended' }>): SttEvent {
    try {
      const english = this.ear?.heard();
      let heard = english !== undefined && heardAsEnglish(countWords(event.text), english);
      let asked =
        event.type === 'turn_ended' &&
        english !== undefined &&
        english.mean >= HEARD.askedMean &&
        asksForEnglish(english.text);
      const ownVoice = (heard || asked) && this.call.ownVoice(english!.text);
      if (ownVoice) heard = asked = false;
      if (event.type === 'turn_ended')
        this.call.check(
          event,
          english && {
            words: english.words,
            mean: english.mean,
            min: english.min,
            heard,
            asked,
            ownVoice,
          },
        );
      // Its own English text is the better one: it is whole.
      if ((!heard && !asked) || !OTHER_LETTERS.test(event.text)) return event;
      const { text, mean, min, lowWords } = english!;
      const { type, turnIndex } = event;
      return type === 'partial'
        ? { type, turnIndex, text }
        : { type, turnIndex, text, confidence: { mean, min, lowWords } };
    } catch {
      return event;
    }
  }

  private openEnglish(): void {
    if (this.leave === undefined) {
      const place = this.call.enter();
      if ('leave' in place) this.leave = place.leave;
      else if (this.way === 'none') {
        this.call.besideLost(place.refused);
        return;
      }
    }
    this.opening = true;
    const ear = new EnglishEar(() => this.scheduler.now());
    let broken: VoiceError | undefined;
    const signal = AbortSignal.any([this.signal, this.controller.signal]);
    // The promise also turns a provider that throws at once into a plain failure.
    void new Promise<SttSession>((resolve) =>
      resolve(
        this.english.open((event) => {
          if (event.type === 'error' && ear !== this.ear) broken = event.error;
          else this.fromEnglish(event, ear);
        }, signal),
      ),
    ).then(
      (session) => {
        if (this.closed || broken !== undefined) {
          closeQuietly(session);
          if (broken !== undefined) this.lost(broken, 'session');
          return;
        }
        this.opening = false;
        this.beside = session;
        this.besideSince = this.scheduler.now();
        this.ear = ear;
        if (this.keyterms !== undefined) session.updateKeyterms?.(this.keyterms);
        this.recent.drain((samples) => this.sendBeside(samples));
        this.takeOver();
      },
      (error: unknown) => this.lost(errorOf(error), 'open'),
    );
  }

  /** One hiccup is worth a second try: without the English session English is in Tamil letters. */
  private lost(error: VoiceError, phase: 'open' | 'session'): void {
    if (this.closed) return;
    if (this.beside !== undefined && this.scheduler.now() - this.besideSince >= STEADY_MS)
      this.retried = false;
    this.ear = undefined;
    this.release();
    if (this.closed) return; // that turn ended the call
    this.dropBeside();
    if (this.way === 'none' && !this.reported) {
      this.reported = true;
      this.call.besideLost(sttReasonCode(error, phase));
    }
    if (error.recoverable && !this.retried) {
      this.retried = true;
      this.openEnglish();
      return;
    }
    this.recent.clear();
    this.leavePlace();
    if (this.way !== 'going') return;
    this.way = 'failed';
    this.call.back(error);
  }

  private dropBeside(): void {
    this.endWait();
    this.opening = false;
    this.ear = undefined;
    const { beside } = this;
    this.beside = undefined;
    if (beside !== undefined) closeQuietly(beside);
  }

  private leavePlace(): void {
    this.leave?.();
    this.leave = undefined;
  }

  private sendBeside(samples: Int16Array): void {
    if (this.beside === undefined) return;
    this.beside.sendAudio(samples);
    this.call.besideAudio(samples.length);
  }

  private endWait(): void {
    this.cancelWait?.();
    this.cancelWait = undefined;
  }

  /**
   * On the way back, between two turns of both sessions: the English one's late end of a sentence
   * already sent must not be a second turn. After `BACK_WAIT_MS` it takes over anyway.
   */
  private takeOver(overdue = false): void {
    const { beside, ear, current } = this;
    if (this.way !== 'going' || beside === undefined || ear === undefined || this.speaking) return;
    const { open } = ear;
    if (open !== undefined && !overdue) {
      this.cancelWait ??= this.scheduler.setTimeout(() => {
        this.cancelWait = undefined;
        this.takeOver(true);
      }, BACK_WAIT_MS);
      return;
    }
    this.endWait();
    this.way = 'back';
    this.beside = undefined;
    this.current = beside;
    this.tail = open && new Tail(open.index, open.before);
    this.floor = open?.index ?? ear.nextIndex;
    this.base = this.call.nextTurn() - this.floor;
    closeQuietly(current);
    this.leavePlace();
    this.along = this.call.back();
    if (this.keyterms !== undefined) this.along?.keyterms(this.keyterms);
  }

  /** An event of the English session once it is the call's hearing. */
  private emitEnglish(event: SttEvent): void {
    if (event.type === 'error') {
      this.call.english(event);
      return;
    }
    if (event.turnIndex < this.floor) return; // over already, or a repeat
    const turnIndex = this.base + event.turnIndex;
    if (event.type === 'turn_ended' || event.type === 'speech_discarded')
      this.floor = event.turnIndex + 1;
    const events = this.tail?.index === event.turnIndex ? this.tail.rest(event) : [event];
    for (const one of events) this.call.english({ ...one, turnIndex });
  }
}

export function closeQuietly(session: SttSession): void {
  try {
    session.close().catch(() => undefined);
  } catch {
    // It is gone either way.
  }
}

export function errorOf(error: unknown): VoiceError {
  return error instanceof VoiceProviderError
    ? error.error
    : { code: 'connection_lost', recoverable: true };
}
