import { useEffect, useState } from 'react';

/** A first-ever open that waits longer than this shows "Still connecting..." (spec 5.1). */
export const STILL_CONNECTING_AFTER_MS = 3_000;

/** True once `waiting` has lasted `afterMs`; false again as soon as the wait ends. */
export function useSlowStart(waiting: boolean, afterMs = STILL_CONNECTING_AFTER_MS): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) {
      // A finished wait clears the slow flag, so the next wait starts fresh.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the reset must run in the effect
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [waiting, afterMs]);
  return slow && waiting;
}
