import { describe, expect, it, vi } from 'vitest';

import { loadRelayEnv, relayEmailApiKey } from './config';
import {
  createRelayEmailSender,
  createZeptoMailSender,
  parseMailbox,
  ZEPTOMAIL_URL,
} from './email';

const KEY = 'zepto-secret-key-123';

function recordingLog() {
  const lines: string[] = [];
  return {
    lines,
    log: {
      info: (obj: object, msg: string) => lines.push(JSON.stringify(obj) + msg),
      warn: (obj: object, msg: string) => lines.push(JSON.stringify(obj) + msg),
    },
  };
}

const message = { to: 'a@example.com', subject: 'Hi', text: 'Body' };

describe('createZeptoMailSender', () => {
  it('sends the ZeptoMail request shape and resolves sent', async () => {
    const { log, lines } = recordingLog();
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 201 })));
    const sender = createZeptoMailSender({
      apiKey: KEY,
      from: 'Twring <ring@twring.com>',
      fetch: fetchMock,
      log,
    });
    await expect(sender.send(message)).resolves.toBe('sent');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ZEPTOMAIL_URL);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Zoho-enczapikey ${KEY}`);
    expect(JSON.parse(init.body as string)).toEqual({
      from: { address: 'ring@twring.com', name: 'Twring' },
      to: [{ email_address: { address: 'a@example.com' } }],
      subject: 'Hi',
      textbody: 'Body',
    });
    expect(lines.join()).not.toContain(KEY);
    expect(lines.join()).not.toContain('a@example.com');
  });

  it.each([
    [400, 'rejected'],
    [401, 'rejected'],
    [429, 'retry'],
    [500, 'retry'],
    [503, 'retry'],
  ])('maps status %i to %s', async (status, outcome) => {
    const { log, lines } = recordingLog();
    const sender = createZeptoMailSender({
      apiKey: KEY,
      from: 'ring@twring.com',
      fetch: (() => Promise.resolve(new Response('{}', { status }))),
      log,
    });
    await expect(sender.send(message)).resolves.toBe(outcome);
    expect(lines.join()).not.toContain(KEY);
  });

  it('a network failure is retry', async () => {
    const { log, lines } = recordingLog();
    const sender = createZeptoMailSender({
      apiKey: KEY,
      from: 'ring@twring.com',
      fetch: (() => Promise.reject(new Error(`boom ${KEY}`))),
      log,
    });
    await expect(sender.send(message)).resolves.toBe('retry');
    expect(lines.join()).not.toContain(KEY);
  });
});

describe('createRelayEmailSender', () => {
  it('picks ZeptoMail or Resend by provider, and skips without a key', async () => {
    const urls: string[] = [];
    const fetchMock = ((url: string) => {
      urls.push(url);
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as unknown as typeof fetch;
    const { log, lines } = recordingLog();
    const from = 'Twring <ring@twring.com>';
    await createRelayEmailSender({
      provider: 'zeptomail',
      apiKey: KEY,
      from,
      fetch: fetchMock,
      log,
    }).send(message);
    await createRelayEmailSender({
      provider: 'resend',
      apiKey: KEY,
      from,
      fetch: fetchMock,
      log,
    }).send(message);
    expect(urls).toEqual([ZEPTOMAIL_URL, 'https://api.resend.com/emails']);
    const skipped = createRelayEmailSender({
      provider: 'zeptomail',
      apiKey: undefined,
      from,
      fetch: fetchMock,
      log,
    });
    await expect(skipped.send(message)).resolves.toBe('rejected');
    expect(urls).toHaveLength(2);
    expect(lines.some((line) => line.includes('email_skipped'))).toBe(true);
  });
});

describe('relayEmailApiKey', () => {
  it('falls back to the Resend key only for resend', () => {
    expect(relayEmailApiKey({ RELAY_EMAIL_PROVIDER: 'resend', RELAY_RESEND_API_KEY: 'r' })).toBe(
      'r',
    );
    expect(
      relayEmailApiKey({ RELAY_EMAIL_PROVIDER: 'zeptomail', RELAY_RESEND_API_KEY: 'r' }),
    ).toBeUndefined();
    expect(
      relayEmailApiKey({
        RELAY_EMAIL_PROVIDER: 'zeptomail',
        RELAY_EMAIL_API_KEY: 'z',
        RELAY_RESEND_API_KEY: 'r',
      }),
    ).toBe('z');
  });

  it('defaults the provider to resend and needs the chosen key outside development', () => {
    const base = {
      RELAY_ENV: 'production',
      RELAY_FREE_UNTIL: '2027-06-30',
      RELAY_ADMIN_TOKEN: 'a'.repeat(40),
      RELAY_PUBLIC_URL: 'https://relay.example.com',
    };
    const ok = loadRelayEnv({ ...base, RELAY_RESEND_API_KEY: 're_x' });
    expect(ok.RELAY_EMAIL_PROVIDER).toBe('resend');
    expect(() =>
      loadRelayEnv({ ...base, RELAY_EMAIL_PROVIDER: 'zeptomail', RELAY_RESEND_API_KEY: 're_x' }),
    ).toThrow(/RELAY_EMAIL_API_KEY/);
    expect(
      loadRelayEnv({ ...base, RELAY_EMAIL_PROVIDER: 'zeptomail', RELAY_EMAIL_API_KEY: 'z' })
        .RELAY_EMAIL_PROVIDER,
    ).toBe('zeptomail');
  });
});

describe('parseMailbox', () => {
  it('splits a name and address', () => {
    expect(parseMailbox('"Twring" <ring@twring.com>')).toEqual({
      address: 'ring@twring.com',
      name: 'Twring',
    });
    expect(parseMailbox('ring@twring.com')).toEqual({ address: 'ring@twring.com' });
  });
});
