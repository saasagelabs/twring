import { createHash } from 'node:crypto';

import {
  APPROVAL_DETAIL_FEATURE,
  choiceAnswerText,
  choiceQuestionText,
  CHOICES_FEATURE,
  CLIENT_FEATURES_HEADER,
  isOfficeMime,
  MAX_STORED_AGENT_MESSAGE_CHARS,
  MAX_USER_MESSAGE_CHARS,
  OFFICE_FILES_FEATURE,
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

/** Something newer in a message, and how an app that never said `feature` sees it instead. */
interface Downgrade {
  feature: string;
  /** The same message when there is nothing newer in it. */
  apply(message: ThreadMessage): ThreadMessage;
}

/** `text` cut so that `note` still fits after it, without splitting an emoji. */
function withNote(text: string, note: string, separator: string, max: number): string {
  const room = Math.max(0, max - note.length - separator.length);
  const kept = text.slice(0, room).replace(/[\uD800-\uDBFF]$/u, '');
  return kept === '' ? note : `${kept}${separator}${note}`;
}

/**
 * An app that does not know long requests would show the short card as if it were everything, so
 * its card says what is missing. Its Allow is refused anyway.
 */
const longApproval: Downgrade = {
  feature: APPROVAL_DETAIL_FEATURE,
  apply: (message) =>
    message.kind !== 'approval' || message.detail_chars === undefined
      ? message
      : {
          ...message,
          description: withNote(
            message.description ?? '',
            LONG_APPROVAL_NOTE,
            '\n\n',
            MAX_CARD_DESCRIPTION_CHARS,
          ),
        },
};

/** A file type an app does not know fails its whole page, so it gets a line of text for the file. */
const officeFiles: Downgrade = {
  feature: OFFICE_FILES_FEATURE,
  apply: (message) => {
    if (message.kind !== 'user_text' && message.kind !== 'agent_text') return message;
    const hidden = message.attachments?.filter((file) => isOfficeMime(file.mime_type)) ?? [];
    if (hidden.length === 0) return message;
    const shown = message.attachments!.filter((file) => !isOfficeMime(file.mime_type));
    return {
      ...message,
      attachments: shown.length === 0 ? undefined : shown,
      text: withNote(
        message.text,
        hidden.map((file) => `[File: ${file.name}. Update Twring to open it.]`).join('\n'),
        '\n',
        message.kind === 'user_text' ? MAX_USER_MESSAGE_CHARS : MAX_STORED_AGENT_MESSAGE_CHARS,
      ),
    };
  },
};

/** Under a question that waits, in an app without answers to tap. */
export const CHOICE_NOTE = 'Type your answer, or its number. Update Twring to answer with a tap.';

/** An app from before questions reads one as a message of the agent's, with its answers listed. */
const choices: Downgrade = {
  feature: CHOICES_FEATURE,
  apply: (message) => {
    if (message.kind !== 'choice') return message;
    const { id, agent_id, seq, rev, created_at, updated_at, status, answer } = message;
    const last =
      status === 'pending'
        ? CHOICE_NOTE
        : answer
          ? `You answered: ${choiceAnswerText(message, answer)}`
          : status === 'answered'
            ? 'Answered.'
            : undefined;
    return {
      id,
      agent_id,
      seq,
      rev,
      created_at,
      updated_at,
      kind: 'agent_text',
      text: [choiceQuestionText(message), ...(last ? ['', last] : [])].join('\n'),
      cut: false,
      partial: false,
    };
  },
};

/**
 * One entry per feature: a new kind of message needs its line here, or older apps break on it. The
 * store keeps the same form for an older server (`messageForOlderServer`).
 */
const DOWNGRADES: readonly Downgrade[] = [longApproval, officeFiles, choices];

/** What Twring notes about the app a person used last: only what `store.appHas` is asked for. */
export const NOTED_APP_FEATURES: readonly string[] = [APPROVAL_DETAIL_FEATURE, CHOICES_FEATURE];

/** A message as this app may see it. */
export function messageForApp<T extends ThreadMessage | null>(
  message: T,
  features: ReadonlySet<string>,
): T;
export function messageForApp(
  message: ThreadMessage | null,
  features: ReadonlySet<string>,
): ThreadMessage | null {
  if (message === null) return null;
  return DOWNGRADES.reduce(
    (seen, downgrade) => (features.has(downgrade.feature) ? seen : downgrade.apply(seen)),
    message,
  );
}

/**
 * A message as a server from before the newer kinds can read it back from the store. Long approvals
 * are left as they are: such a server reads those, and only leaves their length out.
 */
export const messageForOlderServer = (message: ThreadMessage): ThreadMessage =>
  messageForApp(message, new Set([APPROVAL_DETAIL_FEATURE]));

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
