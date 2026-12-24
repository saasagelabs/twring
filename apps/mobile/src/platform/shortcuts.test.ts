import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  setItems: vi.fn((_items: unknown[]) => Promise.resolve()),
  hooks: [] as Array<() => Promise<void>>,
  initial: undefined as { id: string; title: string; params: { href: string } } | undefined,
  listener: undefined as ((action: unknown) => void) | undefined,
  removed: vi.fn(),
  store: new Map<string, string>(),
}));
vi.mock('expo-quick-actions', () => ({
  setItems: h.setItems,
  get initial() {
    return h.initial;
  },
  addListener: (fn: (action: unknown) => void) => {
    h.listener = fn;
    return { remove: h.removed };
  },
}));
vi.mock('@/platform/secure-store', () => ({
  secureStore: {
    getItemAsync: (key: string) => Promise.resolve(h.store.get(key) ?? null),
    setItemAsync: (key: string, value: string) => {
      h.store.set(key, value);
      return Promise.resolve();
    },
  },
}));
vi.mock('@/auth', () => ({
  addBeforeSignOut: (hook: () => Promise<void>) => h.hooks.push(hook),
}));

vi.mock('@/shortcuts/recent-targets', () => ({
  recentCallTargets: () => [],
  shortcutsKey: (t: Array<{ agentId: string; name: string }>) =>
    t.map((x) => `${x.agentId}:${x.name}`).join('|'),
}));

import {
  claimShortcutsOwner,
  clearShortcutsOnAccountChange,
  openedFromShortcut,
  publishRecentShortcuts,
  resetShortcutsForTests,
  shortcuts,
  shortcutsGeneration,
  startShortcutRouting,
} from './shortcuts';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  h.setItems.mockClear();
  h.removed.mockClear();
  h.store.clear();
  h.initial = undefined;
  h.listener = undefined;
  resetShortcutsForTests();
});

describe('shortcuts clearing', () => {
  it('clear removes every item and lets the same list be set again', async () => {
    shortcuts.setRecent([{ agentId: 'agt_a', name: 'A' }]);
    shortcuts.clear();
    shortcuts.setRecent([{ agentId: 'agt_a', name: 'A' }]);
    await flush();
    expect(h.setItems.mock.calls.map((c) => c[0].length)).toEqual([0, 1]);
  });

  it('signing out clears them', async () => {
    expect(h.hooks).toHaveLength(1);
    await h.hooks[0]();
    await flush();
    expect(h.setItems).toHaveBeenCalledWith([]);
  });

  it('a changed account clears them; the first sign-in and the same account do not', async () => {
    clearShortcutsOnAccountChange(undefined, 'u1');
    clearShortcutsOnAccountChange('u1', 'u1');
    await flush();
    expect(h.setItems).not.toHaveBeenCalled();
    clearShortcutsOnAccountChange('u1', 'u2');
    await flush();
    expect(h.setItems).toHaveBeenCalledWith([]);
  });
});

describe('shortcut owner and generation', () => {
  it('a publish that started before a clear is dropped', async () => {
    const from = shortcutsGeneration();
    shortcuts.clear();
    publishRecentShortcuts([], [], from);
    shortcuts.setRecent([{ agentId: 'agt_a', name: 'Old' }], from);
    await flush();
    expect(h.setItems.mock.calls.map((c) => c[0].length)).toEqual([0]);
    shortcuts.setRecent([{ agentId: 'agt_a', name: 'New' }]);
    await flush();
    expect(h.setItems.mock.calls.map((c) => c[0].length)).toEqual([0, 1]);
  });

  it('a different stored owner clears first, then the new account is stored', async () => {
    h.store.set('twring.shortcuts_owner', 'u1');
    claimShortcutsOwner('u2');
    await flush();
    expect(h.setItems).toHaveBeenCalledWith([]);
    expect(h.store.get('twring.shortcuts_owner')).toBe('u2');
  });

  it('the same stored owner keeps the shortcuts', async () => {
    h.store.set('twring.shortcuts_owner', 'u1');
    claimShortcutsOwner('u1');
    await flush();
    expect(h.setItems).not.toHaveBeenCalled();
  });
});

describe('shortcut routing', () => {
  const action = { id: 'agt_a', title: 'A', params: { href: '/shortcut?agentId=agt_a' } };

  it('tells the launch whether this run was opened from a shortcut', () => {
    expect(openedFromShortcut()).toBe(false);
    h.initial = { id: 'x', title: 'X', params: { href: '/elsewhere' } };
    expect(openedFromShortcut()).toBe(false);
    h.initial = action;
    expect(openedFromShortcut()).toBe(true);
  });

  it('navigates nothing until routing starts, then once for the cold-start action', async () => {
    h.initial = action;
    const navigate = vi.fn();
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    const stop = startShortcutRouting(navigate);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/shortcut?agentId=agt_a');
    // The navigator remounts: the same cold-start action is not routed again.
    stop();
    startShortcutRouting(navigate);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('a warm tap routes once, and not after stopping', async () => {
    const navigate = vi.fn();
    const stop = startShortcutRouting(navigate);
    h.listener?.(action);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    stop();
    expect(h.removed).toHaveBeenCalled();
    h.listener?.(action);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('ignores an action that is not a shortcut link', async () => {
    const navigate = vi.fn();
    startShortcutRouting(navigate);
    h.listener?.({ id: 'x', title: 'X', params: { href: 'https://evil.example' } });
    h.listener?.({ id: 'y', title: 'Y' });
    await flush();
    expect(navigate).not.toHaveBeenCalled();
  });
});
