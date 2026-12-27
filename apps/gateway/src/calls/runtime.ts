import type { SpeechDetector } from '../voice/speech-detector';
import { isAdapterError, type TwringAgentAdapter } from '@twring/agent-adapter';
import type { GatewayEnv } from '@twring/config/gateway';
import type {
  AudioRoute,
  CallUsage,
  DeviceInfoMessage,
  GatewayEndReason,
  ListeningProvider,
  SpeechProvider,
  CallTranscript,
} from '@twring/contracts';

import {
  FRAME_MS,
  FrameDelay,
  PRESENCE_TONE,
  PRESENCE_TONE_GAIN,
  READY_CHIME,
  SILENCE_DBFS,
  peakDbfs,
  renderTone,
} from '../audio/pcm';
import { SttAudioCapture } from '../audio/capture';
import { ConversationController } from '../conversation/controller';
import type { LineLanguage } from '../conversation/lines';
import { toSafeError } from '../redact';
import { DUCK_GAIN, DuckDetector, UNDUCK_RAMP_FRAMES, applyGain } from '../voice/duck';
import { VoiceIsolation, type IsolationEvent, type IsolationMode } from '../voice/isolation';
import { VoiceEpisodeTracker } from '../voice/voice-episode';
import { VoicePipeline } from '../voice/pipeline';
import { VoiceProviderError, type SttProvider, type TtsProvider } from '../voice/types';

import { CALL_TIMEOUTS, ECHO_DELAY_MS } from './limits';
import type { AgentFactory } from './agents';
import type { Scheduler } from './scheduler';
import type { MediaTransport, TransportEvent } from './transport';
import { estimateCost, seconds, type UsageRates } from './usage';

/** Structured call telemetry sink: pino-compatible, safe fields only (OBSERVABILITY §10). */
export interface CallLogger {
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
  debug?(fields: Record<string, unknown>, message?: string): void;
}

export type EndReason =
  | 'hangup'
  | 'caller_never_joined'
  | 'caller_left'
  | 'max_duration'
  | 'daily_limit'
  /** The owner's plan minutes (ADR-057) ran out during the call. */
  | 'minutes_used_up'
  | 'gateway_connect_failed'
  | 'gateway_disconnected'
  | 'voice_unavailable'
  | 'voice_failed'
  | 'deepgram_key_refused'
  | 'cartesia_key_refused'
  | 'xai_key_refused'
  | 'agent_unavailable'
  | 'agent_offline'
  | 'agent_not_on_computer'
  | 'agent_hangup'
  /** The owner started a new call while this one had no caller in it (newest call wins). */
  | 'replaced'
  | 'shutdown';

/**
 * Endings the phone should be told about even when they happen before it joins. `daily_limit`
 * and `minutes_used_up` can fire first when only a few seconds were left.
 */
const NOTICE_REASONS: ReadonlySet<EndReason> = new Set([
  'agent_unavailable',
  'agent_offline',
  'agent_not_on_computer',
  'voice_unavailable',
  'deepgram_key_refused',
  'cartesia_key_refused',
  'xai_key_refused',
  'daily_limit',
  'minutes_used_up',
]);

const FAILURE_REASONS: ReadonlySet<EndReason> = new Set([
  'gateway_connect_failed',
  'gateway_disconnected',
  'voice_unavailable',
  'voice_failed',
  'deepgram_key_refused',
  'cartesia_key_refused',
  'xai_key_refused',
  'agent_unavailable',
  'agent_offline',
  'agent_not_on_computer',
]);

type KeyRefusedReason = 'deepgram_key_refused' | 'cartesia_key_refused' | 'xai_key_refused';

/** Modes that hold a spoken conversation (and so need speech providers and an agent). */
function isConversational(mode: GatewayEnv['GATEWAY_AUDIO_TEST_MODE']): boolean {
  return mode === 'agent' || mode === 'repeat' || mode === 'native' || mode === 'rest';
}

/** What the phone is told about why the gateway left (GATEWAY_END_REASON_ATTRIBUTE). */
export function publicEndReason(reason: EndReason): GatewayEndReason {
  switch (reason) {
    case 'hangup':
    case 'caller_left':
    case 'max_duration':
    case 'daily_limit':
    case 'minutes_used_up':
    case 'shutdown':
    case 'voice_unavailable':
    case 'voice_failed':
    case 'deepgram_key_refused':
    case 'cartesia_key_refused':
    case 'xai_key_refused':
    case 'agent_unavailable':
    case 'agent_offline':
    case 'agent_not_on_computer':
    case 'agent_hangup':
      return reason;
    case 'caller_never_joined':
      return 'caller_left';
    case 'replaced':
      return 'hangup';
    case 'gateway_connect_failed':
    case 'gateway_disconnected':
      return 'gateway_failed';
  }
}

export interface CallRuntimeOptions {
  callId: string;
  transport: MediaTransport;
  audioMode: GatewayEnv['GATEWAY_AUDIO_TEST_MODE'];
  maxDurationMs: number;
  /**
   * Why the call ends when `maxDurationMs` runs out: `daily_limit` when the caller's daily
   * allowance, not the per-call cap, set it (the phone then says today's time is used up);
   * `minutes_used_up` when the owner's plan minutes set it.
   */
  maxDurationReason?: 'max_duration' | 'daily_limit' | 'minutes_used_up';
  /**
   * The owner's plan minutes (ADR-057): the call ends with `minutes.reason` once `minutes.ms` have
   * passed since the agent answered. A call the agent never answers is never cut by them.
   */
  minutes?: { ms: number; reason: 'minutes_used_up' | 'daily_limit' };
  /** The agent sent its first event (it was reached); once per call. */
  onAgentAnswered?: (at: number) => void;
  scheduler: Scheduler;
  logger: CallLogger;
  /** Speech providers; required when `audioMode` is `agent` or `repeat`. */
  voice?: { stt: SttProvider; tts: TtsProvider };
  /** Builds this call's agent; required when `audioMode` holds a conversation. */
  createAgent?: AgentFactory;
  /** Development only (config-enforced): record STT input and captions to this folder. */
  captureDir?: string;
  /**
   * The sides running on the person's own speech key. A refused key there ends the call with
   * `<provider>_key_refused` so the phone can say which key to fix.
   */
  ownKeyProviders?: { stt?: ListeningProvider; tts?: SpeechProvider };
  onCallerJoined?: () => void;
  /** A participant other than the caller joined; the owner of the room removes it. */
  onUnexpectedParticipant?: (identity: string) => void;
  /** Hard cap on one agent turn, however busy (keep-alive activity) the agent is. */
  agentTurnMaxMs?: number;
  /** USD rates for the usage cost estimate; absent or all 0 leaves the estimate out. */
  usageRates?: UsageRates;
  onEnded?: (outcome: {
    reason: EndReason;
    failed: boolean;
    usage: CallUsage;
    /** What was said (ADR-050), memory only: for the chat, never logged. */
    transcript?: CallTranscript;
  }) => void;
  /**
   * The call's first agent turn (an answered ring, ADR-024): sent once the gateway is ready and the
   * caller is in the room, so the agent speaks first.
   */
  openingTurn?: string;
  /** The answered ring's message, spoken as the opening turn's first agent text. */
  openingLine?: string;
  /** The agent's display name ("Hermes, stop" is a stop request, ADR-028). */
  agentName?: string;
  /** The language the owner speaks (Twring's own lines in calls). Default 'en'. */
  language?: LineLanguage;
  /** The "heard you" tone and spoken progress lines while the agent works (ADR-028). */
  presenceCues?: boolean;
  /** The short spoken acknowledgement while the agent is still silent (ADR-032). */
  acknowledge?: boolean;
  /** Grace for a one- or two-word normal turn. */
  shortTurnHoldMs?: number;
  /**
   * The voice pause's speech gate (ADR-015), one per conversation; undefined (no model loaded, or
   * the gate off) keeps the level-only rule.
   */
  speechDetector?: (options: { onError: (error: unknown) => void }) => SpeechDetector | undefined;
  /**
   * What to do with the caller's isolated audio (ADR-067) when the transport delivers it: `shadow`
   * only measures. Absent: ignored.
   */
  isolationMode?: IsolationMode;
}

