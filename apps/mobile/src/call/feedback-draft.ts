import type { CallFeedbackRequest } from '@twring/contracts';

export type Issue = 'cut_off' | 'misheard' | 'slow';

export interface FeedbackDraft {
  rating?: number;
  issues: readonly Issue[];
  note: string;
}

export const EMPTY_DRAFT: FeedbackDraft = { issues: [], note: '' };

/** "What went wrong?" appears only after 1 to 3 stars (spec 5.9). */
export function showsIssues(draft: FeedbackDraft): boolean {
  return draft.rating !== undefined && draft.rating <= 3;
}

export function withRating(draft: FeedbackDraft, rating: number): FeedbackDraft {
  return rating <= 3 ? { ...draft, rating } : { rating, issues: [], note: '' };
}

/** The request for a draft; no star means nothing is sent. */
export function feedbackBody(draft: FeedbackDraft): CallFeedbackRequest | undefined {
  if (draft.rating === undefined) return undefined;
  const note = draft.note.trim();
  return { rating: draft.rating, issues: [...draft.issues], ...(note !== '' && { note }) };
}

/**
 * Holds the latest draft. Send sends it now; leaving the screen (any way) sends it if
 * Send was not pressed. Either way it goes once.
 */
export function createFeedbackSender(send: (body: CallFeedbackRequest) => Promise<void>) {
  let draft = EMPTY_DRAFT;
  let sent = false;
  /** Sends the draft once. True when it was sent; false when there was nothing to send or it failed. */
  const sendNow = async (): Promise<boolean> => {
    if (sent) return true;
    const body = feedbackBody(draft);
    if (body === undefined) return false;
    sent = true;
    try {
      await send(body);
      return true;
    } catch {
      // A failed Send can be pressed again, and leaving tries once more.
      sent = false;
      return false;
    }
  };
  return {
    update(next: FeedbackDraft) {
      if (!sent) draft = next;
    },
    send: sendNow,
    leave() {
      void sendNow();
    },
  };
}
