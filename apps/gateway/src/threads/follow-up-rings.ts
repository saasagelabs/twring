import type { RingService } from '../ring/service';

/** With less time than this left, a ring would only frustrate: none is made. */
export const FOLLOW_UP_MIN_LEFT_MS = 20_000;
/** While the chat is on screen or the owner is on a call: how soon to look again. */
export const FOLLOW_UP_RECHECK_MS = 15_000;

/** Something in a chat that rings the phone once if the owner has not dealt with it by then. */
export interface FollowUp {
  /** The message it is about. Answering the ring opens the chat, never a call. */
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  /** What the ring says. */
  line: string;
  /** From now to the ring. */
  delayMs: number;
  /** Epoch ms after which it no longer rings. */
  deadline: number;
  /** Whether it still waits for the owner. */
  pending(): Promise<boolean>;
  /**
   * A plain message, which is over once it is seen (ADR-073): the newest of an agent takes the place
   * of an older one, at the older one's time, and it waits for another agent's ring to end.
   */
  untilSeen?: true;
  /** With `untilSeen`: whether the message was notified. Absent means it was. */
  notified?(): boolean;
}

export interface FollowUpRingOptions {
  ring?: Pick<RingService, 'ring' | 'cancel'>;
  focused: (userId: string, agentId: string) => Promise<boolean>;
  hasLiveCallToAgent: (userId: string, agentId: string) => boolean;
}

interface Waiting {
  item: FollowUp;
  timer?: ReturnType<typeof setTimeout>;
  /** When it was first to ring; looking again later does not move it. */
  dueAt: number;
  /** Settles, never rejects, once the ring being placed has an answer. */
  placing?: Promise<void>;
  inviteId?: string;
  over: boolean;
}

/**
 * Rings the owner once, a while after the notification, about something they have not dealt with: an
 * approval (ADR-047) or a message marked `soon` (ADR-073). It stops the ring as soon as the thing
 * settles. A chat on screen or a call only delays it; any other refusal ends it. Kept in memory
 * only: a restart drops what waits, and its notification was already sent.
 */
export class FollowUpRings {
  private readonly waiting = new Map<string, Waiting>();

  constructor(private readonly options: FollowUpRingOptions) {}

  start(item: FollowUp): void {
    if (this.options.ring === undefined || this.waiting.has(item.id)) return;
    const dueAt = this.dueAt(item);
    if (item.untilSeen) for (const older of this.replaceable(item)) this.forget(older);
    const entry: Waiting = { item, dueAt, over: false };
    this.waiting.set(item.id, entry);
    this.arm(entry, Math.max(0, dueAt - Date.now()));
  }

  /** When this one would ring if it started now (epoch ms). */
  dueAt(item: Pick<FollowUp, 'userId' | 'agentId' | 'delayMs' | 'untilSeen'>): number {
    const own = Date.now() + item.delayMs;
    // An older one's time is kept, so an agent that writes every minute does not put the ring off
    // for ever.
    return item.untilSeen
      ? Math.min(own, ...this.replaceable(item).map((older) => older.dueAt))
      : own;
  }

  /** This agent's messages that wait. One already ringing is not waiting any more. */
  private replaceable({ userId, agentId }: Pick<FollowUp, 'userId' | 'agentId'>): Waiting[] {
    return this.of(userId, agentId).filter(
      (older) => older.item.untilSeen === true && older.placing === undefined,
    );
  }

  has(id: string): boolean {
    return this.waiting.has(id);
  }

  /** It settled or is gone: no ring from now on, and one that is ringing stops. */
  async end(id: string): Promise<void> {
    const entry = this.waiting.get(id);
    if (entry === undefined) return;
    this.forget(entry);
    // A ring being placed right now has no id yet: wait for it, then stop it.
    await entry.placing;
    await this.cancel(entry);
  }

  /** Ends everything of this person's, or only what is in one chat (it was cleared or deleted). */
  async endAll(userId: string, agentId?: string): Promise<void> {
    await Promise.all(this.of(userId, agentId).map((entry) => this.end(entry.item.id)));
  }

  /** Ends what no longer waits for the owner in one chat (they read it, say). */
  async endSettled(userId: string, agentId: string): Promise<void> {
    await Promise.all(
      this.of(userId, agentId).map(async (entry) => {
        if (!(await entry.item.pending())) await this.end(entry.item.id);
      }),
    );
  }

  /** Shutdown: no ring starts from now on. */
  clear(): void {
    for (const entry of [...this.waiting.values()]) this.forget(entry);
  }

  private of(userId: string, agentId?: string): Waiting[] {
    return [...this.waiting.values()].filter(
      ({ item }) => item.userId === userId && (agentId === undefined || item.agentId === agentId),
    );
  }

  private forget(entry: Waiting): void {
    entry.over = true;
    clearTimeout(entry.timer);
    this.waiting.delete(entry.item.id);
  }

  private arm(entry: Waiting, ms: number): void {
    entry.timer = setTimeout(() => void this.check(entry).catch(() => this.forget(entry)), ms);
    entry.timer.unref();
  }

  private later(entry: Waiting): void {
    entry.placing = undefined;
    const { userId, agentId, untilSeen } = entry.item;
    // A newer one came while this one's ring was being asked for.
    if (untilSeen && this.of(userId, agentId).some((o) => o !== entry && o.item.untilSeen))
      return this.forget(entry);
    if (!entry.over) this.arm(entry, FOLLOW_UP_RECHECK_MS);
  }

  private async check(entry: Waiting): Promise<void> {
    const { id, userId, agentId, agentName, line, deadline, untilSeen } = entry.item;
    const { ring, focused, hasLiveCallToAgent } = this.options;
    if (deadline - Date.now() < FOLLOW_UP_MIN_LEFT_MS) return this.forget(entry);
    if (hasLiveCallToAgent(userId, agentId) || (await focused(userId, agentId)))
      return this.later(entry);
    const waits = await entry.item.pending();
    if (entry.over) return;
    if (ring === undefined || !waits) return this.forget(entry);
    entry.placing = ring
      .ring({
        userId,
        agentId,
        agentName,
        reason: line,
        messageId: id,
        ...(untilSeen
          ? { untilSeen, ...(entry.item.notified?.() !== false && { notified: true }) }
          : { needsAnswer: true }),
      })
      .then(
        (result) => {
          if ('invite' in result) {
            entry.inviteId = result.invite.id;
            // From here the ring service stops it when the message is seen, after a restart too.
            if (untilSeen) this.forget(entry);
          }
          // On a call with another agent, or another ring rings now: look again soon. Neither refusal
          // records or logs anything. An approval does not ring straight after its own agent's ring:
          // that one already brought the owner to the phone, and the notification is there.
          else if (
            result.refused === 'owner_busy' ||
            (result.refused === 'ring_pending' && (untilSeen || !result.sameAgent))
          )
            this.later(entry);
          else this.forget(entry);
        },
        () => this.forget(entry),
      );
  }

  private async cancel(entry: Waiting): Promise<void> {
    const id = entry.inviteId;
    if (id === undefined) return;
    entry.inviteId = undefined;
    try {
      await this.options.ring?.cancel(entry.item.userId, id);
    } catch {
      /* It ends by itself after its 30 seconds. */
    }
  }
}