/** Live (echo) audio older than this is dropped rather than let playback lag behind the caller. */
const MAX_LIVE_BACKLOG_FRAMES = 50;
/**
 * Synthesized speech arrives many times faster than real time (Cartesia about 13x) and is queued
 * whole. This only bounds memory (a frame is about 2 KB, so about 60 MB at the cap): ten minutes,
 * well past any spoken answer. Past it the newest audio is dropped, never the oldest: cutting the
 * front of a full queue skipped what the caller was about to hear, and with a one-minute cap every
 * long answer turned to garble a few seconds in (2026-11-28).
 */
export const MAX_SPEECH_BACKLOG_FRAMES = 30_000;
/** Device reports handled per call; a phone flapping routes cannot flood the logs. */
const MAX_DEVICE_REPORTS = 50;
/** Longest an answered ring's opening waits for the caller's audio to start flowing. */
export const OPENING_AUDIO_WAIT_MS = 1_500;
/**
 * And once it flows, a beat more before speaking: the phone sends its microphone a moment before
 * its speaker is playing (an iPhone answering on the system call screen), and words sent in that
 * moment were played back rushed and unclear (release test, build 9).
 */
export const OPENING_LEAD_IN_MS = 1_000;
/**
 * No caller audio at all for this long, mid-call, is logged as a stall: an Android phone has been
 * seen to stop sending its microphone while the call kept running ("Waiting for audio…").
 */
export const CALLER_AUDIO_STALL_MS = 5_000;

/**
 * A duck also lowers what already sits in the transport's queue (LiveKit holds about 200 ms ahead
 * of real time): the frames handed off this recently are cleared and queued again, ducked.
 */
const DUCK_REPLAY_MS = 200;

/** "About one minute left." is due this long before the plan minutes end the call. */
export const MINUTE_LEFT_BEFORE_MS = 60_000;
/** Calls that start with less than this of plan minutes get no line (the cutoff is too near). */
export const MINUTE_LEFT_MIN_MINUTES_MS = 70_000;
/** How often a line that met someone speaking tries again. */
const MINUTE_LEFT_RETRY_MS = 250;
/** The line is given up if no quiet moment came by this long before the cutoff. */
const MINUTE_LEFT_LATEST_BEFORE_MS = 15_000;

/** A frame to publish, or (no frame) a marker whose callback runs when playback reaches it. */
interface QueuedFrame {
  frame?: Int16Array;
  onPublished?: () => void;
}

/**
 * One call's gateway side: joins the room, runs the configured audio (a spoken conversation with an
 * agent in `agent`/`repeat` mode, echo/chime test audio otherwise), reports caller levels, and owns
 * every timer and resource of the call so `end()` can release all of it exactly once.
 */
export class CallRuntime {
  private readonly controller = new AbortController();
  private readonly cancelTimers = new Map<string, () => void>();
  private readonly echo = new FrameDelay(Math.round(ECHO_DELAY_MS / FRAME_MS));
  private readonly output: QueuedFrame[] = [];
  /** Barge-in duck (ADR-015): watches the caller's voice against the agent's echo. */
  private duckDetector: DuckDetector | undefined;
  /** Silero speech gate for the voice pause, created with the duck detector. */
  private speechDetector: SpeechDetector | undefined;
  /** Decides which of the caller's two streams STT hears, once the transport isolates (ADR-067). */
  private isolation: VoiceIsolation | undefined;
  /** Caller voice episodes over the detector's bar (diagnostics only). */
  private readonly voiceEpisode = new VoiceEpisodeTracker();
  /** Gain on outgoing speech now, and where it is heading (DUCK_GAIN while ducked). */
  private gain = 1;
  private gainTarget = 1;
  /** Where a ramp up starts from: DUCK_GAIN after a duck, silence after a voice pause. */
  private rampFrom = DUCK_GAIN;
  /** Voice pause (ADR-015): speech waits in the queue, nothing is published. */
  private paused = false;
  /** Speech frames handed to the transport lately, to queue again ducked (DUCK_REPLAY_MS). */
  private readonly recentFrames: { frame: Int16Array; at: number }[] = [];
  /** The frame the pump is handing to the transport right now (awaiting publishFrame). */
  private inFlight: Int16Array | undefined;
  /** Bumped by every duck and reset: a frame in flight across one is not recorded afterwards. */
  private duckEpoch = 0;
  /** Level of the onset behind the current duck, learned as echo if it comes to nothing. */
  private duckOnsetPeak: number | undefined;
  private voice: VoicePipeline | undefined;
  private conversation: ConversationController | undefined;
  private capture: SttAudioCapture | undefined;
  private readonly drainedCallbacks: (() => void)[] = [];
  private pumping = false;
  private chimePlaying = false;
  private speechBacklogFullLogged = false;
  private callerPresent = false;
  private everJoined = false;
  private firstCallerFrameLogged = false;
  private firstDevice: DeviceInfoMessage | undefined;
  private lastRoute: AudioRoute | undefined;
  private deviceReports = 0;
  private windowFrames = 0;
  private windowPeak = SILENCE_DBFS;
  /** Since when no caller audio has arrived (after it first did), and whether that was logged. */
  private callerSilentSince: number | undefined;
  private callerStallLogged = false;
  private callerMuted = false;
  private gatewayReconnecting = false;
  private ending: Promise<void> | undefined;
  /** Ends the failure-notice wait early (caller joined, hang-up, room gone). */
  private endNotice: (() => void) | undefined;
  private readonly startedAt: number;
  /** Scheduler time the gateway joined the room (room-minutes estimate). */
  private joinedAt: number | undefined;
  private gatewayReady = false;
  private openingSent = false;
  /**
   * An answered ring's opening is spoken once the caller's audio is flowing (their media is up),
   * or after `OPENING_AUDIO_WAIT_MS` at most: spoken the instant they joined, its first words were
   * lost while the phone's audio came up.
   */
  private openingAudioReady = false;
  private openingWait: (() => void) | undefined;
  private openingLeadIn: (() => void) | undefined;

