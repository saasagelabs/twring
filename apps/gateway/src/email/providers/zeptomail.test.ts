import { describe, expect, it, vi } from 'vitest';

import { createZeptoMailSender, parseMailbox, ZEPTOMAIL_URL } from './zeptomail';

const quietLog = () => ({ info: vi.fn(), warn: vi.fn() });

describe('createZeptoMailSender', () => {
  it('posts one email in ZeptoMail shape with the Zoho-enczapikey header', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"message":"OK"}', { status: 201 }));
    const send = createZeptoMailSender({
      apiKey: 'zepto-key',
      from: 'Twring <hello@twring.com>',
      fetch: fetchMock,
      log: quietLog(),
    });
    expect(
      await send({
        to: 'a@example.com',
        subject: 'S',
        text: 'T',
        replyTo: 'support@twring.com',
        idempotencyKey: 'ignored',
      }),
    ).toBe('sent');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(ZEPTOMAIL_URL);
    expect(ZEPTOMAIL_URL).toBe('https://api.zeptomail.in/v1.1/email');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Zoho-enczapikey zepto-key',
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      from: { address: 'hello@twring.com', name: 'Twring' },
      to: [{ email_address: { address: 'a@example.com' } }],
      subject: 'S',
      textbody: 'T',
      reply_to: [{ address: 'support@twring.com' }],
    });
  });

  it.each([
    [200, 'sent'],
    [201, 'sent'],
    [400, 'rejected'],
    [401, 'rejected'],
    [403, 'rejected'],
    [429, 'retry'],
    [500, 'unknown'],
    [502, 'unknown'],
    [503, 'unknown'],
    [504, 'unknown'],
  ] as const)('HTTP %i is %s, and the key is never logged', async (status, outcome) => {
    const log = quietLog();
    const send = createZeptoMailSender({
      apiKey: 'zepto-secret-key',
      from: 'hello@twring.com',
      fetch: () => Promise.resolve(new Response('{}', { status })),
      log,
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe(outcome);
    expect(JSON.stringify([log.info.mock.calls, log.warn.mock.calls])).not.toContain(
      'zepto-secret',
    );
  });

  it('a lost answer is unknown (it may have been delivered), never throws', async () => {
    const log = quietLog();
    const send = createZeptoMailSender({
      apiKey: 'k',
      from: 'hello@twring.com',
      fetch: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      log,
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('unknown');
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a request that never left (DNS failure) is retry', async () => {
    const send = createZeptoMailSender({
      apiKey: 'k',
      from: 'hello@twring.com',
      fetch: () =>
        Promise.reject(
          Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
          }),
        ),
      log: quietLog(),
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('retry');
  });

  const errorBody = (code: string) =>
    JSON.stringify({
      error: {
        code: 'TM_4001',
        details: [{ code, message: 'about person@example.com', target: 'to' }],
        message: 'Access Denied',
      },
    });

  it.each(['SMI_115', 'LE_101', 'LE_102', 'SM_133', 'SM_128', 'SERR_157', 'SERR_156', 'AE_101'])(
    'a 4xx with quota, credit, review or auth sub-code %s is retry, logging the code only',
    async (code) => {
      const log = quietLog();
      const send = createZeptoMailSender({
        apiKey: 'zepto-secret-key',
        from: 'hello@twring.com',
        fetch: () => Promise.resolve(new Response(errorBody(code), { status: 400 })),
        log,
      });
      expect(await send({ to: 'person@example.com', subject: 'S', text: 'T' })).toBe('retry');
      const logged = JSON.stringify(log.warn.mock.calls);
      expect(logged).toContain(code);
      expect(logged).not.toContain('person@example.com');
      expect(logged).not.toContain('zepto-secret');
    },
  );

  it.each([
    ['another sub-code', errorBody('TM_3201')],
    ['an unparsable body', 'not json'],
    ['an unexpected shape', '{"error":"nope"}'],
    ['a body past 16 KB', errorBody('SMI_115') + ' '.repeat(17 * 1024)],
  ])('a plain 400 with %s is rejected', async (_name, body) => {
    const send = createZeptoMailSender({
      apiKey: 'k',
      from: 'hello@twring.com',
      fetch: () => Promise.resolve(new Response(body, { status: 400 })),
      log: quietLog(),
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('rejected');
  });

  it('a send that hangs past timeoutMs is aborted and reports unknown', async () => {
    const log = quietLog();
    const send = createZeptoMailSender({
      apiKey: 'k',
      from: 'hello@twring.com',
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason as Error));
        }),
      log,
    });
    expect(await send({ to: 'a@example.com', subject: 'S', text: 'T' })).toBe('unknown');
  });
});

describe('parseMailbox', () => {
  it('reads Name <address>, quoted names and bare addresses', () => {
    expect(parseMailbox('Twring <hello@twring.com>')).toEqual({
      address: 'hello@twring.com',
      name: 'Twring',
    });
    expect(parseMailbox('"Twring alerts" <a@b.co>')).toEqual({
      address: 'a@b.co',
      name: 'Twring alerts',
    });
    expect(parseMailbox(' a@b.co ')).toEqual({ address: 'a@b.co' });
  });
});
