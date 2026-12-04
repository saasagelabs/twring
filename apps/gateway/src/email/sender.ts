import { createResendSender } from './providers/resend';
import { createZeptoMailSender } from './providers/zeptomail';

/** One email to one person. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  /** Where replies go. */
  replyTo?: string;
  /**
   * Same key on a retry. Resend drops a repeat it already delivered (keys last 24 hours);
   * ZeptoMail has no such key, so callers guard repeats themselves (ADR-053).
   */
  idempotencyKey?: string;
}

/**
 * sent; retry later (rate limit, daily cap, outage: nothing was delivered); rejected (this email
 * won't go); unknown (no answer: it may have been delivered, so sending again risks a copy).
 */
export type SendResult = 'sent' | 'retry' | 'rejected' | 'unknown';

/** Sends one email. Resolves the outcome; never throws. */
export type EmailSender = (email: OutgoingEmail) => Promise<SendResult>;

export type EmailProvider = 'resend' | 'zeptomail';

export interface EmailSenderOptions {
  apiKey: string;
  /** `Name <address>` or a bare address. */
  from: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

/** Maps a provider's HTTP status to an outcome: 429 and 5xx try later, any other failure won't go. */
export function outcomeForStatus(status: number): SendResult {
  if (status >= 200 && status < 300) return 'sent';
  return status === 429 || status >= 500 ? 'retry' : 'rejected';
}

/** The sender for the configured provider (EMAIL_PROVIDER). */
export function createEmailSender(
  provider: EmailProvider,
  options: EmailSenderOptions,
): EmailSender {
  switch (provider) {
    case 'resend':
      return createResendSender(options);
    case 'zeptomail':
      return createZeptoMailSender(options);
    default: {
      const never: never = provider;
      throw new Error(`unknown email provider ${String(never)}`);
    }
  }
}
