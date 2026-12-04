import { outcomeForStatus, type EmailSender, type EmailSenderOptions } from '../sender';

/** Sends one email through Resend. Resolves the outcome; never throws. */
export function createResendSender(options: EmailSenderOptions): EmailSender {
  const send = options.fetch ?? fetch;
  return async (email) => {
    let response: Response;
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
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        redirect: 'error',
      });
    } catch {
      options.log.warn({ event: 'email_send_failed', provider: 'resend' }, 'email not sent');
      return 'unknown';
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
