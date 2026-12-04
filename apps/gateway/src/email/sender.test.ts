import { describe, expect, it, vi } from 'vitest';

import { createEmailSender, outcomeForThrown } from './sender';

describe('createEmailSender', () => {
  it.each([
    ['resend', 'https://api.resend.com/emails'],
    ['zeptomail', 'https://api.zeptomail.in/v1.1/email'],
  ] as const)('%s sends through its own API', async (provider, url) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200 }));
    const send = createEmailSender(provider, {
      apiKey: 'k',
      from: 'hello@twring.com',
      fetch: fetchMock,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await send({ to: 'a@example.com', subject: 'S', text: 'T' });
    expect(fetchMock.mock.calls[0]![0]).toBe(url);
  });
});

const fetchFailed = (cause: Error & { code?: string }) =>
  Object.assign(new TypeError('fetch failed'), { cause });
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

describe('outcomeForThrown', () => {
  it.each([
    ['a timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['a reset after the request was written', fetchFailed(coded('ECONNRESET'))],
    ['a closed socket', fetchFailed(coded('UND_ERR_SOCKET', 'other side closed'))],
    ['"other side closed" without a code', fetchFailed(new Error('other side closed'))],
  ])('%s is unknown: the email may have gone', (_name, error) => {
    expect(outcomeForThrown(error)).toBe('unknown');
  });

  it('an aborted timeout signal is unknown whatever the error says', () => {
    const signal = AbortSignal.abort(new DOMException('t', 'TimeoutError'));
    expect(outcomeForThrown(new Error('aborted'), signal)).toBe('unknown');
  });

  it.each([
    ['ENOTFOUND', fetchFailed(coded('ENOTFOUND'))],
    ['EAI_AGAIN', fetchFailed(coded('EAI_AGAIN'))],
    ['ECONNREFUSED', fetchFailed(coded('ECONNREFUSED'))],
    ['ENETUNREACH', fetchFailed(coded('ENETUNREACH'))],
    ['an expired certificate', fetchFailed(coded('CERT_HAS_EXPIRED'))],
    ['a wrong-host certificate', fetchFailed(coded('ERR_TLS_CERT_ALTNAME_INVALID'))],
    ['a redirect', fetchFailed(new Error('unexpected redirect'))],
  ])('%s is retry: the request never left', (_name, error) => {
    expect(outcomeForThrown(error)).toBe('retry');
  });
});
