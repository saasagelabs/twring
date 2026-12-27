import type { AudioRoute } from '@twring/contracts';

import { FRAME_MS, SILENCE_DBFS, rmsDbfs } from '../audio/pcm';
import { VOICE_SPEECH_THRESHOLD } from './duck';

/**
 * Voice isolation's safety net (ADR-067): which of the caller's two streams STT hears, the plain
 * one or the one with background voices removed. Pure bookkeeping on the times it is given.
 *
 * Plain until proven: a cleaned stream that went quiet may have removed a television, or the caller
 * (a caller across the room is removed entirely, measured 2026-12-27), and sound alone cannot tell
 * which. So STT hears cleaned audio only once that stream has shown it carries the caller, and only
 * while that proof holds. Any doubt goes back to plain and replays what was held back: a wrong
 * decision costs background words, as without isolation, never the caller's.
 */

/** A cleaned frame at this level or lower is silence (removed audio sits at -80 or lower). */
export const CLEAN_SPEECH_DBFS = -45;
/** Passed speech keeps its level; a garbled remainder sits 10 to 15 dB under the plain audio. */
export const CLEAN_MATCH_DB = 9;
/** Proof: this many matching cleaned frames in the window (caller near 16 or more, far 6 at most). */
export const NEAR_FRAMES = 10;
export const NEAR_WINDOW_MS = 500;
/** Speech missing from the cleaned stream: this many plain speech frames in the window. */
export const MISMATCH_FRAMES = 20;
/** More while the agent is audible: its own echo may be what was removed. */
export const MISMATCH_FRAMES_AGENT = 30;
export const MISMATCH_WINDOW_MS = 800;
/** The streams are never aligned: frames this far apart still count as the same moment. */
export const LEVEL_SLOP_MS = 200;
/** Cleaned audio takes over only in a pause this long, so its lag repeats silence, not a syllable. */
export const PROMOTE_QUIET_MS = 200;
/** Plain is kept at least this long after going back to it. */
export const MIN_PLAIN_HOLD_MS = 2_000;
/**
 * On a loudspeaker the caller can walk away, and level cannot tell them from a television (the
 * phone evens it out): proof lasts this long after their last near speech.
 */
export const STALE_OPEN_MS = 3_000;
/** At the ear, speech this far under the caller's own level is somebody else. */
export const HELD_LEVEL_MARGIN_DB = 6;
/** That level is the mean of this much proven speech: one window alone may be a sentence's end. */
export const NEAR_LEVEL_FRAMES = 2_000 / FRAME_MS;
/** A replay starts this long before the audio that was held back. */
export const PREROLL_MS = 300;
/** Plain audio kept for a replay: a whole stale window and its pre-roll. */
export const RING_MS = STALE_OPEN_MS + PREROLL_MS;
/** Missing speech this far apart is one stretch. */
export const BURST_GAP_MS = 500;
/** A stretch this short may still be a "yes": it is replayed too. */
export const SHORT_BURST_FRAMES = 10;
/** The cleaned stream stopped, or lags (an overloaded server). */
export const STALL_MS = 300;
export const BEHIND_MS = 300;
export const BEHIND_FOR_MS = 1_000;
/** Isolation removing the caller at the ear this often is off for the call. */
export const HELD_FAIL_LOCK = 2;
/** So is one that keeps changing its mind. */
export const MAX_TRIPS = 30;
/** Plain speech without a speech model: louder than this. */
const NO_MODEL_SPEECH_DBFS = -40;

export type IsolationMode = 'shadow' | 'on';
export type IsolationFeed = 'plain' | 'clean';
/** held: at the ear. open: the caller may be anywhere (loudspeaker, Bluetooth, not reported). */
export type RouteClass = 'held' | 'open';

export function routeClass(route: AudioRoute | undefined): RouteClass {
  switch (route) {
    case 'earpiece':
    case 'headset':
      return 'held';
    case 'speaker':
    case 'bluetooth':
    case 'unknown':
    case undefined:
      return 'open';
  }
}

