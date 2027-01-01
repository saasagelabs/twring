import type { AccountKeyterms, GatewayEnv } from '@twring/config/gateway';
import {
  DEMO_AGENT_ID,
  type AgentProtocol,
  type ConnectorEndpoint,
  type CallRecordStatus,
  type CallHistoryItem,
  type CallUsage,
  type CallSummary,
  type CreateCallResponse,
  type CallTranscript,
  type SpeakerLanguage,
} from '@twring/contracts';

import { toSafeError } from '../redact';

import type { AgentFactory } from './agents';
import { newCallIds, type CallIds } from './ids';
import type { CallHistoryRepository } from '../store/repositories';

import {
  CallRuntime,
  publicEndReason,
  type CallLogger,
  type CallRuntimeOptions,
  type EndReason,
} from './runtime';
import type { Scheduler } from './scheduler';
import type { MediaTransportFactory } from './transport';
import { usageRates, type RateEnv } from './usage';
import type { WorkReachCall } from './work-reach';
import type { WorkReach } from '../conversation/presence';
import type { RoomService } from '../livekit/rooms';
import {
  CallAudioError,
  OwnLiveKitAudio,
  type CallAudio,
  type CallAudioErrorCode,
} from '../livekit/call-audio';
import { englishVoiceReads } from '../voice/language-decider';
import type { SttProvider, TtsProvider, VoiceError } from '../voice/types';
import { hasFailedOver } from '../voice/failover-tts';
import { serverXaiListensOnDeepgram, serverXaiTtsSide } from '../voice/server-xai-voice';
import type { ResolvedSpeech } from '../voice/speech-resolver';
import { DEEPGRAM_VOICES, cartesiaVoice, xaiVoice } from '../agents/voices';

export interface CallTokens {
  caller(request: { room: string; identity: string; ttlSeconds: number }): Promise<string>;
  gateway(request: { room: string; ttlSeconds: number }): Promise<string>;
}

export interface CallRegistryOptions {
  env: Pick<
    GatewayEnv,
    | 'CALLS_ENABLED'
    | 'CALL_MAX_CONCURRENT'
    | 'CALL_MAX_DURATION_S'
    | 'CALL_TOKEN_TTL_S'
    | 'AGENT_TURN_MAX_S'
    | 'GATEWAY_AUDIO_TEST_MODE'
    | 'DEBUG_AUDIO_CAPTURE_DIR'
  > &
    Partial<
      Pick<
        GatewayEnv,
        | 'PRESENCE_CUES'
        | 'PRESENCE_ACK'
        | 'PRESENCE_ACK_AFTER_MS'
        | 'PRESENCE_LONG_WAIT'
        | 'HANG_UP_OFFER_ENABLED'
        | 'CALL_LIMIT_WARNING'
        | 'PRESENCE_HEARD'
        | 'PRESENCE_GREETING'
        | 'SHORT_TURN_HOLD_MS'
        | 'MIC_PROFILES'
        | 'SPEAKER_QUIET_DB'
        | 'SPEAKER_HOLD'
        | 'SPEAKER_HOLD_SECOND'
        | 'SPEAKER_HOLD_LOUD'
        | 'SPEAKER_HOLD_LINE'
        | 'APPROVAL_SPOKEN_FACTS'
        | 'VOICE_TRACE'
      >
    > &
    RateEnv;
  /**
   * The call's audio: the server's own LiveKit or Twring's (self-hosted). Without it, the server's
   * own LiveKit from `liveKitUrl`, `rooms` and `tokens`, exactly as before.
   */
  audio?: CallAudio;
  liveKitUrl?: string;
  rooms?: RoomService;
  tokens?: CallTokens;
  transports: MediaTransportFactory;
  /** Builds each call's agent in a conversational mode (see `agentFactoryFor`). */
  createAgent?: AgentFactory;
  /** Speech providers for `repeat` mode (and, from Milestone 3, agent calls). */
  voice?: { stt: SttProvider; tts: TtsProvider };
  /**
   * TTS in a saved agent's voice (an id from the allowed list), on the call's keys. Falls back to
   * `voice.tts`. With `noBackup` its failures never move to the backup voice (ADR-069).
   */
  ttsForVoice?: (
    voiceId: string,
    speech?: ResolvedSpeech,
    options?: { noBackup?: boolean },
  ) => TtsProvider;
  /** STT that listens for a saved agent's keyterms, on the call's keys. Falls back to `voice.stt`. */
  sttForKeyterms?: (
    keyterms: readonly string[],
    agentName?: string,
    speech?: ResolvedSpeech,
    account?: AccountKeyterms,
  ) => SttProvider;
  /**
   * Self-hosted on the server's own xAI key: every call listens and speaks on xAI, so only an own
   * xAI key can be the person's to blame (see `ownKeySides`).
   */
  speaksServerXai?: boolean;
  /** Where saved-agent calls leave their summary when they end. */
  history?: Omit<CallHistoryRepository, 'record'> & {
    /** `transcript` (ADR-050) is for the chat only; the history store never keeps it. */
    record(userId: string, item: CallHistoryItem, transcript?: CallTranscript): Promise<void>;
  };
  /**
   * Told when a call with an owner finishes, with its length, for the daily allowance. Shutdown
   * waits (bounded) for the returned promise, as for history.
   */
  onCallFinished?: (finished: {
    ownerId: string;
    startedAt: Date;
    durationS: number;
  }) => Promise<void>;
  /**
   * Told when any call ends (demo lines and test rings included) with how long the gateway was in
   * its LiveKit room, for the monthly LiveKit minutes alert. Never blocks or fails the hang-up.
   */
  onRoomUsage?: (gatewayConnectedS: number) => Promise<void>;
  /** Told when a person's call with a saved agent has started. Must return at once. */
  onCallStarted?: (call: { ownerId: string; agentId: string }) => void;
  /**
   * Told once when a call with an owner no longer holds their line, however it ended (one that
   * never started included). `agentId` and `callId` only when the owner was on the call. Must return
   * at once.
   */
  onCallOver?: (call: { ownerId: string; agentId?: string; callId?: string }) => void;
  /**
   * Whether work that goes on after this call reaches the person now, and how (ADR-028). Asked only
   * for a person's own agent on a computer, with HANG_UP_OFFER_ENABLED.
   */
  workReach?: (call: WorkReachCall) => Promise<WorkReach | undefined>;
  scheduler: Scheduler;
  logger: CallLogger;
  /** The voice pause's speech gate per call (ADR-015); absent keeps the level-only rule. */
  speechDetector?: CallRuntimeOptions['speechDetector'];
  newIds?: () => CallIds;
  now?: () => Date;
}

