import { outcomeForStatus, type EmailSender, type EmailSenderOptions } from '../sender';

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
          ...(email.html !== undefined && { html: email.html }),
          ...(email.replyTo !== undefined && { reply_to: email.replyTo }),
        }),
        signal,
        redirect: 'error',
      });
    } catch {
      // Every thrown send is retry, as before ZeptoMail: with an idempotency key Resend drops a
      // repeat it already delivered, and a keyless send (the feedback digest) accepts a rare
      // duplicate rather than a lost email (ADR-053).
      const outcome = 'retry';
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
