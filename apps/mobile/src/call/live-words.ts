import { useEffect, useSyncExternalStore } from 'react';

import type { SecureKeyValue } from '@/auth/storage';
import { secureStore } from '@/platform/secure-store';

export const LIVE_WORDS_KEY = 'twring.call_words';

/**
 * Whether the live call shows the words being said. On unless the person turned it off, and the
 * phone keeps the choice. A failed read or save never disturbs the call: the switch still works.
 */
export function createLiveWords(store: Pick<SecureKeyValue, 'getItemAsync' | 'setItemAsync'>) {
  let on = true;
  let chosen = false;
  let loading: Promise<void> | undefined;
  let saving = Promise.resolve();
  const listeners = new Set<() => void>();
  const set = (next: boolean) => {
    if (next === on) return;
    on = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => on,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Reads the saved choice once; a tap made meanwhile wins over it. */
    load(): Promise<void> {
      loading ??= store.getItemAsync(LIVE_WORDS_KEY).then(
        (saved) => {
          if (!chosen) set(saved !== 'off');
        },
        () => {
          // Not readable now (a locked phone): the next call asks again.
          loading = undefined;
        },
      );
      return loading;
    },
    toggle(): Promise<void> {
      chosen = true;
      set(!on);
      const value = on ? 'on' : 'off';
      // One save at a time: each deletes the item first, so two at once could lose the last tap.
      saving = saving.then(() => store.setItemAsync(LIVE_WORDS_KEY, value)).catch(() => undefined);
      return saving;
    },
  };
}

const liveWords = createLiveWords(secureStore);

export function useLiveWords(): { on: boolean; toggle: () => void } {
  const on = useSyncExternalStore(liveWords.subscribe, liveWords.get, liveWords.get);
  useEffect(() => void liveWords.load(), []);
  return { on, toggle: () => void liveWords.toggle() };
}
