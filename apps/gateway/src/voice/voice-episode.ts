import { FRAME_MS } from '../audio/pcm';
import type { Scheduler } from '../calls/scheduler';

/**
 * Caller voice episodes (diagnostics only, 2026-12-05): one per stretch of the caller's voice the
 * duck detector saw rise over the agent's echo, whatever came of it. Logs show barge-ins that
 * worked; these show the ones STT never heard. Nothing here changes the call.
 */

/** An episode ends after the caller has been under the bar this long. */
export const EPISODE_QUIET_MS = 700;
/** Nor runs longer than this from its onset. */
export const EPISODE_MAX_MS = 8_000;
/** A quiet run at least this long between loud frames counts as a gap. */
export const EPISODE_GAP_MS = 100;
/** STT reporting a turn start this long after the episode ended still counts as hearing it. */
export const EPISODE_STT_GRACE_MS = 3_000;

export interface VoiceEpisodeStats {
  peakDbfs: number;
  floorDbfs: number;
  loudMs: number;
  spanMs: number;
  gaps: number;
  longestGapMs: number;
}

interface OpenEpisode {
  startedAt: number;
  lastLoudAt: number;
  peakDbfs: number;
  floorDbfs: number;
  loudMs: number;
  quietMs: number;
  gaps: number;
  longestGapMs: number;
}

/** Loud/quiet bookkeeping on caller frames; pure, at most one episode open. */
export class VoiceEpisodeTracker {
  private open: OpenEpisode | undefined;

  /** The detector fired. A new onset while one is open extends it. */
  onset(now: number, peakDbfs: number, floorDbfs: number): void {
    if (this.open !== undefined) return;
    this.open = {
      startedAt: now,
      lastLoudAt: now,
      peakDbfs,
      floorDbfs,
      loudMs: 0,
      quietMs: 0,
      gaps: 0,
      longestGapMs: 0,
    };
  }

  /** One caller frame, loud if over the detector's bar. Returns the episode if it just ended. */
  frame(now: number, peakDbfs: number, loud: boolean): VoiceEpisodeStats | undefined {
    const open = this.open;
    if (open === undefined) return undefined;
    if (loud) {
      if (open.quietMs >= EPISODE_GAP_MS) {
        open.gaps += 1;
        open.longestGapMs = Math.max(open.longestGapMs, open.quietMs);
      }
      open.quietMs = 0;
      open.loudMs += FRAME_MS;
      open.lastLoudAt = now;
      open.peakDbfs = Math.max(open.peakDbfs, peakDbfs);
    } else {
      open.quietMs += FRAME_MS;
      if (open.quietMs >= EPISODE_QUIET_MS) return this.close();
    }
    if (now - open.startedAt >= EPISODE_MAX_MS) return this.close();
    return undefined;
  }

  /** Ends the open episode now (call end), if there is one. */
  close(): VoiceEpisodeStats | undefined {
    const open = this.open;
    if (open === undefined) return undefined;
    this.open = undefined;
    return {
      peakDbfs: open.peakDbfs,
      floorDbfs: open.floorDbfs,
      loudMs: open.loudMs,
      spanMs: open.lastLoudAt - open.startedAt,
      gaps: open.gaps,
      longestGapMs: open.longestGapMs,
    };
  }
}

/** What the duck did with the episode's onset: ducked, a duck_skipped reason, or not tried. */
export type EpisodeDuckOutcome =
  | 'ducked'
  | 'already_ducked'
  | 'disabled'
  | 'stt_started'
  | 'no_speech'
  | 'muted'
  | 'not_playing'
  | 'answer_start'
  | 'answer_end'
  | 'unsupported';

interface Episode {
  onsetAt: number;
  generationId: string | undefined;
  duck: EpisodeDuckOutcome;
  peakDbfs: number;
  floorDbfs: number;
  sttAt: number | undefined;
  bargeInAt: number | undefined;
  stats: VoiceEpisodeStats | undefined;
  /** Set once the voice ended: the STT grace runs, then the line is logged. */
  cancelGrace: (() => void) | undefined;
}

