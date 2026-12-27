import type { AudioRoute } from '@twring/contracts';

import { FRAME_MS, SILENCE_DBFS, rmsDbfs } from '../audio/pcm';
import { VOICE_SPEECH_THRESHOLD } from './duck';

/**
 * Voice isolation's safety net (ADR-067): which of the caller's two streams STT hears, the plain
 * one or the one with background voices removed. Pure bookkeeping on the times it is given.
 *
 * Plain until proven: a cleaned stream that went quiet may have removed a television, or the caller
 * (a caller across the room is removed entirely, measured 2026-12-27), and sound alone cannot tell
 * which. So STT hears cleaned audio only once that stream has shown it carries the caller. After
 * that a missing voice is given to STT once it stops, as somebody does who waits for an answer, or
 * after UNSURE_MS, unless it is known to be somebody else's: it talked before the caller did and went
 * on after them, as a television does (the owner's calls, 2026-12-27).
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
/** On a loudspeaker the caller can walk away: only near speech this recent moves STT over. */
export const FRESH_OPEN_MS = 3_000;
/**
 * Missing speech less than this far under the caller's own level is theirs: replay now. Less far with
 * a television on, which is loud at times.
 */
export const HELD_LEVEL_MARGIN_DB = 6;
export const OTHER_LEVEL_MARGIN_DB = 3;
/**
 * Anything quieter may be somebody else, or the caller speaking softly or from further away. It is
 * handed over once it has stopped for this long, at least this far under its own level. Somebody who
 * waits for an answer stops; a television seldom does, and music under it keeps it from counting.
 * Guesses.
 */
export const FINISHED_MS = 1_200;
export const FINISHED_UNDER_DB = 10;
/** One that does not stop, or not audibly over the room's noise, is handed over after this long. */
export const UNSURE_MS = 8_000;
/**
 * A television: this much missing speech before the caller's words and this much right after them.
 * Somebody alone in a room stops when they have asked something. The time before leaves out the
 * agent's answers, which hide it on a loudspeaker. Guesses.
 */
export const BEFORE_FRAMES = 600 / FRAME_MS;
export const BEFORE_WINDOW_MS = 3_000;
export const AFTER_FRAMES = 400 / FRAME_MS;
export const AFTER_WINDOW_MS = 1_200;
/** The caller's words this far apart are looked at one by one. */
export const WORDS_GAP_MS = 600;
/** It is off once nothing of it was heard for this long. */
export const OTHER_OFF_MS = 5_000;
/**
 * A whisper is no speech to the model. Missing sound counts like speech when it stands
 * this far over the quietest FLOOR_BLOCK_FRAMES of the last FLOOR_WINDOW_MS; steady noise does not
 * (mostly within 4 dB on the recordings). A guess too.
 */
export const SOUND_OVER_FLOOR_DB = 8;
export const FLOOR_WINDOW_MS = 3_000;
export const FLOOR_BLOCK_FRAMES = 200 / FRAME_MS;
/** That level is the mean of this much proven speech: one window alone may be a sentence's end. */
export const NEAR_LEVEL_FRAMES = 2_000 / FRAME_MS;
/** A replay starts this long before the audio that was held back. */
export const PREROLL_MS = 300;
/** Plain audio kept for a replay: all of that, and its pre-roll. */
export const RING_MS = UNSURE_MS + FINISHED_MS + PREROLL_MS;
/** Missing speech this far apart is one stretch. */
export const BURST_GAP_MS = 500;
/** And judged after this long, however patchy. */
export const BURST_MAX_MS = 3_000;
/** Less than this missing is a click; from here on it may be a "yes". */
export const SHORT_BURST_FRAMES = 10;
/** The cleaned stream stopped, or lags (an overloaded server). */
export const STALL_MS = 300;
export const BEHIND_MS = 300;
export const BEHIND_FOR_MS = 1_000;
/**
 * Skipped sound went missing while the backlog grew, not at its end: the replay starts where it rose
 * this much over its lowest in the time below, which is also the furthest back it goes. (An older
 * skip leaves some backlog for good, so its level alone says nothing.) Guesses.
 */
