import { describe, expect, it, vi } from 'vitest';

import { createResendSender } from './resend';

describe('createResendSender', () => {
  it('sends one email with the reply-to address and reports success', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const send = createResendSender({
      apiKey: 'key',
      from: 'Twring <invites@example.com>',
      fetch: (url, init) => {
        calls.push({
          url: url as string,
          body: JSON.parse(init?.body as string) as Record<string, unknown>,
        });
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
      log: { info: () => undefined, warn: () => undefined },
    });
    const ok = await send({
      to: 'a@example.com',
      subject: 'S',
      text: 'T',
      replyTo: 'support@example.com',
    });
    expect(ok).toBe('sent');
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    expect(calls[0]!.body).toEqual({
      from: 'Twring <invites@example.com>',
      to: ['a@example.com'],
      subject: 'S',
      text: 'T',
      reply_to: 'support@example.com',
    });
  });

  it('passes an idempotency key, so a retry after a lost answer cannot send twice', async () => {
    const headers: Record<string, string>[] = [];
    const send = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: (_url, init) => {
        headers.push(init?.headers as Record<string, string>);
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
      log: { info: () => undefined, warn: () => undefined },
    });
    await send({ to: 'a@example.com', subject: 'S', text: 'T', idempotencyKey: 'reminder/u1' });
    await send({ to: 'a@example.com', subject: 'S', text: 'T' });
    expect(headers[0]?.['Idempotency-Key']).toBe('reminder/u1');
    expect(headers[1]).not.toHaveProperty('Idempotency-Key');
  });

  it('a busy service retries, a lost answer is unknown, never throws', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const refused = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: () => Promise.resolve(new Response('{}', { status: 429 })),
      log,
    });
    expect(await refused({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('retry');
    const offline = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: () => Promise.reject(new Error('offline')),
      log,
    });
    expect(await offline({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('unknown');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe('createResendSender status mapping', () => {
  it.each([
    [200, 'sent'],
    [401, 'rejected'],
    [403, 'rejected'],
    [422, 'rejected'],
    [429, 'retry'],
    [503, 'retry'],
  ] as const)('HTTP %i is %s, and the key is never logged', async (status, outcome) => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const send = createResendSender({
      apiKey: 're_secret_key',
      from: 'f',
      fetch: () => Promise.resolve(new Response('{}', { status })),
      log,
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe(outcome);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toContain('re_secret');
  });
});