export interface PlainFrameInfo {
  /** The frame rose over the agent's echo (DuckDetector). */
  overEchoBar: boolean;
  /** Speech probability, when a speech model runs. */
  speechProb: number | undefined;
  /** The agent's voice may be in this audio (DuckDetector). */
  agentAudible: boolean;
}

export type TripReason =
  'mismatch' | 'stale' | 'route' | 'stall' | 'behind' | 'clean_ended' | 'restart';

export type LockReason = 'held_failures' | 'trip_cap' | 'health';

export type IsolationEvent =
  | { type: 'promoted'; atMs: number; nearDbfs: number; route: RouteClass; tripsBefore: number }
  | {
      type: 'tripped';
      reason: TripReason;
      /** How late the oldest audio held back reaches STT (0: nothing was held back). */
      swallowedMs: number;
      replayMs: number;
      /** Held-back audio the ring no longer had: should always be 0. */
      lostMs: number;
      /** Levels over the last moments: the caller's audio, and what isolation left of it. */
      plainDbfs: number;
      cleanDbfs: number;
      nearDbfs?: number;
      sinceNearMs?: number;
      /** How long STT had been hearing the cleaned stream. */
      fedMs: number;
      backlogMs: number;
      route: RouteClass;
    }
  | { type: 'locked'; reason: LockReason };

/** Fields of the call's usage line: counts, times and levels, never words. */
export interface IsolationSummary {
  isolation_mode: IsolationMode;
  /** Time the cleaned stream ran (what LiveKit bills). */
  isolation_s: number;
  /** Time STT heard it (in shadow mode: would have). */
  isolation_fed_s: number;
  isolation_promotions: number;
  isolation_trips: number;
  isolation_trips_mismatch: number;
  isolation_trips_stale: number;
  isolation_trips_health: number;
  isolation_swallowed_ms: number;
  isolation_lost_ms: number;
  /** Background speech kept from STT. */
  isolation_bg_speech_s: number;
  isolation_lag_ms_max: number;
  /** Most matching cleaned frames in one proof window: how close a call that never proved came. */
  isolation_near_frames_max: number;
  isolation_final: IsolationFeed | 'locked';
}

interface LevelFrame {
  at: number;
  dbfs: number;
}

/** Speech the cleaned stream did not carry, since the caller was last heard in it. */
interface Burst {
  start: number;
  lastAt: number;
  frames: number;
  /** Sum of linear power, for its mean level. */
  power: number;
}

export class VoiceIsolation {
  private readonly mode: IsolationMode;
  private readonly startedAt: number;
  private readonly onEvent: (event: IsolationEvent) => void;
  private route: RouteClass;
  private routeKnown: boolean;

  private current: IsolationFeed = 'plain';
  private isLocked = false;
  private endedAt: number | undefined;
  private promotedAt = 0;
  private lastTripAt: number | undefined;

  /** The plain audio STT did not get, newest last; only while it hears the cleaned stream. */
  private ring: { at: number; samples: Int16Array }[] = [];
  private recentPlain: LevelFrame[] = [];
  private recentClean: LevelFrame[] = [];
  private lastOverBarAt = Number.NEGATIVE_INFINITY;
  private agentAudible = false;

  /** Cleaned frames that match the plain audio: times (slop window) and the proof window. */
  private goodAt: number[] = [];
  private near: LevelFrame[] = [];
  /** When the caller was last proven in the cleaned stream; undefined: no proof. */
  private lastNearAt: number | undefined;
  /** The caller's own level, over their latest proven speech. */
  private nearLevels: LevelFrame[] = [];
  private nearDbfs: number | undefined;
  private quietCleanFrames = 0;

  /** Plain speech frames too fresh to judge (a matching cleaned frame may still come). */
  private pending: LevelFrame[] = [];
  private missed: LevelFrame[] = [];
  private burst: Burst | undefined;

  private plainFrames = 0;
  private cleanFrames = 0;
  private plainSinceClean = 0;
  /** Smallest lead of the plain stream over the cleaned one: its lead at a standing start. */
  private baseLead: number | undefined;
  private behindSince: number | undefined;

