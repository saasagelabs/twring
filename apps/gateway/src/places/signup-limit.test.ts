import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSignupLimit, parseDailyLimit } from './signup-limit';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'limit-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('parseDailyLimit', () => {
  it('reads off, numbers and nothing', () => {
    expect(parseDailyLimit('off')).toBeNull();
    expect(parseDailyLimit('200')).toBe(200);
    expect(parseDailyLimit(undefined)).toBeUndefined();
    expect(() => parseDailyLimit('-1')).toThrow();
    expect(() => parseDailyLimit('abc')).toThrow();
  });
});

describe('createSignupLimit', () => {
  it('uses the file, and sees a change on the next read with no restart', async () => {
    const path = join(dir, 'signup-limit.json');
    await writeFile(path, JSON.stringify({ perDay: 200 }));
    const limit = createSignupLimit({ path, fallback: 50 });
    expect(await limit.read()).toBe(200);
    await writeFile(path, JSON.stringify({ perDay: null }));
    expect(await limit.read()).toBeNull();
    await writeFile(path, JSON.stringify({ perDay: 0 }));
    expect(await limit.read()).toBe(0);
  });
  it('falls back when the file is missing', async () => {
    const limit = createSignupLimit({ path: join(dir, 'none.json'), fallback: 200 });
    expect(await limit.read()).toBe(200);
  });
  it('falls back and warns (at most once a minute) when the file is invalid', async () => {
    const path = join(dir, 'signup-limit.json');
    await writeFile(path, '{"perDay": "lots"}');
    const onInvalid = vi.fn();
    let t = 0;
    const limit = createSignupLimit({ path, fallback: 200, onInvalid, now: () => t });
    expect(await limit.read()).toBe(200);
    expect(await limit.read()).toBe(200);
    expect(onInvalid).toHaveBeenCalledTimes(1);
    t = 61_000;
    await writeFile(path, '{"perDay": -5}');
    expect(await limit.read()).toBe(200);
    expect(onInvalid).toHaveBeenCalledTimes(2);
  });
});
