import { useEffect, useState, useSyncExternalStore } from 'react';

import { ApiError, twringApi } from '@/api';

import { createTestRing, type TestRingState } from './test-ring';

const realTimer = (fn: () => void, ms: number) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

/** The test ring for one screen: disposed when the screen goes, so no timer outlives it. */
export function useTestRing(): { state: TestRingState; start(): void } {
  const [ring] = useState(() =>
    createTestRing({
      send: (signal) => {
        const api = twringApi();
        return api === undefined
          ? Promise.reject(new ApiError('network'))
          : api.requestTestRing(signal);
      },
      setTimer: realTimer,
    }),
  );
  // StrictMode and Fast Refresh run this cleanup and then the effect again: attach brings it back.
  useEffect(() => {
    ring.attach();
    return () => ring.release();
  }, [ring]);
  const state = useSyncExternalStore(ring.subscribe, ring.state);
  return { state, start: () => void ring.start() };
}
