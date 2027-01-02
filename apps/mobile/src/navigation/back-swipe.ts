/** Distances in points, times in ms, speed in points per second. */
export const SWIPE = {
  /** The finger has to move this far within `holdMs`: a press held first is a long press. */
  slop: 8,
  holdMs: 250,
  /** The swipe takes the touch here, if the finger stayed within `maxDy` up or down. */
  start: 20,
  maxDy: 12,
  /** Moving this far the wrong way is not Back. */
  wrongWay: 12,
  commit: 72,
  flingDx: 36,
  flingVx: 600,
  /** The strip at the leading edge that belongs to the phone's own gesture. */
  androidEdge: 32,
  iosEdge: 30,
  latchMs: 400,
};

export interface SwipePlan {
  /** iPhone: the phone's own swipe goes back. */
  native: boolean;
  /** Our swipe runs the screen's back action. */
  js: boolean;
  /** Our swipe ignores touches that start this close to the leading edge. */
  skipEdge: number;
}

/** Who handles the swipe on a screen: never both for the same touch. */
export function backSwipePlan({
  os,
  iosMajor,
  hasAction,
  custom,
  canGoBack,
}: {
  os: string;
  iosMajor: number;
  hasAction: boolean;
  /** The screen's Back does something other than leave it. */
  custom: boolean;
  canGoBack: boolean;
}): SwipePlan {
  if (!hasAction) return { native: false, js: false, skipEdge: 0 };
  if (os !== 'ios') return { native: false, js: true, skipEdge: SWIPE.androidEdge };
  // The phone can only pop a screen: not take one step back, and not leave the first one.
  if (custom || !canGoBack) return { native: false, js: true, skipEdge: 0 };
  // From iOS 26 the phone's swipe starts anywhere; before that only at the edge.
  return iosMajor >= 26
    ? { native: true, js: false, skipEdge: 0 }
    : { native: true, js: true, skipEdge: SWIPE.iosEdge };
}

export interface Track {
  phase: 'idle' | 'down' | 'moving' | 'active' | 'failed';
  x0: number;
  y0: number;
  t0: number;
}

export const IDLE: Track = { phase: 'idle', x0: 0, y0: 0, t0: 0 };

export function swipeDown(
  x: number,
  y: number,
  t: number,
  o: { skipEdge: number; width: number; rtl: boolean },
): Track {
  'worklet';
  const fromEdge = o.rtl ? o.width - x : x;
  return { phase: fromEdge < o.skipEdge ? 'failed' : 'down', x0: x, y0: y, t0: t };
}

export function swipeMove(
  track: Track,
  x: number,
  y: number,
  t: number,
  o: { rtl: boolean; blocked: boolean; touches: number },
): Track {
  'worklet';
  if (track.phase !== 'down' && track.phase !== 'moving') return track;
  const dx = o.rtl ? track.x0 - x : x - track.x0;
  const dy = Math.abs(y - track.y0);
  const held = track.phase === 'down' && t - track.t0 > SWIPE.holdMs;
  if (o.blocked || o.touches > 1 || held || dx < -SWIPE.wrongWay || dy > SWIPE.maxDy)
    return { ...track, phase: 'failed' };
  if (dx >= SWIPE.start) return { ...track, phase: 'active' };
  return Math.hypot(dx, dy) > SWIPE.slop ? { ...track, phase: 'moving' } : track;
}

/** Whether letting go here goes back. */
export function swipeCommits(e: { dx: number; dy: number; vx: number }, rtl: boolean): boolean {
  'worklet';
  const dx = rtl ? -e.dx : e.dx;
  const vx = rtl ? -e.vx : e.vx;
  if (Math.abs(e.dy) > dx) return false;
  return dx >= SWIPE.commit || (dx >= SWIPE.flingDx && vx > SWIPE.flingVx);
}

let lastBack = -Infinity;

/** Runs Back once per gesture: false when one already ran inside the latch. */
export function runBack(action: () => void, now: number = Date.now()): boolean {
  const since = now - lastBack;
  // A clock set back must not hold Back.
  if (since >= 0 && since < SWIPE.latchMs) return false;
  lastBack = now;
  action();
  return true;
}
