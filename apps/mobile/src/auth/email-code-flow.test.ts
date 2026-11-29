import { describe, expect, it, vi } from 'vitest';

import { cleanCode, createEmailCodeFlow, RESEND_AFTER_MS } from './email-code-flow';

describe('email code flow', () => {
  it('moves to the code step after the email is sent, with a 60 s resend wait', async () => {
    let t = 0;
    const flow = createEmailCodeFlow({
      send: vi.fn().mockResolvedValue(undefined),
      verify: vi.fn(),
      now: () => t,
    });
    await flow.submitEmail('a@x.co');
    expect(flow.state()).toMatchObject({
      step: 'code',
      email: 'a@x.co',
      resendInMs: RESEND_AFTER_MS,
    });
    t = 30_000;
    expect(flow.state().resendInMs).toBe(30_000);
  });
  it('stays on the email step with the copy when sending fails', async () => {
    const flow = createEmailCodeFlow({
      send: vi.fn().mockResolvedValue('Enter a valid email address.'),
      verify: vi.fn(),
      now: () => 0,
    });
    await flow.submitEmail('nope');
    expect(flow.state()).toMatchObject({ step: 'email', error: 'Enter a valid email address.' });
  });
  it('resend is refused before 60 s and allowed after', async () => {
    let t = 0;
    const send = vi.fn().mockResolvedValue(undefined);
    const flow = createEmailCodeFlow({ send, verify: vi.fn(), now: () => t });
    await flow.submitEmail('a@x.co');
    await flow.resend();
    expect(send).toHaveBeenCalledTimes(1);
    t = RESEND_AFTER_MS;
    await flow.resend();
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('a wrong code shows the copy and keeps the code step', async () => {
    const flow = createEmailCodeFlow({
      send: vi.fn().mockResolvedValue(undefined),
      verify: vi
        .fn()
        .mockResolvedValue("That code didn't work. Check the newest email, or send a new code."),
      now: () => 0,
    });
    await flow.submitEmail('a@x.co');
    await flow.submitCode('111111');
    expect(flow.state()).toMatchObject({
      step: 'code',
      error: expect.stringContaining("didn't work") as string,
    });
  });
  it('ignores a second submit while busy', async () => {
    let finish!: (v: undefined) => void;
    const send = vi.fn(() => new Promise<undefined>((r) => (finish = r)));
    const flow = createEmailCodeFlow({ send, verify: vi.fn(), now: () => 0 });
    const first = flow.submitEmail('a@x.co');
    await flow.submitEmail('a@x.co');
    finish(undefined);
    await first;
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('ignores a second code submit while busy', async () => {
    let finish!: (v: undefined) => void;
    const verify = vi.fn(() => new Promise<undefined>((r) => (finish = r)));
    const flow = createEmailCodeFlow({
      send: vi.fn().mockResolvedValue(undefined),
      verify,
      now: () => 0,
    });
    await flow.submitEmail('a@x.co');
    const first = flow.submitCode('123456');
    await flow.submitCode('123456');
    finish(undefined);
    await first;
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it('use a different email goes back with the field kept', async () => {
    const flow = createEmailCodeFlow({
      send: vi.fn().mockResolvedValue(undefined),
      verify: vi.fn(),
      now: () => 0,
    });
    await flow.submitEmail('a@x.co');
    flow.changeEmail();
    expect(flow.state()).toMatchObject({ step: 'email', email: 'a@x.co' });
  });
});

describe('cleanCode', () => {
  it('keeps the first 6 digits of a pasted code', () => {
    expect(cleanCode('123 456')).toBe('123456');
    expect(cleanCode('12-34-56')).toBe('123456');
    expect(cleanCode('1234567')).toBe('123456');
  });
});
