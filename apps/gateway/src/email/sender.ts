import { createResendSender } from './providers/resend';
import { createZeptoMailSender } from './providers/zeptomail';

/** One email to one person. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  /** The same words as `text`, laid out. Fixed text only: nothing a person wrote goes in. */
  html?: string;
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

/**
 * Maps a provider's HTTP status to an outcome: 429 and 5xx try later, any other failure won't go.
 * For Resend, whose idempotency key makes a 5xx safe to retry.
 */
export function outcomeForStatus(status: number): SendResult {
  if (status >= 200 && status < 300) return 'sent';
  return status === 429 || status >= 500 ? 'retry' : 'rejected';
}

/** Error codes (Node and undici) for a connection lost after the request was written. */
const AFTER_WRITE_CODES = new Set(['ECONNRESET', 'UND_ERR_SOCKET']);

/**
 * The outcome of a send whose fetch threw. 'unknown' only when the request may have reached the
 * provider: the timeout signal fired (TimeoutError) or the connection was reset after the request
 * was written (ECONNRESET, UND_ERR_SOCKET, "other side closed"). Anything else (ENOTFOUND,
 * EAI_AGAIN, ECONNREFUSED, ENETUNREACH, certificate and TLS errors, a refused redirect) failed
 * before the request left, so it is 'retry'.
 */
export function outcomeForThrown(error: unknown, signal?: AbortSignal): 'retry' | 'unknown' {
  if (signal?.aborted === true) return 'unknown';
  // undici wraps the cause: TypeError('fetch failed') { cause: Error { code } }.
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; depth += 1) {
    const code = (e as { code?: unknown }).code;
    if (e.name === 'TimeoutError') return 'unknown';
    if (typeof code === 'string' && AFTER_WRITE_CODES.has(code)) return 'unknown';
    if (e.message.includes('other side closed')) return 'unknown';
    e = e.cause;
  }
  return 'retry';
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
