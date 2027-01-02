import { describe, expect, it, vi } from 'vitest';

import { connectLineEmail, GET_APP_URL, getAppEmail } from './first-hour-emails';
import { createResendSender } from './providers/resend';
import { createZeptoMailSender } from './providers/zeptomail';

const EM_DASH = String.fromCodePoint(0x2014);

/** Nothing in an address may say who opened the email. */
const pictures = (html: string) => [...html.matchAll(/<img src="([^"]*)"/g)].map((m) => m[1]);

describe('the emails of the first hour', () => {
  it('get the app: one button to the store buttons, one fixed picture, no scripts', () => {
    const email = getAppEmail();
    expect(email.subject).toBe('Your Twring app is one tap away');
    expect(email.text).toContain(`Get the app: ${GET_APP_URL}`);
    expect([...email.html.matchAll(/<a /g)]).toHaveLength(1);
    expect(email.html).toContain(`href="${GET_APP_URL}"`);
    expect(pictures(email.html)).toEqual(['https://twring.com/email/twring-mark.png']);
    expect(email.html).not.toMatch(/<script|<style|url\(/);
    expect(email.html + email.text).not.toContain(EM_DASH);
  });

  it('the short line, as approved', () => {
    const line = 'Set up Twring: read twring.com/go/K7QM-2P9X';
    const email = connectLineEmail('claude-code', 'short', line);
    expect(email.subject).toBe('Your Twring line for Claude Code');
    expect(email.text).toBe(
      `On your computer, open Claude Code and type this:\n\n${line}\n\nIt stops working 10 minutes after Twring showed it. If that happens, open Twring, make a new one and email it again.`,
    );
    // Whole once the tags are gone: that is what a copy gives.
    expect(email.html.replace(/<[^>]*>/g, '')).toContain(line);
    expect(email.html).toContain('href="https://twring.com/go/K7QM-2P9X"');
    expect(pictures(email.html)).toHaveLength(1);
    expect(email.html).not.toContain(EM_DASH);
    expect(connectLineEmail('hermes', 'short', line).text).toContain(
      'In the chat you use with Hermes, type this:',
    );
  });

  it('the long message keeps its command whole in both parts', () => {
    const email = connectLineEmail(undefined, 'long', 'a && b\n\nc <d>');
    expect(email.subject).toBe('Your Twring message for your agent');
    expect(email.text).toContain('a && b\n\nc <d>');
    expect(email.html).toContain('a &amp;&amp; b<br><br>c &lt;d&gt;');
    expect(email.html).not.toContain('<a ');
  });

  it('both providers get the laid out part, and ZeptoMail is told not to track', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}')));
    const options = {
      apiKey: 'k',
      from: 'hello@example.com',
      fetch: fetchMock,
      log: { info: vi.fn(), warn: vi.fn() },
    };
    const email = { to: 'a@example.com', subject: 'S', text: 'T', html: '<p>T</p>' };
    await createZeptoMailSender(options)(email);
    await createResendSender(options)(email);
    const [zepto, resend] = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>,
    );
    expect(zepto).toMatchObject({
      textbody: 'T',
      htmlbody: '<p>T</p>',
      track_clicks: false,
      track_opens: false,
    });
    expect(resend).toMatchObject({ text: 'T', html: '<p>T</p>' });
  });
});
