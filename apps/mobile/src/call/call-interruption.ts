/**
 * A phone call (or another app's call) during a Twring call. The system takes the microphone and
 * the audio route; when it gives them back, the Twring call must work again without the caller
 * doing anything (Signal and Jitsi handle it the same way).
 *
 * While interrupted the microphone is muted, so the agent never hears the other call. When the
 * interruption ends, the route is applied again and the microphone is unmuted, unless the caller
 * had muted it themselves before. iOS does not promise an "ended": when the app comes back to the
 * front and no phone call is on, the call resumes the same way (resumeWithoutEnd).
 *
 * iOS can also send a "began" that never ends while the app stays in front (TWRING-APP-A: the
 * agent's audio kept arriving but stopped playing). With stuck recovery configured, a "began" that
 * has no "ended" after STUCK_BEGAN_MS, in the foreground and with no phone call on, reactivates the
 * audio session and resumes the call. Attempts are bounded; failing them all is reported.
 */

export type InterruptionPhase = 'began' | 'ended';

export interface CallInterruptionPlatform {
  /** Undefined when the native module is missing: interruptions are then not detected. */
  watch?: (listener: (phase: InterruptionPhase) => void) => () => void;
  /** iOS only: whether a phone call that is not Twring's is still on. */
  otherCallActive?: () => Promise<boolean>;
  /** iOS only: reactivates the audio session and resumes playback. Rejects when it could not. */
  reactivate?: () => Promise<ReactivateResult>;
}

/**
 * 'other_audio': an alarm, timer, Siri or another app holds the audio, so nothing was reactivated
 * and no "ended" was posted; the call keeps waiting and checks again.
 */
export type ReactivateResult = 'reactivated' | 'other_audio';

export type InterruptionRecovery = 'ended' | 'foreground' | 'reactivated';

/** Waits; rejects when the signal aborts. Fake timers drive the default one in tests. */
export type InterruptionSleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** Recovers a "began" that never ends while the app is in front. Absent: the call waits. */
export interface StuckInterruptionRecovery {
  reactivate: () => Promise<ReactivateResult>;
  isForeground: () => boolean;
  /** A phone call that is not Twring's is on: the interruption is real, never reactivated. */
  otherCallActive?: () => Promise<boolean>;
  sleep?: InterruptionSleep;
}

export interface CallInterruptionHooks {
  onRecovered?: (via: InterruptionRecovery) => void;
  /** The call ended while still paused. */
  onUnrecovered?: () => void;
  /** Every reactivation attempt failed; the call stays paused. */
  onReactivateFailed?: (attempts: number, detail: string) => void;
  wait?: (ms: number) => Promise<void>;
  stuck?: StuckInterruptionRecovery;
}

/** Lets a real "ended" and WebRTC's own reactivation land before resuming on foreground. */
export const RESUME_DELAY_MS = 750;
/** How long a "began" may go without "ended" before the foreground call reactivates its audio. */
export const STUCK_BEGAN_MS = 1500;
export const REACTIVATE_ATTEMPTS = 3;
export const REACTIVATE_RETRY_MS = 1000;
/** A reactivate call that has not answered by then counts as a failed attempt. */
export const REACTIVATE_TIMEOUT_MS = 3000;
/** Checks while other audio holds the session (about this many seconds), then it is reported. */
export const OTHER_AUDIO_CHECKS = 20;

export interface CallInterruptionTarget {
  isMuted(): boolean;
  setMuted(muted: boolean): Promise<void>;
  restoreRoute(): Promise<void>;
  /** Stops route writes while the phone call holds the audio; restoreRoute() ends the hold. */
  holdRoute?(): void;
}

export interface CallInterruptionState {
  paused: boolean;
}

export const INTERRUPTION_NOTICE = 'Paused for your phone call';

