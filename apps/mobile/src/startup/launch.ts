import type { FirstScreen } from './first-screen';

/**
 * The launch animation (look v2, spec 9): a point of light at the centre draws the mark in one
 * stroke, a thin ring opens out, the mark settles smaller and higher while "twring" fades in, then
 * the app fades in. All of it is over in a blink (owner, 2026-12-26). Timing and the play decision are pure, so they are tested without a phone.
 */

/** The mark is fully drawn at this point. */
export const LAUNCH_DRAW_MS = 70;
/** The stroke's white tip comes on over the first, and leaves over the second, as it closes. */
export const LAUNCH_TIP_IN_MS = 10;
export const LAUNCH_TIP_OUT_MS = 15;
/** The ring opens out over this window. */
export const LAUNCH_RING_START_MS = 40;
export const LAUNCH_RING_END_MS = 85;
/** The mark settles and the wordmark fades in over this window. */
export const LAUNCH_SETTLE_START_MS = 70;
/** The finished logo is on screen. */
export const LAUNCH_DONE_MS = 110;
/** The cover fades out over the app once the logo is done and the app is ready. */
export const LAUNCH_FADE_MS = 40;
/**
 * The most the animation moves on in one frame. The app mounts under the cover, so frames get
 * dropped: the clock waits for them, so the logo is always seen being drawn from its first point.
 * One frame of a 60 Hz screen passes whole.
 */
export const LAUNCH_MAX_STEP_MS = 17;
/** If no frame ever comes, the logo counts as done this long after the start. */
export const LAUNCH_GIVE_UP_MS = 2_000;
/** The cover waits at most this long for the first screen's rows once the app has mounted. */
export const LAUNCH_ROWS_CAP_MS = 500;
/**
 * The clock starts this far before zero, on the first point of light: the native splash was only
 * just told to leave, and must not hide the start of the drawing.
 */
export const LAUNCH_SPLASH_LEAVES_MS = 34;
/** With reduced motion the finished logo shows still for this long. */
export const LAUNCH_STILL_MS = 150;

/** Geometry in points, measured from the pictures at 390 points wide. */
export const LAUNCH_GEOMETRY = {
  /** Mark width while it draws, centred on the screen centre. */
  markWidth: 137,
  /** The settled mark is this much of its drawing size. */
  settledScale: 0.91,
  /** The settled mark moves up by this much. */
  settledRise: 28,
  /** Wordmark centre below the settled mark's centre. */
  wordmarkBelow: 67,
  wordmarkSize: 34,
  ringFrom: 30,
  ringTo: 130,
  glowRadius: 170,
} as const;

/** The mark's one stroke, from the crossing point: right diamond first, then the left. */
export const LAUNCH_PATH =
  'M 50 33 L 68 15 L 86 33 L 68 51 L 50 33 L 32 15 L 14 33 L 32 51 L 50 33';
/** Units of the path's viewBox (`14 15 72 36`) and the length of the stroke in them. */
export const LAUNCH_VIEWBOX = { x: 14, y: 15, width: 72, height: 36 } as const;
export const LAUNCH_PATH_LENGTH = 8 * Math.hypot(18, 18);
/** Stroke width in path units, and the white tip's length. */
export const LAUNCH_STROKE = 4.6;
export const LAUNCH_TIP = 4.6;
/** The first point of light: the length of stroke the native splash already shows. */
export const LAUNCH_FIRST_LIGHT = 2;

export interface LaunchFrame {
  /** Share of the stroke drawn, 0 to 1. */
  drawn: number;
  /** White tip opacity: on while the stroke moves, off on the first light and once drawn. */
  tip: number;
  ringRadius: number;
  ringOpacity: number;
  /** 0 while drawing, 1 once settled smaller and higher. */
  settle: number;
  wordmark: number;
  glow: number;
}

