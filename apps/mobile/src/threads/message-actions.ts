import type { ThreadMessage } from '@twring/contracts';

import { ApiError } from '../api/client';
import { apiErrorCopy } from '../api/errors';
import { isFromTwring } from './after-call';

export type MessageAction =
  'reply' | 'copy' | 'select' | 'listen' | 'star' | 'unstar' | 'share' | 'delete' | 'report';

export const ACTION_LABELS: Record<MessageAction, string> = {
  reply: 'Reply',
  copy: 'Copy',
  select: 'Select text',
  listen: 'Listen',
  star: 'Star',
  unstar: 'Unstar',
  share: 'Share',
  delete: 'Delete',
  report: 'Report this reply',
};

/** What a long press offers for one message, in the order the sheet lists them. */
export function messageActions(
  target:
    | {
        kind: 'message';
        message: ThreadMessage;
        /** The server keeps stars and the chat is not private. */
        stars?: boolean;
      }
    | { kind: 'pending'; text: string; failed?: boolean },
): MessageAction[] {
  const actions: MessageAction[] = [];
  if (target.kind === 'pending') {
    // Only on this phone so far: nothing to reply to. A failed one can be removed from the phone.
    if (target.text) actions.push('copy', 'select', 'share');
    if (target.failed === true) actions.push('delete');
    return actions;
  }
  const message = target.message;
  if (message.kind !== 'user_text' && message.kind !== 'agent_text') return actions;
  // Twring wrote it, nobody to reply to. A star is only taken off: an older app could set one.
  if (isFromTwring(message)) {
    actions.push('copy');
    if (target.stars === true && message.starred) actions.push('unstar');
    if (message.status !== 'sent' && message.status !== 'working') actions.push('delete');
    return actions;
  }
  actions.push('reply');
  if (message.text) actions.push('copy', 'select');
  if (message.text && message.kind === 'agent_text') actions.push('listen');
  if (target.stars === true) actions.push(message.starred ? 'unstar' : 'star');
  if (message.text) actions.push('share');
  // The server refuses (409) while the agent still answers it.
  if (message.kind !== 'user_text' || (message.status !== 'sent' && message.status !== 'working'))
    actions.push('delete');
  // An agent's reply can be reported (store rules on AI content).
  if (message.kind === 'agent_text') actions.push('report');
  return actions;
}

/** The first line of a quoted message, for the reply bar. */
export function quoteLine(text: string): string {
  const line = text.split('\n').find((part) => part.trim()) ?? '';
  return line.trim() || 'Voice note';
}

export const DISCARD_CONFIRM = "It was never sent, so it's removed only from this phone.";

export const DELETE_CONFIRM =
  'Delete this message? It is removed from this chat on all your devices.';

export const STAR_FAILED = "Couldn't star this message";
export const UNSTAR_FAILED = "Couldn't remove the star";

/** Under a star that did not go through; the server's "gone" would name the agent. */
export function starFailureCopy(error: unknown): string {
  if (error instanceof ApiError && error.code === 'not_found')
    return 'This message is no longer here.';
  return apiErrorCopy(error).message;
}

/** What to tell the person when a delete did not go through. */
export function deleteFailureCopy(error: unknown): string {
  if (error instanceof ApiError && error.code === 'message_in_progress')
    return 'Your agent is still working on this message. You can delete it once it has finished.';
  return apiErrorCopy(error).message;
}
