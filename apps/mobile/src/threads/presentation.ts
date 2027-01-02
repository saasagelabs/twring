import {
  choiceAnswerText,
  type Agent,
  type ThreadMessage,
  type ThreadSummary,
  type UserMessageStatus,
} from '@twring/contracts';
import { afterCallJobs, isFromTwring } from './after-call';
import { filesPreview } from './files';

export function callDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function callCardLine(
  message: Extract<ThreadMessage, { kind: 'call' | 'ring' }>,
  name: string,
): string | undefined {
  if (message.kind === 'call') {
    if (message.outcome === 'failed') return "Call didn't connect";
    const line = `Call · ${callDuration(message.duration_s)}`;
    return message.end_reason === 'agent_hangup' ? `${line} · ${name} hung up` : line;
  }
  if (message.outcome === 'missed') return `Missed call · ${message.reason}`;
  if (message.outcome === 'declined')
    return message.note ? `Declined · you said: ${message.note}` : 'Declined';
  return undefined;
}

/** The Chats row's second line; a missed call is drawn in `danger`. */
export function rowLine(
  message: ThreadMessage | null | undefined,
  /** A private message's opened preview, when the phone has one. */
  opened?: string,
): {
  text: string;
  tone: 'normal' | 'danger' | 'accent';
} {
  if (message?.kind === 'call')
    return {
      text:
        message.outcome === 'failed'
          ? "Call didn't connect"
          : `Call · ${callDuration(message.duration_s)}`,
      tone: 'normal',
    };
  if (message?.kind === 'ring') {
    const text = {
      answered: 'Call',
      declined: 'Declined',
      missed: 'Missed call',
      cancelled: 'Call cancelled',
    }[message.outcome];
    return { text, tone: message.outcome === 'missed' ? 'danger' : 'normal' };
  }
  return {
    text: rowSecondLine(message, opened),
    tone:
      (message?.kind === 'approval' || message?.kind === 'choice') && message.status === 'pending'
        ? 'accent'
        : 'normal',
  };
}

export function rowSecondLine(message: ThreadMessage | null | undefined, opened?: string): string {
  if (!message) return 'Say hello, or call.';
  // A private chat is never shown as empty: its text is only on this phone, when opened.
  if (message.kind === 'sealed') {
    if (message.author === 'agent') return opened ?? 'Private message';
    if (message.status === 'sent' || message.status === 'working') return 'Working…';
    return `You: ${opened ?? 'Private message'}`;
  }
  if (message.kind === 'user_text') {
    if (!message.text && message.attachments?.length) return filesPreview(message.attachments);
    if (message.status === 'sent' || message.status === 'working') return 'Working…';
    if (isFromTwring(message)) return `Twring: start ${afterCallJobs(message.text)}`;
    return `You: ${message.text}`;
  }
  if (message.kind === 'agent_text')
    return message.text || (message.attachments?.length ? filesPreview(message.attachments) : '');
  if (message.kind === 'approval')
    return {
      pending: 'Needs your OK',
      allowed: 'Allowed',
      denied: 'Denied',
      expired: 'Expired: denied',
    }[message.status];
  if (message.kind === 'choice')
    return message.answer
      ? `You: ${choiceAnswerText(message, message.answer)}`
      : message.question.replace(/\s+/g, ' ');
  if (message.kind === 'call' || message.kind === 'ring') return rowLine(message).text;
  if (message.kind === 'notice' && message.code === 'new_session') return 'New conversation';
  return 'Say hello, or call.';
}

export function sortChatAgents(agents: Agent[], threads: ThreadSummary[]): Agent[] {
  const summaries = new Map(threads.map((thread) => [thread.agent_id, thread]));
  return [...agents].sort((a, b) => {
    const at = Date.parse(summaries.get(a.id)?.last_message_at ?? a.updated_at);
    const bt = Date.parse(summaries.get(b.id)?.last_message_at ?? b.updated_at);
    return bt - at || a.name.localeCompare(b.name);
  });
}

export function dateLabel(date: string, now: Date = new Date()): string {
  const day = new Date(date);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const value = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  if (value === start) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (value === yesterday) return 'Yesterday';
  return `${day.getDate()} ${day.toLocaleDateString('en', { month: 'short' })}`;
}

