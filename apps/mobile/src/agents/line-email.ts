import { ApiError } from '../api/client';

/** What tapping "Email it to me" came to; `gone` hides the button for good on this screen. */
export type LineEmail =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'sent' }
  | { kind: 'failed' | 'gone'; text: string };

/** Words for a failed email. Copying always works, so each one ends on something to do. */
export function lineEmailFailure(error: unknown): LineEmail {
  if (error instanceof ApiError && error.kind === 'http') {
    switch (error.status) {
      case 404:
        return { kind: 'gone', text: "Email isn't available right now. Copy it instead." };
      case 409:
        return { kind: 'failed', text: 'This one was already used or has ended.' };
      case 429:
        return {
          kind: 'failed',
          text: 'That was a lot of emails. Wait a few minutes, or copy it instead.',
        };
      case undefined:
      default:
        break;
    }
  }
  return { kind: 'failed', text: "We couldn't send it. Try again, or copy it instead." };
}

export function lineEmailSent(address: string | undefined): string {
  return address === undefined ? 'Sent. Check your email.' : `Sent to ${address}.`;
}
