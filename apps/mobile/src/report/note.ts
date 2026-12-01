import { MAX_APP_FEEDBACK_CHARS } from '@twring/contracts';

/** What is reported: one agent reply in a chat, or something said on a call. */
export type ReportTarget =
  | { kind: 'reply'; messageId: string; agentId: string; text: string; private: boolean }
  | { kind: 'call'; callId: string };

export const REPORT_COPY = {
  title: 'Report this reply',
  body: "We'll look at it. The reply's text is sent with your report.",
  bodyPrivate: "We'll look at it. Private chat text is not sent.",
  bodyCall: "We'll look at it.",
  noteLabel: "What's wrong? (optional)",
  send: 'Send report',
  cancel: 'Cancel',
  sent: "Thanks. We'll take a look.",
  callLink: 'Report something the agent said',
} as const;

export const REPORT_NOTE_MAX = 280;

/** Cuts to at most `max` UTF-16 units without leaving half of a surrogate pair (emoji). */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.max(0, max);
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * One feedback note within the server's limit. The reply text is trimmed first so the ids and the
 * person's note always fit; a private chat's text never leaves the phone.
 */
export function reportNote(target: ReportTarget, note: string): string {
  const own = cut(note.trim(), REPORT_NOTE_MAX);
  const tail = own === '' ? '' : ` Note: ${own}`;
  if (target.kind === 'call') return `[Report] call ${target.callId}:${tail}`;
  const head = `[Report] reply ${target.messageId} in chat ${target.agentId}`;
  if (target.private) return `${head} (private chat, text not sent):${tail}`;
  const room = MAX_APP_FEEDBACK_CHARS - head.length - tail.length - ': ""'.length;
  const text = target.text.replace(/\s+/g, ' ').trim();
  const quoted = text.length <= room ? text : `${cut(text, room - 1)}…`;
  return `${head}: "${quoted}"${tail}`;
}
