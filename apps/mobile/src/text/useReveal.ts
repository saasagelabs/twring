import { useEffect, useRef, useState } from 'react';

import type { Reveal, RevealFrame } from './reveal';

/** Steps closer together than this are skipped: a 120 Hz screen would double the work unseen. */
const MIN_STEP_MS = 10;
/** How quickly room opens for a new line: most of the way in this time. */
const GROW_MS = 70;

/**
 * Steps `reveal` once a frame towards `text`, and rests when every letter has settled. The height
 * of what is drawn (`onHeight`) opens over the same frames, so what is above glides, not jumps.
 */
export function useReveal(
  reveal: Reveal,
  text: string,
  still: boolean,
): { frame: RevealFrame; height?: number; onHeight: (height: number) => void } {
  const [drawn, setDrawn] = useState<{ frame: RevealFrame; height?: number }>(() => ({
    frame: reveal.frame(),
  }));
  const goal = useRef<number>(undefined);
  const height = useRef<number>(undefined);
  const wake = useRef<() => void>(undefined);
  useEffect(() => {
    let next = 0;
    let last: number | undefined;
    if (!still) reveal.to(text);
    const draw = (now: number) => {
      next = 0;
      if (last !== undefined && now - last < MIN_STEP_MS) {
        next = requestAnimationFrame(draw);
        return;
      }
      const dt = last === undefined ? 16 : Math.min(64, now - last);
      const frame = still ? reveal.finish(text) : reveal.step(now);
      height.current = still ? goal.current : grown(height.current, goal.current, dt);
      setDrawn({ frame, height: height.current });
      if (reveal.moving || height.current !== goal.current) {
        last = now;
        next = requestAnimationFrame(draw);
      } else last = undefined;
    };
    wake.current = () => {
      if (next === 0) next = requestAnimationFrame(draw);
    };
    wake.current();
    return () => {
      wake.current = undefined;
      cancelAnimationFrame(next);
    };
  }, [reveal, text, still]);
  return {
    ...drawn,
    onHeight: (measured) => {
      // Nothing to show yet: the first line then has its room at once.
      goal.current = measured > 0 ? measured : undefined;
      wake.current?.();
    },
  };
}

function grown(from: number | undefined, goal: number | undefined, dt: number) {
  if (from === undefined || goal === undefined || goal < from) return goal;
  const to = goal - (goal - from) * Math.exp(-dt / GROW_MS);
  return goal - to < 0.5 ? goal : to;
}