  constructor(private readonly options: CallRuntimeOptions) {
    this.startedAt = options.scheduler.now();
  }

  /** New words to listen for, mid-call; false when the hearing side cannot take them now. */
  updateKeyterms(keyterms: readonly string[]): boolean {
    return this.voice?.updateKeyterms(keyterms) ?? false;
  }

  decideApproval(id: string, decision: 'approve' | 'deny'): 'applied' | 'decided' | 'unknown' {
    const status = this.conversation?.approvalStatus(id) ?? 'unknown';
    if (status === 'decided') return 'decided';
    if (status === 'unknown') return 'unknown';
    return this.conversation?.resolveApproval(id, decision, 'tap') ? 'applied' : 'decided';
  }

  /** The agent was reached: the plan minutes start counting now. */
  private agentAnswered(): void {
    if (this.ending !== undefined) return;
    const { minutes, scheduler } = this.options;
    if (minutes !== undefined) {
      this.timer('minutes', minutes.ms, () => void this.end(minutes.reason));
      this.armMinuteLeft(minutes.ms);
    }
    this.options.onAgentAnswered?.(scheduler.now());
  }

  /**
   * "About one minute left." (owner, 2026-12-09): once, about a minute before the plan minutes end
   * the call, only when they and not the daily or call cap are what ends it, and only when the call
   * had more than a little over a minute. `minutes` is set only while billing is enforced.
   */
  private armMinuteLeft(minutesMs: number): void {
    if (minutesMs < MINUTE_LEFT_MIN_MINUTES_MS) return;
    const now = this.options.scheduler.now();
    // The cap timer runs from the call's start; the minutes from the answer.
    const capLeftMs = this.options.maxDurationMs - (now - this.startedAt);
    if (minutesMs >= capLeftMs) return;
    const cutoffAt = now + minutesMs;
    this.timer('minute_left', minutesMs - MINUTE_LEFT_BEFORE_MS, () =>
      this.minuteLeftDue(cutoffAt),
    );
  }

  /** Says the line in a quiet moment, retrying briefly; skipped if none comes in time. */
  private minuteLeftDue(cutoffAt: number): void {
    if (this.ending !== undefined) return;
    if (this.conversation?.sayNotice('minuteLeft') === true) {
      this.log('minute_left_line');
      return;
    }
    const next = this.options.scheduler.now() + MINUTE_LEFT_RETRY_MS;
    if (next > cutoffAt - MINUTE_LEFT_LATEST_BEFORE_MS) {
      this.log('minute_left_skipped');
      return;
    }
    this.timer('minute_left', MINUTE_LEFT_RETRY_MS, () => this.minuteLeftDue(cutoffAt));
  }

  /** Resolves once the gateway is in the room and ready; failures end the call instead. */
  async start(): Promise<void> {
    const { transport, scheduler } = this.options;
    this.timer(
      'caller_join',
      CALL_TIMEOUTS.callerJoinMs,
      () => void this.end('caller_never_joined'),
    );
    this.timer(
      'max_duration',
      this.options.maxDurationMs,
      () => void this.end(this.options.maxDurationReason ?? 'max_duration'),
    );

    this.log('gateway_join_started');
    const connectSignal = AbortSignal.any([
      this.controller.signal,
      AbortSignal.timeout(CALL_TIMEOUTS.gatewayConnectMs),
    ]);
    // Speech providers connect while the gateway joins the room; both must be up before "ready".
    const voiceReady = this.startConversation();
    try {
      await transport.connect(
        {
          onEvent: (event) => this.handleTransportEvent(event),
          onCallerFrame: (samples) => this.handleCallerFrame(samples),
          onCallerCleanFrame: (samples) => this.handleCallerCleanFrame(samples),
        },
        connectSignal,
      );
    } catch (error) {
      if (this.ending === undefined) {
        this.options.logger.warn(
          { event: 'gateway_join_failed', call_id: this.options.callId, err: toSafeError(error) },
          'gateway could not join the call room',
        );
        await this.end('gateway_connect_failed');
      }
      return;
    }
    if (this.ending !== undefined) return;
    this.joinedAt = this.options.scheduler.now();
    this.log('gateway_joined', { duration_ms: this.elapsed() });
    const voice = await voiceReady;
    if (voice !== 'ready') {
      await this.end(voice);
      return;
    }
    if (this.ending !== undefined) return;

    await transport.setGatewayState('ready');
    this.log('gateway_ready', { duration_ms: this.elapsed() });
    this.gatewayReady = true;
    this.maybeSendOpening();

    this.cancelTimers.set(
      'audio_stats',
      scheduler.setInterval(() => this.flushAudioStats(), CALL_TIMEOUTS.audioStatsIntervalMs),
    );
  }

  /** True while the caller's participant is in the room (not before the first join, nor in rejoin grace). */
  get hasCaller(): boolean {
    return this.callerPresent && this.ending === undefined;
  }

  /** Ends the call and releases everything. Idempotent: later calls return the same promise. */
  end(reason: EndReason): Promise<void> {
    // A second end (e.g. hang-up) during the failure-notice wait leaves the room at once.
    if (this.ending !== undefined) this.endNotice?.();
    this.ending ??= this.release(reason);
    return this.ending;
  }

