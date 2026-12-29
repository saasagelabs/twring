import type { TwringAgentAdapter } from '@twring/agent-adapter';
import {
  choiceTakes,
  DEFAULT_CHOICE_EXPIRES_IN_S,
  MIN_CHOICE_EXPIRES_IN_S,
  sanitizeRingText,
  truncateRingText,
  type AgentEvent,
  type ChoiceAnswer,
  type ThreadMessage,
} from '@twring/contracts';

import { approvalRingDelay } from './approval-rings';
import { FollowUpRings, type FollowUpRingOptions } from './follow-up-rings';
import type { SqliteThreadStore } from './store';

export type ChoiceCard = Extract<ThreadMessage, { kind: 'choice' }>;
type Asked = Extract<AgentEvent, { type: 'choice.required' }>;

/** Left of a turn after its question ends, so the agent can still finish without an answer. */
export const CHOICE_TURN_ROOM_MS = 60_000;
/** More questions than this in one turn are refused: each one notifies the person. */
export const MAX_CHOICES_PER_TURN = 50;

/** What a notification and a ring say about a question: its first line. */
export const choiceLine = (question: string): string =>
  truncateRingText(sanitizeRingText(question.trim().split('\n')[0] ?? ''), 120);

/** What the cards need of the turn that asks. */
export interface ChoiceTurn {
  readonly userId: string;
  readonly turnId: string;
  readonly controller: AbortController;
  adapter?: TwringAgentAdapter;
  stopped: boolean;
  discarded: boolean;
}

interface Outcome {
  status: 'answered' | 'expired' | 'cancelled';
  answer?: ChoiceAnswer;
}

interface Waiting {
  card: ChoiceCard;
  agentId: string;
  timer: ReturnType<typeof setTimeout>;
  /**
   * Set, before anything else happens, by whatever ends the question. Whoever sets it is the only
   * one who may tell the agent anything about this question.
   */
  over?: Promise<{ card?: ChoiceCard; reached: boolean }>;
  /** Resolves when `over` is set. */
  ended: Promise<void>;
  tellEnded: () => void;
  /** How it ended, until the store has it. */
  unsaved?: Outcome;
}

interface TurnChoices {
  waiting?: Waiting;
  asked: Set<string>;
  /** Answers sent in this turn, choice id to message id: the agent may still say it was too late. */
  answered: Map<string, string>;
}

export interface ChoiceCardOptions extends FollowUpRingOptions {
  store: Pick<
    SqliteThreadStore,
    'appendMessage' | 'settleChoice' | 'findMessageById' | 'isPrivate'
  >;
  upsert: (userId: string, message: ThreadMessage) => void;
  /** The message notification for a new question. */
  announce: (userId: string, agentId: string, agentName: string, card: ChoiceCard) => void;
  /** Bounds a call to the adapter. */
  bounded: <T>(call: Promise<T> | undefined) => Promise<T | undefined>;
  log?: { info(obj: Record<string, unknown>, msg: string): void };
}

/**
 * Questions with fixed answers in typed turns (ADR-074), one at a time per turn. A question ends
 * exactly once, by an answer, its time, a new question, the turn's end or the person writing about
 * something else, and only the first of these is told to the agent. The words of a question or an
 * answer are never logged.
 */
export class ChoiceCards {
  private readonly turns = new WeakMap<ChoiceTurn, TurnChoices>();
  private readonly live = new Set<Waiting>();
  private readonly rings: FollowUpRings;

  constructor(private readonly options: ChoiceCardOptions) {
    this.rings = new FollowUpRings(options);
  }

