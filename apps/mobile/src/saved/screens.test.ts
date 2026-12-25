import { describe, expect, it, vi } from 'vitest';

vi.mock('../auth', () => ({ addBeforeSignOut: () => undefined }));
vi.mock('../threads/chats', () => ({ currentScope: () => undefined }));

import { memoryStore, type JsonStore } from '../threads/outbox-storage';
import { createSavedScreens, parseSavedScreens } from './screens';

const ring = { dnd: true, quiet_hours: null };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup() {
  const files = new Map<string, ReturnType<typeof memoryStore>>();
  const store = (scope: string): JsonStore => {
    if (!files.has(scope)) files.set(scope, memoryStore());
    return files.get(scope)!;
  };
  const account = { scope: 'hosted_u1' as string | undefined };
  return { files, store, account, make: () => createSavedScreens(() => account.scope, store) };
}

describe('saved screens', () => {
  it('is there at once after the next start', async () => {
    const { make } = setup();
    const first = make();
    first.saver('ring')(ring);
    first.saver('voice')('off');
    expect(first.peek('ring')).toEqual(ring);
    await settle();
    const next = make();
    await next.warm();
    expect(next.peek('ring')).toEqual(ring);
    expect(next.peek('voice')).toBe('off');
  });

  it('never shows one account to another, and drops a load that outlived its account', async () => {
    const { make, account, files } = setup();
    const screens = make();
    screens.saver('ring')(ring);
    const late = screens.saver('voice');
    account.scope = 'hosted_u2';
    late('on');
    expect(screens.peek('ring')).toBeUndefined();
    expect(screens.peek('voice')).toBeUndefined();
    account.scope = undefined;
    expect(screens.peek('ring')).toBeUndefined();
    await settle();
    expect(files.get('hosted_u2')?.value).toBeUndefined();
  });

  it('keeps an answer that arrives while the file is still being read', async () => {
    const { make, store } = setup();
    await store('hosted_u1').save({ ring, voice: 'on' });
    const screens = make();
    screens.saver('ring')({ ...ring, dnd: false });
    await screens.warm();
    expect(screens.peek('ring')).toEqual({ ...ring, dnd: false });
    expect(screens.peek('voice')).toBe('on');
  });

  it('reads each part on its own and survives a broken file', async () => {
    expect(parseSavedScreens({ ring, usage: { nonsense: true }, voice: 'maybe' })).toEqual({
      ring,
    });
    expect(parseSavedScreens('nope')).toEqual({});
    const broken = () => ({ ...memoryStore(), load: () => Promise.reject(new Error('bad')) });
    const screens = createSavedScreens(() => 'hosted_u1', broken);
    await screens.warm();
    expect(screens.peek('ring')).toBeUndefined();
  });

  it('Delete my data empties memory and the file, and drops a load still open', async () => {
    const { make, files } = setup();
    const screens = make();
    screens.saver('ring')(ring);
    const late = screens.saver('voice');
    await screens.forget();
    late('on');
    await settle();
    expect(screens.peek('ring')).toBeUndefined();
    expect(screens.peek('voice')).toBeUndefined();
    expect(files.get('hosted_u1')?.value).toBeUndefined();
  });

  it('does not write the same answer twice', async () => {
    const { make, files } = setup();
    const screens = make();
    screens.saver('ring')(ring);
    await settle();
    screens.saver('ring')({ ...ring });
    await settle();
    expect(files.get('hosted_u1')?.saves).toBe(1);
  });
});
