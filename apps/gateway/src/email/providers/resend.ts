import {
  outcomeForStatus,
  outcomeForThrown,
  type EmailSender,
  type EmailSenderOptions,
} from '../sender';

/** Sends one email through Resend. Resolves the outcome; never throws. */
export function createResendSender(options: EmailSenderOptions): EmailSender {
  const send = options.fetch ?? fetch;
  return async (email) => {
    let response: Response;
    const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    try {
      response = await send('https://api.resend.com/emails', {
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
        signal,
        redirect: 'error',
      });
    } catch (error) {
      // With an idempotency key Resend drops a repeat it already delivered, so even a lost
      // answer is safe to retry (ADR-053).
      const outcome =
        email.idempotencyKey !== undefined ? 'retry' : outcomeForThrown(error, signal);
      options.log.warn(
        { event: 'email_send_failed', provider: 'resend', outcome },
        'email not sent',
      );
      return outcome;
    }
    const outcome = outcomeForStatus(response.status);
    if (outcome !== 'sent') {
      options.log.warn(
        { event: 'email_send_failed', provider: 'resend', status: response.status },
        'email not sent',
      );
      return outcome;
    }
    options.log.info({ event: 'email_sent', provider: 'resend' }, 'email sent');
    return 'sent';
  };
}