  /** The agent asks. `allowed`: this turn told the agent that the app shows questions. */
  async ask(
    turn: ChoiceTurn,
    agentId: string,
    agentName: string,
    event: Asked,
    allowed: boolean,
    /** When the turn itself ends (epoch ms). */
    turnEndsAt: number,
  ): Promise<void> {
    const state = this.stateOf(turn);
    // The same question again: its card is there, or was answered.
    if (state.asked.has(event.choice_id)) return;
    // A new question means the agent stopped waiting for the one before.
    const before = state.waiting;
    if (before) {
      await this.settle(turn, before, { status: 'expired' }, 'cancel').catch(() => undefined);
      await this.save(turn, before);
    }
    const holdMs = Math.min(
      (event.expires_in_s ?? DEFAULT_CHOICE_EXPIRES_IN_S) * 1000,
      turnEndsAt - CHOICE_TURN_ROOM_MS - Date.now(),
    );
    if (
      !allowed ||
      state.asked.size >= MAX_CHOICES_PER_TURN ||
      holdMs < MIN_CHOICE_EXPIRES_IN_S * 1000 ||
      (await this.options.store.isPrivate(turn.userId, agentId))
    ) {
      await this.tellCancel(turn, event.choice_id);
      return;
    }
    state.asked.add(event.choice_id);
    const card = (await this.options.store.appendMessage(turn.userId, agentId, {
      kind: 'choice',
      choice_id: event.choice_id,
      question: event.question,
      options: event.options,
      ...(event.multiple === true && { multiple: true }),
      ...(event.other === true && { other: true }),
      status: 'pending',
      expires_at: new Date(Date.now() + holdMs).toISOString(),
    })) as ChoiceCard;
    let tellEnded = () => {};
    const ended = new Promise<void>((resolve) => (tellEnded = resolve));
    const waiting: Waiting = {
      card,
      agentId,
      ended,
      tellEnded,
      timer: setTimeout(
        () =>
          void this.settle(turn, waiting, { status: 'expired' }, 'cancel').catch(() => undefined),
        holdMs,
      ),
    };
    waiting.timer.unref();
    state.waiting = waiting;
    this.live.add(waiting);
    if (turn.stopped || turn.discarded || turn.controller.signal.aborted) {
      // The card was stored while the turn was ending: never leave it waiting.
      await this.end(turn);
      return;
    }
    this.options.upsert(turn.userId, card);
    this.options.log?.info(
      {
        event: 'choice_asked',
        agent_id: agentId,
        message_id: card.id,
        options: card.options.length,
      },
      'choice_asked',
    );
    this.options.announce(turn.userId, agentId, agentName, card);
    this.rings.start({
      id: card.id,
      userId: turn.userId,
      agentId,
      agentName,
      line: choiceLine(card.question),
      delayMs: approvalRingDelay(holdMs),
      deadline: Date.parse(card.expires_at),
      pending: () => Promise.resolve(waiting.over === undefined),
    });
  }

  /** The question this turn waits for, if any. */
  waiting(turn: ChoiceTurn | undefined): ChoiceCard | undefined {
    const waiting = turn && this.turns.get(turn)?.waiting;
    return waiting && waiting.over === undefined ? waiting.card : undefined;
  }

  /** Resolves when the question this turn waits for is over; undefined when none waits. */
  whenOver(turn: ChoiceTurn): Promise<void> | undefined {
    return this.waiting(turn) && this.turns.get(turn)?.waiting?.ended;
  }

  /**
   * An answer to the question `messageId`, from a tap or the person's own words. `reached` is true
   * only for the one that was sent to the agent; the card is the question as it is now.
   */
  async answer(
    turn: ChoiceTurn | undefined,
    messageId: string,
    answer: ChoiceAnswer,
  ): Promise<{ card?: ChoiceCard; reached: boolean }> {
    const waiting = turn && this.turns.get(turn)?.waiting;
    if (!turn || waiting?.card.id !== messageId) return { reached: false };
    if (waiting.over !== undefined) {
      await waiting.over.catch(() => undefined);
      return { card: await this.save(turn, waiting), reached: false };
    }
    if (turn.stopped || turn.discarded || turn.controller.signal.aborted) {
      return { ...(await this.end(turn)), reached: false };
    }
    if (Date.parse(waiting.card.expires_at) <= Date.now()) {
      const ended = await this.settle(turn, waiting, { status: 'expired' }, 'cancel');
      return { ...ended, reached: false };
    }
    if (!choiceTakes(waiting.card, answer)) return { card: waiting.card, reached: false };
    return this.settle(turn, waiting, { status: 'answered', answer }, 'answer');
  }

  /** The person went on to something else, or removed the card: the agent goes on without. */
  async withdraw(turn: ChoiceTurn | undefined, messageId: string): Promise<void> {
    const waiting = turn && this.turns.get(turn)?.waiting;
    if (turn && waiting?.card.id === messageId && waiting.over === undefined)
      await this.settle(turn, waiting, { status: 'cancelled' }, 'cancel');
  }

  /** The agent stopped waiting by itself. Nothing is sent back. */
  async resolved(
    turn: ChoiceTurn,
    agentId: string,
    event: Extract<AgentEvent, { type: 'choice.resolved' }>,
  ): Promise<void> {
    const state = this.stateOf(turn);
    const waiting = state.waiting;
    if (waiting?.card.choice_id === event.choice_id) {
      if (waiting.over === undefined) {
        await this.settle(turn, waiting, { status: event.outcome }, 'nothing');
        return;
      }
      await waiting.over.catch(() => undefined);
    }
    const messageId = state.answered.get(event.choice_id);
    // The agent's first word on it is final.
    state.answered.delete(event.choice_id);
    if (messageId === undefined || event.outcome === 'answered') return;
    // It had given up before the answer came: the card must not say it was answered.
    const corrected = await this.options.store.settleChoice(
      turn.userId,
      agentId,
      messageId,
      'answered',
      { status: 'expired' },
    );
    if (corrected && !turn.discarded) this.options.upsert(turn.userId, corrected);
  }

