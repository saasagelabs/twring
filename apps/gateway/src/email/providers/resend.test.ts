import { describe, expect, it, vi } from 'vitest';

import { MemoryCollection } from '../../store/collection';
import { NoAgentReminder, type NoAgentReminderRecord } from '../no-agent-reminder';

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

  it('a busy service retries, a lost answer without a key is still retry (as before ZeptoMail), never throws', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const refused = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: () => Promise.resolve(new Response('{}', { status: 429 })),
      log,
    });
    expect(await refused({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('retry');
    const timedOut = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      log,
    });
    expect(await timedOut({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('retry');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a timeout', new DOMException('timed out', 'TimeoutError')],
    [
      'a reset',
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }),
    ],
  ])('%s with an idempotency key is retry: Resend drops the repeat', async (_name, error) => {
    const send = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: () => Promise.reject(error),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    // Without a key it is retry too, so the keyless feedback digest is resent as on main.
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('retry');
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T', idempotencyKey: 'k' })).toBe(
      'retry',
    );
  });

  it('a reminder whose first send timed out is retried with the same key and settles once', async () => {
    let now = Date.parse('2026-11-18T10:00:00.000Z');
    const keys: (string | undefined)[] = [];
    const send = createResendSender({
      apiKey: 'key',
      from: 'f',
      fetch: (_url, init) => {
        keys.push((init?.headers as Record<string, string>)['Idempotency-Key']);
        return keys.length === 1
          ? Promise.reject(new DOMException('timed out', 'TimeoutError'))
          : Promise.resolve(new Response('{}', { status: 200 }));
      },
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const records = new MemoryCollection<NoAgentReminderRecord>();
    const reminder = new NoAgentReminder({
      records,
      hasAgent: () => Promise.resolve(false),
      hasCalled: () => Promise.resolve(false),
      send,
      now: () => new Date(now),
    });
    await reminder.seen('u1', 'person@example.com');
    now += 24 * 60 * 60_000;
    await reminder.run();
    expect((await records.read())[0]?.outcome).toBeUndefined();
    now += 60 * 60_000;
    await reminder.run();
    now += 60 * 60_000;
    await reminder.run();
    expect(keys).toEqual(['no-agent-reminder/u1', 'no-agent-reminder/u1']);
    expect((await records.read())[0]).toMatchObject({ outcome: 'sent' });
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
