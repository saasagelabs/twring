import type { Scheduler } from '../calls/scheduler';

import { Tail, splitWords } from './english-ear';
import { DECIDER, type DetectorTurn } from './language-decider';
import type { SttEvent } from './types';

/** Longest an English turn waits for a sentence that sounds like another language. */
export const HOLD_MS = 1_500;
/** How long after a switch asked for in English the second listener's words may still be the request. */
const LATE_MS = 1_500;

type TurnEvent = Exclude<SttEvent, { type: 'error' }>;
type EndedEvent = Extract<SttEvent, { type: 'turn_ended' | 'speech_discarded' }>;

/** What became of the English model's turn over the sentence that switched the call. */
export type FirstTurn = 'replaced' | 'held_replaced' | 'kept';

interface EnglishTurn {
  index: number;
  startedAt: number;
  /** When its words last changed; undefined while it has none. */
  wordsAt?: number;
}

interface SecondTurn {
  index: number;
  words: string[];
  endedAt?: number;
}

/** The index of the second listener's last turn that is over. */
function lastOver(turn: SecondTurn | undefined): number {
  if (turn === undefined) return -1;
  return turn.endedAt === undefined ? turn.index - 1 : turn.index;
}

/**
 * What the pipeline hears on a call that may switch language (ADR-069). Until the switch: the English
 * session's events, unchanged and in order, one turn's end held for a moment at most. After it: the
 * second listener's, numbered on from there, so turn indexes always rise and no turn ends twice.
 * Each English stretch of the call has its own.
 */
export class LiveRoute {
  private open: EnglishTurn | undefined;
  /** The last English turn that ended: a repeat of it opens nothing. */
  private ended = -1;
  /** The last English turn with words that reached the pipeline: the agent was asked. */
  private asked: EnglishTurn | undefined;
  private held: { event: EndedEvent; at: number; cancel: () => void } | undefined;
  /** The second listener's last turn before the switch, and what to add to its later indexes. */
  private from: { index: number; shift: number };
  /** The second listener's latest turn before the switch: its words so far, and when it ended. */
  private second: SecondTurn | undefined;
  /** After a switch the caller asked for in English: a turn over the same words, heard until `until`. */
  private late: { until: number; tail?: Tail } | undefined;

  constructor(
    private readonly emit: (event: SttEvent) => void,
    private readonly scheduler: Scheduler,
    private readonly log: (fields: { held_ms: number; ended: string }) => void,
    /** Gets each event of the second listener after the switch, numbered on. */
    private readonly onAdopted: (event: SttEvent) => void,
    /** Above every turn index sent so far. */
    public nextTurn = 0,
  ) {
    this.from = { index: -1, shift: nextTurn };
  }

  /** An event of the English session; the end of a turn waits when `hold`, asked once an older one is out. */
  english(event: SttEvent, hold: () => boolean): void {
    this.letGo(event.type === 'error' ? 'english_ended' : 'new_turn');
    if ((event.type === 'turn_ended' || event.type === 'speech_discarded') && hold()) {
      this.heard(event);
      this.held = {
        event,
        at: this.scheduler.now(),
        cancel: this.scheduler.setTimeout(() => this.letGo('timeout'), HOLD_MS),
      };
      return;
    }
    this.forward(event);
  }

  /** The held event goes out as it came, before anything newer. `ended` says why, for the log. */
  letGo(ended: string): void {
    const event = this.endHold(ended);
    if (event !== undefined) this.forward(event);
  }

  /** An event of the second listener before the switch. */
  beside(event: SttEvent): void {
    if (event.type === 'error') return;
    const { turnIndex: index } = event;
    const { second } = this;
    if (index <= lastOver(second)) return; // a repeat
    const words =
      'text' in event ? splitWords(event.text) : second?.index === index ? second.words : [];
    const over = event.type === 'turn_ended' || event.type === 'speech_discarded';
    this.second = { index, words, ...(over && { endedAt: this.scheduler.now() }) };
  }

  /**
   * The switch when the English turn that ends here asked for it: that turn goes out as it is, and
   * the second listener's turn over the same words does not, however it writes them. That one may
   * still go on, or not have begun (its first audio comes late): dropped whole when it ends within
   * `LATE_MS`, and else only its words after that are new.
   */
  takeAsked(event: Extract<SttEvent, { type: 'turn_ended' }>): void {
    const { second } = this;
    this.heard(event);
    const until = this.scheduler.now() + LATE_MS;
    this.from = { index: lastOver(second), shift: this.nextTurn - lastOver(second) - 1 };
    if (second === undefined || second.endedAt === undefined)
      this.late = { until, ...(second && { tail: new Tail(second.index, second.words, true) }) };
    else if (second.endedAt < (this.open?.startedAt ?? 0)) this.late = { until };
    this.forward(event);
  }

