import { describe, expect, it, vi } from 'vitest';

vi.mock('@/auth', () => ({ addBeforeSignOut: () => undefined }));
vi.mock('../threads/chats', () => ({ currentScope: () => undefined }));

import { memoryStore, type JsonStore } from '../threads/outbox-storage';
import { createPinnedAgents, pinnedFirst } from './pins';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const files = new Map<string, ReturnType<typeof memoryStore>>();
  const store = (scope: string): JsonStore => {
    if (!files.has(scope)) files.set(scope, memoryStore());
    return files.get(scope)!;
  };
  const account = { scope: 'hosted_u1' as string | undefined };
  const make = async () => {
    const pins = createPinnedAgents(() => account.scope, store);
    pins.snapshot();
    await settle();
    return pins;
  };
  return { files, store, account, make };
}

describe('pinned agents', () => {
  it('puts the latest pinned first, takes a pin away, and is there after the next start', async () => {
    const { make } = setup();
    const pins = await make();
    const heard = vi.fn();
    pins.subscribe(heard);
    for (const id of ['a', 'b', 'c', 'b']) pins.toggle(id);
    expect(pins.snapshot()).toEqual({ ready: true, ids: ['c', 'a'] });
    expect(heard).toHaveBeenCalledTimes(4);
    await settle();
    expect((await make()).snapshot().ids).toEqual(['c', 'a']);
  });

  it('is not ready, and changes nothing, before the saved pins are read', async () => {
    const { store, account, files } = setup();
    await store('hosted_u1').save({ pinned: ['a'] });
    const pins = createPinnedAgents(() => account.scope, store);
    expect(pins.snapshot().ready).toBe(false);
    pins.toggle('b');
    await settle();
    expect(pins.snapshot()).toEqual({ ready: true, ids: ['a'] });
    expect(files.get('hosted_u1')?.value).toEqual({ pinned: ['a'] });
  });

  it('gives the same snapshot until something changes', async () => {
    const pins = await setup().make();
    expect(pins.snapshot()).toBe(pins.snapshot());
  });

  it('reads an odd or unreadable file as no pins, so the list still shows', async () => {
    const { store, make, account } = setup();
    await store('hosted_u1').save({ pinned: 'a' });
    expect((await make()).snapshot()).toEqual({ ready: true, ids: [] });
    const broken = createPinnedAgents(
      () => account.scope,
      () => ({ ...memoryStore(), load: () => Promise.reject(new Error('unreadable')) }),
    );
    broken.snapshot();
    await settle();
    expect(broken.snapshot().ready).toBe(true);
  });

  it('never shows one account the pins of another, and is ready when signed out', async () => {
    const { make, account, files } = setup();
    const pins = await make();
    pins.toggle('a');
    account.scope = 'hosted_u2';
    pins.snapshot();
    await settle();
    expect(pins.snapshot()).toEqual({ ready: true, ids: [] });
    expect(files.get('hosted_u2')?.value).toBeUndefined();
    // The pin made just before the switch is kept for its own account.
    expect(files.get('hosted_u1')?.value).toEqual({ pinned: ['a'] });
    account.scope = undefined;
    expect(pins.snapshot()).toEqual({ ready: true, ids: [] });
  });

  it('drops the pins of agents the server no longer lists, and only those', async () => {
    const { make, files } = setup();
    const pins = await make();
    pins.toggle('a');
    pins.toggle('b');
    await settle();
    const { saves } = files.get('hosted_u1')!;
    pins.keeper()(['a', 'b', 'c']);
    await settle();
    expect(files.get('hosted_u1')?.saves).toBe(saves);
    pins.keeper()(['a', 'c']);
    await settle();
    expect(pins.snapshot().ids).toEqual(['a']);
    expect(files.get('hosted_u1')?.value).toEqual({ pinned: ['a'] });
  });

  it('ignores a list that was loading when the account changed', async () => {
    const { make, account, files } = setup();
    const pins = await make();
    pins.toggle('a');
    await settle();
    const keep = pins.keeper();
    account.scope = 'hosted_u2';
    keep([]);
    await settle();
    expect(files.get('hosted_u1')?.value).toEqual({ pinned: ['a'] });
  });

  it('forgets everything at sign-out, a save still waiting included', async () => {
    const { make, files } = setup();
    const pins = await make();
    pins.toggle('a');
    await pins.forget();
    expect(pins.snapshot()).toEqual({ ready: true, ids: [] });
    expect(files.get('hosted_u1')?.value).toBeUndefined();
  });
});

it('orders pinned agents first and leaves the others as they were', () => {
  const agents = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const order = (pinned: string[]) =>
    pinnedFirst(agents, pinned)
      .map((agent) => agent.id)
      .join('');
  expect(order([])).toBe('abcd');
  expect(order(['d', 'b'])).toBe('dbac');
  expect(order(['gone', 'c'])).toBe('cabd');
});
