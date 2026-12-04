import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItemAsync: vi.fn((key: string) => Promise.resolve(items.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      items.set(key, value);
      return Promise.resolve();
    }),
  };
});
vi.mock('../platform/secure-store', () => ({ secureStore: store }));

import {
  decideFirstRunRoute,
  firstRunDecision,
  firstRunOpening,
  openFirstRun,
  firstRunUser,
  loadOnboardingSeen,
  onboardingWritesSettled,
  parseSeenAccounts,
  rememberOnboardingSeen,
  resetOnboardingStateForTests,
  SEEN_ACCOUNTS_MAX,
  seenForUser,
  seenInProcess,
  setSeenWriteTimersForTests,
  withSeenAccount,
} from './state';

describe('loaded flag is keyed by account', () => {
  it('uses the value only for the account it was loaded for', () => {
    expect(seenForUser({ userId: 'user-a', value: true }, 'user-a')).toBe(true);
    expect(seenForUser({ userId: 'user-a', value: false }, 'user-a')).toBe(false);
  });
  it('waits when another account or no account is current', () => {
    expect(seenForUser({ userId: 'user-a', value: true }, 'user-b')).toBeUndefined();
    expect(seenForUser({ userId: 'user-a', value: true }, undefined)).toBeUndefined();
    expect(seenForUser(undefined, 'user-a')).toBeUndefined();
  });
});

beforeEach(() => {
  store.items.clear();
  store.setItemAsync.mockClear();
  resetOnboardingStateForTests();
});

describe('in-process seen flag', () => {
  it('is true only for the account remembered', () => {
    expect(seenInProcess('user-a')).toBe(false);
    rememberOnboardingSeen('user-a');
    expect(seenInProcess('user-a')).toBe(true);
    expect(seenInProcess('user-b')).toBe(false);
  });
  it('does not rewrite the store when already remembered', async () => {
    rememberOnboardingSeen('user-a');
    rememberOnboardingSeen('user-a');
    await onboardingWritesSettled();
    expect(store.setItemAsync).toHaveBeenCalledTimes(1);
    rememberOnboardingSeen('user-b');
    await onboardingWritesSettled();
    expect(store.setItemAsync).toHaveBeenCalledTimes(2);
  });
});

describe('first run decision', () => {
  const base = { agentCount: 0, stale: false, seen: false };
  it('waits for a fresh list and the stored flag', () => {
    expect(firstRunDecision({ ...base, agentCount: undefined })).toBe('wait');
    expect(firstRunDecision({ ...base, stale: true })).toBe('wait');
    expect(firstRunDecision({ ...base, seen: undefined })).toBe('wait');
  });
  it('shows for a fresh empty list', () => {
    expect(firstRunDecision(base)).toBe('show');
  });
  it('skips and remembers for a fresh list with agents', () => {
    expect(firstRunDecision({ ...base, agentCount: 2 })).toBe('skip-and-remember');
  });
  it('skips once seen', () => {
    expect(firstRunDecision({ ...base, seen: true })).toBe('skip');
    expect(firstRunDecision({ ...base, seen: true, agentCount: 3 })).toBe('skip');
  });
});

describe('stored flag', () => {
  it('is per account', async () => {
    rememberOnboardingSeen('user-a');
    await vi.waitFor(() => expect(store.setItemAsync).toHaveBeenCalled());
    await expect(loadOnboardingSeen('user-a')).resolves.toBe(true);
    await expect(loadOnboardingSeen('user-b')).resolves.toBe(false);
  });
  it('a denial alone does not mark first run seen', async () => {
    // Nothing but rememberOnboardingSeen writes the flag: a fresh account reads false.
    await expect(loadOnboardingSeen('user-c')).resolves.toBe(false);
    await onboardingWritesSettled();
    expect(store.items.has('twring.onboarding_seen')).toBe(false);
  });
  it('reads a failing store as not seen', async () => {
    store.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    await expect(loadOnboardingSeen('user-d')).resolves.toBe(false);
  });
  it('knows whose first run it is', () => {
    expect(firstRunUser({ status: 'signed_in', userId: 'u1' } as never)).toBe('u1');
    expect(firstRunUser({ status: 'disabled' } as never)).toBe('local');
    expect(firstRunUser({ status: 'signed_out' } as never)).toBeUndefined();
  });
});