/** Why a call could not be created. Maps to a stable HTTP error in the route. */
export class CallCreateError extends Error {
  constructor(
    readonly reason:
      'disabled' | 'updating' | 'capacity' | 'provider' | 'in_progress' | CallAudioErrorCode,
  ) {
    super(`call not created: ${reason}`);
    this.name = 'CallCreateError';
  }
}

/** A call to a user's saved agent (`POST /v1/calls` with `agent_id`). */
export interface SavedAgentCall {
  /** Whose call it is (its history, its line). */
  userId: string;
  /** Self-hosted: the owner of a server agent shared with `userId`; unset for their own agent. */
  agentOwnerId?: string;
  /** Self-hosted: `userId`'s own session on that shared agent's computer. */
  sessionScope?: string;
  agentId: string;
  agentName: string;
  /** The caller's own profile name, never the owner's, for the greeting (ADR-077). Never logged. */
  callerName?: string;
  protocol: AgentProtocol;
  voiceId: string;
  /** The agent's words to recognise, for its STT session. */
  keyterms: readonly string[];
  /** The owner's name and words from all their agents, heard on every call (ADR-042). */
  account?: AccountKeyterms;
  createAgent: AgentFactory;
  /** Set for a `cord-connector` agent: the user's computer and the agent on it (ADR-023). */
  connector?: ConnectorEndpoint;
  /** The first agent turn, so the agent speaks first (an answered ring, ADR-024). */
  openingTurn?: string;
  /** The ring message spoken before the agent's streamed reply. */
  openingLine?: string;
  /** Caps this one call below CALL_MAX_DURATION_S (the demo line and test ring). */
  maxDurationS?: number;
}

/** Who owns the agent a call is to: the caller, or the owner of a shared server agent. */
export function agentOwner(agent: Pick<SavedAgentCall, 'userId' | 'agentOwnerId'>): string {
  return agent.agentOwnerId ?? agent.userId;
}

/** What an answered ring adds to a saved-agent call (ADR-024). */
export interface SavedAgentExtras {
  /** The agent session the connector should resume. */
  resumeRef?: string;
  /** The call's first agent turn. */
  openingTurn?: string;
  /** The ring message spoken before the agent's streamed reply. */
  openingLine?: string;
}

/** Per-call limits and hooks from the route. */
export interface CallCreateLimits {
  /** Calling seconds the owner has left today; caps this call below CALL_MAX_DURATION_S. */
  dailySecondsLeft?: number;
  /**
   * Gives back the call's daily count. Runs when a connector agent's computer went offline (or
   * dropped the agent) after the call was admitted but before any turn reached the agent.
   */
  refund?: () => Promise<void>;
  /** The speech keys this call uses (the person's own or Twring's). */
  speech?: ResolvedSpeech;
  /** Voice seconds the owner has left on their plan (ADR-057); caps the call like the daily cap. */
  minutesLeft?: number;
  /** How the phone is told the minutes ran out: old apps know only `daily_limit`. */
  minutesEndReason?: 'minutes_used_up' | 'daily_limit';
  /**
   * Takes the finished call's seconds off the owner's voice minutes, counted from the agent's
   * answer (0 if it never answered) and charged to the period of `startedAt`. Only for
   * calls that count (never the demo line or the test ring). Never throws or rejects; a graceful
   * shutdown waits (bounded) for it like the daily usage write.
   */
  billingDebit?: (seconds: number, startedAt: Date) => Promise<void>;
}

interface CallRecord {
  /** The room and caller identity are the audio's (Twring-run audio names its own). */
  ids: CallIds;
  /** Where the call's audio is, once started. */
  audioUrl?: string;
  agent?: SavedAgentCall;
  /** The user who created the call; only they can read or end it through the API. */
  ownerId?: string;
  status: CallRecordStatus;
  createdAt: Date;
  endedAt?: Date;
  runtime?: CallRuntime;
  ended?: Promise<void>;
  /** Calling seconds the owner has left today; caps this call below CALL_MAX_DURATION_S. */
  dailySecondsLeft?: number;
  refund?: () => Promise<void>;
  /** Voice seconds left on the owner's plan when the call started (ADR-057). */
  minutesLeft?: number;
  minutesEndReason?: 'minutes_used_up' | 'daily_limit';
  billingDebit?: (seconds: number, startedAt: Date) => Promise<void>;
  /** When the agent first answered (its first event); voice minutes count from here (ADR-057). */
  answeredAt?: Date;
  /** The call's keys, only until its providers are built; cleared so no key outlives the start. */
  speech?: ResolvedSpeech;
  /** Whose key each provider used, for history. Never the key. */
  speechSource?: NonNullable<CallHistoryItem['speech_source']>;
  /** Which provider listened and spoke when the call started, for history. */
  speechProviders?: { stt?: 'deepgram' | 'xai'; tts: SpeechSide['provider'] };
  /** The call's voice, so history can tell whether it moved to the backup provider. */
  tts?: TtsProvider;
  /** The caller has been in the room at least once. */
  callerJoined?: boolean;
  /**
   * What `create` answered, kept only until the caller joins, so a repeated ring answer from the
   * same phone whose first response was lost gets the same call (ring/routes.ts).
   */
  answer?: CreateCallResponse;
  /** The daily-count give-back in flight, so a replacing start can wait for it. */
  refunding?: Promise<void>;
  /** Ended by `releaseUnjoinedCalls`; the next `create` logs `call_replaced` for it. */
  replacedUnlogged?: boolean;
  /** The voice-minute debit in flight, so a new call's admission can wait for it. */
  debiting?: Promise<void>;
}