  /** What `take` will do with the English model's turn over these words. */
  fate(turn: DetectorTurn): FirstTurn {
    const { open, asked } = this;
    // A turn that began with the sentence, or was still finding words well into it, was about it.
    const askedAlready =
      asked !== undefined &&
      (asked.startedAt >= turn.startedAt - DECIDER.spanMs ||
        (asked.wordsAt ?? asked.startedAt) > turn.startedAt + DECIDER.spanMs);
    if (askedAlready && open?.wordsAt === undefined) return 'kept';
    return this.held === undefined ? 'replaced' : 'held_replaced';
  }

  /**
   * The switch: the sentence takes the place of the English model's unfinished (or held) turn. When
   * the agent was already asked with the English words, nothing is sent again. `earlier` are turns
   * the second listener ended before: any the English model had joined to this one go with it, and
   * any of a run of short turns, begun at `since`, that it never heard.
   */
  take(
    turn: DetectorTurn,
    event: Extract<SttEvent, { type: 'turn_ended' }>,
    earlier: readonly { startedAt: number; text: string }[],
    since?: number,
  ): void {
    const kept = this.fate(turn) === 'kept';
    this.endHold(kept ? 'kept' : 'replaced');
    const { open, asked } = this;
    this.open = undefined;
    const turnIndex = open?.index ?? this.nextTurn;
    if (kept) {
      this.from = { index: event.turnIndex, shift: this.nextTurn - event.turnIndex - 1 };
      if (open !== undefined) this.emit({ type: 'speech_discarded', turnIndex });
      return;
    }
    this.from = { index: event.turnIndex, shift: turnIndex - event.turnIndex };
    this.nextTurn = Math.max(this.nextTurn, turnIndex + 1);
    const lastAsked = asked?.wordsAt ?? asked?.startedAt ?? Number.NEGATIVE_INFINITY;
    const joined = earlier.filter(
      ({ startedAt }) =>
        (open !== undefined && startedAt >= open.startedAt - DECIDER.spanMs) ||
        (since !== undefined && startedAt >= since && startedAt > lastAsked),
    );
    if (open === undefined) this.emit({ type: 'speech_started', turnIndex });
    this.emit({
      ...event,
      turnIndex,
      text: [...joined.map((one) => one.text), event.text].join(' '),
    });
  }

  /** An event of the second listener after the switch. */
  adopted(event: SttEvent): void {
    if (event.type === 'error') {
      this.onAdopted(event);
      return;
    }
    if (event.turnIndex <= this.from.index) return; // a repeat of what was already sent
    const turnIndex = event.turnIndex + this.from.shift;
    this.nextTurn = Math.max(this.nextTurn, turnIndex + 1);
    for (const one of this.news(event)) this.onAdopted({ ...one, turnIndex });
  }

  /** The event without the words that switched the call. */
  private news(event: TurnEvent): TurnEvent[] {
    const { late } = this;
    if (late === undefined) return [event];
    const same = this.scheduler.now() <= late.until;
    if (late.tail === undefined && same) late.tail = new Tail(event.turnIndex, [], true);
    const { tail } = late;
    if (tail?.index !== event.turnIndex) {
      this.late = undefined;
      return [event];
    }
    if (event.type === 'turn_ended' || event.type === 'speech_discarded') this.late = undefined;
    if (!same) return tail.rest(event);
    if ('text' in event) tail.before = splitWords(event.text);
    return [];
  }

  private endHold(ended: string): EndedEvent | undefined {
    const { held } = this;
    if (held === undefined) return undefined;
    this.held = undefined;
    held.cancel();
    this.log({ held_ms: Math.round(this.scheduler.now() - held.at), ended });
    return held.event;
  }

  /** Sends an English event, and remembers what it means for a switch. */
  private forward(event: SttEvent): void {
    if (event.type !== 'error') {
      this.heard(event);
      if (event.type === 'turn_ended' || event.type === 'speech_discarded') {
        if (event.type === 'turn_ended' && this.open !== undefined) this.asked = this.open;
        this.open = undefined;
        this.ended = Math.max(this.ended, event.turnIndex);
      }
    }
    this.emit(event);
  }

  private heard(event: TurnEvent): void {
    if (event.turnIndex <= this.ended) return;
    const now = this.scheduler.now();
    this.nextTurn = Math.max(this.nextTurn, event.turnIndex + 1);
    if (this.open?.index !== event.turnIndex)
      this.open = { index: event.turnIndex, startedAt: now };
    if (
      event.type === 'partial' ||
      (event.type === 'turn_ended' && this.open.wordsAt === undefined)
    )
      this.open.wordsAt = now;
  }
}
