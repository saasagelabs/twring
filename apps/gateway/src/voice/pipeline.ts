import { FRAME_MS, SAMPLES_PER_FRAME, peakDbfs } from '../audio/pcm';
import { Downsampler48To16, FrameAssembler } from '../audio/resample';
import { SpeechStats, type SpeechAudioSummary } from '../audio/speech-stats';
import type { CallLogger } from '../calls/runtime';
import type { Scheduler } from '../calls/scheduler';

import { SttBacklog } from './stt-backlog';
import { retryTtsId, retryable } from './tts-retry';
import {
  VoiceProviderError,
  type EarlyEnd,
  type SttEvent,
  type SttProvider,
  type SttSession,
  type TtsEvent,
  type TtsProvider,
  type TtsSession,
  type VoiceError,
} from './types';

/** Longest caption sent to the phone; status packets are size-capped. */
export const MAX_CAPTION_CHARS = 1500;

/** Reconnect delays after a recoverable provider drop; then the call is reported as failed. */
const RECONNECT_DELAYS_MS = [250, 1000, 3000] as const;
/**
 * Answers in a row that may fail with a generation error before any audio plays, before the call
 * ends as voice_failed. One failure can be a passing provider hiccup; two in a row with nothing
 * heard means the caller is talking to silence (production 2026-11-16).
 */
const SILENT_ANSWERS_FATAL = 2;
/**
 * Times one answer is picked up again after its voice connection dropped mid-answer; a further
 * drop fails it as before. Each pickup also spends a reconnect, so this only bounds repetition.
 */
const MAX_SPEECH_RESUMES = 2;
/**
 * A one-off generation error on an answer that has not made a sound yet is retried once on the
 * same voice after this wait (production 2026-11-23: a few generic errors per day). A missing voice
 * (404), a refused key or used-up quota is never retried: it would fail the same way.
 */
const TTS_RETRY_DELAY_MS = 250;
/**
 * The slowest reading rate any voice speaks at, in ms per character. Heard text is estimated with
 * it, so the estimate falls short of what was really heard: a pickup repeats a little rather than
 * skip words the caller never heard.
 */
