/** One email to one person. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  /** Where replies go. */
  replyTo?: string;
  /** Same key on a retry: Resend drops a repeat it already delivered (keys last 24 hours). */
  idempotencyKey?: string;
}

/** sent; retry later (rate limit, daily cap, outage); or rejected (this address won't take it). */
export type SendResult = 'sent' | 'retry' | 'rejected';

/** Sends one email through Resend. Resolves whether it was accepted; never throws. */
export function createResendSender(options: {
  apiKey: string;
  from: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}): (email: OutgoingEmail) => Promise<SendResult> {
  const send = options.fetch ?? fetch;
  return async (email) => {
    try {
      const response = await send('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
          ...(email.idempotencyKey !== undefined && { 'Idempotency-Key': email.idempotencyKey }),
        },
        body: JSON.stringify({
          from: options.from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
          ...(email.replyTo !== undefined && { reply_to: email.replyTo }),
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        redirect: 'error',
      });
      if (!response.ok) {
        options.log.warn({ event: 'email_send_failed', status: response.status }, 'email not sent');
        // Rate limit, daily cap or an outage: try later. Anything else: this email won't go.
        return response.status === 429 || response.status >= 500 ? 'retry' : 'rejected';
      }
      options.log.info({ event: 'email_sent' }, 'email sent');
      return 'sent';
    } catch {
      options.log.warn({ event: 'email_send_failed' }, 'email not sent');
      return 'retry';
    }
  };
}