export function rowTime(date: string, now: Date = new Date()): string {
  const day = new Date(date);
  if (dateLabel(date, now) === 'Today')
    return day.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (dateLabel(date, now) === 'Yesterday') return 'Yesterday';
  if (now.getTime() - day.getTime() < 7 * 86400000)
    return day.toLocaleDateString('en', { weekday: 'short' });
  // Older dates read as they do in Recents and on agent pages: "Nov 4", "Oct 29, 2025".
  const short = `${day.toLocaleDateString('en', { month: 'short' })} ${day.getDate()}`;
  return day.getFullYear() === now.getFullYear() ? short : `${short}, ${day.getFullYear()}`;
}

/** How a request ended, as its card says it: "Allowed · 14:02", "Expired: denied". */
export function approvalOutcome(
  status: 'allowed' | 'denied' | 'expired' | 'answered',
  updatedAt: string,
): string {
  if (status === 'expired') return 'Expired: denied';
  const time = new Date(updatedAt).toLocaleTimeString('en', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `${{ allowed: 'Allowed', denied: 'Denied', answered: 'Answered' }[status]} · ${time}`;
}

export function approvalCountdown(expiresAt: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function messageStatus(
  status: UserMessageStatus | 'sending',
  name: string,
  errorCode?: string,
): string {
  switch (status) {
    case 'sending':
      return 'Sending…';
    case 'queued':
      return `Queued: sends when ${name} is back online`;
    case 'sent':
      return 'Sent';
    case 'working':
      return 'Working…';
    case 'answered':
      return 'Sent';
    case 'failed':
      return errorCode ? `Didn't go through: ${errorCopy(errorCode)}` : "Didn't go through";
    case 'stopped':
      return 'Stopped';
    case 'interrupted':
      return 'Interrupted';
    case 'expired':
      return `Expired: ${name} stayed offline`;
  }
}

/**
 * A failed send's line. A failure code with its own copy wins over the error's text (the
 * server's message), then that text, then the plain "Didn't go through".
 */
export function failedSendText(
  name: string,
  errorCode: string | undefined,
  errorMessage: string | undefined,
): string {
  if (errorCode !== undefined && hasCopy(errorCode))
    return `Didn't go through: ${errorCopy(errorCode)}`;
  if (errorMessage !== undefined) return `Didn't go through: ${errorMessage}`;
  return messageStatus('failed', name, errorCode);
}

function errorCopy(code: string): string {
  return (hasCopy(code) ? KNOWN_ERRORS[code] : undefined) ?? 'please try again later';
}

/** Own keys only: a code such as `constructor` is not a known failure. */
function hasCopy(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(KNOWN_ERRORS, code);
}

const KNOWN_ERRORS: Record<string, string> = {
  agent_offline: 'agent is offline',
  timeout: 'the request timed out',
  agent_timeout: 'the agent took too long to reply',
  rate_limited: 'too many messages',
  agent_error: 'the agent could not reply',
  agent_failed: 'the agent could not reply',
  // Also read by someone the agent is shared with: never "your computer".
  agent_signed_out: "the agent isn't signed in on its computer. Sign in there, then send again.",
  agent_unavailable: "the agent didn't start on its computer.",
  agent_usage_limit: 'your agent has reached its usage limit. Try again later.',
  agent_provider_error: "your agent's AI service had a problem. Try again in a moment.",
  file_missing: 'this file is no longer on your phone. Attach it again.',
  voice_missing: 'this recording is no longer on your phone. Record it again.',
  voice_note_empty:
    'no words were heard in this voice note. Record it again, or check Language you speak in Settings.',
  private_files: "photos and files can't be sent in a private chat yet.",
  private_thread: 'this chat is private. Record the voice note again.',
  private_unsent: 'the app closed before this was sent. Send it again.',
  computer_update: 'update Twring on your computer to send photos and files in a private chat.',
  pair_again: 'this phone was removed from private chats. Set it up again to send here.',
  not_computer: 'private chats work only with agents on your computer.',
  too_long: 'this message is too long. Shorten it and send again.',
  seal_failed: "Twring couldn't make this message private. Try again.",
  file_too_large: 'this file is over 10 MB. Send a smaller one.',
  private_office_file: "Word and Excel files can't be sent in a private chat yet.",
  computer_files_update: 'update Twring on your computer to send Word and Excel files.',
  unsupported_file_type:
    'Twring can send photos, PDFs, Word, Excel and text files. This file is another type.',
};

export type TextSegment =
  | { kind: 'text' | 'bold' | 'code'; value: string }
  /** `value` is the URL; `label` is the visible text of a markdown `[label](url)` link. */
  | { kind: 'link'; value: string; label?: string };
export function segmentText(input: string): TextSegment[] {
  const result: TextSegment[] = [];
  // Numbered groups, not named ones: Hermes leaves `match.groups` empty (device test 2026-10-13).
  // 1 code · 2 link label · 3 link URL · 4 bold
  // A URL (bare or markdown) never holds a backtick or a double quote: agents wrap URLs in inline code, and
  // iOS refuses to open "http://host`" (TWRING-APP-F).
  const pattern =
    /```(?:[^\n]*\n)?([\s\S]*?)```|\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)`"]+)\)|https?:\/\/[^\s<>`"]+|\*\*([^*\n]+)\*\*/g;
  let cursor = 0;
  for (const match of input.matchAll(pattern)) {
    const index = match.index ?? 0;
    const [, code, label, href, bold] = match;
    let end = index + match[0].length;
    let segment: TextSegment;
    if (code !== undefined) segment = { kind: 'code', value: code };
    else if (bold !== undefined) segment = { kind: 'bold', value: bold };
    else if (href !== undefined && label !== undefined)
      segment = { kind: 'link', value: href, label };
    else {
      const url = trimBareUrl(match[0]);
      // "https://" with nothing after it stays text; a trimmed tail becomes text after the link.
      if (!/^https?:\/\/./.test(url)) continue;
      segment = { kind: 'link', value: url };
      end = index + url.length;
    }
    if (index > cursor) result.push({ kind: 'text', value: input.slice(cursor, index) });
    result.push(segment);
    cursor = end;
  }
  if (cursor < input.length) result.push({ kind: 'text', value: input.slice(cursor) });
  return result;
}

/** What a part shows. The line break before a closing fence is no line of the code. */
export function shownText(part: TextSegment): string {
  if (part.kind === 'code') return part.value.replace(/\n$/, '');
  return part.kind === 'link' ? (part.label ?? part.value) : part.value;
}

/**
 * A message as blocks to draw one under the other: runs of text, and code blocks alone. The line
 * break on either side of a code block is the block's own edge, not an empty line.
 */
export function messageBlocks(input: string): TextSegment[][] {
  const blocks: TextSegment[][] = [];
  const parts = segmentText(input.replace(/\r\n/g, '\n').trimEnd());
  parts.forEach((part, index) => {
    if (part.kind === 'code') {
      blocks.push([part]);
      return;
    }
    let shown = part;
    if (part.kind === 'text') {
      let { value } = part;
      if (parts[index - 1]?.kind === 'code') value = value.replace(/^\n/, '');
      if (parts[index + 1]?.kind === 'code') value = value.replace(/\n$/, '');
      if (value === '') return;
      shown = { ...part, value };
    }
    const block = blocks.at(-1);
    if (block === undefined || parts[index - 1]?.kind === 'code') blocks.push([shown]);
    else block.push(shown);
  });
  return blocks;
}

const OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/**
 * Drops sentence punctuation after a bare URL ("see https://twring.com."), and a closing bracket
 * the URL did not open ("(https://twring.com)"), but keeps "/wiki/Mercury_(planet)".
 */
function trimBareUrl(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last === undefined) break;
    const opener = OPENERS[last];
    if (".,;:!?'".includes(last)) end -= 1;
    else if (opener !== undefined) {
      const head = url.slice(0, end);
      if (head.split(last).length <= head.split(opener).length) break;
      end -= 1;
    } else break;
  }
  return url.slice(0, end);
}

/** Visible height of a folded message: 40 lines of body text. */
export const FOLD_HEIGHT = 40 * 23;

/**
 * Fold when the rendered message is taller than the fold. Measured after layout, so screen
 * width, font scale and wrapped code lines all count (a character estimate misses them).
 */
export function shouldFold(renderedHeight: number): boolean {
  return renderedHeight > FOLD_HEIGHT;
}

/** The working row's activity, or undefined for the connector's generic "Working…" keep-alive. */
export function workingLabel(activity: string | undefined): string | undefined {
  return activity && !/^working\W*$/i.test(activity.trim()) ? activity : undefined;
}