export class CallInterruption {
  private state: CallInterruptionState = { paused: false };
  /** The caller's own mute when the interruption began; restored as it was. */
  private mutedBefore = false;
  /** True while the mic is muted by an interruption, not by the caller. */
  private weMuted = false;
  /** Counts interruptions, so a resume never ends one that began after it started. */
  private epoch = 0;
  /** Stops the stuck-"began" watch of the current interruption. */
  private stuckWatch: AbortController | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly target: CallInterruptionTarget,
    private readonly onError: (detail: string) => void = () => undefined,
    private readonly hooks: CallInterruptionHooks = {},
  ) {}

  getState = (): CallInterruptionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Feeds a platform event in. Repeated events of the same phase are ignored. */
  handle(phase: InterruptionPhase): Promise<void> {
    switch (phase) {
      case 'began':
        return this.begin();
      case 'ended':
        return this.end('ended');
    }
  }

  /**
   * The app is in front again with the call still paused and no "ended" (iOS does not promise
   * one). Unless a phone call is still on, resume as "ended" would. A failed check stays paused.
   */
  async resumeWithoutEnd(otherCallActive: () => Promise<boolean>): Promise<void> {
    if (!this.state.paused) return;
    const epoch = this.epoch;
    const wait = this.hooks.wait ?? defaultWait;
    await wait(RESUME_DELAY_MS);
    if (!this.state.paused || this.epoch !== epoch) return;
    let busy: boolean;
    try {
      busy = await otherCallActive();
    } catch {
      busy = true;
    }
    if (busy || !this.state.paused || this.epoch !== epoch) return;
    await this.end('foreground');
  }

  /**
   * Forget the interruption when the call ends; nothing is unmuted or rerouted. A hang-up while
   * paused is the caller ending the call, not a failure (TWRING-APP-A): pass reportUnrecovered false.
   */
  reset({ reportUnrecovered = true }: { reportUnrecovered?: boolean } = {}): void {
    this.stopStuckWatch();
    this.mutedBefore = false;
    this.weMuted = false;
    if (this.state.paused) {
      if (reportUnrecovered) this.callHook(() => this.hooks.onUnrecovered?.());
      this.set({ paused: false });
    }
  }

  private async begin(): Promise<void> {
    if (this.state.paused) return;
    this.epoch += 1;
    // A mute left over from an end still in flight is ours, not the caller's.
    this.mutedBefore = this.target.isMuted() && !this.weMuted;
    this.set({ paused: true });
    this.target.holdRoute?.();
    const watch = this.startStuckWatch();
    if (!this.mutedBefore) {
      this.weMuted = true;
      await this.guard(() => this.target.setMuted(true));
    }
    if (watch !== undefined) void watch();
  }

  private startStuckWatch(): (() => Promise<void>) | undefined {
    this.stopStuckWatch();
    const stuck = this.hooks.stuck;
    if (stuck === undefined) return undefined;
    const controller = new AbortController();
    this.stuckWatch = controller;
    const epoch = this.epoch;
    return () => this.watchStuck(stuck, epoch, controller.signal);
  }

  private stopStuckWatch(): void {
    this.stuckWatch?.abort();
    this.stuckWatch = undefined;
  }

  /** True while the interruption that started this watch is still the one holding the call. */
  private stillStuck(epoch: number, signal: AbortSignal): boolean {
    return !signal.aborted && this.state.paused && this.epoch === epoch;
  }

  private async watchStuck(
    stuck: StuckInterruptionRecovery,
    epoch: number,
    signal: AbortSignal,
  ): Promise<void> {
    const sleep = stuck.sleep ?? abortableSleep;
    try {
      await sleep(STUCK_BEGAN_MS, signal);
    } catch {
      return;
    }
    if (!this.stillStuck(epoch, signal) || !stuck.isForeground()) return;
    let detail = 'reactivate failed';
    let failures = 0;
    let otherAudio = 0;
    for (;;) {
      if (!this.stillStuck(epoch, signal) || !stuck.isForeground()) return;
      if (await phoneCallOn(stuck)) return;
      if (!this.stillStuck(epoch, signal)) return;
      let result: ReactivateResult | 'failed';
      let timedOut = false;
      try {
        result = await withTimeout(stuck.reactivate(), REACTIVATE_TIMEOUT_MS, sleep, signal);
      } catch (error) {
        if (signal.aborted) return;
        detail = error instanceof Error ? error.message : detail;
        timedOut = detail === REACTIVATE_TIMED_OUT;
        result = 'failed';
      }
      // A native call that never answered may still run: another one would overlap it, so stop.
      if (timedOut) {
        failures += 1;
        break;
      }
      if (result === 'reactivated') {
        if (this.stillStuck(epoch, signal)) await this.end('reactivated');
        return;
      }
      if (result === 'other_audio') {
        otherAudio += 1;
        detail = 'other_audio';
      } else {
        failures += 1;
      }
      if (failures >= REACTIVATE_ATTEMPTS || otherAudio >= OTHER_AUDIO_CHECKS) break;
      try {
        await sleep(REACTIVATE_RETRY_MS, signal);
      } catch {
        return;
      }
    }
    if (!this.stillStuck(epoch, signal)) return;
    const attempts = failures + otherAudio;
    this.callHook(() => this.hooks.onReactivateFailed?.(attempts, detail));
  }

  private async end(via: InterruptionRecovery): Promise<void> {
    if (!this.state.paused) return;
    this.stopStuckWatch();
    const epoch = this.epoch;
    const mutedBefore = this.mutedBefore;
    this.set({ paused: false });
    await this.guard(() => this.target.restoreRoute());
    // A new interruption began meanwhile: it keeps the mic muted and its own end unmutes.
    if (this.epoch !== epoch) return;
    if (!mutedBefore && this.target.isMuted()) {
      await this.guard(() => this.target.setMuted(false));
    }
    this.weMuted = false;
    this.callHook(() => this.hooks.onRecovered?.(via));
  }

  private callHook(hook: () => void): void {
    try {
      hook();
    } catch {
      // A telemetry hook never breaks the call.
    }
  }

  private async guard(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.onError(error instanceof Error ? error.message : 'interruption handling failed');
    }
  }

  private set(state: CallInterruptionState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

/** A phone call that is not Twring's is on, or the check failed: never reactivate then. */
async function phoneCallOn(stuck: StuckInterruptionRecovery): Promise<boolean> {
  if (stuck.otherCallActive === undefined) return false;
  try {
    return await stuck.otherCallActive();
  } catch {
    return true;
  }
}

const REACTIVATE_TIMED_OUT = 'reactivate timed out';

/** Rejects with 'reactivate timed out' when work has not answered within ms, 'aborted' on abort. */
async function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  sleep: InterruptionSleep,
  signal: AbortSignal,
): Promise<T> {
  const local = new AbortController();
  const onAbort = () => local.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timeout = sleep(ms, local.signal).then(
    () => Promise.reject(new Error(REACTIVATE_TIMED_OUT)),
    // Aborted: the watch is over (or the call answered and the race is settled already).
    () => Promise.reject(new Error('aborted')),
  );
  try {
    return await Promise.race([work, timeout]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    local.abort();
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
