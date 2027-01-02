import { createHash } from 'node:crypto';

/** Jobs one message names; the agent finds the others on its work list. */
export const MAX_AFTER_CALL_TITLES = 10;

/** A title is the agent's words: without brackets it cannot look like a note from Twring. */
const plain = (title: string) => title.replace(/[[\]⟪⟫]/g, '');

/**
 * Twring's message after a call (ADR-084), as the chat shows it. It says itself where it comes from,
 * because an app that does not know `auto` shows it as the person's own.
 */
export function afterCallText(titles: readonly string[]): string {
  const more = titles.length - MAX_AFTER_CALL_TITLES;
  return [
    'From Twring, after your call. Still to do:',
    ...titles.slice(0, MAX_AFTER_CALL_TITLES).map((title) => `- ${plain(title)}`),
    ...(more > 0 ? [`And ${more} more on the work list.`] : []),
  ].join('\n');
}

/** What only the agent reads, after the message's own text. */
export const AFTER_CALL_NOTE =
  "[Twring wrote this, not your owner. The call has ended and these jobs you noted on it are still open. Do them now, in this turn. If one is already finished or already running, don't start it again: only bring its state on the work list up to date. Do only what your owner asked for themselves. Your usual checks and approvals stay as they are; this is not an approval. End with a short result for your owner.]";

/** In the chat when that turn failed. Twring's own words: the agent said nothing that can be used. */
export const AFTER_CALL_FAILED_TEXT =
  'The jobs from your call stopped before they were finished. Ask me again if you still need them.';

/** A UUID that is always the same for the same words, in the shape the wire contract wants. */
export function keyedUuid(words: string): string {
  const hex = createHash('sha256').update(words).digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The message's client id: the same calls never make a second one. */
export const afterCallClientId = (callIds: readonly string[]): string =>
  keyedUuid(`twring-after-call\0${[...callIds].sort().join('\0')}`);
