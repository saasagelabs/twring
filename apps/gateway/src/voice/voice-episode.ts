import { FRAME_MS } from '../audio/pcm';
import type { Scheduler } from '../calls/scheduler';
import {
  VOICE_CUT_GAP_MS,
  VOICE_CUT_MS,
  VOICE_LOUD_DBFS,
  VOICE_LOUD_MARGIN_DB,
  VOICE_LOUD_MS,
  VOICE_LOUD_THRESHOLD,
  VOICE_LOUD_WINDOW_MS,
  VOICE_SPEECH_THRESHOLD,
  VOICE_SURE_LAG_MS,
  VOICE_SURE_MARGIN_DB,
  VOICE_SURE_MS,
  VOICE_SURE_THRESHOLD,
} from './duck';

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
  /** Quiet since the last loud frame when the episode ended (0 at the cap or call end). */
  endQuietMs: number;
  /** Highest speech probability seen (2 decimals); absent without a speech detector result. */
  speechMax?: number;
  /** Loud frames the speech detector called speech (absent means 0). */
  speechMs?: number;
}

/** The caller's voice held over the bar for VOICE_CUT_MS since an onset (voice pause). */
export interface SustainedVoice {
  voiceMs: number;
  /** From the onset to now. */
  detectMs: number;
  /** The speech probability on the frame that reported it, when known; the highest when `sure` or `loud`. */
  speechProb?: number;
  /** Reported early, at VOICE_SURE_MS, because the speech detector was sure (`setSure`). */
  sure?: true;
  /** Reported on loud scraps the speech detector was not sure of (`setLoud`). */
  loud?: true;
  /** The loudest frame since the onset, over the echo floor at it (with `setSure`). */
  marginDb?: number;
}

/** Loud ms since the latest onset, and whether it can still become a voice pause. */
interface CutCandidate {
  onsetAt: number;
  /** Loud frames the VAD did not reject: what VOICE_CUT_MS counts. */
  loudMs: number;
  /** Every loud frame, speech or not: what tells a click from a sustained sound (a false duck). */
  rawLoudMs: number;
  quietMs: number;
  alive: boolean;
  reported: boolean;
  sureReported: boolean;
  loudReported: boolean;
  peakDbfs: number;
  floorDbfs: number;
  /** The last loud frame that counted as speech. */
  speechAt: number | undefined;
  /** Highest speech probability up to VOICE_SURE_LAG_MS after `speechAt`. */
  speechMax: number;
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
  speechMax: number | undefined;
  speechMs: number;
}

/** Loud/quiet bookkeeping on caller frames; pure, at most one episode open. */
export class VoiceEpisodeTracker {
  private open: OpenEpisode | undefined;
  /** Kept after the episode ends: a duck released later asks how loud its onset got. */
  private candidate: CutCandidate | undefined;
  private sustainedNow: SustainedVoice | undefined;
  private sure = false;
  private loud = false;
  /** With `setLoud`: the loud frames of the last VOICE_LOUD_WINDOW_MS, also from before an onset. */
  private scraps: { at: number; peakDbfs: number; prob: number }[] = [];

  /** Report short pieces the speech detector is sure of too (Android loudspeaker hold). */
  setSure(on: boolean): void {
    this.sure = on;
  }

  /** Report loud scraps of a voice too (Android loudspeaker hold, SPEAKER_HOLD_LOUD). */
  setLoud(on: boolean): void {
    this.loud = on;
    this.scraps = [];
  }

