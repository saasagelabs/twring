import { createHash } from 'node:crypto';

import {
  APPROVAL_DETAIL_FEATURE,
  CLIENT_FEATURES_HEADER,
  type ThreadMessage,
  type ThreadSocketFrame,
} from '@twring/contracts';

/** What an app that cannot show the full text says under a long request, after its reason. */
export const LONG_APPROVAL_NOTE =
  'This request is too long to show in this version of Twring. To read it all and allow it, update Twring. You can deny it here.';
const MAX_CARD_DESCRIPTION_CHARS = 500;

/** Tells a repeated request apart from another command under the same id, without its text. */
export const detailDigest = (detail: string): string =>
  createHash('sha256').update(detail).digest('hex');

/** What an app says it can show (`x-twring-features`); an app from before the header says nothing. */
export function clientFeatures(
  headers: Record<string, string | string[] | undefined>,
): ReadonlySet<string> {
  const header = headers[CLIENT_FEATURES_HEADER];
  return new Set(
    typeof header === 'string' && header.length <= 256
      ? header.split(',').map((feature) => feature.trim())
      : [],
  );
}

/**
 * A message as this app may see it. An app that does not know long requests would show the short
 * card as if it were everything, so its card says what is missing. Its Allow is refused anyway.
 */
export function messageForApp<T extends ThreadMessage | null>(
  message: T,
  features: ReadonlySet<string>,
): T {
  if (
    message?.kind !== 'approval' ||
    message.detail_chars === undefined ||
    features.has(APPROVAL_DETAIL_FEATURE)
  )
    return message;
  const room = MAX_CARD_DESCRIPTION_CHARS - LONG_APPROVAL_NOTE.length - 2;
  const reason = (message.description ?? '').slice(0, room).replace(/[\uD800-\uDBFF]$/u, '');
  return {
    ...message,
    description: reason === '' ? LONG_APPROVAL_NOTE : `${reason}\n\n${LONG_APPROVAL_NOTE}`,
  };
}

export function frameForApp(
  frame: ThreadSocketFrame,
  features: ReadonlySet<string>,
): ThreadSocketFrame {
  if (frame.type !== 'message.upserted') return frame;
  const message = messageForApp(frame.message, features);
  return message === frame.message ? frame : { ...frame, message };
}

interface Detail {
  userId: string;
  agentId: string;
  text: string;
  /** A phone of the owner's has loaded it. */
  read: boolean;
}

/**
 * The full text of long approval requests, by message id, only while each one waits. Kept in memory
 * and nowhere else: a restart expires every waiting card, so there is nothing to bring back.
 */
export class ApprovalDetails {
  private readonly waiting = new Map<string, Detail>();

  hold(userId: string, agentId: string, messageId: string, text: string): void {
    this.waiting.set(messageId, { userId, agentId, text, read: false });
  }

  /** The text, for the owner's phone; from now on that phone may allow the request. */
  open(userId: string, agentId: string, messageId: string): string | undefined {
    const detail = this.waiting.get(messageId);
    if (detail?.userId !== userId || detail.agentId !== agentId) return undefined;
    detail.read = true;
    return detail.text;
  }

  wasOpened(messageId: string): boolean {
    return this.waiting.get(messageId)?.read === true;
  }

  forget(messageId: string): void {
    this.waiting.delete(messageId);
  }

  /** Forgets all of this person's, or only those in one chat. */
  forgetAll(userId: string, agentId?: string): void {
    for (const [messageId, detail] of this.waiting)
      if (detail.userId === userId && (agentId === undefined || detail.agentId === agentId))
        this.waiting.delete(messageId);
  }

  clear(): void {
    this.waiting.clear();
  }

  get size(): number {
    return this.waiting.size;
  }
}