function clamp01(value: number): number {
  'worklet';
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smooth(value: number): number {
  'worklet';
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

/** The animation's clock after one more frame: never a jump, never past the end. */
export function launchClock(ms: number, sinceLastFrameMs: number): number {
  'worklet';
  const step = Math.min(Math.max(sinceLastFrameMs, 0), LAUNCH_MAX_STEP_MS);
  return Math.min(ms + step, LAUNCH_DONE_MS);
}

/** Where every part of the animation is at `ms` after it starts. */
export function launchFrame(ms: number): LaunchFrame {
  'worklet';
  const first = LAUNCH_FIRST_LIGHT / LAUNCH_PATH_LENGTH;
  const drawn = first + (1 - first) * smooth(ms / LAUNCH_DRAW_MS);
  const ring = clamp01((ms - LAUNCH_RING_START_MS) / (LAUNCH_RING_END_MS - LAUNCH_RING_START_MS));
  const settle = smooth((ms - LAUNCH_SETTLE_START_MS) / (LAUNCH_DONE_MS - LAUNCH_SETTLE_START_MS));
  // The glow swells from nothing while the mark draws (the native splash has none), then rests
  // low behind the finished logo.
  const glow =
    ms <= LAUNCH_RING_START_MS
      ? smooth(ms / LAUNCH_RING_START_MS)
      : 1 - 0.65 * smooth((ms - LAUNCH_RING_START_MS) / (LAUNCH_DONE_MS - LAUNCH_RING_START_MS));
  return {
    drawn,
    // The head turns white once it moves, and fades as the stroke closes.
    tip:
      smooth(ms / LAUNCH_TIP_IN_MS) *
      (1 - smooth((ms - (LAUNCH_DRAW_MS - LAUNCH_TIP_IN_MS)) / LAUNCH_TIP_OUT_MS)),
    // Opens fast, then slows, as in the pictures.
    ringRadius:
      LAUNCH_GEOMETRY.ringFrom +
      (LAUNCH_GEOMETRY.ringTo - LAUNCH_GEOMETRY.ringFrom) * (1 - (1 - ring) * (1 - ring)),
    ringOpacity: ring <= 0 || ring >= 1 ? 0 : 0.5 * (1 - ring),
    settle,
    wordmark: settle,
    glow,
  };
}

/** The finished logo, for reduced motion and for a wait past the animation. */
export const LAUNCH_FINISHED: LaunchFrame = {
  drawn: 1,
  tip: 0,
  ringRadius: LAUNCH_GEOMETRY.ringTo,
  ringOpacity: 0,
  settle: 1,
  wordmark: 1,
  glow: 0.35,
};

export type LaunchMode = 'play' | 'still' | 'skip';

/**
 * Plays only on a normal cold open into the front: never for a ring, a notification, a link, a
 * shortcut, a start in the background or a return to the app. Reduced motion shows it still.
 */
export function launchMode(input: {
  /** This JavaScript run has not shown or skipped the launch yet. */
  firstThisRun: boolean;
  /** The app was in the front when it started (a ring can start it in the background). */
  active: boolean;
  deepLink: boolean;
  /** A ring or notification screen is waiting to open. */
  ringQueued: boolean;
  shortcut: boolean;
  reducedMotion: boolean;
}): LaunchMode {
  if (!input.firstThisRun || !input.active) return 'skip';
  if (input.deepLink || input.ringQueued || input.shortcut) return 'skip';
  return input.reducedMotion ? 'still' : 'play';
}

/**
 * The app under the cover is worth showing: laid out and, when it opens on Agents, with its rows
 * drawn, so a short launch never lifts on the skeleton. The cap keeps a slow read from holding it.
 */
export function launchAppReady(input: {
  /** The root draws the app, not a wait. */
  mounted: boolean;
  firstRunOpening: boolean;
  /** This open lands on Agents, not on sign-in, consent or full. */
  agentsFirst: boolean;
  screen: FirstScreen;
  /** `LAUNCH_ROWS_CAP_MS` have passed since the app mounted. */
  capped: boolean;
}): boolean {
  if (!input.mounted || input.firstRunOpening) return false;
  return (
    input.capped || input.screen === 'drawn' || (input.screen === 'laid-out' && !input.agentsFirst)
  );
}

/**
 * The cover stays until the logo is done and the app is ready under it (see launchAppReady for how long
 * that can take). A ring screen waiting to open lifts it at once.
 */
export function launchCoverLifts(input: {
  logoDone: boolean;
  appReady: boolean;
  ringQueued: boolean;
}): boolean {
  return input.ringQueued || (input.logoDone && input.appReady);
}

/** The finished logo waits for a slow app with "Still connecting...", as StartupWait does. */
export function launchShowsStillConnecting(input: { logoDone: boolean; slow: boolean }): boolean {
  return input.logoDone && input.slow;
}