  /** The detector fired. A new onset while one is open extends it (and starts a new candidate). */
  onset(now: number, peakDbfs: number, floorDbfs: number): void {
    this.candidate = {
      onsetAt: now,
      loudMs: 0,
      rawLoudMs: 0,
      quietMs: 0,
      alive: true,
      reported: false,
      sureReported: false,
      loudReported: false,
      peakDbfs,
      floorDbfs,
      speechAt: undefined,
      speechMax: 0,
    };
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
      speechMax: undefined,
      speechMs: 0,
    };
  }

  /**
   * One caller frame, loud if over the detector's bar. `speechProb` is the speech detector's latest
   * probability (undefined without one, or before its first result): a loud frame it calls not
   * speech neither counts toward the voice pause nor breaks it. Returns the episode if it just ended.
   */
  frame(
    now: number,
    peakDbfs: number,
    loud: boolean,
    speechProb?: number,
  ): VoiceEpisodeStats | undefined {
    this.sustainedNow = undefined;
    if (this.loud && loud) {
      this.scraps.push({ at: now, peakDbfs, prob: speechProb ?? 0 });
      this.scraps = this.scraps.filter(({ at }) => now - at < VOICE_LOUD_WINDOW_MS);
    }
    const open = this.open;
    if (open === undefined) return undefined;
    const speech = speechProb === undefined ? undefined : speechProb >= VOICE_SPEECH_THRESHOLD;
    this.cutFrame(now, peakDbfs, loud, speech, speechProb);
    if (this.loud && loud) this.reportLoud(now);
    if (speechProb !== undefined) open.speechMax = Math.max(open.speechMax ?? 0, speechProb);
    if (loud) {
      if (speech === true) open.speechMs += FRAME_MS;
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
      if (open.quietMs >= EPISODE_QUIET_MS) return this.close(open.quietMs);
    }
    if (now - open.startedAt >= EPISODE_MAX_MS) return this.close();
    return undefined;
  }

  /**
   * Loud ms since the latest onset (whatever its gaps), if there was one. Not speech-gated: a
   * 300 ms cough is a sustained sound (a false duck, learned as echo), not a click.
   */
  voiceMs(): number | undefined {
    return this.candidate?.rawLoudMs;
  }

  /**
   * Set on the frame that held the voice over the bar for VOICE_CUT_MS, once per onset; with
   * `setSure` also before that, once, on a short piece that is surely speech (`sure`); with
   * `setLoud` also once on loud scraps, before either of them (`loud`).
   */
  sustained(): SustainedVoice | undefined {
    return this.sustainedNow;
  }

  private cutFrame(
    now: number,
    peakDbfs: number,
    loud: boolean,
    speech: boolean | undefined,
    speechProb: number | undefined,
  ): void {
    const c = this.candidate;
    if (c === undefined) return;
    if (!loud) {
      c.quietMs += FRAME_MS;
      if (c.quietMs > VOICE_CUT_GAP_MS && !c.reported) c.alive = false;
      this.reportSure(c, now, speechProb);
      return;
    }
    c.rawLoudMs += FRAME_MS;
    c.peakDbfs = Math.max(c.peakDbfs, peakDbfs);
    // Loud but not speech (a cough, a tap): neutral. Not counted, so noise never reaches
    // VOICE_CUT_MS; not quiet either, so the VAD's lag at a word's start does not end the candidate.
    if (speech === false) return;
    c.quietMs = 0;
    c.loudMs += FRAME_MS;
    c.speechAt = now;
    if (c.alive && !c.reported && c.loudMs >= VOICE_CUT_MS) {
      c.reported = true;
      this.sustainedNow = {
        voiceMs: c.loudMs,
        detectMs: now - c.onsetAt,
        ...(speechProb !== undefined && { speechProb: round2(speechProb) }),
        ...(this.sure && { marginDb: round1(c.peakDbfs - c.floorDbfs) }),
      };
      return;
    }
    this.reportSure(c, now, speechProb);
  }

  /**
   * The echo canceller chops a word into pieces, so gaps do not matter here: only how much speech
   * came since the onset, how loud, and how sure the detector got.
   */
  private reportSure(c: CutCandidate, now: number, speechProb: number | undefined): void {
    if (!this.sure || c.reported || c.sureReported) return;
    if (speechProb === undefined || c.speechAt === undefined) return;
    if (now - c.speechAt > VOICE_SURE_LAG_MS) return;
    c.speechMax = Math.max(c.speechMax, speechProb);
    const marginDb = c.peakDbfs - c.floorDbfs;
    if (c.loudMs < VOICE_SURE_MS || c.speechMax < VOICE_SURE_THRESHOLD) return;
    if (marginDb < VOICE_SURE_MARGIN_DB) return;
    c.sureReported = true;
    this.sustainedNow = {
      voiceMs: c.loudMs,
      detectMs: now - c.onsetAt,
      speechProb: round2(c.speechMax),
      sure: true,
      marginDb: round1(marginDb),
    };
  }

  /** Loud scraps since just before the onset, one of them a little like speech. */
  private reportLoud(now: number): void {
    const c = this.candidate;
    if (c === undefined || c.reported || c.sureReported || c.loudReported) return;
    const bar = Math.max(VOICE_LOUD_DBFS, c.floorDbfs + VOICE_LOUD_MARGIN_DB);
    const scraps = this.scraps.filter(({ peakDbfs }) => peakDbfs >= bar);
    const speechProb = Math.max(...scraps.map(({ prob }) => prob));
    const voiceMs = scraps.length * FRAME_MS;
    if (voiceMs < VOICE_LOUD_MS || speechProb < VOICE_LOUD_THRESHOLD) return;
    c.loudReported = true;
    this.sustainedNow = {
      voiceMs,
      detectMs: now - c.onsetAt,
      speechProb: round2(speechProb),
      loud: true,
      marginDb: round1(Math.max(...scraps.map(({ peakDbfs }) => peakDbfs)) - c.floorDbfs),
    };
  }

  /** Ends the open episode now (call end), if there is one. */
  close(endQuietMs = 0): VoiceEpisodeStats | undefined {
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
      endQuietMs,
      ...(open.speechMax !== undefined && { speechMax: round2(open.speechMax) }),
      speechMs: open.speechMs,
    };
  }
}