/** Endings before any turn that mean the user's computer, not the user, stopped the call. */
const REFUNDED_REASONS: ReadonlySet<EndReason> = new Set([
  'agent_offline',
  'agent_not_on_computer',
]);

/** Finished calls stay queryable for a while; durable history arrives with the database. */
const MAX_FINISHED_RECORDS = 200;

/** How long graceful shutdown waits for the history of the calls it ended before exiting. */
export const SHUTDOWN_HISTORY_WAIT_MS = 3_000;

/** How long a new call's admission waits for a dropped call's voice minutes to be written. */
export const DROPPED_DEBIT_WAIT_MS = 2_000;

/**
 * Owns every call this process runs: creation limits, the room and tokens, the runtime, and
 * idempotent teardown. One process = one owner per call (BACKEND_SPEC §10).
 */
export class CallRegistry {
  private readonly calls = new Map<string, CallRecord>();
  private readonly newIds: () => CallIds;
  private readonly now: () => Date;
  private shuttingDown = false;
  /** History writes still in flight; shutdown waits for them (bounded). */
  private readonly pendingHistory = new Set<Promise<void>>();
  /** Data deletions per user (one small entry per user who ever deleted their data). */
  private readonly erasures = new Map<string, number>();

  private readonly audio: CallAudio;

  constructor(private readonly options: CallRegistryOptions) {
    this.newIds = options.newIds ?? newCallIds;
    if (options.audio !== undefined) {
      this.audio = options.audio;
    } else if (options.liveKitUrl !== undefined && options.rooms && options.tokens) {
      this.audio = new OwnLiveKitAudio({
        url: options.liveKitUrl,
        rooms: options.rooms,
        tokens: options.tokens,
      });
    } else {
      throw new Error('CallRegistry needs audio, or liveKitUrl, rooms and tokens');
    }
    this.now = options.now ?? (() => new Date());
  }

  get activeCount(): number {
    let count = 0;
    for (const record of this.calls.values()) if (isLive(record.status)) count += 1;
    return count;
  }

  /** True while `userId` has a call that is created, connecting, connected, or ending. */
  hasLiveCall(userId: string): boolean {
    for (const record of this.calls.values()) {
      if (record.ownerId === userId && isLive(record.status)) return true;
    }
    return false;
  }

  /** How many of `userId`'s calls are live (operator account deletion, ADR-058). */
  liveCallCount(userId: string): number {
    let count = 0;
    for (const record of this.calls.values()) {
      if (record.ownerId === userId && isLive(record.status)) count += 1;
    }
    return count;
  }

  /**
   * True while `userId` has a call someone is on, or one still starting. A live call with no caller
   * in it (never joined, or gone and in its rejoin grace) does not count: a new call replaces it.
   */
  hasCallInUse(userId: string): boolean {
    for (const record of this.calls.values()) {
      if (record.ownerId === userId && inUse(record)) return true;
    }
    return false;
  }

  /**
   * The answer `create` gave for `callId` while its caller has not joined yet; otherwise undefined.
   * Lets a phone that lost the response to its ring answer join the call it already started.
   */
  unjoinedAnswer(userId: string, callId: string): CreateCallResponse | undefined {
    const record = this.calls.get(callId);
    if (record?.ownerId !== userId || record.callerJoined === true) return undefined;
    if (record.status !== 'connecting' && record.status !== 'active') return undefined;
    const { answer } = record;
    if (answer === undefined || Date.parse(answer.expires_at) <= this.now().getTime())
      return undefined;
    return answer;
  }

  /**
   * Words changed mid-call (add_words): each live call to one of `ownerId`'s agents gets its list
   * rebuilt by `termsFor` and pushed to its STT. Returns how many calls took it at once; the rest
   * (a provider that cannot update mid-stream) hear the words from their next call.
   */
  async refreshKeyterms(
    ownerId: string,
    termsFor: (agent: SavedAgentCall) => Promise<readonly string[]>,
  ): Promise<number> {
    let applied = 0;
    for (const record of [...this.calls.values()]) {
      const agent = record.agent;
      if (agent === undefined || !isLive(record.status) || agentOwner(agent) !== ownerId) continue;
      const terms = await termsFor(agent);
      if (record.runtime?.updateKeyterms(terms) === true) applied += 1;
    }
    return applied;
  }

  /** Not one that is being wound down: the caller has left, and news for them may reach them again. */
  hasLiveCallToAgent(userId: string, agentId: string): boolean {
    for (const record of this.calls.values()) {
      if (
        isLive(record.status) &&
        record.status !== 'ending' &&
        record.agent?.userId === userId &&
        record.agent.agentId === agentId
      )
        return true;
    }
    return false;
  }

  /** The saved agent of `userId`'s call, while it is live or still remembered; else undefined. */
  callAgent(userId: string, callId: string): string | undefined {
    const agent = this.calls.get(callId)?.agent;
    return agent?.userId === userId ? agent.agentId : undefined;
  }

