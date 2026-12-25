/** If nothing has handed off by then, the splash leaves anyway, whatever is mounted. */
export const SPLASH_SAFETY_MS = 10_000;

/** The exit is a straight cut: Android ignores `fade` and alpha-exits for `duration`. */
export const SPLASH_EXIT = { duration: 0, fade: false } as const;

export interface SplashOptions {
  duration: number;
  fade: boolean;
}

export interface SplashHandoff {
  /** The first real screen has laid out. Hides the splash the first time; later calls do nothing. */
  ready(): void;
  /** The native splash has been handed off (or the safety cap fired). */
  hidden(): boolean;
}

/**
 * One handoff from the native splash to the first screen. The splash is hidden exactly once, and
 * only after `ready`, so it never leaves before a screen is drawn under it. It leaves in one frame:
 * any fade would show the logo over the finished screen (spec 5.1).
 */
export function createSplashHandoff(deps: {
  hide: () => void;
  setOptions: (options: SplashOptions) => void;
}): SplashHandoff {
  let done = false;
  return {
    ready() {
      if (done) return;
      done = true;
      try {
        deps.setOptions(SPLASH_EXIT);
      } catch {
        // A failed exit option must never keep the splash up.
      }
      deps.hide();
    },
    hidden: () => done,
  };
}

/** Arms the safety cap at startup, independent of any component's lifetime. */
export function armSplashSafety(
  handoff: SplashHandoff,
  setTimer: (run: () => void, ms: number) => unknown = setTimeout,
  ms = SPLASH_SAFETY_MS,
): void {
  setTimer(() => handoff.ready(), ms);
}

/** The native splash logo width in points; app.config.ts `imageWidth` must stay the same. */
export const SPLASH_IMAGE_WIDTH = { ios: 264, android: 200 } as const;