  private fedMs = 0;
  private promotions = 0;
  private trips = 0;
  private readonly tripCounts = { mismatch: 0, stale: 0, health: 0 };
  private swallowedMs = 0;
  private lostMs = 0;
  private bgFrames = 0;
  private lagMax = 0;
  private nearFramesMax = 0;

  constructor(options: {
    mode: IsolationMode;
    startedAt: number;
    route?: AudioRoute;
    onEvent: (event: IsolationEvent) => void;
  }) {
    this.mode = options.mode;
    this.startedAt = options.startedAt;
    this.onEvent = options.onEvent;
    this.route = routeClass(options.route);
    this.routeKnown = options.route !== undefined;
  }

  /** One 16 kHz plain frame. Returns the audio to hand to STT now, in order. */
  plainFrame(now: number, samples: Int16Array, info: PlainFrameInfo): readonly Int16Array[] {
    if (this.isLocked) return [samples];
    const dbfs = rmsDbfs(samples);
    this.plainFrames += 1;
    this.plainSinceClean += 1;
    this.agentAudible = info.agentAudible;
    if (info.overEchoBar) this.lastOverBarAt = now;
    this.recentPlain.push({ at: now, dbfs });
    dropBefore(this.recentPlain, now - MISMATCH_WINDOW_MS);
    const backlogMs = this.backlogMs();
    this.lagMax = Math.max(this.lagMax, backlogMs);
    if (backlogMs <= BEHIND_MS) this.behindSince = undefined;
    else this.behindSince ??= now;
    if (this.current === 'plain') return [samples];

    this.ring.push({ at: now, samples });
    dropBefore(this.ring, now - RING_MS);
    if (isSpeech(dbfs, info)) this.pending.push({ at: now, dbfs });
    this.judgePending(now);
    const replay = this.checkProof(now);
    if (this.mode === 'shadow') return [samples];
    // A trip with nothing to replay still sends this frame; otherwise the replay ends with it.
    if (replay === undefined) return [];
    return replay.length === 0 ? [samples] : replay;
  }

  /** One 16 kHz cleaned frame. Returns the audio to hand to STT now. */
  cleanFrame(now: number, samples: Int16Array): readonly Int16Array[] {
    // Before the plain stream runs there is nothing to compare it with.
    if (this.isLocked || this.plainFrames === 0) return [];
    this.cleanFrames += 1;
    this.plainSinceClean = 0;
    const lead = this.plainFrames - this.cleanFrames;
    this.baseLead = Math.min(this.baseLead ?? lead, lead);
    const dbfs = rmsDbfs(samples);
    this.recentClean.push({ at: now, dbfs });
    dropBefore(this.recentClean, now - MISMATCH_WINDOW_MS);
    this.quietCleanFrames = dbfs <= CLEAN_SPEECH_DBFS ? this.quietCleanFrames + 1 : 0;
    if (this.carriesPlain(now, dbfs)) this.proof(now);
    if (this.canPromote(now)) this.promote(now);
    return this.current === 'clean' && this.mode === 'on' ? [samples] : [];
  }

  /** The phone moved the call's audio. Returns the audio to hand to STT now. */
  routeChanged(now: number, route: AudioRoute): readonly Int16Array[] {
    const next = routeClass(route);
    // The first report only names the route the proof was made on.
    const moved = this.routeKnown || next !== this.route;
    this.routeKnown = true;
    this.route = next;
    if (!moved || next === 'held' || this.isLocked) return [];
    if (this.current === 'clean') return this.output(this.trip(now, 'route', now));
    this.clearProof();
    return [];
  }

  /** The cleaned stream is gone for good: plain for the rest of the call. */
  cleanEnded(now: number): readonly Int16Array[] {
    if (this.isLocked) return [];
    const replay =
      this.current === 'clean' ? this.trip(now, 'clean_ended', this.afterLastClean()) : [];
    this.lock(now, 'health');
    return this.output(replay);
  }

