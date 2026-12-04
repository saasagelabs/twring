import { beforeEach, describe, expect, it, vi } from 'vitest';

const getAccess = vi.fn();
vi.mock('../api', () => ({
  twringApi: () => ({ getAccess }),
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));

const memory: { member: string | undefined } = { member: undefined };
vi.mock('./memory', () => ({
  rememberedMember: () => Promise.resolve(memory.member),
  rememberMember: (userId: string | undefined) => {
    memory.member = userId;
    return Promise.resolve();
  },
}));

import { ApiError } from '../api/client';
import {
  checkAccess,
  getAccessState,
  markNotInvited,
  clearOpenTimer,
  formatOpensAt,
  recheckAccess,
  resetAccess,
} from './store';

const alice = { status: 'signed_in', userId: 'alice', email: 'alice@example.com' } as const;
const bob = { status: 'signed_in', userId: 'bob', email: 'bob@example.com' } as const;

beforeEach(() => {
  getAccess.mockReset();
  resetAccess({ status: 'signed_out' });
  memory.member = undefined;
});

describe('access store', () => {
  it('checks a member once per signed-in user', async () => {
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    await checkAccess(alice);
    expect(getAccess).toHaveBeenCalledOnce();
    expect(getAccessState()).toEqual({ status: 'member' });
  });

  it('keeps the email when full', async () => {
    getAccess.mockResolvedValue({ member: false, email: alice.email });
    await checkAccess(alice);
    expect(getAccessState()).toEqual({ status: 'full', email: alice.email });
  });

  it('accepts the client 404 compatibility result as a member', async () => {
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    expect(getAccessState().status).toBe('member');
  });

  it('shows error and allows a retry', async () => {
    getAccess
      .mockRejectedValueOnce(new ApiError('network'))
      .mockResolvedValueOnce({ member: true });
    await checkAccess(alice);
    expect(getAccessState()).toEqual({ status: 'error' });
    await checkAccess();
    expect(getAccessState()).toEqual({ status: 'member' });
  });

  it('ends a stalled check after eight seconds', async () => {
    vi.useFakeTimers();
    try {
      getAccess.mockImplementation(() => new Promise(() => undefined));
      const pending = checkAccess(alice);
      await vi.advanceTimersByTimeAsync(8_000);
      await pending;
      expect(getAccessState()).toEqual({ status: 'error' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets disabled auth through without a request', async () => {
    await checkAccess({ status: 'disabled' });
    expect(getAccessState()).toEqual({ status: 'member' });
    expect(getAccess).not.toHaveBeenCalled();
  });

  it('resets on sign-out and user change', async () => {
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    resetAccess(bob);
    expect(getAccessState()).toEqual({ status: 'unknown' });
    await checkAccess(bob);
    expect(getAccess).toHaveBeenCalledTimes(2);
    expect(getAccessState()).toEqual({ status: 'member' });
    resetAccess({ status: 'signed_out' });
    expect(getAccessState()).toEqual({ status: 'unknown' });
  });

  it('moves a revoked member to the full screen', async () => {
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    markNotInvited();
    expect(getAccessState()).toEqual({ status: 'full', email: alice.email });
  });

  it('lets the place check decide when another request is turned away during it', async () => {
    // Right after sign-in, another request can reach the server a moment before this check
    // gives the person a place. Its "no place" must not override the check's answer.
    let answer: (value: { member: boolean }) => void = () => undefined;
    getAccess.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const pending = checkAccess(alice);
    markNotInvited();
    await vi.waitFor(() => expect(getAccess).toHaveBeenCalledOnce());
    answer({ member: true });
    await pending;
    expect(getAccessState()).toEqual({ status: 'member' });
  });

  it('ignores a turned-away request before the place check starts, then checks', async () => {
    resetAccess(alice);
    markNotInvited();
    expect(getAccessState()).toEqual({ status: 'unknown' });
    getAccess.mockResolvedValue({ member: true });
    await checkAccess();
    expect(getAccessState()).toEqual({ status: 'member' });
  });
});

describe('checking again from the waiting screen', () => {
  it('lets someone in once a place frees up, and remembers them', async () => {
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    getAccess.mockResolvedValueOnce({ member: true });
    await recheckAccess();
    expect(getAccessState()).toEqual({ status: 'member' });
    expect(memory.member).toBe('alice');
  });

  it('stays on the waiting screen without a loading flash when still full', async () => {
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    const seen: string[] = [];
    getAccess.mockImplementationOnce(() => {
      seen.push(getAccessState().status);
      return Promise.resolve({ member: false, email: alice.email });
    });
    await recheckAccess();
    expect(seen).toEqual(['full']);
    expect(getAccessState()).toEqual({ status: 'full', email: alice.email });
  });

  it('a failed check keeps the waiting screen', async () => {
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    getAccess.mockRejectedValueOnce(new ApiError('network'));
    await recheckAccess();
    expect(getAccessState().status).toBe('full');
  });

  it('asks once at a time, and only from the waiting screen', async () => {
    await recheckAccess();
    expect(getAccess).not.toHaveBeenCalled();
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    getAccess.mockResolvedValue({ member: false, email: alice.email });
    await Promise.all([recheckAccess(), recheckAccess()]);
    expect(getAccess).toHaveBeenCalledTimes(2);
  });

  it('a switch to another account asks for that account, not the old one', async () => {
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    getAccess.mockReturnValueOnce(new Promise(() => undefined));
    void recheckAccess();
    getAccess.mockResolvedValueOnce({ member: false, email: bob.email });
    await checkAccess(bob);
    getAccess.mockResolvedValueOnce({ member: true });
    await recheckAccess();
    expect(getAccessState()).toEqual({ status: 'member' });
    expect(memory.member).toBe('bob');
  });

  it('ignores an answer for an account that signed out meanwhile', async () => {
    getAccess.mockResolvedValueOnce({ member: false, email: alice.email });
    await checkAccess(alice);
    let answer: (value: unknown) => void = () => undefined;
    getAccess.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const pending = recheckAccess();
    resetAccess({ status: 'signed_out' });
    answer({ member: true });
    await pending;
    expect(getAccessState()).toEqual({ status: 'unknown' });
  });
});

describe('a member this phone remembers', () => {
  it('is remembered once confirmed, by the check or a re-check', async () => {
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    expect(memory.member).toBe('alice');
    resetAccess({ status: 'signed_out' });
    expect(memory.member).toBeUndefined();
    getAccess.mockResolvedValue({ member: false, email: bob.email });
    await checkAccess(bob);
    getAccess.mockResolvedValue({ member: true });
    await recheckAccess();
    expect(memory.member).toBe('bob');
  });

  it('goes straight in and stays in when the check fails', async () => {
    memory.member = 'alice';
    let fail: (error: Error) => void = () => undefined;
    getAccess.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const checking = checkAccess(alice);
    await vi.waitFor(() => expect(getAccessState()).toEqual({ status: 'member' }));
    fail(new ApiError('network'));
    await checking;
    expect(getAccessState()).toEqual({ status: 'member' });
    expect(memory.member).toBe('alice');
  });

  it('is dropped to the full screen and forgotten when the server says no', async () => {
    memory.member = 'alice';
    getAccess.mockResolvedValue({ member: false, email: alice.email });
    await checkAccess(alice);
    expect(getAccessState()).toEqual({ status: 'full', email: alice.email });
    expect(memory.member).toBeUndefined();
  });

  it('is forgotten on not_invited', async () => {
    memory.member = 'alice';
    getAccess.mockResolvedValue({ member: true });
    await checkAccess(alice);
    markNotInvited();
    expect(memory.member).toBeUndefined();
    expect(getAccessState()).toEqual({ status: 'full', email: alice.email });
  });

  it('never lets another account in', async () => {
    memory.member = 'bob';
    getAccess.mockRejectedValue(new ApiError('network'));
    await checkAccess(alice);
    expect(getAccessState()).toEqual({ status: 'error' });
  });
});

describe('opening time', () => {
  const opensAt = '2026-11-30T00:00:00.000Z';

  it('shows the full screen with its opening time', async () => {
    getAccess.mockResolvedValue({ member: false, full: true, opensAt });
    await checkAccess(alice);
    expect(getAccessState()).toEqual({ status: 'full', opensAt });
  });

  it('formats the opening time in local time', () => {
    // The phone's own time zone is used in the app; pinned here so the test passes on any machine.
    expect(formatOpensAt(opensAt, 'en-IN', 'Asia/Kolkata')).toContain('5:30');
    expect(formatOpensAt(opensAt, 'en-US', 'UTC')).toContain('12:00');
  });

  it('re-asks at the opening time, with slack, and lets the person in', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T20:00:00.000Z'));
      getAccess.mockResolvedValueOnce({ member: false, full: true, opensAt });
      await checkAccess(alice);
      getAccess.mockResolvedValue({ member: true });
      await vi.advanceTimersByTimeAsync(4 * 60 * 60_000);
      expect(getAccess).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
      expect(getAccessState()).toEqual({ status: 'member' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule an opening more than a day away', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-27T00:00:00.000Z'));
      getAccess.mockResolvedValue({ member: false, full: true, opensAt });
      await checkAccess(alice);
      await vi.advanceTimersByTimeAsync(72 * 60 * 60_000);
      expect(getAccess).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the timer on sign-out and when told to', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T20:00:00.000Z'));
      getAccess.mockResolvedValue({ member: false, full: true, opensAt });
      await checkAccess(alice);
      resetAccess({ status: 'signed_out' });
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(getAccess).toHaveBeenCalledOnce();
      await checkAccess(alice);
      clearOpenTimer();
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats a bad date as nothing', () => {
    expect(formatOpensAt('not-a-date')).toBe('');
  });

  it('never re-asks sooner than 30 seconds when the opening time is past', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-30T01:00:00.000Z'));
      getAccess.mockResolvedValue({ member: false, full: true, opensAt });
      await checkAccess(alice);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(getAccess).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries once after 60 seconds when a timed re-ask fails', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T23:59:00.000Z'));
      getAccess.mockResolvedValueOnce({ member: false, full: true, opensAt });
      await checkAccess(alice);
      getAccess.mockRejectedValueOnce(new ApiError('network'));
      getAccess.mockResolvedValue({ member: true });
      await vi.advanceTimersByTimeAsync(62_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(getAccess).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getAccess).toHaveBeenCalledTimes(3);
      expect(getAccessState()).toEqual({ status: 'member' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off to five minutes while timed re-asks keep failing', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T23:59:00.000Z'));
      getAccess.mockResolvedValueOnce({ member: false, full: true, opensAt });
      await checkAccess(alice);
      getAccess.mockRejectedValue(new ApiError('network'));
      await vi.advanceTimersByTimeAsync(62_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getAccess).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(299_000);
      expect(getAccess).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getAccess).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
