import { describe, expect, it, vi } from 'vitest';

import { createSignOutHooks } from './sign-out-hooks';

describe('sign-out hooks', () => {
  it('runs a later hook even when the main one throws, then rethrows the first error', async () => {
    const hooks = createSignOutHooks();
    const later = vi.fn(() => Promise.resolve());
    hooks.setMain(() => Promise.reject(new Error('call stuck')));
    hooks.add(later);
    await expect(hooks.run()).rejects.toThrow('call stuck');
    expect(later).toHaveBeenCalledOnce();
  });

  it('runs the rest when a middle hook throws, and rethrows the first of several errors', async () => {
    const hooks = createSignOutHooks();
    const last = vi.fn(() => Promise.resolve());
    hooks.add(() => Promise.reject(new Error('one')));
    hooks.add(() => Promise.reject(new Error('two')));
    hooks.add(last);
    await expect(hooks.run()).rejects.toThrow('one');
    expect(last).toHaveBeenCalledOnce();
  });

  it('resolves when nothing throws', async () => {
    const hooks = createSignOutHooks();
    hooks.add(() => Promise.resolve());
    await expect(hooks.run()).resolves.toBeUndefined();
  });
});
