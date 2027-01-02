import { z } from 'zod';

import {
  outcomeForThrown,
  type EmailSender,
  type EmailSenderOptions,
  type SendResult,
} from '../sender';

/** ZeptoMail's India data centre (the account is registered there). */
export const ZEPTOMAIL_URL = 'https://api.zeptomail.in/v1.1/email';

/**
 * ZeptoMail sub-codes that mean "not now" rather than "never": out of credits or quota, the
 * account under review, or the token not (yet) accepted. A later try can go once that is fixed.
 */
const RETRY_SUB_CODES = new Set([
  'SMI_115',
  'LE_101',
  'LE_102',
  'SM_133',
  'SM_128',
  'SERR_157',
  'SERR_156',
  'AE_101',
]);

/** The most of an error body read; anything longer is ignored. */
const MAX_ERROR_BODY_BYTES = 16 * 1024;

const errorBodySchema = z.object({
  error: z.object({
    code: z.string().max(64).optional(),
    details: z
      .array(z.object({ code: z.string().max(64).optional() }))
      .max(50)
      .optional(),
  }),
});

/** Reads at most MAX_ERROR_BODY_BYTES; undefined when the body is longer or unreadable. */
async function readBoundedText(response: Response): Promise<string | undefined> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The sub-codes in a ZeptoMail error body; empty when it is missing, too long or unparsable. */
async function errorSubCodes(response: Response): Promise<string[]> {
  const text = await readBoundedText(response);
  if (text === undefined) return [];
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const parsed = errorBodySchema.safeParse(json);
  if (!parsed.success) return [];
  const { code, details } = parsed.data.error;
  return [...(details ?? []).map((detail) => detail.code), code].filter(
    (value): value is string => value !== undefined,
  );
}

/**
 * ZeptoMail's answer as an outcome. It has no idempotency key, so a 5xx is 'unknown' (the email
 * may have gone); 429 and the RETRY_SUB_CODES are 'retry'; any other 4xx is 'rejected'.
 */
async function outcomeForResponse(
  response: Response,
): Promise<{ outcome: SendResult; subCode?: string }> {
  const { status } = response;
  if (status >= 200 && status < 300) return { outcome: 'sent' };
  if (status === 429) return { outcome: 'retry' };
  if (status >= 500) return { outcome: 'unknown' };
  const codes = await errorSubCodes(response);
  const retryCode = codes.find((code) => RETRY_SUB_CODES.has(code));
  if (retryCode !== undefined) return { outcome: 'retry', subCode: retryCode };
  // Only a code from the known list shape is logged, never the body text (it can hold addresses).
  const subCode = codes.find((code) => /^[A-Z]{1,8}_\d{1,5}$/.test(code));
  return { outcome: 'rejected', ...(subCode !== undefined && { subCode }) };
}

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
    const signal = AbortSignal.timeout(options.timeoutMs ?? 10_000);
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
          // The account's own tracking default would rewrite the button's link and add a pixel.
          ...(email.html !== undefined && {
            htmlbody: email.html,
            track_clicks: false,
            track_opens: false,
          }),
          ...(email.replyTo !== undefined && { reply_to: [parseMailbox(email.replyTo)] }),
        }),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      const outcome = outcomeForThrown(error, signal);
      options.log.warn(
        { event: 'email_send_failed', provider: 'zeptomail', outcome },
        'email not sent',
      );
      return outcome;
    }
    const { outcome, subCode } = await outcomeForResponse(response);
    if (outcome !== 'sent') {
      options.log.warn(
        {
          event: 'email_send_failed',
          provider: 'zeptomail',
          status: response.status,
          outcome,
          ...(subCode !== undefined && { subCode }),
        },
        'email not sent',
      );
      return outcome;
    }
    options.log.info({ event: 'email_sent', provider: 'zeptomail' }, 'email sent');
    return 'sent';
  };
}
