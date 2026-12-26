import { sanitizeRingText, truncateRingText, type ThreadMessage } from '@twring/contracts';

import type { RingService } from '../ring/service';

type ApprovalCard = Extract<ThreadMessage, { kind: 'approval' }>;

/** How long a card waits, after its notification, before it rings the phone. */
export const APPROVAL_RING_DELAY_MS = 2 * 60_000;
/** A card that lasts less than twice that rings at half its lifetime, but never before this. */
export const APPROVAL_RING_MIN_DELAY_MS = 60_000;
/** With less time than this left, a ring would only frustrate: none is made. */
export const APPROVAL_RING_MIN_LEFT_MS = 20_000;
/** While the chat is on screen or the owner is on a call: how soon to look again. */
export const APPROVAL_RING_RECHECK_MS = 15_000;

/** What a notification and a ring say about a card: its title only, never the description. */
export const approvalLine = (title: string): string =>
  truncateRingText(sanitizeRingText(`Needs your OK: ${title}`), 120);

export interface ApprovalRingOptions {
  ring?: Pick<RingService, 'ring' | 'cancel'>;
  focused: (userId: string, agentId: string) => Promise<boolean>;
  hasLiveCallToAgent: (userId: string, agentId: string) => boolean;
  /** Whether the stored card still waits. */
  pending: (userId: string, agentId: string, messageId: string) => Promise<boolean>;
}

interface Waiting {
  userId: string;
  agentId: string;
  agentName: string;
  card: ApprovalCard;
  timer?: ReturnType<typeof setTimeout>;
  /** Settles, never rejects, once the ring being placed has an answer. */
  placing?: Promise<void>;
  inviteId?: string;
  over: boolean;
}

/**
 * Rings the owner about an approval nobody has answered (both a typed turn's card and a computer's,
 * ADR-047). The notification went out when the card was made; this makes at most one chat ring
 * (answering opens the chat, never a call) a while later, and stops it as soon as the card settles.
 * A chat on screen or a call only delays it; any other refusal ends it. Kept in memory only: a restart expires every waiting card.
 */
export class ApprovalRings {
  private readonly waiting = new Map<string, Waiting>();

  constructor(private readonly options: ApprovalRingOptions) {}

  start(userId: string, agentId: string, agentName: string, card: ApprovalCard): void {
    if (this.options.ring === undefined || this.waiting.has(card.id)) return;
    const entry: Waiting = { userId, agentId, agentName, card, over: false };
    this.waiting.set(card.id, entry);
    const lifetime = Date.parse(card.expires_at) - Date.now();
    this.arm(
      entry,
      Math.min(APPROVAL_RING_DELAY_MS, Math.max(APPROVAL_RING_MIN_DELAY_MS, lifetime / 2)),
    );
  }

  /** The card settled or is gone: no ring from now on, and one that is ringing stops. */
  async end(messageId: string): Promise<void> {
    const entry = this.waiting.get(messageId);
    if (entry === undefined) return;
    this.forget(entry);
    // A ring being placed right now has no id yet: wait for it, then stop it.
    await entry.placing;
    await this.cancel(entry);
  }

  /** Ends every card of this person's, or only those in one chat (it was cleared or deleted). */
  async endAll(userId: string, agentId?: string): Promise<void> {
    const mine = [...this.waiting.values()].filter(
      (entry) => entry.userId === userId && (agentId === undefined || entry.agentId === agentId),
    );
    await Promise.all(mine.map((entry) => this.end(entry.card.id)));
  }

  /** Shutdown: no ring starts from now on. */
  clear(): void {
    for (const entry of [...this.waiting.values()]) this.forget(entry);
  }

  private forget(entry: Waiting): void {
    entry.over = true;
    clearTimeout(entry.timer);
    this.waiting.delete(entry.card.id);
  }

  private arm(entry: Waiting, ms: number): void {
    entry.timer = setTimeout(() => void this.check(entry).catch(() => this.forget(entry)), ms);
    entry.timer.unref();
  }

  private later(entry: Waiting): void {
    if (!entry.over) this.arm(entry, APPROVAL_RING_RECHECK_MS);
  }

  private async check(entry: Waiting): Promise<void> {
    const { userId, agentId, agentName, card } = entry;
    const { ring, focused, hasLiveCallToAgent, pending } = this.options;
    if (Date.parse(card.expires_at) - Date.now() < APPROVAL_RING_MIN_LEFT_MS)
      return this.forget(entry);
    if (hasLiveCallToAgent(userId, agentId) || (await focused(userId, agentId)))
      return this.later(entry);
    const waits = await pending(userId, agentId, card.id);
    if (entry.over) return;
    if (ring === undefined || !waits) return this.forget(entry);
    entry.placing = ring
      .ring({
        userId,
        agentId,
        agentName,
        reason: approvalLine(card.title),
        messageId: card.id,
      })
      .then(
        (result) => {
          if ('invite' in result) entry.inviteId = result.invite.id;
          // On a call with another agent. That refusal records and logs nothing.
          else if (result.refused === 'owner_busy') this.later(entry);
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
      await this.options.ring?.cancel(entry.userId, id);
    } catch {
      /* It ends by itself after its 30 seconds. */
    }
  }
}