export const GROWING_MS = 100;
export const GROWING_REPLAY_MS = 3_000;
/** Times the cleaned stream may fall behind before the call goes on without it. Guess. */
export const BEHIND_LOCK = 5;
/** Isolation removing a voice at the caller's own level this often is off for the call. */
export const FAIL_LOCK = 4;
/** So is one that keeps changing its mind (`unsure` aside: that is somebody far from the phone). */
export const MAX_TRIPS = 30;
/** Plain sound that may be a voice, whatever the speech model says: louder than this. */
const SOUND_DBFS = -40;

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
  /** Several frames in a row did, on a bar that has measured the echo: the caller (DuckDetector). */
  callerActive: boolean;
  /** Speech probability, when a speech model runs. */
  speechProb: number | undefined;
  /** The agent's voice may be in this audio (DuckDetector). */
  agentAudible: boolean;
}

export type TripReason =
  'mismatch' | 'unsure' | 'route' | 'stall' | 'behind' | 'clean_ended' | 'restart';

export type LockReason = 'failures' | 'trip_cap' | 'health' | 'behind';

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
  /** A voice that was held back stopped, and STT was given it: perhaps the caller, unheard. */
  | {
      type: 'released';
      replayMs: number;
      voiceDbfs: number;
      nearDbfs: number;
      route: RouteClass;
    }
  /** Somebody else is talking (a television): from here on STT does not get them, until they stop. */
  | { type: 'kept_out'; voiceDbfs: number; nearDbfs: number; route: RouteClass }
  /** They were silent for OTHER_OFF_MS, or the call's audio started over. */
  | { type: 'other_over'; lastedMs: number }
  /** The cleaned stream is no longer to be trusted: open a new one on the same audio. */
  | { type: 'reopen'; behinds: number }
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
  isolation_trips_unsure: number;
  isolation_trips_health: number;
  /** Voices held back and handed over once they stopped. */
  isolation_releases: number;
  /** Times somebody else was found talking and kept from STT. */
  isolation_kept_out: number;
  /** For how long in all. */
  isolation_other_s: number;
  isolation_swallowed_ms: number;
  isolation_lost_ms: number;
  /** Background speech kept from STT. */
  isolation_bg_speech_s: number;
  isolation_lag_ms_max: number;
  /** Times it fell behind and was opened anew. */
  isolation_behinds: number;
  /** Most matching cleaned frames in one proof window: how close a call that never proved came. */
  isolation_near_frames_max: number;
  isolation_final: IsolationFeed | 'locked';
}

interface LevelFrame {
  at: number;
  dbfs: number;
}

/** Plain sound the cleaned stream may not carry. */
interface SoundFrame extends LevelFrame {
  speech: boolean;
  /** Speech, or loud enough over the noise around it to be a whisper. */
  voice: boolean;
  /** Where it was in the time without the agent's voice; undefined: under it. */
  quietMs: number | undefined;
}

