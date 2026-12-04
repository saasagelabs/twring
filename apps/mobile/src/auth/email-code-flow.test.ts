import { describe, expect, it, vi } from 'vitest';

import {
  cleanCode,
  createEmailCodeFlow,
  EMAIL_FORMAT_COPY,
  emailCodeActions,
  isEmailLike,
  NOT_READY_COPY,
  RESEND_AFTER_MS,
} from './email-code-flow';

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
    await flow.submitEmail('nope@x.co');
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

describe('emailCodeActions', () => {
  it('passes a successful send and sign-in through as success, not as "not ready"', async () => {
    const controller = {
      sendEmailCode: vi.fn().mockResolvedValue(undefined),
      verifyEmailCode: vi.fn().mockResolvedValue(undefined),
    };
    const actions = emailCodeActions(() => controller);
    await expect(actions.send('a@x.co')).resolves.toBeUndefined();
    await expect(actions.verify('a@x.co', '123456')).resolves.toBeUndefined();
    expect(controller.sendEmailCode).toHaveBeenCalledWith('a@x.co');
    expect(controller.verifyEmailCode).toHaveBeenCalledWith('a@x.co', '123456');
  });

  it('passes a failure message through', async () => {
    const controller = {
      sendEmailCode: vi.fn().mockResolvedValue('Too many tries.'),
      verifyEmailCode: vi.fn().mockResolvedValue('That code did not work.'),
    };
    const actions = emailCodeActions(() => controller);
    await expect(actions.send('a@x.co')).resolves.toBe('Too many tries.');
    await expect(actions.verify('a@x.co', '1')).resolves.toBe('That code did not work.');
  });

  it('says sign-in is not ready only when there is no sign-in', async () => {
    const actions = emailCodeActions(() => undefined);
    await expect(actions.send('a@x.co')).resolves.toBe(NOT_READY_COPY);
    await expect(actions.verify('a@x.co', '123456')).resolves.toBe(NOT_READY_COPY);
  });

  it('moves the flow to the code step after a real send', async () => {
    const controller = {
      sendEmailCode: vi.fn().mockResolvedValue(undefined),
      verifyEmailCode: vi.fn().mockResolvedValue(undefined),
    };
    const flow = createEmailCodeFlow({ ...emailCodeActions(() => controller), now: () => 0 });
    await flow.submitEmail('a@x.co');
    expect(flow.state()).toMatchObject({ step: 'code', email: 'a@x.co' });
    expect(flow.state().error).toBeUndefined();
  });
});

describe('email format', () => {
  it('checks the address before sending', async () => {
    const send = vi.fn(() => Promise.resolve(undefined));
    const flow = createEmailCodeFlow({ send, verify: vi.fn(), now: () => 0 });
    await flow.submitEmail('name@example');
    expect(send).not.toHaveBeenCalled();
    expect(flow.state()).toMatchObject({ step: 'email', error: EMAIL_FORMAT_COPY });
    await flow.submitEmail(' Name@Example.com ');
    expect(send).toHaveBeenCalledWith(' Name@Example.com ');
  });
  it('reads common addresses as email', () => {
    expect(isEmailLike('a@b.co')).toBe(true);
    expect(isEmailLike('first.last+tag@mail.example.org')).toBe(true);
    expect(isEmailLike('a b@c.co')).toBe(false);
    expect(isEmailLike('@c.co')).toBe(false);
    expect(isEmailLike('')).toBe(false);
  });
  it('keeps exactly 6 digits from a pasted code', () => {
    expect(cleanCode('123 456')).toBe('123456');
    expect(cleanCode('1234567')).toBe('123456');
  });
});