  private async release(reason: EndReason): Promise<void> {
    const failed = FAILURE_REASONS.has(reason);
    this.controller.abort();
    for (const cancel of this.cancelTimers.values()) cancel();
    this.cancelTimers.clear();
    this.output.length = 0;
    this.echo.clear();
    this.speechDetector?.close();
    const episode = this.voiceEpisode.close();
    if (episode !== undefined) this.conversation?.callerVoiceEnded(episode);
    this.conversation?.close();
    await this.voice?.close();
    this.capture?.close();

    const { transport } = this.options;
    try {
      transport.clearOutput();
      await transport.setGatewayState('ending', publicEndReason(reason));
      // The phone learns why only from the room attribute it reads on join: stay until it can.
      if (NOTICE_REASONS.has(reason) && !this.everJoined) await this.waitForNotice();
    } catch {
      // Best effort: the room may already be gone.
    }
    try {
      await transport.close();
    } catch (error) {
      this.options.logger.warn(
        { event: 'gateway_leave_failed', call_id: this.options.callId, err: toSafeError(error) },
        'gateway could not leave the room cleanly',
      );
    }
    this.log(failed ? 'call_failed' : 'call_ended', { reason, duration_ms: this.elapsed() });
    const usage = this.usage();
    // One line per call, counts and durations only (OBSERVABILITY_AND_SLOS §16): no transcript.
    this.log('call_usage', { reason, ...usage, ...this.diagnostics() });
    const transcript = this.conversation?.transcript();
    this.options.onEnded?.({ reason, failed, usage, ...(transcript && { transcript }) });
  }

  /** Sends the opening turn once: gateway ready, conversation up, and the caller in the room. */
  private maybeSendOpening(): void {
    const text = this.options.openingTurn;
    if (text === undefined || this.openingSent || this.ending !== undefined) return;
    if (!this.gatewayReady || !this.everJoined || this.conversation === undefined) return;
    if (!this.openingAudioReady) {
      if (this.firstCallerFrameLogged) {
        // The caller's audio flows: the fallback is no longer needed, the lead-in is.
        this.openingWait?.();
        this.openingWait = undefined;
        this.openingLeadIn ??= this.options.scheduler.setTimeout(() => {
          this.openingAudioReady = true;
          this.maybeSendOpening();
        }, OPENING_LEAD_IN_MS);
      } else {
        this.openingWait ??= this.options.scheduler.setTimeout(() => {
          this.openingAudioReady = true;
          this.maybeSendOpening();
        }, OPENING_AUDIO_WAIT_MS);
      }
      return;
    }
    this.openingWait?.();
    this.openingWait = undefined;
    this.openingLeadIn?.();
    this.openingLeadIn = undefined;
    this.openingSent = true;
    this.conversation.openingTurn(text, this.options.openingLine);
  }

  /**
   * The caller spoke before the opening went out (a reflexive "Hello?" during the wait): send it
   * now, so it lands before their turn. The conversation ignores an opening once a turn exists, and
   * the agent would never learn it was an answered ring.
   */
  private openingNow(): void {
    if (this.options.openingTurn === undefined || this.openingSent) return;
    this.openingAudioReady = true;
    this.maybeSendOpening();
  }

  /**
   * The phone's device and audio route: logged when the route changes (repeats are skipped), the
   * first report kept for the call's usage line. Metadata only, never words.
   */
  private onDeviceInfo(info: DeviceInfoMessage): void {
    const changed = info.route !== this.lastRoute;
    this.lastRoute = info.route;
    // Never capped: isolation must know when the phone leaves the ear.
    if (changed) this.toStt(this.isolation?.routeChanged(this.options.scheduler.now(), info.route));
    if (this.deviceReports >= MAX_DEVICE_REPORTS) return;
    this.deviceReports += 1;
    this.firstDevice ??= info;
    if (!changed) return;
    this.log('call_route', {
      route: info.route,
      platform: info.platform,
      os: info.os,
      model: info.model,
      app_build: info.app_build,
    });
  }

  /** Diagnostics for the call's usage line (not part of billed usage). */
  private diagnostics(): Record<string, unknown> {
    return {
      ...(this.firstDevice !== undefined && {
        route: this.firstDevice.route,
        app_build: this.firstDevice.app_build,
      }),
      ...this.voice?.speechAudio(),
      ...this.isolation?.summary(this.options.scheduler.now()),
    };
  }

  /** What this call used, measured on the gateway side. */
  private usage(): CallUsage {
    const voice = this.voice?.usage();
    const turns = this.conversation?.usage();
    const now = this.options.scheduler.now();
    const usage: CallUsage = {
      stt_audio_s: seconds(voice?.sttAudioMs ?? 0),
      stt_connected_s: seconds(voice?.sttConnectedMs ?? 0),
      tts_chars: voice?.ttsChars ?? 0,
      tts_audio_s: seconds(voice?.ttsAudioMs ?? 0),
      agent_turns: turns?.turns ?? 0,
      agent_turns_completed: turns?.completed ?? 0,
      agent_turns_failed: turns?.failed ?? 0,
      barge_ins: turns?.bargeIns ?? 0,
      gateway_connected_s: seconds(this.joinedAt === undefined ? 0 : now - this.joinedAt),
      stt_reconnects: voice?.sttReconnects ?? 0,
      tts_reconnects: voice?.ttsReconnects ?? 0,
      stt_audio_dropped_ms: Math.round(voice?.sttAudioDroppedMs ?? 0),
    };
    const cost = estimateCost(usage, this.options.usageRates);
    return cost === undefined ? usage : { ...usage, estimated_cost_usd: cost };
  }

  /** Test/diagnostic view of per-call state that must stay bounded however long the call runs. */
  retainedState(): Record<string, number> {
    return {
      output: this.output.length,
      runtimeTimers: this.cancelTimers.size,
      drainedCallbacks: this.drainedCallbacks.length,
      ...prefixed('voice', this.voice?.retainedState()),
      ...prefixed('isolation', this.isolation?.retainedState()),
      ...prefixed('conversation', this.conversation?.retainedState()),
    };
  }