/**
 * Joins an episode's onset with what the conversation then did (duck, STT turn start, barge-in)
 * and logs `caller_voice_episode` once it is final; `caller_voice_summary` at the end of the call.
 * Holds at most one episode: a new onset while the last is in its STT grace logs that one first.
 */
export class CallerVoiceDiagnostics {
  private episode: Episode | undefined;
  private closed = false;
  private readonly summary = { episodes: 0, heard: 0, unheard: 0, unheardLoudMs: 0 };

  constructor(
    private readonly scheduler: Scheduler,
    private readonly log: (event: string, fields: Record<string, unknown>) => void,
  ) {}

  onset(
    peakDbfs: number,
    floorDbfs: number,
    detail: { generationId: string | undefined; duck: EpisodeDuckOutcome; sttActive: boolean },
  ): void {
    if (this.closed) return;
    if (this.episode !== undefined && this.episode.cancelGrace === undefined) return;
    this.flush();
    const now = this.scheduler.now();
    this.episode = {
      onsetAt: now,
      generationId: detail.generationId,
      duck: detail.duck,
      peakDbfs,
      floorDbfs,
      // STT already in a turn at the onset: it was heard from the start.
      sttAt: detail.sttActive ? now : undefined,
      bargeInAt: undefined,
      stats: undefined,
      cancelGrace: undefined,
    };
  }

  sttStarted(): void {
    if (this.episode !== undefined) this.episode.sttAt ??= this.scheduler.now();
  }

  bargeIn(): void {
    if (this.episode !== undefined) this.episode.bargeInAt ??= this.scheduler.now();
  }

  /** The caller's voice went quiet (or hit the cap): final after the STT grace. */
  ended(stats: VoiceEpisodeStats): void {
    const episode = this.episode;
    if (episode === undefined || episode.cancelGrace !== undefined) return;
    episode.stats = stats;
    episode.cancelGrace = this.scheduler.setTimeout(() => this.flush(), EPISODE_STT_GRACE_MS);
  }

  /** Call end: the episode in hand is logged as it stands, then the summary. */
  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    if (this.summary.episodes === 0) return;
    this.log('caller_voice_summary', {
      episodes: this.summary.episodes,
      episodes_heard: this.summary.heard,
      episodes_unheard: this.summary.unheard,
      unheard_loud_ms_total: this.summary.unheardLoudMs,
    });
  }

  private flush(): void {
    const episode = this.episode;
    if (episode === undefined) return;
    this.episode = undefined;
    episode.cancelGrace?.();
    const stats = episode.stats;
    const { sttAt } = episode;
    const heard = sttAt !== undefined;
    const loudMs = stats?.loudMs ?? 0;
    this.summary.episodes += 1;
    if (heard) this.summary.heard += 1;
    else {
      this.summary.unheard += 1;
      this.summary.unheardLoudMs += loudMs;
    }
    this.log('caller_voice_episode', {
      ...(episode.generationId !== undefined && { generation_id: episode.generationId }),
      peak_dbfs: round1(Math.max(episode.peakDbfs, stats?.peakDbfs ?? episode.peakDbfs)),
      floor_dbfs: round1(episode.floorDbfs),
      loud_ms: loudMs,
      span_ms: Math.round(stats?.spanMs ?? 0),
      gaps: stats?.gaps ?? 0,
      longest_gap_ms: stats?.longestGapMs ?? 0,
      duck: episode.duck,
      stt_start_ms: sttAt === undefined ? null : Math.round(sttAt - episode.onsetAt),
      barge_in_ms:
        episode.bargeInAt === undefined ? null : Math.round(episode.bargeInAt - episode.onsetAt),
      cut: episode.bargeInAt !== undefined,
      heard,
    });
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
