import { sanitizeRingText, truncateRingText, type ThreadMessage } from '@twring/contracts';

import { FollowUpRings, type FollowUpRingOptions } from './follow-up-rings';

type ApprovalCard = Extract<ThreadMessage, { kind: 'approval' }>;

/** How long a card waits, after its notification, before it rings the phone. */
export const APPROVAL_RING_DELAY_MS = 2 * 60_000;
/** A card that lasts less than twice that rings at half its lifetime, but never before this. */
export const APPROVAL_RING_MIN_DELAY_MS = 60_000;

/** From a card's notification to its ring. */
export const approvalRingDelay = (lifetimeMs: number): number =>
  Math.min(APPROVAL_RING_DELAY_MS, Math.max(APPROVAL_RING_MIN_DELAY_MS, lifetimeMs / 2));

/** What a notification and a ring say about a card: its title only, never the description. */
export const approvalLine = (title: string): string =>
  truncateRingText(sanitizeRingText(`Needs your OK: ${title}`), 120);

export interface ApprovalRingOptions extends FollowUpRingOptions {
  /** Whether the stored card still waits. */
  pending: (userId: string, agentId: string, messageId: string) => Promise<boolean>;
}

/**
 * Rings the owner about an approval nobody has answered (both a typed turn's card and a computer's,
 * ADR-047), once, a while after its notification; see `FollowUpRings`. A restart expires every
 * waiting card.
 */
export class ApprovalRings {
  private readonly rings: FollowUpRings;

  constructor(private readonly options: ApprovalRingOptions) {
    this.rings = new FollowUpRings(options);
  }

  start(userId: string, agentId: string, agentName: string, card: ApprovalCard): void {
    const deadline = Date.parse(card.expires_at);
    this.rings.start({
      id: card.id,
      userId,
      agentId,
      agentName,
      line: approvalLine(card.title),
      delayMs: approvalRingDelay(deadline - Date.now()),
      deadline,
      pending: () => this.options.pending(userId, agentId, card.id),
    });
  }

  /** The card settled or is gone: no ring from now on, and one that is ringing stops. */
  end(messageId: string): Promise<void> {
    return this.rings.end(messageId);
  }

  /** Ends every card of this person's, or only those in one chat (it was cleared or deleted). */
  endAll(userId: string, agentId?: string): Promise<void> {
    return this.rings.endAll(userId, agentId);
  }

  /** Shutdown: no ring starts from now on. */
  clear(): void {
    this.rings.clear();
  }
}