  /** The caller's audio starts over (a new track): nothing learned so far counts. */
  restarted(now: number): readonly Int16Array[] {
    if (this.isLocked) return [];
    const replay = this.current === 'clean' ? this.trip(now, 'restart') : [];
    this.clearProof();
    this.nearDbfs = undefined;
    this.recentPlain = [];
    this.recentClean = [];
    this.goodAt = [];
    this.quietCleanFrames = 0;
    this.plainFrames = 0;
    this.cleanFrames = 0;
    this.plainSinceClean = 0;
    this.baseLead = undefined;
    this.behindSince = undefined;
    return this.output(replay);
  }

  feed(): IsolationFeed {
    return this.current;
  }

  locked(): boolean {
    return this.isLocked;
  }

  summary(now: number): IsolationSummary {
    const fedMs = this.fedMs + (this.current === 'clean' ? now - this.promotedAt : 0);
    return {
      isolation_mode: this.mode,
      isolation_s: tenths(((this.endedAt ?? now) - this.startedAt) / 1000),
      isolation_fed_s: tenths(fedMs / 1000),
      isolation_promotions: this.promotions,
      isolation_trips: this.trips,
      isolation_trips_mismatch: this.tripCounts.mismatch,
      isolation_trips_stale: this.tripCounts.stale,
      isolation_trips_health: this.tripCounts.health,
      isolation_swallowed_ms: Math.round(this.swallowedMs),
      isolation_lost_ms: Math.round(this.lostMs),
      isolation_bg_speech_s: tenths((this.bgFrames * FRAME_MS) / 1000),
      isolation_lag_ms_max: this.lagMax,
      isolation_near_frames_max: this.nearFramesMax,
      isolation_final: this.isLocked ? 'locked' : this.current,
    };
  }

  /** Test/diagnostic view of state that must stay bounded however long the call runs. */
  retainedState(): Record<string, number> {
    return {
      ring: this.ring.length,
      levels:
        this.recentPlain.length +
        this.recentClean.length +
        this.goodAt.length +
        this.near.length +
        this.nearLevels.length +
        this.pending.length +
        this.missed.length,
    };
  }

  /** The cleaned frame carries the caller: loud, and as loud as the plain audio around it. */
  private carriesPlain(now: number, dbfs: number): boolean {
    if (dbfs <= CLEAN_SPEECH_DBFS) return false;
    let loudest = SILENCE_DBFS;
    for (const frame of this.recentPlain) {
      if (frame.at >= now - LEVEL_SLOP_MS) loudest = Math.max(loudest, frame.dbfs);
    }
    if (dbfs < loudest - CLEAN_MATCH_DB) return false;
    // The agent's echo passes isolation too: over it, only a voice louder than that echo counts.
    return !this.agentAudible || now - this.lastOverBarAt <= LEVEL_SLOP_MS;
  }

  private proof(now: number): void {
    this.goodAt.push(now);
    while (this.goodAt[0] !== undefined && this.goodAt[0] < now - 3 * LEVEL_SLOP_MS) {
      this.goodAt.shift();
    }
    this.near.push({ at: now, dbfs: this.recentPlain.at(-1)?.dbfs ?? SILENCE_DBFS });
    dropBefore(this.near, now - NEAR_WINDOW_MS);
    this.nearFramesMax = Math.max(this.nearFramesMax, this.near.length);
    if (this.near.length < NEAR_FRAMES) return;
    this.lastNearAt = now;
    this.nearLevels.push(this.near[this.near.length - 1]!);
    if (this.nearLevels.length > NEAR_LEVEL_FRAMES) this.nearLevels.shift();
    this.nearDbfs = meanDbfs(this.nearLevels);
    this.burst = undefined;
  }

  private canPromote(now: number): boolean {
    return (
      this.current === 'plain' &&
      this.lastNearAt !== undefined &&
      (this.route === 'held' || now - this.lastNearAt <= STALE_OPEN_MS) &&
      this.quietCleanFrames * FRAME_MS >= PROMOTE_QUIET_MS &&
      (this.lastTripAt === undefined || now - this.lastTripAt >= MIN_PLAIN_HOLD_MS) &&
      this.backlogMs() <= BEHIND_MS
    );
  }

