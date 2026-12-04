import { outcomeForStatus, type EmailSender, type EmailSenderOptions } from '../sender';

/** ZeptoMail's India data centre (the account is registered there). */
export const ZEPTOMAIL_URL = 'https://api.zeptomail.in/v1.1/email';

/** Splits `Name <address>` into ZeptoMail's address object; a bare address has no name. */
export function parseMailbox(value: string): { address: string; name?: string } {
  const match = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(value);
  if (match === null) return { address: value.trim() };
  const name = match[1]!.replace(/^"(.*)"$/, '$1').trim();
  return { address: match[2]!.trim(), ...(name !== '' && { name }) };
}

/**
 * Sends one email through Zoho ZeptoMail. Resolves the outcome; never throws. ZeptoMail has no
 * idempotency key: callers guard against sending twice (ADR-053).
 */
export function createZeptoMailSender(options: EmailSenderOptions & { url?: string }): EmailSender {
  const send = options.fetch ?? fetch;
  const from = parseMailbox(options.from);
  return async (email) => {
    let response: Response;
    try {
      response = await send(options.url ?? ZEPTOMAIL_URL, {
        method: 'POST',
        headers: {
          Authorization: `Zoho-enczapikey ${options.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [{ email_address: parseMailbox(email.to) }],
          subject: email.subject,
          textbody: email.text,
          ...(email.replyTo !== undefined && { reply_to: [parseMailbox(email.replyTo)] }),
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        redirect: 'error',
      });
    } catch {
      options.log.warn({ event: 'email_send_failed', provider: 'zeptomail' }, 'email not sent');
      return 'unknown';
    }
    const outcome = outcomeForStatus(response.status);
    if (outcome !== 'sent') {
      options.log.warn(
        { event: 'email_send_failed', provider: 'zeptomail', status: response.status },
        'email not sent',
      );
      return outcome;
    }
    options.log.info({ event: 'email_sent', provider: 'zeptomail' }, 'email sent');
    return 'sent';
  };
}
