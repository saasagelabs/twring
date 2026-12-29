import { describe, expect, it, vi } from 'vitest';

vi.mock('@/platform/secure-store', () => ({ secureStore: {} }));

import { createLiveWords, LIVE_WORDS_KEY } from './live-words';

const store = (saved: string | null = null) => ({
  getItemAsync: vi.fn(() => Promise.resolve(saved)),
  setItemAsync: vi.fn((_key: string, _value: string) => Promise.resolve()),
});

describe('live words on the call screen', () => {
  it('is on until turned off, and the phone keeps the choice', async () => {
    const keep = store();
    const words = createLiveWords(keep);
    await words.load();
    expect(words.get()).toBe(true);
    const heard = vi.fn();
    words.subscribe(heard);
    await words.toggle();
    expect(words.get()).toBe(false);
    expect(heard).toHaveBeenCalledOnce();
    expect(keep.setItemAsync).toHaveBeenCalledWith(LIVE_WORDS_KEY, 'off');

    const next = createLiveWords(store('off'));
    await next.load();
    expect(next.get()).toBe(false);
  });

  it('lets a tap win over a slow read', async () => {
    let answer: (saved: string | null) => void = () => undefined;
    const words = createLiveWords({
      ...store(),
      getItemAsync: () => new Promise((resolve) => (answer = resolve)),
    });
    const loaded = words.load();
    void words.toggle();
    answer('on');
    await loaded;
    expect(words.get()).toBe(false);
  });

  it('saves quick taps in order', async () => {
    const saved: string[] = [];
    const words = createLiveWords({
      ...store(),
      setItemAsync: async (_key, value) => {
        await new Promise((resolve) => setTimeout(resolve, saved.length === 0 ? 5 : 0));
        saved.push(value);
      },
    });
    void words.toggle();
    await words.toggle();
    expect(saved).toEqual(['off', 'on']);
  });

  it('works when nothing can be read or saved, and reads again on the next call', async () => {
    const broken = {
      getItemAsync: vi.fn(() => Promise.reject(new Error('locked'))),
      setItemAsync: vi.fn(() => Promise.reject(new Error('locked'))),
    };
    const words = createLiveWords(broken);
    await words.load();
    await words.load();
    expect(broken.getItemAsync).toHaveBeenCalledTimes(2);
    await words.toggle();
    expect(words.get()).toBe(false);
  });
});
