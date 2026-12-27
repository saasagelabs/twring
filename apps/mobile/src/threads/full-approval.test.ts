import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { FullApproval, type FullApprovalOptions } from './full-approval';

const TEXT = 'rm -rf /srv/old && restart';
const unread = () => new ApiError('http', 'approval_unread', undefined, undefined, 409);

function open(more: Partial<FullApprovalOptions> = {}) {
  const load = vi.fn<FullApprovalOptions['load']>(() => Promise.resolve(TEXT));
  const decide = vi.fn<FullApprovalOptions['decide']>(() => Promise.resolve('allowed'));
  const session = new FullApproval({ chars: TEXT.length, load, decide, ...more });
  return { session, load, decide };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('Allow only for text that was loaded in full and drawn', () => {
  it('is refused while loading and until the last piece is drawn', async () => {
    const { session, decide } = open();
    const loading = session.open();
    await session.allow();
    await loading;
    expect(session.getView()).toMatchObject({ step: 'text', pieces: [TEXT], drawn: false });
    await session.allow();
    expect(decide).not.toHaveBeenCalled();
    session.drawn();
    await session.allow();
    expect(decide).toHaveBeenCalledExactlyOnceWith('approve');
  });

  it.each([
    ['shorter', TEXT.slice(1)],
    ['longer', `${TEXT}!`],
  ])('a text %s than the card says is a failed load; Deny still works', async (_n, text) => {
    const { session, decide } = open({ load: () => Promise.resolve(text) });
    await session.open();
    expect(session.getView()).toEqual({ step: 'failed' });
    session.drawn();
    await session.allow();
    expect(decide).not.toHaveBeenCalled();
    await session.deny();
    expect(decide).toHaveBeenCalledExactlyOnceWith('deny');
  });

  it('a card that does not say its length is never allowed', async () => {
    const { session, decide } = open({ chars: undefined });
    await session.open();
    session.drawn();
    await session.allow();
    expect(session.getView().step).toBe('failed');
    expect(decide).not.toHaveBeenCalled();
  });

  it('a failed load can be tried again', async () => {
    const { session, load } = open();
    load.mockRejectedValueOnce(new ApiError('network'));
    await session.open();
    expect(session.getView()).toEqual({ step: 'failed' });
    await session.load();
    expect(session.getView().step).toBe('text');
  });

  it('is refused once the card no longer waits', async () => {
    const { session, decide } = open();
    await session.open();
    session.drawn();
    session.expect(undefined);
    await session.allow();
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('answers', () => {
  it('sends one Allow however often it is pressed, and nothing else meanwhile', async () => {
    let answer: (status: 'allowed') => void = () => undefined;
    const decide = vi.fn<FullApprovalOptions['decide']>(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const { session } = open({ decide });
    await session.open();
    session.drawn();
    const sending = session.allow();
    await session.allow();
    await session.deny();
    expect(decide).toHaveBeenCalledOnce();
    expect(session.getView().sending).toBe('approve');
    answer('allowed');
    await sending;
    expect(session.answeredHere('allowed')).toBe(true);
    expect(session.answeredHere('denied')).toBe(false);
  });

  it('a failed answer says so and can be sent again, with the text still there', async () => {
    const { session, decide } = open();
    await session.open();
    session.drawn();
    decide.mockRejectedValueOnce(new ApiError('timeout'));
    await session.allow();
    expect(session.getView()).toMatchObject({ step: 'text', drawn: true, error: 'send' });
    await session.allow();
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('approval_unread loads and shows the text again before Allow comes back', async () => {
    const { session, load, decide } = open();
    await session.open();
    session.drawn();
    decide.mockRejectedValueOnce(unread());
    await session.allow();
    expect(load).toHaveBeenCalledTimes(2);
    expect(session.getView()).toMatchObject({ step: 'text', drawn: false, error: 'unread' });
  });

  it('a request whose time is over shows that, and drops the text', async () => {
    const { session, decide } = open();
    await session.open();
    session.drawn();
    decide.mockResolvedValueOnce('pending');
    await session.allow();
    expect(session.getView().step).toBe('over');
    expect(JSON.stringify(session)).not.toContain('rm -rf');
    const late = open({ load: () => Promise.resolve(undefined) });
    await late.session.open();
    expect(late.session.getView()).toEqual({ step: 'over' });
  });

  it('Deny works while the text still loads, and the load does not undo it', async () => {
    let arrive: (text: string) => void = () => undefined;
    const { session, decide } = open({ load: () => new Promise((resolve) => (arrive = resolve)) });
    const loading = session.open();
    decide.mockReturnValueOnce(new Promise(() => undefined));
    void session.deny();
    arrive(TEXT);
    await loading;
    expect(session.getView()).toMatchObject({ step: 'text', sending: 'deny' });
    session.drawn();
    await session.allow();
    expect(decide).toHaveBeenCalledExactlyOnceWith('deny');
  });
});

describe('closing', () => {
  it('drops the text, answers nothing, and stops a load on its way', async () => {
    const { session, decide } = open();
    await session.open();
    session.close();
    expect(JSON.stringify(session)).not.toContain('rm -rf');
    let signal: AbortSignal | undefined;
    let arrive: (text: string) => void = () => undefined;
    const slow = open({
      load: (s) => {
        signal = s;
        return new Promise((resolve) => (arrive = resolve));
      },
    });
    const loading = slow.session.open();
    slow.session.close();
    expect(signal?.aborted).toBe(true);
    arrive(TEXT);
    await loading;
    expect(JSON.stringify(slow.session)).not.toContain('rm -rf');
    expect(decide).not.toHaveBeenCalled();
    expect(slow.decide).not.toHaveBeenCalled();
  });

  it('an unread answer after closing loads nothing', async () => {
    let refuse: (cause: unknown) => void = () => undefined;
    const { session, load } = open({
      decide: () => new Promise((_resolve, reject) => (refuse = reject)),
    });
    await session.open();
    session.drawn();
    void session.allow();
    session.close();
    refuse(unread());
    await settle();
    expect(load).toHaveBeenCalledOnce();
  });
});