  private promote(now: number): void {
    this.current = 'clean';
    this.promotedAt = now;
    this.promotions += 1;
    this.onEvent({
      type: 'promoted',
      atMs: Math.round(now - this.startedAt),
      nearDbfs: tenths(this.nearDbfs ?? SILENCE_DBFS),
      route: this.route,
      tripsBefore: this.trips,
    });
  }

  /** Sorts plain speech old enough to judge into heard and missed. */
  private judgePending(now: number): void {
    for (;;) {
      const frame = this.pending[0];
      if (frame === undefined || frame.at > now - LEVEL_SLOP_MS) break;
      this.pending.shift();
      if (this.goodAt.some((at) => Math.abs(at - frame.at) <= LEVEL_SLOP_MS)) continue;
      this.bgFrames += 1;
      this.missed.push(frame);
      this.burst ??= { start: frame.at, lastAt: frame.at, frames: 0, power: 0 };
      this.burst.lastAt = frame.at;
      this.burst.frames += 1;
      this.burst.power += power(frame.dbfs);
    }
    dropBefore(this.missed, now - LEVEL_SLOP_MS - MISMATCH_WINDOW_MS);
  }

  /** Whether STT may go on hearing the cleaned stream; the replay when it may not. */
  private checkProof(now: number): readonly Int16Array[] | undefined {
    if (this.plainSinceClean * FRAME_MS >= STALL_MS) {
      return this.trip(now, 'stall', this.afterLastClean());
    }
    if (this.behindSince !== undefined && now - this.behindSince >= BEHIND_FOR_MS) {
      const replay = this.trip(now, 'behind', now - this.backlogMs());
      this.lock(now, 'health');
      return replay;
    }
    if (this.route === 'open') {
      // Within the window missing speech is taken for background; past it, it is replayed.
      const stale = this.lastNearAt === undefined || now - this.lastNearAt > STALE_OPEN_MS;
      return stale ? this.trip(now, 'stale') : undefined;
    }
    return this.checkHeld(now);
  }

  private checkHeld(now: number): readonly Int16Array[] | undefined {
    const { burst } = this;
    if (burst === undefined) return undefined;
    const needed = this.agentAudible ? MISMATCH_FRAMES_AGENT : MISMATCH_FRAMES;
    if (this.missed.length >= needed) {
      const level = meanDbfs(this.missed);
      if (!this.isBackground(level)) return this.trip(now, 'mismatch');
      // Somebody else, further away: only what comes after is still in question.
      const start = this.missed[0]?.at ?? now;
      this.burst = {
        start,
        lastAt: burst.lastAt,
        frames: this.missed.length,
        power: power(level) * this.missed.length,
      };
      return undefined;
    }
    const open = now - LEVEL_SLOP_MS - burst.lastAt <= BURST_GAP_MS;
    if (open && now - burst.start < STALE_OPEN_MS) return undefined;
    // A short or patchy stretch is over: a word at the caller's own level still goes to STT.
    const short = burst.frames >= SHORT_BURST_FRAMES;
    if (short && !this.isBackground(toDbfs(burst.power / burst.frames))) {
      return this.trip(now, 'mismatch');
    }
    this.burst = undefined;
    return undefined;
  }

  private isBackground(dbfs: number): boolean {
    return this.nearDbfs !== undefined && dbfs < this.nearDbfs - HELD_LEVEL_MARGIN_DB;
  }

