import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as ReactModule from 'react';

/** A small stand-in for React: state and refs by position, effects run when their values change. */
const host = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as (() => void)[],
}));
const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  checkUsername: vi.fn(),
  setUsername: vi.fn(),
  keep: vi.fn(),
  saved: ((): unknown => undefined)(),
}));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactModule>()),
  useCallback: (fn: unknown) => fn,
  useRef: (initial: unknown) => {
    const at = host.cursor++;
    host.slots[at] ??= { current: initial };
    return host.slots[at];
  },
  useState: (initial: unknown) => {
    const at = host.cursor++;
    if (!(at in host.slots))
      host.slots[at] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [host.slots[at], (next: unknown) => (host.slots[at] = next)];
  },
  useEffect: (effect: () => (() => void) | undefined, values: unknown[]) => {
    const at = host.cursor++;
    const before = host.slots[at] as { values: unknown[]; stop?: () => void } | undefined;
    // The first effect depends on `load`, which is one function for the screen's life.
    const now = values.map((value) => (typeof value === 'function' ? 'fn' : value));
    if (before && now.every((value, i) => value === before.values[i])) return;
    host.effects.push(() => {
      before?.stop?.();
      host.slots[at] = { values: now, stop: effect() };
    });
  },
}));
vi.mock('@/api', async () => ({
  ApiError: (await import('../api/client')).ApiError,
  twringApi: () => mocks,
}));
vi.mock('@/saved/screens', () => ({
  savedScreens: { peek: () => mocks.saved, saver: () => mocks.keep },
}));

import { ApiError } from '../api/client';
import { CHECK_AFTER_MS, useUsername } from './use-username';

const NONE = {
  twring_id: 'TW-7K4M-9XQ2',
  username: null as string | null,
  username_change_at: null as string | null,
  username_correction_until: null as string | null,
};
const onSaved = vi.fn();
const runEffects = () => host.effects.splice(0).forEach((run) => run());
const fromTheTop = () => (host.cursor = 0);
function useRendered() {
  fromTheTop();
  const form = useUsername(onSaved);
  runEffects();
  return form;
}
const render = useRendered;
const settle = () => vi.advanceTimersByTimeAsync(0);
const leave = () =>
  host.slots.forEach((slot) => (slot as { stop?: () => void } | undefined)?.stop?.());
async function type(value: string) {
  render().setTyped(value);
  render();
  await vi.advanceTimersByTimeAsync(CHECK_AFTER_MS);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-27T10:00:00.000Z') });
  vi.resetAllMocks();
  host.slots = [];
  host.effects = [];
  mocks.saved = NONE;
  mocks.identity.mockResolvedValue(NONE);
  mocks.checkUsername.mockResolvedValue({ status: 'available' });
});
afterEach(() => vi.useRealTimers());

it('asks once a name is typed, about the last name only', async () => {
  render().setTyped('ris');
  render();
  await vi.advanceTimersByTimeAsync(CHECK_AFTER_MS - 1);
  await type('rish');
  expect(mocks.checkUsername).toHaveBeenCalledOnce();
  expect(mocks.checkUsername.mock.calls[0]?.[0]).toBe('rish');
  expect(render().line.text).toBe('That name is free.');
});

it('a slow answer about an earlier name is dropped', async () => {
  let answer: (value: unknown) => void = () => undefined;
  mocks.checkUsername.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await type('rish');
  render().setTyped('rish2');
  render();
  answer({ status: 'taken' });
  await settle();
  expect(render().line.text).toBe('Checking…');
});

it('saves once on a double tap, keeps the answer and leaves', async () => {
  const saved = { ...NONE, username: 'rish' };
  mocks.setUsername.mockResolvedValue(saved);
  await type('Rish');
  const form = render();
  form.save();
  form.save();
  await settle();
  expect(mocks.setUsername).toHaveBeenCalledExactlyOnceWith('rish');
  expect(mocks.keep).toHaveBeenCalledWith(saved);
  expect(onSaved).toHaveBeenCalledOnce();
});

it('a name lost between the check and the save says so and stays', async () => {
  mocks.setUsername.mockRejectedValue(new ApiError('http', 'username_taken'));
  await type('rish');
  render().save();
  await settle();
  expect(render().line).toMatchObject({ tone: 'bad', blocked: true });
  expect(render().error).toBeUndefined();
  expect(onSaved).not.toHaveBeenCalled();
});

it('changed on another phone: shows that name and when it can change', async () => {
  mocks.setUsername.mockRejectedValue(new ApiError('http', 'username_change_too_soon'));
  await type('rish');
  const other = { ...NONE, username: 'asha', username_change_at: '2027-01-26T10:00:00.000Z' };
  mocks.identity.mockResolvedValue(other);
  render().save();
  await settle();
  expect(render().identity).toEqual(other);
});

it('a load still open when saving cannot bring the old name back', async () => {
  let old: (value: unknown) => void = () => undefined;
  mocks.identity.mockReturnValue(new Promise((resolve) => (old = resolve)));
  mocks.setUsername.mockResolvedValue({ ...NONE, username: 'rish' });
  await type('rish');
  render().save();
  await settle();
  old(NONE);
  await settle();
  expect(render().identity?.username).toBe('rish');
  expect(mocks.keep).toHaveBeenCalledExactlyOnceWith({ ...NONE, username: 'rish' });
});

it('a save that ends after the person left is kept, and does not go back again', async () => {
  let done: (value: unknown) => void = () => undefined;
  mocks.setUsername.mockReturnValue(new Promise((resolve) => (done = resolve)));
  await type('rish');
  render().save();
  leave();
  done({ ...NONE, username: 'rish' });
  await settle();
  expect(mocks.keep).toHaveBeenCalledWith({ ...NONE, username: 'rish' });
  expect(onSaved).not.toHaveBeenCalled();
});

it('nothing saved on the phone and no connection: the load can be tried again', async () => {
  mocks.saved = undefined;
  mocks.identity.mockRejectedValueOnce(new ApiError('network'));
  render();
  await settle();
  expect(render().loadError?.retryable).toBe(true);
  render().reload();
  await settle();
  expect(render().identity).toEqual(NONE);
  expect(render().loadError).toBeUndefined();
});
