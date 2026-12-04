import { describe, expect, it, vi } from 'vitest';

import { createEmailSender } from './sender';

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