describe('seen accounts', () => {
  it('reads the old one-id value as a list', () => {
    expect(parseSeenAccounts('user-a')).toEqual(['user-a']);
    expect(parseSeenAccounts('["user-a","user-b"]')).toEqual(['user-a', 'user-b']);
    expect(parseSeenAccounts(null)).toEqual([]);
    expect(parseSeenAccounts('')).toEqual([]);
    expect(parseSeenAccounts('[1,"user-a"]')).toEqual(['user-a']);
  });

  it('keeps the newest first, without repeats, at most the cap', () => {
    const many = Array.from({ length: SEEN_ACCOUNTS_MAX }, (_, i) => `u${i}`);
    expect(withSeenAccount(many, 'u3')[0]).toBe('u3');
    expect(withSeenAccount(many, 'new')).toHaveLength(SEEN_ACCOUNTS_MAX);
    expect(withSeenAccount(['a'], 'a')).toEqual(['a']);
  });

  it('remembers two accounts on one phone', async () => {
    rememberOnboardingSeen('user-a');
    await onboardingWritesSettled();
    rememberOnboardingSeen('user-b');
    await onboardingWritesSettled();
    resetOnboardingStateForTests();
    expect(await loadOnboardingSeen('user-a')).toBe(true);
    expect(await loadOnboardingSeen('user-b')).toBe(true);
    expect(await loadOnboardingSeen('user-c')).toBe(false);
  });

  it('upgrades an old stored id without losing it', async () => {
    store.items.set('twring.onboarding_seen', 'user-a');
    rememberOnboardingSeen('user-b');
    await onboardingWritesSettled();
    expect(JSON.parse(store.items.get('twring.onboarding_seen') ?? '[]')).toEqual([
      'user-b',
      'user-a',
    ]);
  });

  it('a failed write still counts in this app process', async () => {
    store.setItemAsync.mockRejectedValueOnce(new Error('keystore'));
    rememberOnboardingSeen('user-a');
    await onboardingWritesSettled();
    expect(await loadOnboardingSeen('user-a')).toBe(true);
  });

  it('does not write when the stored list could not be read, so other accounts stay', async () => {
    store.items.set('twring.onboarding_seen', JSON.stringify(['user-z']));
    store.getItemAsync.mockRejectedValueOnce(new Error('keystore'));
    rememberOnboardingSeen('user-a');
    await onboardingWritesSettled();
    expect(store.setItemAsync).not.toHaveBeenCalled();
    expect(JSON.parse(store.items.get('twring.onboarding_seen') ?? '[]')).toEqual(['user-z']);
    expect(await loadOnboardingSeen('user-a')).toBe(true);
  });
});

