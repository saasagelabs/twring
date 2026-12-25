import type { FirstScreen } from './first-screen';

/**
 * The launch: the native splash shows Twring's face from the first moment; then its eyes blink once
 * while a soft light sweeps over the glass, and the app fades in. All of it is over in a blink
 * (owner, 2026-12-26). Timing and the play decision are pure, so they are tested without a phone.
 */

/** The eyes shut and open again over this window. */
export const LAUNCH_BLINK_START_MS = 10;
export const LAUNCH_BLINK_SHUT_MS = 45;
export const LAUNCH_BLINK_END_MS = 85;
/** The light has passed and the picture has its full size. */
export const LAUNCH_DONE_MS = 110;
/** The cover fades out over the app once the logo is done and the app is ready. */
export const LAUNCH_FADE_MS = 40;
/**
 * The most the animation moves on in one frame. The app mounts under the cover, so frames get
 * dropped: the clock waits for them, so the blink is always seen whole.
 * One frame of a 60 Hz screen passes whole.
 */
export const LAUNCH_MAX_STEP_MS = 17;
/** If no frame ever comes, the launch counts as done this long after the start. */
export const LAUNCH_GIVE_UP_MS = 2_000;
/** The cover waits at most this long for the first screen's rows once the app has mounted. */
export const LAUNCH_ROWS_CAP_MS = 500;
/**
 * The clock starts this far before zero, on the still picture: the native splash was only just told
 * to leave, and must not hide the start of the blink. Android takes several frames more: the app
 * draws first, then the system hands its splash over to be removed (measured on a phone).
 */
export const LAUNCH_SPLASH_LEAVES_MS = { ios: 34, android: 102 } as const;
/** With reduced motion the picture shows still for this long. */
export const LAUNCH_STILL_MS = 150;

/** The native splash waits at most this long for the launch's pictures to load. */
export const LAUNCH_PICTURES_CAP_MS = 400;

/** The picture's size once it has grown; the drawing fills 7/8 of it, as in the owner's picture. */
export const LAUNCH_PICTURE_WIDTH = 264;
/** The light: a leaning band, in shares of the picture's width. */
export const LAUNCH_LIGHT = {
  width: 0.42,
  height: 1.6,
  lean: '42deg',
  /** Where its middle starts and ends, both off the drawing. */
  from: -0.34,
  to: 1.34,
} as const;

export interface LaunchFrame {
  /** How open the eyes are: 1 open, near 0 shut. */
  eyes: number;
  /** The light's way over the glass, 0 to 1. It shows only on the way. */
  sweep: number;
  /** 0 at the native splash's size, 1 at the full size. */
  grow: number;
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

/** Where every part of the launch is at `ms` after it starts. */
export function launchFrame(ms: number): LaunchFrame {
  'worklet';
  const shutting = smooth(
    (ms - LAUNCH_BLINK_START_MS) / (LAUNCH_BLINK_SHUT_MS - LAUNCH_BLINK_START_MS),
  );
  const opening = smooth(
    (ms - LAUNCH_BLINK_SHUT_MS) / (LAUNCH_BLINK_END_MS - LAUNCH_BLINK_SHUT_MS),
  );
  return {
    // A thin line of light stays when shut, as in the owner's video.
    eyes: 1 - 0.94 * (shutting - opening),
    sweep: clamp01(ms / LAUNCH_DONE_MS),
    // Only once the eyes have shut: a splash that leaves late still sits on a picture of its size.
    grow: smooth((ms - LAUNCH_BLINK_SHUT_MS) / (LAUNCH_DONE_MS - LAUNCH_BLINK_SHUT_MS)),
  };
}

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