  /**
   * Back to plain, with the audio STT missed: from `from` or the start of the missing speech,
   * whichever is earlier; nothing when neither is known.
   */
  private trip(now: number, reason: TripReason, from?: number): readonly Int16Array[] {
    const { burst } = this;
    const speechFrom =
      burst !== undefined &&
      (burst.frames >= SHORT_BURST_FRAMES || now - LEVEL_SLOP_MS - burst.lastAt <= BURST_GAP_MS)
        ? burst.start
        : this.pending[0]?.at;
    const start = Math.min(from ?? Infinity, speechFrom ?? Infinity);
    const held = Number.isFinite(start);
    // The ring starts where STT began to hear cleaned audio, so nothing is sent twice as plain.
    const replay = held
      ? this.ring.filter((frame) => frame.at >= start - PREROLL_MS).map((frame) => frame.samples)
      : [];
    const swallowedMs = held ? now - start : 0;
    const lostMs = held ? Math.max(0, (this.ring[0]?.at ?? now) - start) : 0;
    if (burst !== undefined && speechFrom === burst.start) this.bgFrames -= burst.frames;
    const fedMs = now - this.promotedAt;
    this.fedMs += fedMs;
    this.swallowedMs += swallowedMs;
    this.lostMs += lostMs;
    this.trips += 1;
    switch (reason) {
      case 'mismatch':
      case 'stale':
        this.tripCounts[reason] += 1;
        break;
      case 'stall':
      case 'behind':
      case 'clean_ended':
        this.tripCounts.health += 1;
        break;
      case 'route':
      case 'restart':
        break;
    }
    this.current = 'plain';
    this.lastTripAt = now;
    this.onEvent({
      type: 'tripped',
      reason,
      swallowedMs: Math.round(swallowedMs),
      replayMs: replay.length * FRAME_MS,
      lostMs: Math.round(lostMs),
      plainDbfs: tenths(meanDbfs(this.recentPlain)),
      cleanDbfs: tenths(meanDbfs(this.recentClean)),
      ...(this.nearDbfs !== undefined && { nearDbfs: tenths(this.nearDbfs) }),
      ...(this.lastNearAt !== undefined && { sinceNearMs: Math.round(now - this.lastNearAt) }),
      fedMs: Math.round(fedMs),
      backlogMs: this.backlogMs(),
      route: this.route,
    });
    this.clearProof();
    if (this.tripCounts.mismatch >= HELD_FAIL_LOCK) this.lock(now, 'held_failures');
    else if (this.trips >= MAX_TRIPS) this.lock(now, 'trip_cap');
    return replay;
  }

  private lock(now: number, reason: LockReason): void {
    if (this.isLocked) return;
    this.isLocked = true;
    this.endedAt = now;
    this.onEvent({ type: 'locked', reason });
  }

  private clearProof(): void {
    this.lastNearAt = undefined;
    this.near = [];
    this.nearLevels = [];
    this.pending = [];
    this.missed = [];
    this.burst = undefined;
    this.ring = [];
  }

  /** The first plain frame the cleaned stream never answered. */
  private afterLastClean(): number | undefined {
    return this.ring.at(-this.plainSinceClean)?.at ?? this.ring[0]?.at;
  }

  private backlogMs(): number {
    if (this.baseLead === undefined) return 0;
    return Math.max(0, (this.plainFrames - this.cleanFrames - this.baseLead) * FRAME_MS);
  }

  /** In shadow mode STT already got every plain frame. */
  private output(replay: readonly Int16Array[]): readonly Int16Array[] {
    return this.mode === 'shadow' ? [] : replay;
  }
}

function isSpeech(dbfs: number, info: PlainFrameInfo): boolean {
  // Under the agent's echo a frame says nothing about the caller. With no agent to hear, the bar
  // would only hide a quiet caller.
  if (info.agentAudible && !info.overEchoBar) return false;
  return info.speechProb === undefined
    ? dbfs > NO_MODEL_SPEECH_DBFS
    : dbfs > CLEAN_SPEECH_DBFS && info.speechProb >= VOICE_SPEECH_THRESHOLD;
}

function dropBefore(frames: { at: number }[], at: number): void {
  while (frames[0] !== undefined && frames[0].at < at) frames.shift();
}

function power(dbfs: number): number {
  return 10 ** (dbfs / 10);
}

function toDbfs(linear: number): number {
  return linear <= 0 ? SILENCE_DBFS : Math.max(SILENCE_DBFS, 10 * Math.log10(linear));
}

function meanDbfs(frames: readonly LevelFrame[]): number {
  if (frames.length === 0) return SILENCE_DBFS;
  return toDbfs(frames.reduce((sum, frame) => sum + power(frame.dbfs), 0) / frames.length);
}

function tenths(value: number): number {
  return Math.round(value * 10) / 10;
}