describe('first run is decided at the root', () => {
  beforeEach(() => {
    store.items.clear();
    resetOnboardingStateForTests();
  });
  const signal = () => new AbortController().signal;
  const none = () => Promise.resolve(undefined);

  it('a new person with no agents goes to first run', async () => {
    const listAgents = vi.fn(() => Promise.resolve([]));
    expect(
      await decideFirstRunRoute({ userId: 'u1', loadSaved: none, listAgents, signal: signal() }),
    ).toBe('onboarding');
  });

  it('another account on the same phone gets its own first run', async () => {
    const listAgents = () => Promise.resolve([]);
    await decideFirstRunRoute({ userId: 'u1', loadSaved: none, listAgents, signal: signal() });
    expect(
      await decideFirstRunRoute({ userId: 'u2', loadSaved: none, listAgents, signal: signal() }),
    ).toBe('onboarding');
  });

  it('a decision stuck on a read gives Agents at the overall cap', async () => {
    let fire: (() => void) | undefined;
    const timers = {
      now: () => 0,
      setTimeout: (run: () => void) => {
        fire ??= run;
        return () => undefined;
      },
    };
    const result = decideFirstRunRoute({
      userId: 'u1',
      loadSaved: () => new Promise<undefined>(() => undefined),
      listAgents: undefined,
      signal: signal(),
      timers,
    });
    fire?.();
    expect(await result).toBe('agents');
  });

  it('the first run cover lifts after the cap if onboarding never lays out', () => {
    let fire: (() => void) | undefined;
    openFirstRun('u1', {
      now: () => 0,
      setTimeout: (run) => {
        fire = run;
        return () => undefined;
      },
    });
    expect(firstRunOpening()).toBe('u1');
    fire?.();
    expect(firstRunOpening()).toBeUndefined();
  });

  it('an account already done with first run opens Agents without loading the list', async () => {
    rememberOnboardingSeen('u1');
    await onboardingWritesSettled();
    const listAgents = vi.fn(() => Promise.resolve([]));
    expect(
      await decideFirstRunRoute({ userId: 'u1', loadSaved: none, listAgents, signal: signal() }),
    ).toBe('agents');
    expect(listAgents).not.toHaveBeenCalled();
  });

  it('a person with agents opens Agents and is remembered', async () => {
    const listAgents = () => Promise.resolve([{ id: 'a' }]);
    expect(
      await decideFirstRunRoute({ userId: 'u1', loadSaved: none, listAgents, signal: signal() }),
    ).toBe('agents');
    expect(seenInProcess('u1')).toBe(true);
  });

  it('a failed list opens Agents, not first run', async () => {
    const listAgents = () => Promise.reject(new Error('offline'));
    expect(
      await decideFirstRunRoute({ userId: 'u1', loadSaved: none, listAgents, signal: signal() }),
    ).toBe('agents');
  });

  it('a list slower than the timeout opens Agents', async () => {
    const listAgents = (s: AbortSignal) =>
      new Promise<never>((_, reject) => s.addEventListener('abort', () => reject(new Error('x'))));
    expect(
      await decideFirstRunRoute({
        userId: 'u1',
        loadSaved: none,
        listAgents,
        signal: signal(),
        timeoutMs: 5,
      }),
    ).toBe('agents');
  });

  it('a saved list with agents opens Agents at once, remembered, with no fetch', async () => {
    const listAgents = vi.fn(() => Promise.resolve([]));
    const loadSaved = () => Promise.resolve([{ id: 'a' }]);
    expect(
      await decideFirstRunRoute({ userId: 'u1', loadSaved, listAgents, signal: signal() }),
    ).toBe('agents');
    expect(listAgents).not.toHaveBeenCalled();
    expect(seenInProcess('u1')).toBe(true);
  });

  it('no server to ask opens Agents, not first run', async () => {
    expect(
      await decideFirstRunRoute({
        userId: 'u1',
        loadSaved: none,
        listAgents: undefined,
        signal: signal(),
      }),
    ).toBe('agents');
  });
});

describe('remembered-account writes are capped', () => {
  beforeEach(() => {
    store.items.clear();
    resetOnboardingStateForTests();
  });

  it('a hung store read does not hold the next write', async () => {
    const fire: Array<() => void> = [];
    setSeenWriteTimersForTests({
      now: () => 0,
      setTimeout: (run) => {
        fire.push(run);
        return () => undefined;
      },
    });
    store.getItemAsync.mockImplementationOnce(() => new Promise<string | null>(() => undefined));
    rememberOnboardingSeen('user-a');
    rememberOnboardingSeen('user-b');
    await new Promise((done) => setTimeout(done, 0));
    fire.splice(0).forEach((run) => run());
    await new Promise((done) => setTimeout(done, 0));
    fire.splice(0).forEach((run) => run());
    await onboardingWritesSettled();
    expect(store.items.get('twring.onboarding_seen')).toContain('user-b');
  });
});