/** One stretch of speech the cleaned stream did not carry. */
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
  private agentAudible = false;
  private callerActive = false;
  /** Mean levels of FLOOR_BLOCK_FRAMES plain frames each, and the block being filled. */
  private blocks: LevelFrame[] = [];
  private block = { frames: 0, power: 0 };

  /** Cleaned frames that match the plain audio: times (slop window) and the proof window. */
  private goodAt: number[] = [];
  private near: LevelFrame[] = [];
  /** When the caller was last proven in the cleaned stream; undefined: no proof. */
  private lastNearAt: number | undefined;
  /** The caller's own level, over their latest proven speech. */
  private nearLevels: LevelFrame[] = [];
  private nearDbfs: number | undefined;
  private quietCleanFrames = 0;

  /** Plain sound too fresh to judge (a matching cleaned frame may still come). */
  private pending: SoundFrame[] = [];
  /** What no cleaned frame matched, as far back as the ring. */
  private heldBack: SoundFrame[] = [];
  /** The loudest plain level STT could not hear in the last FINISHED_MS, frame by frame. */
  private lately: LevelFrame[] = [];
  /** Time without the agent's voice, and the speech missing over its last BEFORE_WINDOW_MS. */
  private quietMs = 0;
  private others: (LevelFrame & { quietMs: number })[] = [];
  /** The caller's latest words, and how much of `others` came just before them. */
  private words: { to: number; frames: number; before: number } | undefined;
  /** Somebody else is known to be talking; when they were last heard. */
  private otherAt: number | undefined;
  private otherSince = 0;
  private otherMs = 0;
  /** Own-level misses while nobody else was known to talk. */
  private failures = 0;
  /** Up to here STT has the plain audio. */
  private hadPlainUntil = Number.NEGATIVE_INFINITY;
  /** The speech among it, over the mismatch window. */
  private missed: LevelFrame[] = [];
  private burst: Burst | undefined;

  private plainFrames = 0;
  private cleanFrames = 0;
  private plainSinceClean = 0;
  /** Smallest lead of the plain stream over the cleaned one: its lead at a standing start. */
  private baseLead: number | undefined;
  private behindSince: number | undefined;
  /** The backlog after each plain frame of the last GROWING_REPLAY_MS. */
  private backlogs: { at: number; ms: number }[] = [];
  /** For the whole call: a new track does not forgive them. */
  private behinds = 0;

  private fedMs = 0;
  private promotions = 0;
  private trips = 0;
  private releases = 0;
  private keptOut = 0;
  private readonly tripCounts = { mismatch: 0, unsure: 0, health: 0 };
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
    this.callerActive = info.callerActive;
    this.measureFloor(now, dbfs);
    this.recentPlain.push({ at: now, dbfs });
    dropBefore(this.recentPlain, now - MISMATCH_WINDOW_MS);
    const backlogMs = this.backlogMs();
    this.lagMax = Math.max(this.lagMax, backlogMs);
    if (backlogMs <= BEHIND_MS) this.behindSince = undefined;
    else this.behindSince ??= now;
    this.backlogs.push({ at: now, ms: backlogMs });
    dropBefore(this.backlogs, now - GROWING_REPLAY_MS);
    if (!info.agentAudible) this.quietMs += FRAME_MS;
    if (isSound(dbfs, info)) {
      const speech = isSpeech(dbfs, info);
      const voice = speech || dbfs >= this.floorDbfs() + SOUND_OVER_FLOOR_DB;
      const quietMs = info.agentAudible ? undefined : this.quietMs;
      this.pending.push({ at: now, dbfs, speech, voice, quietMs });
    }
    if (this.current === 'plain') {
      this.judgePending(now);
      this.followOther(now);
      if (this.isBehind(now)) this.fellBehind(now);
      return [samples];
    }

    this.ring.push({ at: now, samples });
    dropBefore(this.ring, now - RING_MS);
    // Under the agent's echo nobody can be said to have stopped.
    this.lately.push({ at: now, dbfs: info.agentAudible ? Number.POSITIVE_INFINITY : dbfs });
    dropBefore(this.lately, now - FINISHED_MS);
    this.judgePending(now);
    this.followOther(now);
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
    if (this.carriesPlain(now, dbfs)) {
      this.goodAt.push(now);
      dropTimesBefore(this.goodAt, now - 3 * LEVEL_SLOP_MS);
      // The agent's echo passes isolation too: while it can be heard, only the caller's voice over
      // it proves anything.
      if (!this.agentAudible || this.callerActive) this.proof(now);
    }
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
    this.forgetClean();
    this.nearDbfs = undefined;
    this.recentPlain = [];
    this.others = [];
    this.words = undefined;
    this.otherOver(now);
    this.blocks = [];
    this.block = { frames: 0, power: 0 };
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
      isolation_trips_unsure: this.tripCounts.unsure,
      isolation_trips_health: this.tripCounts.health,
      isolation_releases: this.releases,
      isolation_kept_out: this.keptOut,
      isolation_other_s: tenths(
        (this.otherMs +
          (this.otherAt === undefined ? 0 : (this.endedAt ?? now) - this.otherSince)) /
          1000,
      ),
      isolation_swallowed_ms: Math.round(this.swallowedMs),
      isolation_lost_ms: Math.round(this.lostMs),
      isolation_bg_speech_s: tenths((this.bgFrames * FRAME_MS) / 1000),
      isolation_lag_ms_max: this.lagMax,
      isolation_behinds: this.behinds,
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
        this.heldBack.length +
        this.lately.length +
        this.others.length +
        this.blocks.length +
        this.backlogs.length +
        this.missed.length,
    };
  }

  /** The cleaned frame carries what the phone heard: loud, and as loud as the plain audio around it. */
  private carriesPlain(now: number, dbfs: number): boolean {
    if (dbfs <= CLEAN_SPEECH_DBFS) return false;
    let loudest = SILENCE_DBFS;
    for (const frame of this.recentPlain) {
      if (frame.at >= now - LEVEL_SLOP_MS) loudest = Math.max(loudest, frame.dbfs);
    }
    return dbfs >= loudest - CLEAN_MATCH_DB;
  }

  private proof(now: number): void {
    if (this.words === undefined || now - this.words.to > WORDS_GAP_MS) {
      this.judgeWords(now);
      this.words = { to: now, frames: 0, before: this.others.length };
    }
    this.words.to = now;
    this.words.frames += 1;
    this.near.push({ at: now, dbfs: this.recentPlain.at(-1)?.dbfs ?? SILENCE_DBFS });
    dropBefore(this.near, now - NEAR_WINDOW_MS);
    this.nearFramesMax = Math.max(this.nearFramesMax, this.near.length);
    if (this.near.length < NEAR_FRAMES) return;
    this.lastNearAt = now;
    this.nearLevels.push(this.near[this.near.length - 1]!);
    if (this.nearLevels.length > NEAR_LEVEL_FRAMES) this.nearLevels.shift();
    this.nearDbfs = meanDbfs(this.nearLevels);
  }

  private canPromote(now: number): boolean {
    return (
      this.current === 'plain' &&
      this.lastNearAt !== undefined &&
      (this.route === 'held' || now - this.lastNearAt <= FRESH_OPEN_MS) &&
      this.quietCleanFrames * FRAME_MS >= PROMOTE_QUIET_MS &&
      (this.lastTripAt === undefined || now - this.lastTripAt >= MIN_PLAIN_HOLD_MS) &&
      this.backlogMs() <= BEHIND_MS
    );
  }

  private promote(now: number): void {
    this.current = 'clean';
    this.promotedAt = now;
    this.hadPlainUntil = now;
    this.promotions += 1;
    this.onEvent({
      type: 'promoted',
      atMs: Math.round(now - this.startedAt),
      nearDbfs: tenths(this.nearDbfs ?? SILENCE_DBFS),
      route: this.route,
      tripsBefore: this.trips,
    });
  }

  /** Sorts plain sound old enough to judge into heard and missed. */
  private judgePending(now: number): void {
    for (;;) {
      const frame = this.pending[0];
      if (frame === undefined || frame.at > now - LEVEL_SLOP_MS) break;
      this.pending.shift();
      if (this.goodAt.some((at) => Math.abs(at - frame.at) <= LEVEL_SLOP_MS)) continue;
      if (frame.speech) {
        const { at, dbfs, quietMs } = frame;
        if (quietMs !== undefined) this.others.push({ at, dbfs, quietMs });
        if (this.otherAt !== undefined) this.otherAt = now;
      }
      // STT had it.
      if (this.current === 'plain' || frame.at < this.promotedAt) continue;
      this.heldBack.push(frame);
      if (!frame.speech) continue;
      this.bgFrames += 1;
      this.missed.push(frame);
      this.burst ??= { start: frame.at, lastAt: frame.at, frames: 0, power: 0 };
      this.burst.lastAt = frame.at;
      this.burst.frames += 1;
      this.burst.power += power(frame.dbfs);
    }
    const oldest = this.quietMs - BEFORE_WINDOW_MS;
    while (this.others[0] !== undefined && this.others[0].quietMs < oldest) this.others.shift();
    dropBefore(this.missed, now - LEVEL_SLOP_MS - MISMATCH_WINDOW_MS);
    dropBefore(this.heldBack, now - RING_MS);
  }

  private followOther(now: number): void {
    if (this.words !== undefined && now - this.words.to > AFTER_WINDOW_MS + LEVEL_SLOP_MS) {
      this.judgeWords(now);
    }
    if (this.otherAt === undefined) return;
    // Under the agent's echo nobody can be said to have stopped.
    if (this.agentAudible) this.otherAt = now;
    else if (now - this.otherAt > OTHER_OFF_MS) {
      this.otherOver(now);
      this.heldBack = [];
    }
  }

  private otherOver(now: number): void {
    if (this.otherAt === undefined) return;
    const lastedMs = Math.round(now - this.otherSince);
    this.otherAt = undefined;
    this.otherMs += lastedMs;
    this.onEvent({ type: 'other_over', lastedMs });
  }

  /** The caller's words are over: did somebody else talk before them and go on after them? */
  private judgeWords(now: number): void {
    const { words } = this;
    this.words = undefined;
    if (words === undefined || words.frames < NEAR_FRAMES || words.before < BEFORE_FRAMES) return;
    const after = this.others.filter(
      (frame) => frame.at > words.to && frame.at <= words.to + AFTER_WINDOW_MS,
    );
    // As loud as the caller, it may be them.
    const level = meanDbfs(after);
    if (after.length < AFTER_FRAMES || !this.isBackground(level)) return;
    if (this.otherAt === undefined) {
      this.keptOut += 1;
      this.otherSince = now;
      this.onEvent({ type: 'kept_out', ...this.levels(level) });
    }
    this.otherAt = now;
  }

  private levels(voiceDbfs: number) {
    return {
      voiceDbfs: tenths(voiceDbfs),
      nearDbfs: tenths(this.nearDbfs ?? SILENCE_DBFS),
      route: this.route,
    };
  }

  /** Whether STT may go on hearing the cleaned stream; the replay when it may not. */
  private checkProof(now: number): readonly Int16Array[] | undefined {
    if (this.plainSinceClean * FRAME_MS >= STALL_MS) {
      return this.trip(now, 'stall', this.afterLastClean());
    }
    if (this.isBehind(now)) {
      const replay = this.trip(now, 'behind', this.fellBehindAt(now));
      this.fellBehind(now);
      return replay;
    }
    if (this.ownVoiceMissing(now)) return this.trip(now, 'mismatch');
    return this.release(now);
  }

  /**
   * A quieter voice nobody knows to be somebody else's was held back and then stopped: STT gets it
   * now, and goes on hearing the cleaned stream. One that does not stop takes STT back to plain.
   */
  private release(now: number): readonly Int16Array[] | undefined {
    if (this.otherAt !== undefined) return undefined;
    // The words just before may still turn out to be the caller's over a television.
    if (this.words !== undefined && this.words.before >= BEFORE_FRAMES) return undefined;
    const voice = this.voiceSinceProof();
    if (voice.length < SHORT_BURST_FRAMES) return undefined;
    const start = voice[0]!.at;
    if (now - start >= UNSURE_MS) return this.trip(now, 'unsure');
    const first = this.lately[0];
    if (first === undefined || now - first.at < FINISHED_MS - FRAME_MS) return undefined;
    const voiceDbfs = meanDbfs(voice);
    if (this.lately.some((frame) => frame.dbfs > voiceDbfs - FINISHED_UNDER_DB)) return undefined;
    const replay = this.replayFrom(start);
    this.releases += 1;
    this.bgFrames -= this.heldBack.filter((frame) => frame.speech && frame.at >= start).length;
    this.onEvent({
      type: 'released',
      replayMs: replay.length * FRAME_MS,
      ...this.levels(voiceDbfs),
    });
    this.forgetHeldBack();
    this.hadPlainUntil = now;
    return replay;
  }

  /** Speech at the caller's own level is missing: 400 ms of it, or a short stretch that is over. */
  private ownVoiceMissing(now: number): boolean {
    const { burst } = this;
    if (burst === undefined) return false;
    const needed = this.agentAudible ? MISMATCH_FRAMES_AGENT : MISMATCH_FRAMES;
    if (this.missed.length >= needed) {
      const level = meanDbfs(this.missed);
      if (!this.isBackground(level)) return true;
      // Somebody else, or the caller speaking softly: only what comes after can still be a stretch
      // at their own level.
      this.burst = {
        start: this.missed[0]?.at ?? now,
        lastAt: burst.lastAt,
        frames: this.missed.length,
        power: power(level) * this.missed.length,
      };
      return false;
    }
    const open = now - LEVEL_SLOP_MS - burst.lastAt <= BURST_GAP_MS;
    if (open && now - burst.start < BURST_MAX_MS) return false;
    const isWord = burst.frames >= SHORT_BURST_FRAMES;
    if (isWord && !this.isBackground(toDbfs(burst.power / burst.frames))) return true;
    this.burst = undefined;
    return false;
  }

  /** What was held back since the caller was last proven, without steady noise. */
  private voiceSinceProof(): SoundFrame[] {
    const since = this.lastNearAt ?? Number.NEGATIVE_INFINITY;
    // Noise that began only just before a frame stands over the old floor, not over today's.
    const bar = this.floorDbfs() + SOUND_OVER_FLOOR_DB;
    return this.heldBack.filter(
      (frame) => frame.at > since && (frame.speech || (frame.voice && frame.dbfs >= bar)),
    );
  }

  /** Where a replay starts. Level alone decides on an open route: it costs STT some noise at most. */
  private heldBackSince(): number | undefined {
    const since = this.lastNearAt ?? Number.NEGATIVE_INFINITY;
    const first =
      this.route === 'open'
        ? this.heldBack.find((frame) => frame.at > since)
        : this.voiceSinceProof()[0];
    return (first ?? this.pending[0])?.at;
  }

  private measureFloor(now: number, dbfs: number): void {
    this.block.frames += 1;
    this.block.power += power(dbfs);
    if (this.block.frames === FLOOR_BLOCK_FRAMES) {
      this.blocks.push({ at: now, dbfs: toDbfs(this.block.power / FLOOR_BLOCK_FRAMES) });
      this.block = { frames: 0, power: 0 };
    }
    dropBefore(this.blocks, now - FLOOR_WINDOW_MS);
  }

  private floorDbfs(): number {
    if (this.blocks.length === 0) return SILENCE_DBFS;
    return Math.min(...this.blocks.map((block) => block.dbfs));
  }

  private isBackground(dbfs: number): boolean {
    const margin = this.otherAt === undefined ? HELD_LEVEL_MARGIN_DB : OTHER_LEVEL_MARGIN_DB;
    return this.nearDbfs !== undefined && dbfs < this.nearDbfs - margin;
  }

  /**
   * Back to plain, with the audio STT missed since the last proof: from `from`, or the first sound
   * held back, whichever is earlier; nothing when neither is known.
   */
  private trip(now: number, reason: TripReason, from?: number): readonly Int16Array[] {
    const { burst } = this;
    // A mismatch may have begun before that proof.
    const wordFrom = reason === 'mismatch' ? burst?.start : undefined;
    const start = Math.min(
      from ?? Infinity,
      wordFrom ?? Infinity,
      this.heldBackSince() ?? Infinity,
    );
    const held = Number.isFinite(start);
    const replay = held ? this.replayFrom(start) : [];
    const swallowedMs = held ? now - start : 0;
    const lostMs = held ? this.lostSince(start) : 0;
    this.bgFrames -= this.heldBack.filter((frame) => frame.speech && frame.at >= start).length;
    const fedMs = now - this.promotedAt;
    this.fedMs += fedMs;
    this.swallowedMs += swallowedMs;
    this.lostMs += lostMs;
    this.trips += 1;
    switch (reason) {
      case 'mismatch':
        this.tripCounts.mismatch += 1;
        // A television is loud at times: no failure to hear the caller.
        if (this.otherAt === undefined) this.failures += 1;
        break;
      case 'unsure':
        this.tripCounts.unsure += 1;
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
    if (this.failures >= FAIL_LOCK) this.lock(now, 'failures');
    else if (this.trips - this.tripCounts.unsure >= MAX_TRIPS) this.lock(now, 'trip_cap');
    return replay;
  }

  private lock(now: number, reason: LockReason): void {
    if (this.isLocked) return;
    this.isLocked = true;
    this.endedAt = now;
    this.onEvent({ type: 'locked', reason });
  }

  /** The ring starts where STT began to hear cleaned audio, so nothing is sent twice as plain. */
  private replayFrom(start: number): Int16Array[] {
    return this.ring
      .filter((frame) => frame.at >= start - PREROLL_MS)
      .map((frame) => frame.samples);
  }

  /** Audio since `start` that is no longer kept and that STT never had. */
  private lostSince(start: number): number {
    const kept = this.ring[0]?.at;
    return kept === undefined ? 0 : Math.max(0, kept - Math.max(start, this.hadPlainUntil));
  }

  private clearProof(): void {
    this.lastNearAt = undefined;
    this.near = [];
    this.nearLevels = [];
    this.forgetHeldBack();
  }

  private forgetHeldBack(): void {
    this.pending = [];
    this.missed = [];
    this.heldBack = [];
    this.lately = [];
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

  private fellBehindAt(now: number): number {
    const lowest = Math.min(...this.backlogs.map((backlog) => backlog.ms));
    const grew = this.backlogs.findLast((backlog) => backlog.ms <= lowest + GROWING_MS)?.at ?? now;
    return Math.min(now - this.backlogMs(), grew - GROWING_MS);
  }

  private isBehind(now: number): boolean {
    return this.behindSince !== undefined && now - this.behindSince >= BEHIND_FOR_MS;
  }

  /**
   * A hiccup makes the cleaned stream skip sound for good, so the count stays off although the two
   * run level again (seen in a real room, 2026-12-27). A stream that is truly late looks the same and
   * would delay every turn. So neither is used again: a fresh stream is asked for, whose count tells
   * the truth, and has to be proven like the first. One that keeps falling behind is given up.
   */
  private fellBehind(now: number): void {
    this.clearProof();
    this.forgetClean();
    this.behinds += 1;
    if (this.behinds >= BEHIND_LOCK) this.lock(now, 'behind');
    else this.onEvent({ type: 'reopen', behinds: this.behinds });
  }

  /** The next cleaned frame comes from a new stream. */
  private forgetClean(): void {
    this.recentClean = [];
    this.goodAt = [];
    this.quietCleanFrames = 0;
    this.plainFrames = 0;
    this.cleanFrames = 0;
    this.plainSinceClean = 0;
    this.baseLead = undefined;
    this.behindSince = undefined;
    this.backlogs = [];
  }

  /** In shadow mode STT already got every plain frame. */
  private output(replay: readonly Int16Array[]): readonly Int16Array[] {
    return this.mode === 'shadow' ? [] : replay;
  }
}

/** Speech, or sound loud enough to be a whisper the speech model does not know. */
function isSound(dbfs: number, info: PlainFrameInfo): boolean {
  // Under the agent's echo a frame says nothing about the caller. With no agent to hear, the bar
  // would only hide a quiet caller.
  if (info.agentAudible && !(info.overEchoBar && info.callerActive)) return false;
  return dbfs > SOUND_DBFS || isSpeech(dbfs, info);
}

function isSpeech(dbfs: number, info: PlainFrameInfo): boolean {
  return info.speechProb === undefined
    ? dbfs > SOUND_DBFS
    : dbfs > CLEAN_SPEECH_DBFS && info.speechProb >= VOICE_SPEECH_THRESHOLD;
}

function dropBefore(frames: { at: number }[], at: number): void {
  while (frames[0] !== undefined && frames[0].at < at) frames.shift();
}

function dropTimesBefore(times: number[], at: number): void {
  while (times[0] !== undefined && times[0] < at) times.shift();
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
