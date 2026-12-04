import { describe, expect, it, vi } from 'vitest';

import { createEmailSender } from '../email/sender';
import { createOwnerAlert } from './owner-alert';

const log = () => ({ info: vi.fn(), warn: vi.fn() });
const from = 'Twring alerts <alerts@saasage.in>';

/** The owner alert over the shared Resend sender, with a fake fetch (as main.ts wires it). */
function alertWith(options: {
  fetch: typeof fetch;
  log: ReturnType<typeof log>;
  now?: () => number;
}) {
  const send = createEmailSender('resend', {
    apiKey: 'secret-resend-key',
    from,
    fetch: options.fetch,
    log: options.log,
  });
  return createOwnerAlert({
    send,
    to: 'owner@example.com',
    log: options.log,
    ...(options.now !== undefined && { now: options.now }),
  });
}

describe('createOwnerAlert', () => {
  it('emails the owner through the shared sender with the subject and text', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    await alertWith({ fetch: send, log: log() })('Busy day', 'Details');
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(init?.body as string)).toEqual({
      from,
      to: ['owner@example.com'],
      subject: 'Busy day',
      text: 'Details',
    });
  });

  it('sends one email per subject per UTC day', async () => {
    let now = Date.parse('2026-10-21T10:00:00Z');
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const alert = alertWith({ fetch: send, log: log(), now: () => now });
    await alert('Busy day', 'a');
    await alert('Busy day', 'b');
    await alert('Disk filling', 'c');
    expect(send).toHaveBeenCalledTimes(2);
    now = Date.parse('2026-10-22T01:00:00Z');
    await alert('Busy day', 'd');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('tries again on the next trigger after a failed send, then stops once one is sent', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    const alert = alertWith({ fetch: send, log: log() });
    expect(await alert('Busy day', 'a')).toBe(false);
    expect(await alert('Busy day', 'b')).toBe(true);
    expect(await alert('Busy day', 'c')).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('logs and swallows a failed send', async () => {
    const logger = log();
    const failing = vi.fn<typeof fetch>().mockRejectedValue(new Error('network'));
    await expect(alertWith({ fetch: failing, log: logger })('Busy day', 'x')).resolves.toBe(false);
    const refused = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 500 }));
    expect(await alertWith({ fetch: refused, log: logger })('Busy day', 'x')).toBe(false);
    // The sender logs the failure, and the alert logs that it did not go.
    expect(logger.warn).toHaveBeenCalledTimes(4);
  });
});

describe('createOwnerAlert repeatAfterMs (review: a second outage the same day)', () => {
  it('sends the same subject again once the repeat time has passed', async () => {
    let now = Date.parse('2026-10-21T09:00:00Z');
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const alert = alertWith({ fetch: send, log: log(), now: () => now });
    await alert('Twring: calls failing', 'x', { repeatAfterMs: 60 * 60_000 });
    now += 30 * 60_000;
    await alert('Twring: calls failing', 'x', { repeatAfterMs: 60 * 60_000 });
    expect(send).toHaveBeenCalledTimes(1);
    now += 31 * 60_000;
    await alert('Twring: calls failing', 'x', { repeatAfterMs: 60 * 60_000 });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('createOwnerAlert over any sender', () => {
  it('a lost answer releases the claim like retry: a rare copy beats a missed alert', async () => {
    const send = vi.fn().mockResolvedValueOnce('unknown').mockResolvedValue('sent');
    const alert = createOwnerAlert({ send, to: 'owner@example.com', log: log() });
    expect(await alert('Busy day', 'a')).toBe(false);
    expect(await alert('Busy day', 'b')).toBe(true);
    await alert('Busy day', 'c');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('works with ZeptoMail too', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 201 }));
    const send = createEmailSender('zeptomail', {
      apiKey: 'k',
      from,
      fetch: fetchMock,
      log: log(),
    });
    const alert = createOwnerAlert({ send, to: 'owner@example.com', log: log() });
    expect(await alert('Busy day', 'a')).toBe(true);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.zeptomail.in/v1.1/email');
  });
});