const SURELY_HEARD_MS_PER_CHAR = 100;
/** Latin sentence ends need a space after them; CJK ones and the Hindi danda need none. */
const SENTENCE_END = /(?:[.!?…]+["'”’)\]]*\s+|[。！？।॥]+["'”’)\]」]*\s*)/g;

/**
 * An answer whose text has all been sent and that has made no sound (no audio, no done) this long
 * is treated as a failed generation: retried once, then spoken on a backup voice when there is one.
 * After pipecat `tts_service.py` (stop_frame_timeout_s 3.0, silent contexts mark the service
 * unusable) and livekit/agents `tts/tts.py` ("no audio frames were pushed" raises and retries).
 * It starts at the end of the text, not the first words: an agent may pause mid-answer for a tool,
 * and a provider may hold text until it is flushed.
 */
export const TTS_WATCHDOG_MS = 5_000;

/**
 * Where to pick an answer up after its voice dropped: the start of the sentence the caller was
 * hearing, judged from how much audio played (`heardMs`). Nothing heard starts over.
 */
export function resumeOffset(text: string, heardMs: number): number {
  const heardChars = Math.floor(heardMs / SURELY_HEARD_MS_PER_CHAR);
  if (heardChars <= 0) return 0;
  let start = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    if (end > heardChars) break;
    start = end;
  }
  return start;
}
/**
 * A reconnected session counts as healthy (its retry budget is restored) only after staying up
 * this long, so a provider that accepts and then drops at once cannot reconnect-storm forever.
 */
export const RECONNECT_STABLE_MS = 10_000;

/** A caller frame peaking above this while the agent speaks counts as the caller's voice onset. */
export const VOICE_ONSET_DBFS = -35;
/** The onset is forgotten once the caller has stayed below the threshold this long. */
const VOICE_ONSET_RESET_MS = 300;

/** Playout bookkeeping is kept for this many recent generations (echo window lookups). */
const PLAYOUT_HISTORY = 8;

/**
 * STT providers close a stream that receives no audio for about 10 s (Deepgram's documented idle
 * timeout). Caller frames stop while the phone is muted or away (rejoin grace), so after this long
 * without audio the pipeline sends a short run of silence: plain audio, which every Flux model
 * accepts, and which can never start a turn.
 */
export const STT_IDLE_KEEPALIVE_MS = 4_000;
/** 100 ms of 16 kHz silence per keepalive. */
const STT_KEEPALIVE_SAMPLES = 1600;
const STT_SAMPLE_RATE = 16_000;
/** Caller audio held while STT reconnects: the newest 2 s, sent first on the new session. */
const STT_BACKLOG_SAMPLES = STT_SAMPLE_RATE * 2;
/** TTS delivers 48 kHz mono linear16: 96 000 bytes per second. */
const TTS_BYTES_PER_SECOND = 96_000;

/** Provider usage of one pipeline, for the call's usage summary. */
export interface VoiceUsage {
  sttAudioMs: number;
  sttConnectedMs: number;
  ttsChars: number;
  ttsAudioMs: number;
  sttReconnects: number;
  /** Caller audio older than the reconnect backlog (STT_BACKLOG_SAMPLES) that never reached STT. */
  sttAudioDroppedMs: number;
  ttsReconnects: number;
}

/** Why a speech generation was cancelled, for telemetry. */
export type SpeechCancelReason = 'barge_in' | 'superseded' | 'call_ended' | 'replaced' | 'failed';

export interface VoicePipelineOptions {
  callId: string;
  stt: SttProvider;
  tts: TtsProvider;
  /**
   * The voice for when `tts` is lost for good, one that may not read what `tts` reads (ADR-069):
   * `onFailed` runs as after `replaceTts`. An error `unless` is true for ends the call as without it.
   */
  fallback?: {
    provider: TtsProvider;
    onFailed: () => void;
    unless: (error: VoiceError) => boolean;
  };
  scheduler: Scheduler;
  logger: CallLogger;
  /** STT is confident the caller started a turn. */
  onUserSpeechStarted: () => void;
  /** A turn started but ended without any words (noise, a cough): nothing to commit. */
  onUserSpeechDiscarded: () => void;
  /** Live, uncommitted words of the caller's turn (echo rejection confirms barge-in on these). */
  onUserPartial?: (text: string) => void;
  /** The caller yielded the floor; `text` is the committed turn. */
  onUserTurn: (text: string) => void;
  /** Live caption for the phone. `final` marks a committed user turn. */
  onCaption: (caption: { turnIndex: number; text: string; final: boolean }) => void;
  /**
   * A speech generation's audio: `playing` when its first frame is published, `finished` after its
   * last, `failed` when the provider lost it. A cancelled generation reports nothing further.
   * `cutOff` marks a failure after part of the answer played: the rest of it was lost.
   */
  onSpeech: (speech: {
    generationId: string;
    state: 'playing' | 'finished' | 'failed';
    cutOff?: boolean;
    /** Failed because the caller spoke while the answer waited for its voice to come back. */
    callerSpoke?: boolean;
  }) => void;
  /**
   * Queue 20 ms, 48 kHz frames for publication. `onFirstPublished` runs when the first frame is
   * handed off, `onLastPublished` when the last of these frames is; `onDone` runs once everything
   * queued so far (including these frames) has been.
   */
  playFrames: (
    frames: Int16Array[],
    callbacks: {
      onFirstPublished?: () => void;
      onLastPublished?: () => void;
      onDone?: () => void;
    },
  ) => void;
  /** Drops all queued speech audio; returns how many 20 ms frames were dropped. */
  stopPlayback: () => number;
  /** Development diagnostics: sees exactly what STT receives, and each committed turn. */
  capture?: { write(samples: Int16Array): void; caption(turnIndex: number, text: string): void };
  /** Voice can no longer work for this call (e.g. rejected key, reconnects exhausted). */
  onFatal: (error: VoiceError, which: 'stt' | 'tts') => void;
}

/**
 * Speech in, speech out for one call: caller audio → STT → committed turns out; streamed text in →
 * TTS → frames to play. Owns both provider sessions, their reconnects, and one speech generation at
 * a time. What to say is decided elsewhere (the conversation controller).
 */
export class VoicePipeline {
  private readonly controller = new AbortController();
  private readonly downsampler = new Downsampler48To16();
  /** Level and bandwidth of the caller's speech, for the end-of-call diagnostics line. */
  private readonly speechStats = new SpeechStats(VOICE_ONSET_DBFS);
  private readonly assembler = new FrameAssembler();
  private stt: SttSession | undefined;
  private readonly sttBacklog = new SttBacklog(STT_BACKLOG_SAMPLES);
  /** Words pushed mid-call; re-sent to each new STT session so a reconnect keeps them. */
  private keyterms: readonly string[] | undefined;
  private tts: TtsSession | undefined;
  private ttsProvider: TtsProvider;
  /**
   * The voice before the last change: the call goes back to it, once, if the new one breaks for good,
   * or, after `undoReplaceTts`, if the first one cannot open.
   */
  private previousVoice:
    | {
        provider: TtsProvider;
        onFailed?: () => void;
        /** Set for `fallback`: the call began in the voice of now, so one silent answer is no reason. */
        unless?: (error: VoiceError) => boolean;
      }
    | undefined;
  private reconnecting = { stt: false, tts: false };
  private attempts = { stt: 0, tts: 0 };
  /** Answers in a row that failed before any of their audio arrived (see SILENT_ANSWERS_FATAL). */
  private silentFailures = 0;
  private generation = 0;
  /** Scheduler time the caller's voice first rose over the active speech (barge-in latency origin). */
  private onsetAt: number | undefined;
  private quietFrames = 0;
  /** STT reported the caller started a turn it has not yet committed or discarded. */
  private callerSpeaking = false;
  /** When the caller's current turn started, and when its words last changed (turn timing). */
  private turnStartedAt: number | undefined;
  private wordsChangedAt: number | undefined;
  private active:
    | {
        id: string;
        /** When the user turn this speech answers was committed (latency origin). */
        committedAt: number;
        textSent: boolean;
        /** When the first text reached TTS (the "first useful agent text → audio" SLO origin). */
        firstTextAt: number;
        ended: boolean;
        /** TTS delivered every byte; audio may still be queued for playout. */
        providerDone: boolean;
        cancelled: boolean;
        firstAudioLogged: boolean;
        playingSent: boolean;
        firstPublishedLogged: boolean;
        /** Every word of this answer so far, so it can be picked up again after a voice drop. */
        text: string;
        /**
         * Waiting for the voice to reconnect: text is kept, not sent, and the answer goes on (from
         * `resumeFrom`) once the voice is back.
         */
        suspended: boolean;
        /** Where in `text` the voice last (re)started speaking. */
        resumeFrom: number;
        /** Audio this answer had played when the voice last (re)started, in ms. */
        resumedAtMs: number;
        resumes: number;
        /** The id the voice knows this answer by; a retry speaks it under a fresh one. */
        ttsId: string;
        /** A failed generation was already retried once. */
        retried: boolean;
        /** The retry was sent and its outcome (audio, or another failure) is not known yet. */
        retryPending: boolean;
      }
    | undefined;
  /** Per generation: frames played out, and frames in total once TTS delivered them all. */
  private readonly playout = new Map<
    string,
    { playedFrames: number; queuedFrames?: number; totalFrames?: number }
  >();
  private closed = false;
  /** Bumped when a provider session is dropped: events from an older session are ignored. */
  private readonly sessionSeq = { stt: 0, tts: 0 };
  /**
   * Highest turn index the current STT session ended (committed or discarded). Flux numbers turns
   * per connection, so this resets with each session; a repeated EndOfTurn is ignored.
   */
  private lastEndedTurn: number | undefined;
  private readonly cancelTimers = new Set<() => void>();
  /** Cancels the active answer's watchdog (TTS_WATCHDOG_MS), while one is armed. */
  private stopWatchdog: (() => void) | undefined;
  private lastSttAudioAt = 0;
  private sttSamplesSent = 0;
  private sttOpenedAt: number | undefined;
  private sttConnectedMs = 0;
  private ttsChars = 0;
  private ttsBytes = 0;
  private readonly reconnects = { stt: 0, tts: 0 };
  /** Scheduler time of each provider's last successful reconnect. */
  private readonly reconnectedAt: { stt: number | undefined; tts: number | undefined } = {
    stt: undefined,
    tts: undefined,
  };

  constructor(private readonly options: VoicePipelineOptions) {
    this.ttsProvider = options.tts;
    this.previousVoice = options.fallback;
  }

  /** Opens both providers. Rejects with VoiceProviderError when either cannot connect. */
  async start(): Promise<void> {
    const seqAtStart = { ...this.sessionSeq };
    const [stt, tts] = await Promise.allSettled([
      this.openInitially('stt', () => this.openStt()),
      // With another voice ready, two tries: each may take 5 s, and the phone waits 20 s for the call.
      this.openInitially(
        'tts',
        () => this.openTts(),
        this.options.fallback === undefined ? undefined : 1,
      ).catch((error: unknown) => this.openFallback(error)),
    ]);
    if (this.closed) {
      await Promise.all([
        stt.status === 'fulfilled' ? stt.value.close() : undefined,
        tts.status === 'fulfilled' ? tts.value.close() : undefined,
      ]);
      return;
    }
    if (stt.status === 'fulfilled' && tts.status === 'fulfilled') {
      // A session that failed while the other side was still retrying was already dropped and its
      // reconnect scheduled; keeping it here would overwrite (or outlive) the replacement.
      if (this.sessionSeq.stt === seqAtStart.stt) this.setStt(stt.value);
      else void stt.value.close().catch(() => undefined);
      if (this.sessionSeq.tts === seqAtStart.tts) this.tts = tts.value;
      else void tts.value.close().catch(() => undefined);
      const cancelKeepalive = this.options.scheduler.setInterval(
        () => this.keepSttAlive(),
        STT_IDLE_KEEPALIVE_MS / 2,
      );
      this.cancelTimers.add(cancelKeepalive);
      return;
    }
    // One side failed: close whichever side did connect so no provider socket is left open.
    await Promise.all([
      stt.status === 'fulfilled' ? stt.value.close() : undefined,
      tts.status === 'fulfilled' ? tts.value.close() : undefined,
    ]);
    const which = stt.status === 'rejected' ? 'stt' : 'tts';
    const reason: unknown =
      stt.status === 'rejected' ? stt.reason : (tts as PromiseRejectedResult).reason;
    if (reason instanceof VoiceProviderError) reason.side = which;
    throw reason;
  }

  /** The first voice never opened: the call begins in the other one. */
  private async openFallback(error: unknown): Promise<TtsSession> {
    const { fallback } = this.options;
    const known = error instanceof VoiceProviderError ? error.error : undefined;
    if (
      this.closed ||
      fallback === undefined ||
      this.previousVoice !== fallback ||
      (known !== undefined && fallback.unless(known))
    )
      throw error;
    this.previousVoice = undefined;
    this.ttsProvider = fallback.provider;
    this.log('tts_restored');
    fallback.onFailed();
    return this.openInitially('tts', () => this.openTts(), 1);
  }

  private async openInitially<T>(
    which: 'stt' | 'tts',
    open: () => Promise<T>,
    retries: number = RECONNECT_DELAYS_MS.length,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await open();
      } catch (error) {
        const delay = RECONNECT_DELAYS_MS[attempt];
        if (
          this.closed ||
          !(error instanceof VoiceProviderError) ||
          !error.error.recoverable ||
          delay === undefined ||
          attempt >= retries
        )
          throw error;
        this.log(`${which}_connect_retry`, { attempt: attempt + 1 });
        await new Promise<void>((resolve) => {
          const cancel = this.options.scheduler.setTimeout(() => {
            this.cancelTimers.delete(cancel);
            this.controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, delay);
          const onAbort = () => {
            cancel();
            this.cancelTimers.delete(cancel);
            resolve();
          };
          this.cancelTimers.add(cancel);
          this.controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        if (this.closed) throw error;
      }
    }
  }

  /** One 20 ms, 48 kHz frame of caller audio. */
  pushCallerAudio(samples: Int16Array): void {
    if (this.closed) return;
    // While the hearing socket reconnects the caller keeps talking: hold that audio (bounded) and
    // send it first on the new session, instead of losing the words.
    const holding = this.stt === undefined && this.reconnecting.stt;
    if (this.stt === undefined && !holding) return;
    this.trackOnset(samples);
    const downsampled = this.downsampler.process(samples);
    this.speechStats.add(downsampled);
    this.options.capture?.write(downsampled);
    if (this.stt === undefined) this.sttBacklog.push(downsampled);
    else this.sendStt(this.stt, downsampled);
  }

  /** Caller speech level and bandwidth over the call; undefined if they never spoke. */
  speechAudio(): SpeechAudioSummary | undefined {
    return this.speechStats.summary();
  }

  /** Provider usage so far (session time counts up to now while a session is open). */
  usage(): VoiceUsage {
    const openMs =
      this.sttOpenedAt === undefined ? 0 : this.options.scheduler.now() - this.sttOpenedAt;
    return {
      sttAudioMs: (this.sttSamplesSent / STT_SAMPLE_RATE) * 1000,
      sttConnectedMs: this.sttConnectedMs + openMs,
      ttsChars: this.ttsChars,
      ttsAudioMs: (this.ttsBytes / TTS_BYTES_PER_SECOND) * 1000,
      sttReconnects: this.reconnects.stt,
      sttAudioDroppedMs: (this.sttBacklog.droppedSamples / STT_SAMPLE_RATE) * 1000,
      ttsReconnects: this.reconnects.tts,
    };
  }

  /**
   * New words to listen for during the call. Returns whether the live session took them; when it
   * cannot (or is reconnecting), they still go to the next session of this call.
   */
  updateKeyterms(keyterms: readonly string[]): boolean {
    if (this.closed) return false;
    this.keyterms = [...keyterms];
    const applied = this.stt?.updateKeyterms !== undefined;
    this.stt?.updateKeyterms?.(this.keyterms);
    // Counts only: the words are the owner's.
    this.log('stt_keyterms_updated', { keyterms_count: keyterms.length, applied });
    return applied;
  }

  /**
   * Another voice for the rest of the call (ADR-069). An answer being spoken goes on in it, from the
   * sentence the caller was hearing. A voice that cannot open (tried twice), or breaks for good later,
   * gives way to the old one and the call goes on: `onFailed` runs, and the answer still to be heard
   * is dropped, as the old voice may not be able to read it.
   */
  replaceTts(provider: TtsProvider, onFailed: () => void): void {
    this.changeVoice(provider, onFailed);
  }

  /**
   * Back to the voice the call began with. An answer in progress goes on in it, and it goes on in the
   * present voice when the first one cannot open any more.
   */
  undoReplaceTts(): void {
    this.changeVoice(this.options.tts);
  }

  private changeVoice(provider: TtsProvider, onFailed?: () => void): void {
    if (this.closed) return;
    const previous = this.ttsProvider;
    this.switchTts(provider);
    this.previousVoice = { provider: previous, ...(onFailed && { onFailed }) };
    void this.openNewVoice(this.sessionSeq.tts, 0);
  }

  private async openNewVoice(seq: number, attempt: number): Promise<void> {
    const stale = () => this.closed || seq !== this.sessionSeq.tts;
    let session: TtsSession;
    try {
      session = await this.openTts();
    } catch {
      if (stale()) return;
      if (attempt > 0) {
        this.restoreVoice();
        return;
      }
      const cancel = this.options.scheduler.setTimeout(() => {
        this.cancelTimers.delete(cancel);
        if (!stale()) void this.openNewVoice(seq, attempt + 1);
      }, RECONNECT_DELAYS_MS[0]);
      this.cancelTimers.add(cancel);
      return;
    }
    if (stale()) {
      await session.close().catch(() => undefined);
      return;
    }
    this.tts = session;
    this.reconnecting.tts = false;
    // Back on the first voice, the one it left is no way out any more.
    if (this.previousVoice?.onFailed === undefined) this.previousVoice = undefined;
    this.log('tts_replaced', { attempts: attempt + 1 });
    this.resumeSpeech();
  }

  /** Back to the voice before the last change, as after a drop. False when there is none. */
  private restoreVoice(error?: VoiceError): boolean {
    const previous = this.previousVoice;
    if (previous === undefined || (error !== undefined && previous.unless?.(error) === true))
      return false;
    this.previousVoice = undefined;
    const { active } = this;
    this.switchTts(previous.provider);
    this.log('tts_restored');
    if (previous.onFailed !== undefined) {
      previous.onFailed();
      // Whoever speaks may have dropped it already, and begun a line of its own.
      if (active !== undefined && this.active === active && !active.providerDone)
        this.failSpeech(active, active.firstAudioLogged);
    }
    void this.reconnect('tts');
    return true;
  }

  /** Drops the voice session for one of `provider`; an answer in progress waits for it. */
  private switchTts(provider: TtsProvider): void {
    const { active } = this;
    if (active !== undefined && !active.providerDone && !active.suspended)
      this.suspendSpeech(active);
    this.ttsProvider = provider;
    this.sessionSeq.tts += 1;
    this.reconnecting.tts = true;
    this.attempts.tts = 0;
    this.silentFailures = 0;
    const stale = this.tts;
    this.tts = undefined;
    void stale?.close().catch(() => undefined);
  }

  /** Test/diagnostic view of per-call state that must stay bounded however long the call runs. */
  retainedState(): { playout: number; timers: number; sttBacklog: number } {
    return {
      playout: this.playout.size,
      timers: this.cancelTimers.size,
      sttBacklog: this.sttBacklog.size,
    };
  }

  private sendStt(session: SttSession, samples: Int16Array): void {
    session.sendAudio(samples);
    this.sttSamplesSent += samples.length;
    this.lastSttAudioAt = this.options.scheduler.now();
  }

  /** Silence to an STT session that has had no caller audio for a while (STT_IDLE_KEEPALIVE_MS). */
  private keepSttAlive(): void {
    if (this.closed || this.stt === undefined) return;
    if (this.options.scheduler.now() - this.lastSttAudioAt < STT_IDLE_KEEPALIVE_MS) return;
    this.sendStt(this.stt, new Int16Array(STT_KEEPALIVE_SAMPLES));
  }

  private setStt(session: SttSession): void {
    this.stt = session;
    this.sttOpenedAt = this.options.scheduler.now();
    this.lastSttAudioAt = this.sttOpenedAt;
    this.lastEndedTurn = undefined;
  }

  /** The current STT session is gone: its open time is banked. */
  private dropStt(): void {
    if (this.sttOpenedAt !== undefined) {
      this.sttConnectedMs += this.options.scheduler.now() - this.sttOpenedAt;
      this.sttOpenedAt = undefined;
    }
    this.stt = undefined;
  }

  /**
   * Starts a new speech generation (cancelling any in progress) and returns its ID. `committedAt`
   * is the scheduler time the answered user turn was committed, for latency telemetry.
   */
  beginSpeech(committedAt: number): string {
    this.cancelSpeech('replaced');
    this.generation += 1;
    const id = `gen_${this.generation}`;
    this.active = {
      id,
      committedAt,
      textSent: false,
      firstTextAt: 0,
      ended: false,
      providerDone: false,
      cancelled: false,
      firstAudioLogged: false,
      playingSent: false,
      firstPublishedLogged: false,
      text: '',
      suspended: false,
      resumeFrom: 0,
      resumedAtMs: 0,
      resumes: 0,
      ttsId: id,
      retried: false,
      retryPending: false,
    };
    this.assembler.clear();
    this.playout.set(id, { playedFrames: 0 });
    for (const old of this.playout.keys()) {
      if (this.playout.size <= PLAYOUT_HISTORY) break;
      this.playout.delete(old);
    }
    return id;
  }

  /** Audio of generation `id` played out so far, in ms (0 once forgotten). */
  playedMs(id: string): number {
    return (this.playout.get(id)?.playedFrames ?? 0) * FRAME_MS;
  }

  /** Generation `id`'s whole audio length, once TTS has delivered all of it. */
  totalAudioMs(id: string): number | undefined {
    const total = this.playout.get(id)?.totalFrames;
    return total === undefined ? undefined : total * FRAME_MS;
  }

  /** Streams more text into generation `id`. Ignored once it is no longer the active one. */
  appendSpeech(id: string, text: string): void {
    const active = this.active;
    if (active?.id !== id || active.ended || text === '') return;
    active.text += text;
    if (active.suspended && this.tts !== undefined) return; // Waiting for a retry.
    if (this.tts === undefined) {
      // The voice is reconnecting: the words wait and are spoken once it is back.
      if (this.reconnecting.tts) {
        active.suspended = true;
        return;
      }
      this.failSpeech(active);
      return;
    }
    this.tts.speak(active.ttsId, text);
    this.ttsChars += text.length;
    if (!active.textSent) {
      active.textSent = true;
      active.firstTextAt = this.options.scheduler.now();
      this.log('tts_first_text_enqueued', {
        generation_id: id,
        duration_ms: this.elapsed(active.committedAt),
      });
    }
  }

  /** No more text for generation `id`; it finishes once its audio has played out. */
  endSpeech(id: string): void {
    const active = this.active;
    if (active?.id !== id || active.ended) return;
    active.ended = true;
    if (!active.textSent && !active.suspended) {
      this.active = undefined;
      this.options.onSpeech({ generationId: id, state: 'finished' });
      return;
    }
    if (!active.suspended && this.tts !== undefined) {
      this.tts.flush(active.ttsId);
      this.armWatchdog(active);
    }
  }

  /** Stops any speech in progress: generation cancelled, queued audio dropped. */
  cancelSpeech(reason: SpeechCancelReason): void {
    const active = this.active;
    if (active === undefined) return;
    this.active = undefined;
    this.resetOnset();
    this.clearWatchdog();
    active.cancelled = true;
    this.tts?.cancel(active.ttsId);
    const partialSamples = this.assembler.pendingSamples;
    this.assembler.clear();
    const droppedFrames = this.options.stopPlayback();
    this.log('tts_cancelled', { generation_id: active.id, reason });
    if (reason === 'barge_in') {
      // How much synthesized speech the barge-in cut off before the caller heard it.
      const droppedMs = droppedFrames * FRAME_MS + (partialSamples / SAMPLES_PER_FRAME) * FRAME_MS;
      this.log('tts_stopped', { generation_id: active.id, dropped_ms: Math.round(droppedMs) });
    }
  }

  /**
   * Scheduler time the caller's voice first rose over the speech in progress, if it has and has not
   * gone quiet again since. Barge-in telemetry measures detection latency from here.
   */
  callerOnsetAt(): number | undefined {
    return this.onsetAt;
  }

  /** Scheduler time STT last reconnected; it was given the backlog of the gap then. */
  hearingBackAt(): number | undefined {
    return this.reconnectedAt.stt;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort();
    this.active = undefined;
    for (const cancel of this.cancelTimers) cancel();
    this.cancelTimers.clear();
    this.sttBacklog.clear();
    const stt = this.stt;
    this.dropStt();
    await Promise.all([stt?.close(), this.tts?.close()]);
  }

  /** Frame-level voice onset, tracked only while speech is active (it is barge-in telemetry). */
  private trackOnset(samples: Int16Array): void {
    if (this.active === undefined) {
      this.resetOnset();
      return;
    }
    if (peakDbfs(samples) > VOICE_ONSET_DBFS) {
      this.onsetAt ??= this.options.scheduler.now();
      this.quietFrames = 0;
      return;
    }
    if (this.onsetAt === undefined) return;
    this.quietFrames += 1;
    if (this.quietFrames * FRAME_MS >= VOICE_ONSET_RESET_MS) this.resetOnset();
  }

  private resetOnset(): void {
    this.onsetAt = undefined;
    this.quietFrames = 0;
  }

  private openStt(): Promise<SttSession> {
    const seq = this.sessionSeq.stt;
    return this.options.stt.open((event) => {
      if (seq === this.sessionSeq.stt) this.onStt(event);
    }, this.controller.signal);
  }

  private openTts(): Promise<TtsSession> {
    const seq = this.sessionSeq.tts;
    return this.ttsProvider.open((event) => {
      if (seq === this.sessionSeq.tts) this.onTts(event);
    }, this.controller.signal);
  }

  private onStt(event: SttEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'speech_started': {
        this.log('user_speech_started', { turn_index: event.turnIndex });
        // The caller spoke into the silence of an answer waiting for its voice: they took the
        // floor, so it is not picked up over them once the voice is back.
        const paused = this.active;
        if (paused?.suspended) this.failSpeech(paused, false, true);
        this.turnStartedAt = this.options.scheduler.now();
        this.wordsChangedAt = undefined;
        this.callerSpeaking = true;
        this.options.onUserSpeechStarted();
        return;
      }
      case 'speech_discarded':
        if (this.repeatedEnd(event.turnIndex)) return;
        this.log('user_speech_discarded', {
          turn_index: event.turnIndex,
          ...earlyFields(event.early),
        });
        this.turnStartedAt = undefined;
        this.wordsChangedAt = undefined;
        this.callerSpeaking = false;
        this.options.onUserSpeechDiscarded();
        return;
      case 'partial':
        this.wordsChangedAt = this.options.scheduler.now();
        this.options.onCaption({
          turnIndex: event.turnIndex,
          text: clip(event.text),
          final: false,
        });
        this.options.onUserPartial?.(event.text);
        return;
      case 'turn_ended':
        // A repeated EndOfTurn (provider retry, duplicate frame) must never commit a turn twice.
        if (this.repeatedEnd(event.turnIndex)) return;
        this.log('turn_committed', {
          turn_index: event.turnIndex,
          text_chars: event.text.length,
          words: event.text
            .trim()
            .split(/\s+/)
            .filter((word) => word !== '').length,
          // How long the caller spoke, and how long the words had stopped changing before the turn
          // ended: a long turn of speech, or a long wait after it.
          ...this.turnTiming(),
          ...earlyFields(event.early),
          ...(event.confidence !== undefined && {
            conf_mean: round2(event.confidence.mean),
            conf_min: round2(event.confidence.min),
            low_conf_words: event.confidence.lowWords,
          }),
        });
        this.callerSpeaking = false;
        this.options.onCaption({ turnIndex: event.turnIndex, text: clip(event.text), final: true });
        this.options.capture?.caption(event.turnIndex, event.text);
        this.options.onUserTurn(event.text);
        return;
      case 'error':
        this.handleProviderError('stt', event.error);
        return;
    }
  }

  private turnTiming(): { speech_ms?: number; quiet_ms?: number } {
    const now = this.options.scheduler.now();
    const timing = {
      ...(this.turnStartedAt !== undefined && { speech_ms: Math.round(now - this.turnStartedAt) }),
      ...(this.wordsChangedAt !== undefined && { quiet_ms: Math.round(now - this.wordsChangedAt) }),
    };
    this.turnStartedAt = undefined;
    this.wordsChangedAt = undefined;
    return timing;
  }

  /** Records that this session ended `turnIndex`; true if it (or a later turn) already ended. */
  private repeatedEnd(turnIndex: number): boolean {
    if (this.lastEndedTurn !== undefined && turnIndex <= this.lastEndedTurn) {
      this.log('stt_duplicate_end_ignored', { turn_index: turnIndex });
      return true;
    }
    this.lastEndedTurn = turnIndex;
    return false;
  }

  private onTts(event: TtsEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'audio': {
        this.ttsBytes += event.bytes.length;
        const active = this.active;
        // Late audio from a cancelled generation, or stray bytes after this one completed.
        if (active === undefined || event.generationId !== active.ttsId || active.providerDone)
          return;
        if (!active.firstAudioLogged) {
          active.firstAudioLogged = true;
          this.clearWatchdog();
          this.retryOutcome(active, true);
          this.silentFailures = 0;
          this.log('tts_first_audio', {
            generation_id: active.id,
            duration_ms: this.elapsed(active.committedAt),
            after_text_ms: this.elapsed(active.firstTextAt),
          });
        }
        this.play(active, this.assembler.push(event.bytes));
        return;
      }
      case 'done': {
        const active = this.active;
        if (active === undefined || event.generationId !== active.ttsId || active.providerDone)
          return;
        // Stays active until its queued audio has played, so a new turn can still cut it off.
        active.providerDone = true;
        this.clearWatchdog();
        this.log('tts_done', { generation_id: active.id });
        this.play(active, this.assembler.flush(), () => {
          if (active.cancelled) return;
          if (this.active === active) this.active = undefined;
          this.options.onSpeech({ generationId: active.id, state: 'finished' });
        });
        return;
      }
      case 'error': {
        const active = this.active;
        // A voice the call changed to, gone for good: back to the old one first, so what follows
        // is said in the old voice's language (ADR-069).
        if (
          this.previousVoice !== undefined &&
          (!event.error.recoverable ||
            (active !== undefined && !active.providerDone && active.resumes >= MAX_SPEECH_RESUMES))
        ) {
          if (this.restoreVoice(event.error)) {
            this.warnProviderError('tts', event.error, event.generationId);
            return;
          }
        }
        // The answer still being delivered cannot finish on this session. After a drop it waits
        // for the reconnect and goes on from the sentence the caller was hearing (production
        // 2026-11-17: an answer cut 4 s in left the caller in silence). One already delivered in
        // full plays out from the queue untouched.
        if (active !== undefined && !active.providerDone) {
          if (event.error.recoverable && active.resumes < MAX_SPEECH_RESUMES)
            this.suspendSpeech(active);
          else this.failSpeech(active, active.firstAudioLogged);
        }
        this.handleProviderError('tts', event.error, event.generationId);
        return;
      }
      case 'generation_error': {
        // Only this answer failed; the session is healthy, so no reconnect is spent (ADR-022).
        this.options.logger.warn(
          {
            event: 'tts_generation_error',
            call_id: this.options.callId,
            generation_id: event.generationId,
            ...errorFields(event.error),
          },
          'voice provider generation error',
        );
        const active = this.active;
        if (active !== undefined && event.generationId === active.ttsId && !active.providerDone) {
          this.generationFailed(active, event.error);
        }
        return;
      }
    }
  }

  /**
   * Generation `active.ttsId` will not complete. Before any audio it is retried once (#91), then
   * fails; after audio, what arrived plays out (livekit/agents fallback_adapter keeps audio already
   * pushed and stops) and the answer is reported failed once it has.
   */
  private generationFailed(active: NonNullable<VoicePipeline['active']>, error: VoiceError): void {
    this.clearWatchdog();
    this.retryOutcome(active, false);
    if (active.firstAudioLogged) {
      this.endAfterAudio(active);
      return;
    }
    if (retryable(error) && !active.retried) {
      this.retrySpeech(active);
      return;
    }
    // A voice the call changed to is given up at its first silent answer: the old one can say so.
    const fatal = this.silentFailures + 1 >= SILENT_ANSWERS_FATAL;
    const changed = this.previousVoice?.onFailed !== undefined && !this.previousVoice.unless;
    if ((fatal || changed) && this.restoreVoice(error)) return;
    this.failSpeech(active);
    this.silentFailures += 1;
    // Answer after answer failing without a sound (a voice the provider deleted, an account
    // out of credit) would leave the caller in silence: end the call so the phone says why.
    if (this.silentFailures >= SILENT_ANSWERS_FATAL) {
      this.silentFailures = 0;
      this.options.onFatal({ code: error.code, recoverable: false }, 'tts');
    }
  }

  /** The rest of a speaking answer was lost: what was queued still plays, then it is `failed`. */
  private endAfterAudio(active: NonNullable<VoicePipeline['active']>): void {
    active.providerDone = true;
    this.tts?.cancel(active.ttsId);
    this.log('tts_failed_after_audio', { generation_id: active.id });
    this.play(active, this.assembler.flush(), () => {
      if (active.cancelled) return;
      if (this.active === active) this.active = undefined;
      this.options.onSpeech({ generationId: active.id, state: 'failed', cutOff: true });
    });
  }

  private armWatchdog(active: NonNullable<VoicePipeline['active']>): void {
    this.clearWatchdog();
    if (active.firstAudioLogged || active.providerDone) return;
    const cancel = this.options.scheduler.setTimeout(() => {
      this.cancelTimers.delete(cancel);
      this.stopWatchdog = undefined;
      this.onWatchdog(active);
    }, TTS_WATCHDOG_MS);
    this.cancelTimers.add(cancel);
    this.stopWatchdog = () => {
      cancel();
      this.cancelTimers.delete(cancel);
    };
  }

  private clearWatchdog(): void {
    this.stopWatchdog?.();
    this.stopWatchdog = undefined;
  }

  /** The answer's text was all sent and nothing came back in time. */
  private onWatchdog(active: NonNullable<VoicePipeline['active']>): void {
    const tts = this.tts;
    if (
      this.closed ||
      tts === undefined ||
      this.active !== active ||
      active.cancelled ||
      active.suspended ||
      active.firstAudioLogged ||
      active.providerDone
    )
      return;
    const takenOver = tts.stalled?.(active.ttsId) === true;
    this.log('tts_watchdog', {
      generation_id: active.id,
      waited_ms: TTS_WATCHDOG_MS,
      taken_over: takenOver,
    });
    if (takenOver) {
      this.armWatchdog(active);
      return;
    }
    tts.cancel(active.ttsId);
    this.generationFailed(active, {
      code: 'provider_error',
      recoverable: true,
      reason: 'watchdog',
    });
  }

  private play(
    active: NonNullable<VoicePipeline['active']>,
    frames: Int16Array[],
    onDone?: () => void,
  ): void {
    if (frames.length === 0 && onDone === undefined) return;
    const playout = this.playout.get(active.id);
    if (playout !== undefined) {
      playout.queuedFrames = (playout.queuedFrames ?? 0) + frames.length;
      if (active.providerDone) playout.totalFrames = playout.queuedFrames;
    }
    this.options.playFrames(frames, {
      ...(onDone && { onDone }),
      ...(frames.length > 0 &&
        playout !== undefined && {
          onLastPublished: () => {
            playout.playedFrames += frames.length;
          },
        }),
      onFirstPublished: () => {
        // Each audio chunk carries this callback; only the generation's first frame counts.
        if (active.firstPublishedLogged) return;
        active.firstPublishedLogged = true;
        if (!active.playingSent && !active.cancelled) {
          active.playingSent = true;
          this.options.onSpeech({ generationId: active.id, state: 'playing' });
        }
        this.log('audio_first_published', {
          generation_id: active.id,
          duration_ms: this.elapsed(active.committedAt),
        });
      },
    });
  }

  /** The voice dropped mid-answer: what was queued stops, and the rest waits for the reconnect. */
  private suspendSpeech(active: NonNullable<VoicePipeline['active']>): void {
    const heardMs = this.playedMs(active.id) - active.resumedAtMs;
    this.options.stopPlayback();
    this.assembler.clear();
    this.resetOnset();
    this.clearWatchdog();
    const playout = this.playout.get(active.id);
    if (playout !== undefined) playout.queuedFrames = playout.playedFrames;
    active.resumes += 1;
    active.suspended = true;
    active.resumeFrom += resumeOffset(active.text.slice(active.resumeFrom), heardMs);
    this.log('speech_suspended', { generation_id: active.id, heard_ms: Math.round(heardMs) });
  }

  /** The voice is back: a suspended answer goes on from where it was picked up. */
  private resumeSpeech(): void {
    const active = this.active;
    const tts = this.tts;
    if (active === undefined || !active.suspended || tts === undefined) return;
    active.suspended = false;
    active.resumedAtMs = this.playedMs(active.id);
    const rest = active.text.slice(active.resumeFrom);
    if (rest !== '') {
      tts.speak(active.ttsId, rest);
      this.ttsChars += rest.length;
      if (!active.textSent) {
        active.textSent = true;
        active.firstTextAt = this.options.scheduler.now();
        this.log('tts_first_text_enqueued', {
          generation_id: active.id,
          duration_ms: this.elapsed(active.committedAt),
        });
      }
    }
    this.log('speech_resumed', {
      generation_id: active.id,
      skipped_chars: active.resumeFrom,
      text_chars: rest.length,
    });
    if (!active.ended) return;
    if (!active.textSent) {
      this.active = undefined;
      this.options.onSpeech({ generationId: active.id, state: 'finished' });
      return;
    }
    tts.flush(active.ttsId);
    this.armWatchdog(active);
  }

  /**
   * One generation error before any audio: the answer waits briefly, then is spoken again from the
   * start under a fresh voice id (the failed one may be closed for good). Nothing was heard, so no
   * word repeats. An answer cancelled or replaced meanwhile, or a closed call, is not retried.
   */
  private retrySpeech(active: NonNullable<VoicePipeline['active']>): void {
    active.retried = true;
    active.suspended = true;
    const signal = this.controller.signal;
    const cancel = this.options.scheduler.setTimeout(() => {
      this.cancelTimers.delete(cancel);
      if (signal.aborted || active.cancelled || this.active !== active || !active.suspended) return;
      active.ttsId = retryTtsId(active.id);
      active.retryPending = true;
      this.resumeSpeech();
    }, TTS_RETRY_DELAY_MS);
    this.cancelTimers.add(cancel);
  }

  private retryOutcome(active: NonNullable<VoicePipeline['active']>, ok: boolean): void {
    if (!active.retryPending) return;
    active.retryPending = false;
    this.log('tts_retry', { generation_id: active.id, attempt: 1, ok });
  }

  private failSpeech(
    active: NonNullable<VoicePipeline['active']>,
    cutOff = false,
    callerSpoke = false,
  ): void {
    this.cancelSpeech('failed');
    this.options.onSpeech({
      generationId: active.id,
      state: 'failed',
      ...(cutOff && { cutOff }),
      ...(callerSpoke && { callerSpoke }),
    });
  }

  private warnProviderError(which: 'stt' | 'tts', error: VoiceError, generationId?: string): void {
    this.options.logger.warn(
      {
        event: `${which}_error`,
        call_id: this.options.callId,
        ...errorFields(error),
        ...(generationId !== undefined && { generation_id: generationId }),
        reconnects: this.reconnects[which],
      },
      'voice provider error',
    );
  }

  private handleProviderError(
    which: 'stt' | 'tts',
    error: VoiceError,
    generationId?: string,
  ): void {
    this.warnProviderError(which, error, generationId);
    if (which === 'stt' && this.callerSpeaking) {
      // The utterance in progress died with the STT session: neither a commit nor a discard will
      // come for it, so treat it as discarded and let the floor (and any held answer) move on.
      this.callerSpeaking = false;
      this.turnStartedAt = undefined;
      this.wordsChangedAt = undefined;
      this.log('user_speech_discarded', { reason: 'stt_error' });
      this.options.onUserSpeechDiscarded();
    }
    if (!error.recoverable) {
      if (which === 'tts' && this.restoreVoice(error)) return;
      this.options.onFatal(error, which);
      return;
    }
    if (this.reconnecting[which]) return;
    const since = this.reconnectedAt[which];
    if (since !== undefined && this.options.scheduler.now() - since >= RECONNECT_STABLE_MS) {
      this.attempts[which] = 0;
    }
    const delay = RECONNECT_DELAYS_MS[this.attempts[which]];
    if (delay === undefined) {
      if (which === 'tts' && this.restoreVoice(error)) return;
      this.options.onFatal({ code: error.code, recoverable: false }, which);
      return;
    }
    this.attempts[which] += 1;
    this.reconnecting[which] = true;
    // The failed session is closed and silenced: it can no longer commit a turn, play audio, or
    // report a second error that would start another reconnect.
    this.sessionSeq[which] += 1;
    const stale = which === 'stt' ? this.stt : this.tts;
    if (which === 'stt') this.dropStt();
    else this.tts = undefined;
    void stale?.close().catch(() => undefined);
    const seq = this.sessionSeq[which];
    const cancel = this.options.scheduler.setTimeout(() => {
      this.cancelTimers.delete(cancel);
      // The voice was replaced meanwhile: the new one opens by itself.
      if (seq === this.sessionSeq[which]) void this.reconnect(which);
    }, delay);
    this.cancelTimers.add(cancel);
  }

  private async reconnect(which: 'stt' | 'tts'): Promise<void> {
    if (this.closed) return;
    const seq = this.sessionSeq[which];
    try {
      if (which === 'stt') {
        const session = await this.openStt();
        if (this.closed) {
          // Hung up while reconnecting: the new session must not outlive the call.
          await session.close();
          return;
        }
        // Caller audio kept flowing through the downsampler during the gap, so its state is
        // continuous with the held backlog, which goes out before any new audio.
        this.setStt(session);
        if (this.keyterms !== undefined) session.updateKeyterms?.(this.keyterms);
        this.sttBacklog.drain((samples) => this.sendStt(session, samples));
      } else {
        const session = await this.openTts();
        if (this.closed || seq !== this.sessionSeq.tts) {
          await session.close();
          return;
        }
        this.tts = session;
        this.resumeSpeech();
      }
      this.reconnects[which] += 1;
      this.reconnectedAt[which] = this.options.scheduler.now();
      this.log(`${which}_reconnected`);
    } catch (error) {
      if (this.closed || seq !== this.sessionSeq[which]) return;
      this.reconnecting[which] = false;
      const voiceError =
        error instanceof VoiceProviderError
          ? error.error
          : { code: 'connection_lost' as const, recoverable: true };
      this.handleProviderError(which, voiceError);
      return;
    }
    this.reconnecting[which] = false;
  }

  private elapsed(since: number): number {
    return Math.round(this.options.scheduler.now() - since);
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.options.logger.info({ event, call_id: this.options.callId, ...fields });
  }
}

function clip(text: string): string {
  return text.length <= MAX_CAPTION_CHARS ? text : `…${text.slice(-MAX_CAPTION_CHARS + 1)}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A provider error as log fields: machine codes only, never provider text (types.ts). */
function errorFields(error: VoiceError): Record<string, string | number> {
  return {
    error_code: error.code,
    ...(error.providerStatus !== undefined && { provider_status: error.providerStatus }),
    ...(error.provider !== undefined && { provider: error.provider }),
    ...(error.reason !== undefined && { reason: error.reason }),
    ...(error.providerCode !== undefined && { provider_code: error.providerCode }),
    ...(error.closeCode !== undefined && { close_code: error.closeCode }),
  };
}

/** The provider's early "probably done", as numbers (ADR-080). */
function earlyFields(early: EarlyEnd | undefined): Record<string, unknown> {
  if (early === undefined) return {};
  return {
    early_sent: early.sent,
    early_taken_back: early.takenBack,
    ...(early.leadMs !== undefined && { early_lead_ms: Math.round(early.leadMs) }),
    ...(early.same !== undefined && { early_same: early.same }),
  };
}
