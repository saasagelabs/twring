import { describe, expect, it, vi } from 'vitest';

import { ListenAllowance, ListenLimitError } from './listen-allowance';

const NOON = new Date('2026-12-31T12:00:00Z');

describe('ListenAllowance', () => {
  it('admits up to the limit, then refuses until the next UTC midnight', async () => {
    let now = NOON;
    const allowance = new ListenAllowance({
      charsPerDay: 100,
      usedOn: () => Promise.resolve(0),
      now: () => now,
    });
    await allowance.reserve('alice', 60);
    await allowance.reserve('alice', 40);
    const refused = await allowance.reserve('alice', 1).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ListenLimitError);
    expect((refused as ListenLimitError).resetsAt.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    // Another person has their own allowance.
    await allowance.reserve('bob', 100);
    now = new Date('2027-01-01T00:00:01Z');
    await allowance.reserve('alice', 100);
  });

  it('counts what was used before a restart, and reads it once', async () => {
    const usedOn = vi.fn(() => Promise.resolve(90));
    const allowance = new ListenAllowance({ charsPerDay: 100, usedOn, now: () => NOON });
    await expect(allowance.reserve('alice', 11)).rejects.toBeInstanceOf(ListenLimitError);
    await allowance.reserve('alice', 10);
    expect(usedOn).toHaveBeenCalledTimes(1);
    expect(usedOn).toHaveBeenCalledWith('alice', '2026-12-31');
  });

  it('does not let parallel requests pass the limit together', async () => {
    const allowance = new ListenAllowance({
      charsPerDay: 100,
      usedOn: () => Promise.resolve(0),
      now: () => NOON,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => allowance.reserve('alice', 30)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
  });

  it('gives characters back once', async () => {
    const allowance = new ListenAllowance({
      charsPerDay: 100,
      usedOn: () => Promise.resolve(0),
      now: () => NOON,
    });
    const release = await allowance.reserve('alice', 100);
    release();
    release();
    await allowance.reserve('alice', 100);
    await expect(allowance.reserve('alice', 1)).rejects.toBeInstanceOf(ListenLimitError);
  });

  it('still limits when the usage file cannot be read, and never limits at 0', async () => {
    const broken = new ListenAllowance({
      charsPerDay: 100,
      usedOn: () => Promise.reject(new Error('unreadable')),
      now: () => NOON,
    });
    await broken.reserve('alice', 100);
    await expect(broken.reserve('alice', 1)).rejects.toBeInstanceOf(ListenLimitError);

    const usedOn = vi.fn(() => Promise.resolve(0));
    const open = new ListenAllowance({ charsPerDay: 0, usedOn });
    await open.reserve('alice', 1_000_000);
    expect(usedOn).not.toHaveBeenCalled();
  });
});