  /** The turn is over: whatever still waits ends here. */
  async end(turn: ChoiceTurn): Promise<{ card?: ChoiceCard }> {
    const waiting = this.turns.get(turn)?.waiting;
    if (!waiting) return {};
    if (waiting.over === undefined) {
      const status = turn.stopped ? 'cancelled' : 'expired';
      const { card } = await this.settle(turn, waiting, { status }, 'nothing');
      return { ...(card && { card }) };
    }
    await waiting.over.catch(() => undefined);
    const card = await this.save(turn, waiting);
    return { ...(card && { card }) };
  }

  /** Ends the rings of this person's questions, or only those in one chat. */
  endRings(userId: string, agentId?: string): Promise<void> {
    return this.rings.endAll(userId, agentId);
  }

  /** Shutdown: no timer or ring from now on. The next start expires what still waits. */
  clear(): void {
    this.rings.clear();
    for (const waiting of this.live) clearTimeout(waiting.timer);
    this.live.clear();
  }

  private stateOf(turn: ChoiceTurn): TurnChoices {
    let state = this.turns.get(turn);
    if (!state) this.turns.set(turn, (state = { asked: new Set(), answered: new Map() }));
    return state;
  }

  /** Ends a question. One that is already over is left as it is. */
  private settle(
    turn: ChoiceTurn,
    waiting: Waiting,
    outcome: Outcome,
    tell: 'answer' | 'cancel' | 'nothing',
  ): Promise<{ card?: ChoiceCard; reached: boolean }> {
    if (waiting.over !== undefined)
      return waiting.over.then(({ card }) => ({ ...(card && { card }), reached: false }));
    // Nothing is awaited before this line: two answers can never both get past it.
    waiting.over = this.finish(turn, waiting, outcome, tell);
    waiting.tellEnded();
    return waiting.over;
  }

  private async finish(
    turn: ChoiceTurn,
    waiting: Waiting,
    outcome: Outcome,
    tell: 'answer' | 'cancel' | 'nothing',
  ): Promise<{ card?: ChoiceCard; reached: boolean }> {
    const { card } = waiting;
    clearTimeout(waiting.timer);
    this.live.delete(waiting);
    void this.rings.end(card.id);
    let ended = outcome;
    let reached = false;
    if (tell === 'answer' && outcome.answer) {
      const answer = outcome.answer;
      try {
        // Sent once. If it may not have arrived, it is not sent again.
        reached =
          (await this.options.bounded(
            turn.adapter?.answerChoice?.(turn.turnId, card.choice_id, answer),
          )) === true;
      } catch {
        reached = false;
      }
      if (reached) this.stateOf(turn).answered.set(card.choice_id, card.id);
      else ended = { status: 'expired' };
    } else if (tell === 'cancel') await this.tellCancel(turn, card.choice_id);
    waiting.unsaved = ended;
    this.options.log?.info(
      {
        event: 'choice_settled',
        agent_id: waiting.agentId,
        message_id: card.id,
        status: ended.status,
      },
      'choice_settled',
    );
    const saved = await this.save(turn, waiting);
    return { ...(saved && { card: saved }), reached };
  }

  /** Writes how it ended, once; a write that failed is tried again by whoever asks next. */
  private async save(turn: ChoiceTurn, waiting: Waiting): Promise<ChoiceCard | undefined> {
    const outcome = waiting.unsaved;
    if (outcome) {
      const saved = await this.options.store.settleChoice(
        turn.userId,
        waiting.agentId,
        waiting.card.id,
        'pending',
        outcome,
      );
      waiting.unsaved = undefined;
      if (saved) {
        if (!turn.discarded) this.options.upsert(turn.userId, saved);
        return saved;
      }
    }
    const now = await this.options.store.findMessageById(
      turn.userId,
      waiting.agentId,
      waiting.card.id,
    );
    return now?.kind === 'choice' ? now : undefined;
  }

  private async tellCancel(turn: ChoiceTurn, choiceId: string): Promise<void> {
    try {
      await this.options.bounded(turn.adapter?.cancelChoice?.(turn.turnId, choiceId));
    } catch {
      /* The agent's own time runs out. */
    }
  }
}