  private waitForNotice(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        cancel();
        this.endNotice = undefined;
        resolve();
      };
      const cancel = this.options.scheduler.setTimeout(done, CALL_TIMEOUTS.failureNoticeMs);
      this.endNotice = done;
    });
  }

  private handleTransportEvent(event: TransportEvent): void {
    if (this.ending !== undefined) {
      // Joining after the end reason is set is enough: the phone reads it on join.
      if (event.type === 'caller_joined') this.everJoined = true;
      if (event.type === 'caller_joined' || event.type === 'disconnected') this.endNotice?.();
      return;
    }
    switch (event.type) {
      case 'caller_joined': {
        this.cancel('caller_join');
        this.cancel('caller_rejoin');
        this.callerPresent = true;
        this.log(this.everJoined ? 'caller_rejoined' : 'caller_joined', {
          duration_ms: this.elapsed(),
        });
        if (!this.everJoined) this.options.onCallerJoined?.();
        else this.conversation?.resendFloor();
        this.everJoined = true;
        this.maybeSendOpening();
        return;
      }
      case 'caller_left':
        this.callerPresent = false;
        this.resetCallerStall();
        this.echo.clear();
        this.log('caller_left');
        this.timer(
          'caller_rejoin',
          CALL_TIMEOUTS.callerRejoinGraceMs,
          () => void this.end('caller_left'),
        );
        return;
      case 'caller_listening':
        if (this.options.audioMode !== 'off') this.playChime();
        return;
      case 'caller_muted':
      case 'caller_unmuted':
        // Muted silence is not a stall; after unmuting, silence counts from the unmute.
        this.callerMuted = event.type === 'caller_muted';
        this.resetCallerStall();
        return;
      case 'unexpected_participant':
        this.options.logger.warn(
          {
            event: 'unexpected_participant',
            call_id: this.options.callId,
            identity: event.identity,
          },
          'someone other than the caller joined the call room; removing',
        );
        this.options.onUnexpectedParticipant?.(event.identity);
        return;
      case 'reconnecting':
        this.log('transport_lost');
        // The gateway's own connection is down: silence then is not the caller's microphone.
        this.gatewayReconnecting = true;
        this.resetCallerStall();
        return;
      case 'reconnected':
        this.log('transport_restored');
        this.gatewayReconnecting = false;
        this.resetCallerStall();
        return;
      case 'disconnected': {
        // LiveKit closes an empty room. When the caller had already left, that is the caller
        // leaving (their phone is gone), not a gateway failure.
        const callerGone = event.reason === 'ROOM_CLOSED' && this.everJoined && !this.callerPresent;
        this.log('gateway_disconnected', { detail: event.reason, caller_gone: callerGone });
        void this.end(callerGone ? 'caller_left' : 'gateway_disconnected');
        return;
      }
      case 'device_info':
        this.onDeviceInfo(event.info);
        return;
      case 'caller_data_flood':
        // Not something the app does. Every call shares this process, so this one ends.
        this.options.logger.warn(
          { event: 'caller_data_flood', call_id: this.options.callId },
          'the caller sent too many data packets; ending the call',
        );
        void this.end('caller_left');
        return;
      case 'isolation_started':
        this.startIsolation();
        return;
      case 'isolation_unavailable':
      case 'isolation_ended':
        this.log(event.type, { reason: event.reason });
        this.toStt(this.isolation?.cleanEnded(this.options.scheduler.now()));
        return;
      case 'caller_audio_restarted':
        this.toStt(this.isolation?.restarted(this.options.scheduler.now()));
        return;
    }
  }

  private startIsolation(): void {
    const mode = this.options.isolationMode;
    if (mode === undefined || this.isolation !== undefined) return;
    this.isolation = new VoiceIsolation({
      mode,
      startedAt: this.options.scheduler.now(),
      ...(this.lastRoute !== undefined && { route: this.lastRoute }),
      onEvent: (event) => this.onIsolationEvent(event, mode),
    });
    this.log('isolation_started', { mode, route: this.lastRoute });
  }

  /** Counts and levels only, never words (OBSERVABILITY_AND_SLOS §5). */
  private onIsolationEvent(event: IsolationEvent, mode: IsolationMode): void {
    switch (event.type) {
      case 'promoted':
        this.log('isolation_promoted', {
          mode,
          at_ms: event.atMs,
          near_dbfs: event.nearDbfs,
          route: event.route,
          trips_before: event.tripsBefore,
        });
        return;
      case 'tripped':
        this.log('isolation_tripped', {
          mode,
          reason: event.reason,
          swallowed_ms: event.swallowedMs,
          replay_ms: event.replayMs,
          lost_ms: event.lostMs,
          plain_dbfs: event.plainDbfs,
          clean_dbfs: event.cleanDbfs,
          near_dbfs: event.nearDbfs,
          since_near_ms: event.sinceNearMs,
          fed_ms: event.fedMs,
          backlog_ms: event.backlogMs,
          route: event.route,
          // A turn STT already opened on what isolation left: the replay may repeat a word.
          stt_in_turn: this.voice?.callerInTurn() === true,
        });
        return;
      case 'released':
        this.log('isolation_released', {
          mode,
          replay_ms: event.replayMs,
          voice_dbfs: event.voiceDbfs,
          near_dbfs: event.nearDbfs,
          route: event.route,
          stt_in_turn: this.voice?.callerInTurn() === true,
        });
        return;
      case 'kept_out':
        this.log('isolation_kept_out', {
          mode,
          voice_dbfs: event.voiceDbfs,
          near_dbfs: event.nearDbfs,
          route: event.route,
        });
        return;
      case 'other_over':
        this.log('isolation_other_over', { mode, lasted_ms: event.lastedMs });
        return;
      case 'reopen':
        this.log('isolation_reopened', { mode, behinds: event.behinds });
        this.options.transport.restartIsolation?.();
        return;
      case 'locked':
        this.log('isolation_locked', { mode, reason: event.reason });
        // Nothing listens to the cleaned stream any more: it costs CPU and LiveKit minutes.
        this.options.transport.stopIsolation?.();
        return;
    }
  }

  private toStt(chunks: readonly Int16Array[] | undefined): void {
    if (chunks !== undefined && chunks.length > 0) this.voice?.sendCallerReplay(chunks);
  }

  private handleCallerCleanFrame(samples16k: Int16Array): void {
    if (this.ending !== undefined) return;
    this.toStt(this.isolation?.cleanFrame(this.options.scheduler.now(), samples16k));
  }

  private handleCallerFrame(samples: Int16Array): void {
    if (this.ending !== undefined) return;
    if (!this.firstCallerFrameLogged) {
      this.firstCallerFrameLogged = true;
      this.log('caller_audio_first_frame', { duration_ms: this.elapsed() });
      this.maybeSendOpening();
    }
    this.windowFrames += 1;
    const peak = peakDbfs(samples);
    this.windowPeak = Math.max(this.windowPeak, peak);

    // Everything that measures the caller hears the plain audio, live. Only what STT is sent goes
    // through isolation, once this frame has met the echo bar below.
    const { isolation } = this;
    let plain16k: Int16Array | undefined;
    if (isolation === undefined) this.voice?.pushCallerAudio(samples);
    else plain16k = this.voice?.observeCallerAudio(samples);
    this.speechDetector?.push(samples);
    const now = this.options.scheduler.now();
    const wasActive = this.duckDetector?.callerActive() === true;
    const onset = this.duckDetector?.callerFrame(now, peak);
    if (onset !== undefined) {
      this.duckOnsetPeak = onset.peakDbfs;
      this.voiceEpisode.onset(now, onset.peakDbfs, onset.floorDbfs);
      this.conversation?.callerOnset(onset);
    }
    if (this.duckDetector !== undefined) {
      const ended = this.voiceEpisode.frame(
        now,
        peak,
        this.duckDetector.lastFrameLoud(),
        this.speechDetector?.probability(),
      );
      if (ended !== undefined) this.conversation?.callerVoiceEnded(ended);
      const sustained = this.voiceEpisode.sustained();
      if (sustained !== undefined) this.conversation?.callerVoiceSustained(sustained);
      if (wasActive && !this.duckDetector.callerActive()) this.conversation?.callerQuiet();
    }
    if (isolation !== undefined && plain16k !== undefined) {
      this.toStt(
        isolation.plainFrame(now, plain16k, {
          overEchoBar: this.duckDetector?.lastFrameLoud() === true,
          callerActive: this.duckDetector?.callerActive() === true,
          speechProb: this.speechDetector?.probability(),
          agentAudible: this.duckDetector?.agentAudible(now) === true,
        }),
      );
    }
    if (this.options.audioMode === 'echo' && !this.chimePlaying) {
      const delayed = this.echo.push(samples);
      if (delayed !== undefined) this.enqueue([delayed], { live: true });
    }
  }

  /**
   * Opens STT/TTS and connects the agent for a conversational mode, in parallel. Resolves `ready`,
   * or why the call cannot work.
   */
  private async startConversation(): Promise<
    | 'ready'
    | 'voice_unavailable'
    | KeyRefusedReason
    | 'agent_unavailable'
    | 'agent_offline'
    | 'agent_not_on_computer'
  > {
    const { audioMode, voice, callId, scheduler, logger, transport } = this.options;
    if (!isConversational(audioMode)) return 'ready';
    if (voice === undefined) {
      logger.warn({ event: 'voice_unavailable', call_id: callId, error_code: 'not_configured' });
      return 'voice_unavailable';
    }
    const sendReliable = (message: Parameters<MediaTransport['sendStatus']>[0]) => {
      transport.sendStatus(message, { reliable: true }).catch(() => undefined);
    };
    if (this.options.captureDir !== undefined) {
      this.capture = new SttAudioCapture(this.options.captureDir, callId);
      logger.warn({ event: 'debug_audio_capture_on', call_id: callId }, 'recording STT input');
    }
    const agent = await this.createAgent();
    if (agent === undefined) return 'agent_unavailable';
    if (this.ending !== undefined) {
      void agent.close().catch(() => undefined);
      return 'agent_unavailable';
    }
    const pipeline: VoicePipeline = new VoicePipeline({
      callId,
      ...(this.capture && { capture: this.capture }),
      stt: voice.stt,
      tts: voice.tts,
      scheduler,
      logger,
      onUserSpeechStarted: () => {
        this.openingNow();
        conversation.userSpeechStarted();
      },
      onUserSpeechDiscarded: () => conversation.userSpeechDiscarded(),
      onUserPartial: (text) => conversation.userPartial(text),
      onUserTurn: (text) => conversation.userTurn(text),
      onCaption: ({ turnIndex, text, final }) => {
        sendReliable({
          v: 1,
          type: 'caption',
          call_id: callId,
          turn_index: turnIndex,
          text,
          final,
        });
      },
      onSpeech: ({ generationId, state, cutOff, callerSpoke }) =>
        conversation.speechState(generationId, state, cutOff, callerSpoke),
      playFrames: (frames, callbacks) => {
        this.enqueue(frames, { live: false, ...callbacks });
      },
      stopPlayback: () => {
        const dropped = this.output.filter((queued) => queued.frame !== undefined).length;
        this.output.length = 0;
        transport.clearOutput();
        this.resetDuck();
        // A paused answer is gone too: nothing is left to resume (ADR-015 voice pause).
        conversation.playbackStopped();
        return dropped;
      },
      onFatal: (error, which) => {
        logger.warn({ event: 'voice_failed', call_id: callId, error_code: error.code });
        void this.end(this.keyRefused(error.code, which) ?? 'voice_failed');
      },
    });
    const conversation = new ConversationController({
      callId,
      turnIdPrefix: callId.replace(/^call_/, 'turn_'),
      adapter: agent,
      scheduler,
      logger,
      send: sendReliable,
      ...(this.options.agentTurnMaxMs !== undefined && {
        timeouts: { totalMs: this.options.agentTurnMaxMs },
      }),
      onAgentUnusable: (code) => {
        logger.warn({
          event: 'agent_unavailable',
          call_id: callId,
          agent: agent.name,
          error_code: code,
        });
        void this.end('agent_unavailable');
      },
      onAgentHangup: () => void this.end('agent_hangup'),
      onAgentAnswered: () => this.agentAnswered(),
      ...(this.options.agentName !== undefined && { agentName: this.options.agentName }),
      ...(this.options.language !== undefined && { language: this.options.language }),
      presenceCues: this.options.presenceCues === true,
      acknowledge: this.options.acknowledge === true,
      shortTurnHoldMs: this.options.shortTurnHoldMs,
      speech: {
        begin: (committedAt) => pipeline.beginSpeech(committedAt),
        append: (id, text) => pipeline.appendSpeech(id, text),
        end: (id) => pipeline.endSpeech(id),
        cancel: (reason) => pipeline.cancelSpeech(reason),
        callerOnsetAt: () => pipeline.callerOnsetAt(),
        duck: () => this.duckOutput(),
        pause: () => this.pauseOutput(),
        resume: () => this.resumeOutput(),
        unduck: (falseOnset) => this.unduckOutput(falseOnset),
        duckSnapshot: () => this.duckDetector?.snapshot(this.options.scheduler.now()),
        callerActive: () => this.duckDetector?.callerActive() === true,
        callerVoiceMs: () => this.voiceEpisode.voiceMs(),
        playedMs: (id) => pipeline.playedMs(id),
        totalAudioMs: (id) => pipeline.totalAudioMs(id),
        // Queued like speech: a barge-in or the agent's first words drop it with the rest.
        playTone: () =>
          this.enqueue(renderTone(PRESENCE_TONE, PRESENCE_TONE_GAIN), { live: false }),
      },
    });
    this.voice = pipeline;
    this.conversation = conversation;
    this.duckDetector = new DuckDetector();
    this.speechDetector = this.options.speechDetector?.({
      onError: (error) =>
        logger.warn(
          { event: 'speech_detector_failed', call_id: callId, err: toSafeError(error) },
          'speech gate off for this call: level only',
        ),
    });

    const startedAt = scheduler.now();
    const [voiceResult, agentResult] = await Promise.allSettled([
      pipeline.start(),
      conversation.connect(
        AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(CALL_TIMEOUTS.agentConnectMs),
        ]),
      ),
    ]);
    if (voiceResult.status === 'rejected') {
      const error: unknown = voiceResult.reason;
      const code = error instanceof VoiceProviderError ? error.error.code : 'unknown';
      logger.warn({ event: 'voice_unavailable', call_id: callId, error_code: code });
      const side = error instanceof VoiceProviderError ? error.side : undefined;
      return (side && this.keyRefused(code, side)) ?? 'voice_unavailable';
    }
    if (agentResult.status === 'rejected') {
      logger.warn({
        event: 'agent_unavailable',
        call_id: callId,
        agent: agent.name,
        error_code: agentErrorCode(agentResult.reason),
      });
      // The user's computer is not connected (ADR-023): the phone says so in plain words.
      const code = agentErrorCode(agentResult.reason);
      return code === 'agent_offline' || code === 'agent_not_on_computer'
        ? code
        : 'agent_unavailable';
    }
    this.log('voice_ready', {
      duration_ms: Math.round(scheduler.now() - startedAt),
      agent: agent.name,
    });
    return 'ready';
  }

  /** The ending for a refused key on a side that runs on the person's own key, if it is one. */
  private keyRefused(code: string, which: 'stt' | 'tts'): KeyRefusedReason | undefined {
    if (code !== 'auth_failed') return undefined;
    const provider = this.options.ownKeyProviders?.[which];
    return provider === undefined ? undefined : `${provider}_key_refused`;
  }

  /** Builds the agent; undefined (logged by code only, never URL or token) when it can't be. */
  private async createAgent(): Promise<TwringAgentAdapter | undefined> {
    const { createAgent, callId, logger } = this.options;
    if (createAgent === undefined) {
      logger.warn({ event: 'agent_unavailable', call_id: callId, error_code: 'not_configured' });
      return undefined;
    }
    try {
      return await createAgent(callId);
    } catch (error) {
      logger.warn({
        event: 'agent_unavailable',
        call_id: callId,
        error_code: agentErrorCode(error),
      });
      return undefined;
    }
  }

  private flushAudioStats(): void {
    const frames = this.windowFrames;
    const peak = this.windowPeak;
    this.windowFrames = 0;
    this.windowPeak = SILENCE_DBFS;
    if (!this.callerPresent) return;
    this.watchCallerAudio(frames);
    // Per-window levels help diagnose echo/feedback on real devices; debug only (1/s per call).
    this.options.logger.debug?.({
      event: 'caller_audio_level',
      call_id: this.options.callId,
      frames,
      peak_dbfs: Math.round(peak * 10) / 10,
      echo_active: this.options.audioMode === 'echo' && !this.chimePlaying,
    });
    this.options.transport
      .sendStatus({
        v: 1,
        type: 'audio_stats',
        call_id: this.options.callId,
        window_ms: CALL_TIMEOUTS.audioStatsIntervalMs,
        frames_received: frames,
        peak_dbfs: Math.round(peak * 10) / 10,
      })
      .catch(() => {
        // Lossy by design; the next window reports again.
      });
  }

  private playChime(): void {
    if (this.chimePlaying) return;
    this.chimePlaying = true;
    this.echo.clear();
    const frames = renderTone(READY_CHIME);
    this.enqueue(frames, {
      live: false,
      onDrained: () => {
        this.chimePlaying = false;
      },
    });
  }

  private enqueue(
    frames: Int16Array[],
    options: {
      live: boolean;
      onFirstPublished?: () => void;
      /** Runs when the last of these frames is handed off. */
      onLastPublished?: () => void;
      /** Runs when playback reaches the end of these frames (a marker in the queue). */
      onDone?: () => void;
      /** Runs when the pump next goes idle. */
      onDrained?: () => void;
    },
  ): void {
    // Speech past its cap loses its newest frames; their callbacks stay, as one marker, so the
    // playout bookkeeping and the end of the answer still run in order.
    const kept = options.live
      ? frames.length
      : Math.min(frames.length, Math.max(0, MAX_SPEECH_BACKLOG_FRAMES - this.output.length));
    if (kept < frames.length) this.speechBacklogFull();
    const droppedCallbacks: (() => void)[] = [];
    const last = frames.length - 1;
    frames.forEach((frame, index) => {
      const first = index === 0 ? options.onFirstPublished : undefined;
      const end = index === last ? options.onLastPublished : undefined;
      const onPublished =
        first !== undefined && end !== undefined
          ? () => {
              first();
              end();
            }
          : (first ?? end);
      if (index < kept) {
        this.output.push(onPublished === undefined ? { frame } : { frame, onPublished });
      } else if (onPublished !== undefined) {
        droppedCallbacks.push(onPublished);
      }
    });
    if (droppedCallbacks.length > 0) {
      this.output.push({
        onPublished: () => {
          for (const callback of droppedCallbacks) callback();
        },
      });
    }
    if (options.onDone !== undefined) this.output.push({ onPublished: options.onDone });
    // Live (echo) audio drops its oldest frames instead: it must stay close to the caller.
    if (options.live && this.output.length > MAX_LIVE_BACKLOG_FRAMES) {
      this.output.splice(0, this.output.length - MAX_LIVE_BACKLOG_FRAMES);
    }
    void this.pump(options.onDrained);
  }

  private speechBacklogFull(): void {
    if (this.speechBacklogFullLogged) return;
    this.speechBacklogFullLogged = true;
    this.options.logger.warn(
      {
        event: 'speech_backlog_full',
        call_id: this.options.callId,
        cap_ms: MAX_SPEECH_BACKLOG_FRAMES * FRAME_MS,
      },
      'speech queue full; the end of an answer was dropped',
    );
  }

  /** Single consumer so frames reach the track in order and publishFrame is never re-entered. */
  private async pump(onDrained?: () => void): Promise<void> {
    if (onDrained) this.drainedCallbacks.push(onDrained);
    if (this.pumping) return;
    this.pumping = true;
    try {
      let item: QueuedFrame | undefined;
      while (
        this.ending === undefined &&
        !this.paused &&
        (item = this.output.shift()) !== undefined
      ) {
        if (item.frame !== undefined) {
          const epoch = this.duckEpoch;
          this.inFlight = item.frame;
          await this.options.transport.publishFrame(this.withGain(item.frame));
          this.inFlight = undefined;
          // A duck during the await re-sent this frame (it is in its replay); a reset cut it off.
          if (epoch === this.duckEpoch) this.agentFramePublished(item.frame);
        }
        item.onPublished?.();
      }
    } catch (error) {
      this.options.logger.warn(
        { event: 'audio_publish_failed', call_id: this.options.callId, err: toSafeError(error) },
        'could not publish gateway audio',
      );
      // The queued audio is lost, but its end-of-playback markers still run (after clearing, so
      // they see an empty queue): a speech generation reports finished and the floor moves on.
      const markers = this.output.splice(0).filter((queued) => queued.frame === undefined);
      for (const marker of markers) marker.onPublished?.();
    } finally {
      this.pumping = false;
      // Paused with audio waiting: not drained yet.
      if (!this.paused || this.output.length === 0) {
        for (const callback of this.drainedCallbacks.splice(0)) callback();
      }
    }
  }

  /** Outgoing speech at the current gain, stepping toward the target (down at once, up ramped). */
  private withGain(frame: Int16Array): Int16Array {
    const from = this.gain;
    const to =
      this.gainTarget > from
        ? Math.min(this.gainTarget, from + (1 - this.rampFrom) / UNDUCK_RAMP_FRAMES)
        : this.gainTarget;
    this.gain = to;
    return applyGain(frame, from, to);
  }

  private agentFramePublished(frame: Int16Array): void {
    const detector = this.duckDetector;
    if (detector === undefined) return;
    const now = this.options.scheduler.now();
    detector.agentFrame(now);
    this.recentFrames.push({ frame, at: now });
    while (this.recentFrames.length > DUCK_REPLAY_MS / FRAME_MS) this.recentFrames.shift();
  }

  /**
   * The caller's voice rose over the agent's (ADR-015 duck): speech drops to DUCK_GAIN, including
   * the audio already queued in the transport. Nothing is cancelled; only STT's first word cuts.
   */
  private duckOutput(): void {
    if (this.gainTarget === DUCK_GAIN || this.duckDetector === undefined) return;
    this.gainTarget = DUCK_GAIN;
    this.rampFrom = DUCK_GAIN;
    this.duckDetector.setFrozen(true);
    this.duckEpoch += 1;
    const now = this.options.scheduler.now();
    const replay = this.recentFrames.filter((recent) => recent.at >= now - DUCK_REPLAY_MS);
    this.recentFrames.length = 0;
    // The frame being handed over now goes last, in order: the transport may drop it on clearing.
    if (this.inFlight !== undefined) replay.push({ frame: this.inFlight, at: now });
    // Queued again below: a pause before it lands must not queue it twice.
    this.inFlight = undefined;
    if (replay.length === 0) return;
    this.options.transport.clearOutput();
    // Replayed without callbacks: their playout was counted when they first went out.
    this.output.unshift(...replay.map(({ frame }) => ({ frame })));
    // The answer may be fully handed over already, with the pump idle: send the replay now, not
    // at the start of the next answer.
    void this.pump();
  }

  /**
   * The caller's voice held over the agent's (ADR-015 voice pause): nothing more is published, and
   * what the transport already holds is cleared and queued again in front, so a resume skips
   * nothing. The TTS keeps streaming into the queue; nothing is cancelled.
   */
  private pauseOutput(): void {
    if (this.paused) return;
    this.paused = true;
    this.duckEpoch += 1;
    const now = this.options.scheduler.now();
    const replay = this.recentFrames.filter((recent) => recent.at >= now - DUCK_REPLAY_MS);
    this.recentFrames.length = 0;
    if (this.inFlight !== undefined) replay.push({ frame: this.inFlight, at: now });
    this.inFlight = undefined;
    this.gain = 1;
    this.gainTarget = 1;
    this.duckOnsetPeak = undefined;
    this.duckDetector?.setFrozen(false);
    if (replay.length === 0) return;
    this.options.transport.clearOutput();
    this.output.unshift(...replay.map(({ frame }) => ({ frame })));
  }

  /** The pause came to nothing: playout goes on where it stopped, ramped up from silence. */
  private resumeOutput(): void {
    if (!this.paused) return;
    this.paused = false;
    this.gain = 0;
    this.gainTarget = 1;
    this.rampFrom = 0;
    void this.pump();
  }

  /** No barge-in came of it: speech ramps back to full volume. */
  private unduckOutput(falseOnset: boolean): void {
    this.gainTarget = 1;
    this.duckDetector?.setFrozen(false);
    if (falseOnset && this.duckOnsetPeak !== undefined) {
      this.duckDetector?.learnEcho(this.duckOnsetPeak);
    }
    this.duckOnsetPeak = undefined;
  }

  /** Speech stopped (cut, superseded, voice lost): the next speech starts at full volume. */
  private resetDuck(): void {
    this.paused = false;
    this.gain = 1;
    this.gainTarget = 1;
    this.rampFrom = DUCK_GAIN;
    this.recentFrames.length = 0;
    this.inFlight = undefined;
    this.duckEpoch += 1;
    this.duckOnsetPeak = undefined;
    this.duckDetector?.setFrozen(false);
  }

  private timer(name: string, ms: number, callback: () => void): void {
    this.cancel(name);
    this.cancelTimers.set(
      name,
      this.options.scheduler.setTimeout(() => {
        this.cancelTimers.delete(name);
        callback();
      }, ms),
    );
  }

  private cancel(name: string): void {
    this.cancelTimers.get(name)?.();
    this.cancelTimers.delete(name);
  }

  private elapsed(): number {
    return Math.round(this.options.scheduler.now() - this.startedAt);
  }

  /** Silence is counted afresh: after a mute, a reconnect, or the caller leaving. */
  private resetCallerStall(): void {
    this.callerSilentSince = undefined;
    this.callerStallLogged = false;
  }

  /** A caller whose audio stops arriving mid-call is logged once, and again when it comes back. */
  private watchCallerAudio(frames: number): void {
    const now = this.options.scheduler.now();
    if (frames > 0) {
      if (this.callerStallLogged && this.callerSilentSince !== undefined) {
        this.log('caller_audio_resumed', { stalled_ms: Math.round(now - this.callerSilentSince) });
      }
      this.callerSilentSince = undefined;
      this.callerStallLogged = false;
      return;
    }
    if (!this.firstCallerFrameLogged || this.callerMuted || this.gatewayReconnecting) return;
    // The empty window began one interval ago.
    this.callerSilentSince ??= now - CALL_TIMEOUTS.audioStatsIntervalMs;
    if (!this.callerStallLogged && now - this.callerSilentSince >= CALLER_AUDIO_STALL_MS) {
      this.callerStallLogged = true;
      this.options.logger.warn({
        event: 'caller_audio_stalled',
        call_id: this.options.callId,
        silent_ms: Math.round(now - this.callerSilentSince),
      });
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    this.options.logger.info({ event, call_id: this.options.callId, ...fields });
  }
}

function prefixed(
  prefix: string,
  state: Record<string, number> | undefined,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(state ?? {}).map(([key, value]) => [`${prefix}.${key}`, value]),
  );
}

/** A stable code for an agent failure. Adapter messages are safe, but only the code is logged. */
function agentErrorCode(error: unknown): string {
  return isAdapterError(error) ? error.code : 'unknown';
}