  /**
   * Without `agent`, the call uses the configured development audio mode. `ownerId` is the acting
   * user (a saved agent's calls always belong to the agent's user).
   */
  async create(
    agent?: SavedAgentCall,
    ownerId?: string,
    limits: CallCreateLimits = {},
  ): Promise<CreateCallResponse> {
    const { env, logger } = this.options;
    const { audio } = this;
    if (!env.CALLS_ENABLED) throw new CallCreateError('disabled');
    if (this.shuttingDown) throw new CallCreateError('updating');
    const owner = agent?.userId ?? ownerId;
    // One call at a time per user, like a phone line. Checked and reserved with no await in
    // between, so of two parallel starts exactly one gets the line.
    if (owner !== undefined && this.hasCallInUse(owner)) throw new CallCreateError('in_progress');
    if (this.activeCount >= env.CALL_MAX_CONCURRENT) throw new CallCreateError('capacity');

    const ids = this.newIds();
    // The newest call wins over one nobody is on (LiveKit's duplicate-identity rule): the phone
    // gave up reconnecting, lost the create response, or was killed, so that call is ended.
    if (owner !== undefined) this.replaceIdleCalls(owner, ids.callId);
    const createdAt = this.now();
    const record: CallRecord = {
      ids,
      status: 'created',
      createdAt,
      ...(agent && { agent }),
      ...(owner !== undefined && { ownerId: owner }),
      ...(limits.dailySecondsLeft !== undefined && { dailySecondsLeft: limits.dailySecondsLeft }),
      ...(limits.refund !== undefined && { refund: limits.refund }),
      ...(limits.minutesLeft !== undefined && {
        minutesLeft: limits.minutesLeft,
        minutesEndReason: limits.minutesEndReason ?? 'minutes_used_up',
      }),
      ...(limits.billingDebit !== undefined && { billingDebit: limits.billingDebit }),
      ...(limits.speech !== undefined && {
        speech: limits.speech,
        speechSource: speechSource(limits.speech),
      }),
    };
    // Reserve the slot before any await so concurrent requests cannot exceed the cap.
    this.calls.set(ids.callId, record);

    let session: Awaited<ReturnType<CallAudio['start']>>;
    try {
      // A failed start cleans up after itself (the own LiveKit deletes the room it named).
      session = await audio.start(
        ids.callId,
        { room: ids.room, callerIdentity: ids.callerIdentity },
        { callerTtlSeconds: env.CALL_TOKEN_TTL_S, gatewayTtlSeconds: env.CALL_MAX_DURATION_S },
      );
    } catch (error) {
      delete record.speech;
      record.status = 'failed';
      record.endedAt = this.now();
      logger.warn(
        { event: 'call_create_failed', call_id: ids.callId, err: toSafeError(error) },
        'could not mint call tokens',
      );
      this.pruneFinished();
      this.callOver(record);
      throw new CallCreateError(error instanceof CallAudioError ? error.code : 'provider');
    }
    record.ids = { ...ids, room: session.room, callerIdentity: session.callerIdentity };
    record.audioUrl = session.url;
    const { callerToken, gatewayToken } = session;
    if (record.status !== 'created') {
      // Ended while its tokens were minted (data deletion, agent change, shutdown): the hang-up
      // wins, so the call never starts and the phone never gets a token for it.
      delete record.speech;
      record.status = 'ended';
      record.endedAt = this.now();
      void audio.end(session.room).catch(() => undefined);
      this.pruneFinished();
      this.callOver(record);
      throw new CallCreateError('disabled');
    }

    logger.info({ event: 'call_created', call_id: ids.callId, session_id: ids.sessionId });
    this.startRuntime(record, gatewayToken);

    const answer: CreateCallResponse = {
      call_id: ids.callId,
      session_id: ids.sessionId,
      livekit: { url: session.url, token: callerToken, room: session.room },
      expires_at: (
        session.expiresAt ?? new Date(createdAt.getTime() + env.CALL_TOKEN_TTL_S * 1000)
      ).toISOString(),
    };
    if (record.callerJoined !== true) record.answer = answer;
    if (agent !== undefined)
      this.options.onCallStarted?.({ ownerId: agent.userId, agentId: agent.agentId });
    return answer;
  }

  /**
   * Ends `userId`'s live calls nobody ever joined and waits for their daily count to come back,
   * so a start whose stuck call was the day's last is admitted (checked before the allowance).
   * Calls someone is on, or still starting, are left alone; `create` refuses those.
   */
  async releaseUnjoinedCalls(userId: string): Promise<void> {
    const idle = [...this.calls.values()].filter(
      (record) =>
        record.ownerId === userId &&
        isLive(record.status) &&
        record.status !== 'ending' &&
        record.callerJoined !== true &&
        !inUse(record),
    );
    // Logged by the `create` that follows, which knows the new call's id.
    for (const record of idle) record.replacedUnlogged = true;
    await Promise.all(idle.map((record) => this.end(record.ids.callId, 'replaced')));
    // A start racing this one may have ended the same call: wait for its give-back too.
    const owned = [...this.calls.values()].filter((record) => record.ownerId === userId);
    await Promise.all(owned.map((record) => record.refunding ?? Promise.resolve()));
  }