/** What the duck did with the episode's onset: ducked, a duck_skipped reason, or not tried. */
export type EpisodeDuckOutcome =
  | 'ducked'
  | 'already_ducked'
  | 'disabled'
  | 'paused'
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
  cutSource: 'voice' | 'stt' | undefined;
  paused: boolean;
  resumed: boolean;
  /** SPEAKER_HOLD=shadow: `on` would have held the agent. */
  wouldHold: boolean;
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
      cutSource: undefined,
      paused: false,
      resumed: false,
      wouldHold: false,
      stats: undefined,
      cancelGrace: undefined,
    };
  }

  sttStarted(): void {
    if (this.episode !== undefined) this.episode.sttAt ??= this.scheduler.now();
  }

  bargeIn(source: 'voice' | 'stt'): void {
    if (this.episode === undefined || this.episode.bargeInAt !== undefined) return;
    this.episode.bargeInAt = this.scheduler.now();
    this.episode.cutSource = source;
  }

  /** The voice paused the agent (voice pause). */
  paused(): void {
    if (this.episode !== undefined) this.episode.paused = true;
  }

  /** The loudspeaker hold would have started (shadow). */
  wouldHold(): void {
    if (this.episode !== undefined) this.episode.wouldHold = true;
  }

  /** A voice pause came to nothing: the agent went on. */
  resumed(): void {
    if (this.episode !== undefined) this.episode.resumed = true;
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
      ...(stats?.speechMax !== undefined && { speech_max: stats.speechMax }),
      speech_ms: stats?.speechMs ?? 0,
      duck: episode.duck,
      stt_start_ms: sttAt === undefined ? null : Math.round(sttAt - episode.onsetAt),
      barge_in_ms:
        episode.bargeInAt === undefined ? null : Math.round(episode.bargeInAt - episode.onsetAt),
      cut: episode.bargeInAt !== undefined,
      cut_source: episode.cutSource ?? null,
      paused: episode.paused,
      resumed: episode.resumed,
      ...(episode.wouldHold && { would_hold: true }),
      heard,
    });
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
