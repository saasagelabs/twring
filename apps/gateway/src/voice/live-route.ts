import type { Scheduler } from '../calls/scheduler';

import { DECIDER, type DetectorTurn } from './language-decider';
import type { SttEvent } from './types';

/** Longest an English turn waits for a sentence that sounds like another language. */
export const HOLD_MS = 1_500;

type EndedEvent = Extract<SttEvent, { type: 'turn_ended' | 'speech_discarded' }>;

/** What became of the English model's turn over the sentence that switched the call. */
export type FirstTurn = 'replaced' | 'held_replaced' | 'kept';

interface EnglishTurn {
  index: number;
  startedAt: number;
  /** When its words last changed; undefined while it has none. */
  wordsAt?: number;
}

/**
 * What the pipeline hears on a call that may switch language (ADR-069). Until the switch: the English
 * session's events, unchanged and in order, one turn's end held for a moment at most. After it: the
 * second listener's, numbered on from there, so turn indexes always rise and no turn ends twice.
 */
export class LiveRoute {
  /** The second listener has taken over. */
  taken = false;
  /** English hears the call again: nothing of the second listener counts any more. */
  left = false;
  /** Above every turn index sent so far. */
  nextTurn = 0;
  private open: EnglishTurn | undefined;
  /** The last English turn that ended: a repeat of it opens nothing. */
  private ended = -1;
  /** The last English turn with words that reached the pipeline: the agent was asked. */
  private asked: EnglishTurn | undefined;
  private held: { event: EndedEvent; at: number; cancel: () => void } | undefined;
  /** The second listener's last turn before the switch, and what to add to its later indexes. */
  private from = { index: 0, shift: 0 };

  constructor(
    private readonly emit: (event: SttEvent) => void,
    private readonly scheduler: Scheduler,
    private readonly log: (fields: { held_ms: number; ended: string }) => void,
    /** Sees each event after the switch, numbered on, just before it goes out. */
    private readonly beforeAdopted: (event: SttEvent) => void = () => undefined,
  ) {}

  /** An event of the English session; the end of a turn waits when `hold`. */
  english(event: SttEvent, hold: boolean): void {
    this.letGo(event.type === 'error' ? 'english_ended' : 'new_turn');
    if (hold && (event.type === 'turn_ended' || event.type === 'speech_discarded')) {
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
    this.taken = true;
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
    if (this.left) return;
    if (event.type === 'error') {
      this.emit(event);
      return;
    }
    if (event.turnIndex <= this.from.index) return; // a repeat of what was already sent
    const turnIndex = event.turnIndex + this.from.shift;
    this.nextTurn = Math.max(this.nextTurn, turnIndex + 1);
    const numbered = { ...event, turnIndex };
    this.beforeAdopted(numbered);
    this.emit(numbered);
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

  private heard(event: Exclude<SttEvent, { type: 'error' }>): void {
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