  /**
   * Ends `userId`'s live calls whose caller joined and then dropped (nobody in them now, in their
   * rejoin grace) and waits, bounded, for their voice minutes to be written, so the new call's
   * admission reads minutes that include them. `create` would replace these calls anyway; a call
   * someone is on is left alone. A dropped phone rejoining its own room does not come through here.
   */
  async releaseDroppedCalls(userId: string): Promise<void> {
    const dropped = [...this.calls.values()].filter(
      (record) =>
        record.ownerId === userId &&
        isLive(record.status) &&
        record.status !== 'ending' &&
        record.callerJoined === true &&
        !inUse(record),
    );
    await Promise.all(dropped.map((record) => this.end(record.ids.callId, 'replaced')));
    const debits = [...this.calls.values()].flatMap((record) =>
      record.ownerId === userId && record.debiting !== undefined ? [record.debiting] : [],
    );
    if (debits.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(debits),
      new Promise((resolve) => (timer = setTimeout(resolve, DROPPED_DEBIT_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  /** Ends `owner`'s live calls that nobody is on, for the new call `newCallId`. */
  private replaceIdleCalls(owner: string, newCallId: string): void {
    for (const record of this.calls.values()) {
      if (record.ownerId === owner && record.replacedUnlogged === true) {
        delete record.replacedUnlogged;
        this.options.logger.info({
          event: 'call_replaced',
          old_call_id: record.ids.callId,
          new_call_id: newCallId,
          why: 'caller_never_joined',
        });
        continue;
      }
      if (record.ownerId !== owner || record.status === 'ending' || !isLive(record.status))
        continue;
      this.options.logger.info({
        event: 'call_replaced',
        old_call_id: record.ids.callId,
        new_call_id: newCallId,
        why: record.callerJoined === true ? 'caller_gone' : 'caller_never_joined',
      });
      void this.end(record.ids.callId, 'replaced');
    }
  }

  get(callId: string): CallSummary | undefined {
    const record = this.calls.get(callId);
    return record && summarize(record);
  }

  /** The call when `userId` owns it; otherwise undefined, exactly as for an unknown call. */
  getFor(userId: string, callId: string): CallSummary | undefined {
    const record = this.calls.get(callId);
    return record?.ownerId === userId ? summarize(record) : undefined;
  }

  feedbackTargetFor(
    userId: string,
    callId: string,
  ): { agentId: string; protocol?: AgentProtocol } | undefined {
    const record = this.calls.get(callId);
    if (record?.ownerId !== userId) return undefined;
    return {
      agentId: record.agent?.agentId ?? '',
      ...(record.agent && { protocol: record.agent.protocol }),
    };
  }

  decideApprovalFor(
    userId: string,
    callId: string,
    approvalId: string,
    decision: 'approve' | 'deny',
  ): 'applied' | 'decided' | 'unknown' {
    const record = this.calls.get(callId);
    if (record?.ownerId !== userId || !isLive(record.status)) return 'unknown';
    return record.runtime?.decideApproval(approvalId, decision) ?? 'unknown';
  }

  /**
   * How many times `userId`'s data has been deleted (`endCallsForUser`). A call to an agent looked
   * up before a deletion must not start after it: callers compare this before and after the lookup.
   */
  erasureCount(userId: string): number {
    return this.erasures.get(userId) ?? 0;
  }

  /** Idempotent hang-up of a call `userId` owns. Undefined when unknown or someone else's. */
  async endFor(userId: string, callId: string): Promise<CallSummary | undefined> {
    if (this.calls.get(callId)?.ownerId !== userId) return undefined;
    return this.end(callId);
  }

  /**
   * Ends every live call `userId` owns (they asked for their data to be deleted, so it is their
   * own hang-up). Resolves how many were live.
   */
  async endCallsForUser(userId: string): Promise<number> {
    this.erasures.set(userId, this.erasureCount(userId) + 1);
    const live = [...this.calls.values()].filter(
      (record) => isLive(record.status) && record.ownerId === userId,
    );
    await Promise.all(live.map((record) => this.end(record.ids.callId, 'hangup')));
    // Their history is written as they finish; let it land so a deletion that follows sees it.
    await this.waitForHistory();
    return live.length;
  }

  /** Idempotent hang-up. Undefined when the call is unknown. */
  async end(callId: string, reason: EndReason = 'hangup'): Promise<CallSummary | undefined> {
    const record = this.calls.get(callId);
    if (record === undefined) return undefined;
    if (isLive(record.status)) {
      record.status = 'ending';
      record.ended ??= record.runtime?.end(reason);
    }
    await record.ended;
    return summarize(record);
  }

  /**
   * Ends every live call to one saved agent: its credential, endpoint, or protocol changed, or it
   * was deleted, so the call must stop using it now (SECURITY §20). The phone is told
   * `agent_unavailable`.
   */
  async endCallsForAgent(
    userId: string,
    agentId: string,
    reason: EndReason = 'agent_unavailable',
  ): Promise<void> {
    await Promise.all(
      [...this.calls.values()]
        .filter(
          (record) =>
            isLive(record.status) &&
            record.agent !== undefined &&
            agentOwner(record.agent) === userId &&
            record.agent.agentId === agentId,
        )
        .map((record) => this.end(record.ids.callId, reason)),
    );
  }

  /**
   * Ends every live call to an agent on one of the user's computers: that computer was removed
   * (revoked). The phone is told `agent_offline`, the same notice as a computer that went away.
   */
  async endCallsForConnector(userId: string, connectorId: string): Promise<void> {
    await Promise.all(
      [...this.calls.values()]
        .filter(
          (record) =>
            isLive(record.status) &&
            record.agent !== undefined &&
            agentOwner(record.agent) === userId &&
            record.agent.connector?.connectorId === connectorId,
        )
        .map((record) => this.end(record.ids.callId, 'agent_offline')),
    );
  }

  /** Refuses new calls (the server is about to restart); live calls carry on. */
  drain(): void {
    this.shuttingDown = true;
  }

  /** Graceful shutdown: refuse new calls, end every live one, and let their history land. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all(
      [...this.calls.values()]
        .filter((record) => isLive(record.status))
        .map((record) => this.end(record.ids.callId, 'shutdown')),
    );
    await this.waitForHistory();
  }

  /** Waits (bounded) for the history writes in flight. */
  private async waitForHistory(): Promise<void> {
    if (this.pendingHistory.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.pendingHistory]),
      new Promise((resolve) => (timer = setTimeout(resolve, SHUTDOWN_HISTORY_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  /** Calling seconds the person would have left if this call ended now; Infinity without a limit. */
  private secondsLeft(record: CallRecord): number {
    const from = record.answeredAt ?? record.createdAt;
    const left = Math.min(record.minutesLeft ?? Infinity, record.dailySecondsLeft ?? Infinity);
    return left - (this.now().getTime() - from.getTime()) / 1000;
  }

  private startRuntime(record: CallRecord, gatewayToken: string): void {
    const { env, transports, scheduler, logger } = this.options;
    const { audio } = this;
    const { ids, agent, speech } = record;
    record.status = 'connecting';
    // The demo line and the test ring never listen for the caller's language (ADR-068).
    if (agent?.agentId === DEMO_AGENT_ID) delete speech?.detectLanguage;
    // A backup that reads English only would read Tamil or Hindi as noise: the call goes to English
    // itself instead (ADR-069).
    const sides =
      agent && speech && speechSides(agent.voiceId, speech, this.options.speaksServerXai === true);
    const inOwnLetters =
      speech?.language !== undefined &&
      !englishVoiceReads(speech.language) &&
      sides?.tts.provider === 'cartesia' &&
      this.options.ttsForVoice !== undefined;
    const voice = this.options.voice && {
      stt:
        agent && this.options.sttForKeyterms
          ? this.options.sttForKeyterms(agent.keyterms, agent.agentName, speech, agent.account)
          : this.options.voice.stt,
      tts:
        agent && this.options.ttsForVoice
          ? this.options.ttsForVoice(agent.voiceId, speech, inOwnLetters ? { noBackup: true } : {})
          : this.options.voice.tts,
    };
    const ownKeyProviders = sides && ownKeySides(sides);
    // Indonesian on Deepgram's side may really be heard by Cartesia first (ADR-059), a value
    // installed apps cannot read here, so history leaves the listener out.
    const sttUnsure = speech?.language === 'id' && sides?.stt.provider === 'deepgram';
    if (sides)
      record.speechProviders = {
        ...(!sttUnsure && { stt: sides.stt.provider }),
        tts: sides.tts.provider,
      };
    if (voice) record.tts = voice.tts;
    if (voice) {
      // Which providers this call runs on and whose key: provider names only, never a key.
      logger.info({
        event: 'call_speech',
        call_id: ids.callId,
        listening: voice.stt.name,
        listening_key: ownKeyProviders?.stt ? 'own' : 'twring',
        voice: voice.tts.name,
        voice_key: ownKeyProviders?.tts ? 'own' : 'twring',
      });
    }
    // A call that may find out the caller's language (ADR-068) can also speak it, on Cartesia only:
    // Deepgram's voices are English, and a Grok voice would change into another person's.
    const { ttsForVoice } = this.options;
    const ttsForLanguage =
      ttsForVoice !== undefined &&
      agent !== undefined &&
      speech?.detectLanguage === true &&
      speech.cartesia !== undefined &&
      xaiVoice(agent.voiceId) === undefined
        ? (language: SpeakerLanguage) =>
            ttsForVoice(agent.voiceId, { ...speech, language }, { noBackup: true })
        : undefined;
    const { language: _language, ...inEnglish } = speech ?? {};
    const englishTts =
      inOwnLetters && agent !== undefined && ttsForVoice !== undefined
        ? {
            provider: ttsForVoice(agent.voiceId, inEnglish as ResolvedSpeech),
            // A refused key of the person's own ends the call, so the phone can say so (ADR-037).
            unless: (error: VoiceError) =>
              sides?.tts.source === 'own' && error.code === 'auth_failed',
          }
        : undefined;
    // The short line of a loudspeaker hold (ADR-015) in the same voice. No backup: without the voice
    // the hold just stays silent.
    const holdLineTts =
      env.SPEAKER_HOLD === 'on' &&
      env.SPEAKER_HOLD_LINE === true &&
      ttsForVoice !== undefined &&
      agent !== undefined
        ? (language: SpeakerLanguage) =>
            ttsForVoice(
              agent.voiceId,
              // The call's own settings leave English out; naming it would pick another voice.
              speech === undefined || language === (speech.language ?? 'en')
                ? speech
                : { ...speech, language },
              { noBackup: true },
            )
        : undefined;
    // The record keeps no plaintext key from here on. The providers hold what they need, and so do
    // `ttsForLanguage` and `holdLineTts`, in memory for as long as the call lasts.
    delete record.speech;
    const createAgent = agent?.createAgent ?? this.options.createAgent;
    const callCapMs = Math.min(env.CALL_MAX_DURATION_S, agent?.maxDurationS ?? Infinity) * 1000;
    const dailyCapMs =
      record.dailySecondsLeft === undefined ? Infinity : record.dailySecondsLeft * 1000;
    const minutesCapMs = record.minutesLeft === undefined ? Infinity : record.minutesLeft * 1000;
    const { workReach } = this.options;
    const mayOffer =
      env.HANG_UP_OFFER_ENABLED === true &&
      agent?.protocol === 'cord-connector' &&
      agent.agentOwnerId === undefined &&
      agent.sessionScope === undefined;
    const runtime = new CallRuntime({
      callId: ids.callId,
      transport: transports({
        url: record.audioUrl!,
        token: gatewayToken,
        callerIdentity: ids.callerIdentity,
      }),
      audioMode: agent
        ? agent.protocol === 'cord-native'
          ? 'native'
          : 'rest'
        : env.GATEWAY_AUDIO_TEST_MODE,
      ...(voice && { voice }),
      ...(ttsForLanguage && { ttsForLanguage }),
      ...(englishTts && { englishTts }),
      ...(holdLineTts && { holdLineTts }),
      ...(env.APPROVAL_SPOKEN_FACTS === true && { approvalFacts: true }),
      ...(createAgent && { createAgent }),
      ...(env.DEBUG_AUDIO_CAPTURE_DIR !== undefined && { captureDir: env.DEBUG_AUDIO_CAPTURE_DIR }),
      ...(ownKeyProviders && { ownKeyProviders }),
      maxDurationMs: Math.min(callCapMs, dailyCapMs),
      maxDurationReason: dailyCapMs < callCapMs ? 'daily_limit' : 'max_duration',
      // Plan minutes count from the agent's answer, so a call that never connects uses none.
      ...(minutesCapMs < Math.min(callCapMs, dailyCapMs) && {
        minutes: { ms: minutesCapMs, reason: record.minutesEndReason ?? 'minutes_used_up' },
      }),
      onAgentAnswered: () => {
        record.answeredAt ??= this.now();
      },
      agentTurnMaxMs: env.AGENT_TURN_MAX_S * 1000,
      usageRates: usageRates(env),
      ...(agent?.openingTurn !== undefined && { openingTurn: agent.openingTurn }),
      ...(agent?.openingLine !== undefined && { openingLine: agent.openingLine }),
      ...(agent !== undefined &&
        agent.openingTurn === undefined &&
        env.PRESENCE_CUES !== 'off' &&
        env.PRESENCE_GREETING !== 'off' && {
          greeting: {
            ...(agent.callerName !== undefined && { callerName: agent.callerName }),
          },
        }),
      ...(agent !== undefined && { agentName: agent.agentName }),
      ...(speech?.language !== undefined && { language: speech.language }),
      presenceCues: env.PRESENCE_CUES !== 'off',
      acknowledge: env.PRESENCE_ACK !== 'off',
      ...((env.PRESENCE_ACK_AFTER_MS ?? 0) > 0 && { ackAfterMs: env.PRESENCE_ACK_AFTER_MS }),
      longWaitLines: env.PRESENCE_LONG_WAIT !== 'off',
      ...(workReach !== undefined &&
        mayOffer && {
          workReach: () =>
            workReach({
              userId: agent.userId,
              agentId: agent.agentId,
              secondsLeft: this.secondsLeft(record),
            }),
        }),
      limitWarning: env.CALL_LIMIT_WARNING !== 'off',
      heardLine: env.PRESENCE_HEARD !== 'off',
      speakerQuietDb: env.SPEAKER_QUIET_DB ?? 0,
      speakerHold: env.SPEAKER_HOLD ?? 'off',
      speakerHoldSecond: env.SPEAKER_HOLD_SECOND ?? 'off',
      speakerHoldLoud: env.SPEAKER_HOLD_LOUD ?? 'off',
      voiceTrace: env.VOICE_TRACE === true,
      ...(env.MIC_PROFILES !== undefined && { micProfiles: env.MIC_PROFILES }),
      sharedAgent: agent?.sessionScope !== undefined,
      ...(env.SHORT_TURN_HOLD_MS !== undefined && { shortTurnHoldMs: env.SHORT_TURN_HOLD_MS }),
      scheduler,
      logger,
      ...(this.options.speechDetector && { speechDetector: this.options.speechDetector }),
      onCallerJoined: () => {
        record.callerJoined = true;
        delete record.answer;
        if (record.status === 'connecting') record.status = 'active';
      },
      onUnexpectedParticipant: (identity) => {
        audio.removeParticipant(ids.room, identity).catch((error: unknown) => {
          logger.warn(
            { event: 'participant_remove_failed', call_id: ids.callId, err: toSafeError(error) },
            'could not remove an unexpected participant',
          );
        });
      },
      onEnded: ({ failed, reason, usage, awayMs, transcript }) => {
        record.status = failed ? 'failed' : 'ended';
        record.endedAt = this.now();
        this.recordHistory(record, failed, reason, usage, transcript);
        this.recordFinished(record, awayMs);
        this.recordRoomUsage(record, usage.gateway_connected_s);
        delete record.answer;
        // A replaced call nobody ever joined was never had: its daily count goes back, so the
        // call that replaced it is the one counted.
        if (
          (REFUNDED_REASONS.has(reason) && usage.agent_turns === 0) ||
          (reason === 'replaced' && record.callerJoined !== true)
        )
          this.refund(record);
        // Deleting the room disconnects the phone promptly instead of leaving it in a dead room.
        // Tracked with history so shutdown waits (bounded) for the relay to hear the end.
        const ended = audio.end(ids.room).catch((error: unknown) => {
          logger.warn(
            { event: 'room_delete_failed', call_id: ids.callId, err: toSafeError(error) },
            'could not delete the call room',
          );
        });
        const tracked: Promise<void> = ended.finally(() => this.pendingHistory.delete(tracked));
        this.pendingHistory.add(tracked);
        this.pruneFinished();
        this.callOver(record);
      },
    });
    record.runtime = runtime;
    void runtime.start();
  }

  /** Never fails the hang-up. */
  private callOver(record: CallRecord): void {
    const { ownerId, agent } = record;
    if (ownerId === undefined) return;
    try {
      this.options.onCallOver?.({
        ownerId,
        ...(agent !== undefined &&
          record.callerJoined === true && { agentId: agent.agentId, callId: record.ids.callId }),
      });
    } catch (error) {
      this.options.logger.warn(
        { event: 'call_over_failed', call_id: record.ids.callId, err: toSafeError(error) },
        'could not report the end of a call',
      );
    }
  }

  /** Summary only: no transcript, no audio (DATA_MODEL §5). Never blocks or fails the hang-up. */
  private recordHistory(
    record: CallRecord,
    failed: boolean,
    reason: EndReason,
    usage: CallUsage,
    transcript?: CallTranscript,
  ): void {
    const { agent, endedAt } = record;
    const { history, logger } = this.options;
    if (agent === undefined || history === undefined || endedAt === undefined) return;
    const write = history
      .record(
        agent.userId,
        {
          call_id: record.ids.callId,
          agent_id: agent.agentId,
          agent_name: agent.agentName,
          started_at: record.createdAt.toISOString(),
          duration_s: Math.max(
            0,
            Math.round((endedAt.getTime() - record.createdAt.getTime()) / 1000),
          ),
          outcome: failed ? 'failed' : 'completed',
          end_reason: publicEndReason(reason),
          usage,
          ...(record.speechSource && { speech_source: record.speechSource }),
          ...(record.speechProviders && {
            speech_providers: {
              ...record.speechProviders,
              ...(record.tts !== undefined &&
                hasFailedOver(record.tts.name) && { tts_failed_over: true as const }),
            },
          }),
        },
        transcript,
      )
      .catch((error: unknown) => {
        logger.warn(
          { event: 'call_history_failed', call_id: record.ids.callId, err: toSafeError(error) },
          'could not record call history',
        );
      })
      .finally(() => this.pendingHistory.delete(write));
    this.pendingHistory.add(write);
  }

  /**
   * Reports the call's length for the daily allowance (from its start) and the voice minutes (from
   * the agent's answer, ADR-057). A caller who was gone when it ended used none of the wait for
   * them (`awayMs`). Never blocks or fails the hang-up.
   */
  private recordFinished(record: CallRecord, awayMs = 0): void {
    const { ownerId } = record;
    const { onCallFinished, logger } = this.options;
    if (record.endedAt === undefined) return;
    const endedAt = new Date(record.endedAt.getTime() - awayMs);
    const durationS = Math.max(0, (endedAt.getTime() - record.createdAt.getTime()) / 1000);
    // Voice minutes: only from the agent's answer (0 when it never answered), to the start's period.
    const answeredAt = record.answeredAt;
    const answeredS =
      answeredAt === undefined ? 0 : Math.max(0, (endedAt.getTime() - answeredAt.getTime()) / 1000);
    // Once only: the debit hook is dropped as it runs.
    const { billingDebit } = record;
    record.billingDebit = undefined;
    if (billingDebit !== undefined) {
      // Tracked so a restart's shutdown waits for it: otherwise every live call's minutes are lost.
      const debit = Promise.resolve()
        .then(() => billingDebit(answeredS, record.createdAt))
        .catch(() => undefined)
        .finally(() => {
          this.pendingHistory.delete(debit);
          if (record.debiting === debit) delete record.debiting;
        });
      this.pendingHistory.add(debit);
      record.debiting = debit;
    }
    if (onCallFinished === undefined || ownerId === undefined) return;
    const write = onCallFinished({ ownerId, startedAt: record.createdAt, durationS })
      .catch((error: unknown) => {
        logger.warn(
          { event: 'daily_usage_failed', call_id: record.ids.callId, err: toSafeError(error) },
          'could not record daily usage',
        );
      })
      .finally(() => this.pendingHistory.delete(write));
    this.pendingHistory.add(write);
  }

  /** Counts the call's LiveKit room time. Never blocks or fails the hang-up. */
  private recordRoomUsage(record: CallRecord, gatewayConnectedS: number): void {
    const { onRoomUsage, logger } = this.options;
    if (onRoomUsage === undefined || !(gatewayConnectedS > 0)) return;
    const write = Promise.resolve()
      .then(() => onRoomUsage(gatewayConnectedS))
      .catch((error: unknown) => {
        logger.warn(
          { event: 'livekit_usage_failed', call_id: record.ids.callId, err: toSafeError(error) },
          'could not record LiveKit room usage',
        );
      })
      .finally(() => this.pendingHistory.delete(write));
    this.pendingHistory.add(write);
  }

  /** Gives back the call's daily count. Never blocks or fails the hang-up. */
  private refund(record: CallRecord): void {
    const { refund } = record;
    if (refund === undefined) return;
    record.refund = undefined;
    const write = refund()
      .catch((error: unknown) => {
        this.options.logger.warn(
          { event: 'daily_refund_failed', call_id: record.ids.callId, err: toSafeError(error) },
          'could not give back the daily call count',
        );
      })
      .finally(() => this.pendingHistory.delete(write));
    this.pendingHistory.add(write);
    record.refunding = write;
  }

  private pruneFinished(): void {
    const finished = [...this.calls.values()].filter((r) => !isLive(r.status));
    for (const record of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_RECORDS))) {
      this.calls.delete(record.ids.callId);
    }
  }
}

/** One side of a call: the provider that runs it and whose key it runs on. */
interface SpeechSide {
  provider: 'deepgram' | 'cartesia' | 'xai';
  source: 'own' | 'twring';
}

/**
 * Which provider hears and speaks a call when it starts, and on whose key, mirroring the TTS
 * router's and the call STT's choices: a Grok voice speaks on xAI when an xAI key exists (always
 * the person's own), a Cartesia voice on Cartesia when a Cartesia key exists, a Deepgram voice for
 * a non-English speaker on Cartesia's default voice when Cartesia can speak (ADR-036), otherwise
 * Deepgram. A mid-call move to the backup voice is not reflected here (see `recordHistory`).
 */
function speechSides(
  voiceId: string,
  speech: ResolvedSpeech,
  serverXai: boolean,
): { stt: SpeechSide & { provider: 'deepgram' | 'xai' }; tts: SpeechSide } {
  const sourceOf = (provider: SpeechSide['provider']) => speech[provider]?.source ?? 'twring';
  if (serverXai) {
    // Mirrors `serverXaiCallVoice`: xAI hears on the person's key only when they chose xAI;
    // otherwise on the server's own xAI key, unless they chose their own Deepgram key.
    const tts = serverXaiTtsSide(voiceId, speech);
    return {
      stt: serverXaiListensOnDeepgram(speech)
        ? { provider: 'deepgram', source: 'own' }
        : { provider: 'xai', source: speech.listening === 'xai' ? sourceOf('xai') : 'twring' },
      tts: { provider: tts, source: sourceOf(tts) },
    };
  }
  // Grok voices give way to Cartesia's for Tamil, as in the TTS router (ADR-069).
  const tamilOnCartesia = speech.language === 'ta' && speech.cartesia !== undefined;
  const tts =
    xaiVoice(voiceId) !== undefined && speech.xai !== undefined && !tamilOnCartesia
      ? 'xai'
      : cartesiaVoice(voiceId) !== undefined && speech.cartesia !== undefined
        ? 'cartesia'
        : speech.language !== undefined &&
            speech.cartesia !== undefined &&
            (tamilOnCartesia || DEEPGRAM_VOICES.some((voice) => voice.id === voiceId))
          ? 'cartesia'
          : 'deepgram';
  const stt = speech.listening === 'xai' && speech.xai !== undefined ? 'xai' : 'deepgram';
  return {
    stt: { provider: stt, source: sourceOf(stt) },
    tts: { provider: tts, source: sourceOf(tts) },
  };
}

/** Which sides of a call run on the person's own key, so a refusal is blamed on the right key. */
function ownKeySides(
  sides: ReturnType<typeof speechSides>,
): NonNullable<CallRuntimeOptions['ownKeyProviders']> {
  return {
    ...(sides.stt.source === 'own' && { stt: sides.stt.provider }),
    ...(sides.tts.source === 'own' && { tts: sides.tts.provider }),
  };
}

function speechSource(speech: ResolvedSpeech): NonNullable<CallHistoryItem['speech_source']> {
  return {
    ...(speech.deepgram && { deepgram: speech.deepgram.source }),
    ...(speech.cartesia && { cartesia: speech.cartesia.source }),
    ...(speech.xai && { xai: speech.xai.source }),
  };
}

/** Someone is on the call, or it is still starting (no runtime yet), so it holds the line. */
function inUse(record: CallRecord): boolean {
  if (!isLive(record.status) || record.status === 'ending') return false;
  return record.runtime === undefined || record.runtime.hasCaller;
}

function isLive(status: CallRecordStatus): boolean {
  return status !== 'ended' && status !== 'failed';
}

function summarize(record: CallRecord): CallSummary {
  return {
    call_id: record.ids.callId,
    status: record.status,
    created_at: record.createdAt.toISOString(),
    ...(record.endedAt && { ended_at: record.endedAt.toISOString() }),
  };
}
