import { randomUUID } from 'node:crypto';

import { isAdapterError, type TwringAgentAdapter } from '@twring/agent-adapter';
import {
  APPROVAL_DETAIL_FEATURE,
  APPROVAL_HOLD_MS,
  CHOICES_FEATURE,
  STARS_FEATURE,
  choiceTakes,
  CONNECTOR_APPROVALS_MAX_PENDING,
  DEMO_AGENT_ID,
  isOfficeMime,
  MAX_ACTIVITY_LABEL_CHARS,
  MAX_STORED_AGENT_MESSAGE_CHARS,
  OFFICE_FILES_FEATURE,
  parseConnectorEndpoint,
  SEALED_TURN_IDLE_MS,
  SEALED_FILES_FEATURE,
  SEALED_WORKING_FEATURE,
  sanitizeRingText,
  stripHangupMarkers,
  truncateRingText,
  typedChoiceAnswer,
  userRef,
  type AgentCommand,
  type AgentEvent,
  type ChoiceAnswer,
  type ConnectorApproval,
  type ConnectorDeliveryWhy,
  type MessageRing,
  type MessageUrgency,
  type SealedEnvelopeV1,
  type ThreadMessage,
  type ThreadSocketFrame,
  type UserMessageStatus,
  type CallHistoryItem,
  type TurnAttachment,
  type CallTranscript,
  type ConnectorTaskList,
  type ConnectorTaskSaved,
  type Task,
} from '@twring/contracts';

import type { AgentFactory } from '../calls/agents';
import { stripHangupMarkers as stripStreamedMarkers } from '../conversation/controller';
import type { AgentRecord, AgentRepository } from '../store/repositories';
import { newInviteId, ownerUnavailable, type RingService } from '../ring/service';
import {
  AFTER_CALL_FAILED_TEXT,
  AFTER_CALL_NOTE,
  afterCallClientId,
  afterCallText,
  keyedUuid,
} from './after-call-text';
import { ApprovalDetails, detailDigest } from './approval-details';
import { ApprovalRings, approvalLine } from './approval-rings';
import { ChoiceCards, choiceLine, type ChoiceCard } from './choice-cards';
import { FOLLOW_UP_RECHECK_MS, FollowUpRings, type FollowUp } from './follow-up-rings';
import { FileStoreError, ThreadStoreError, type SqliteThreadStore } from './store';
import type { FileService } from '../files/service';
import { fetchAgentFile, FetchAgentFileError } from '../files/fetch-agent-file';
import { withQuote } from './quote';
import { PRIVATE_PUSH_TEXT, PRIVATE_RING_REASON } from '../e2e/guard';
import { PrivateIdle } from './private-idle';
import { CallTranscriptHold } from './call-transcripts';
import { TaskFrames } from './task-frames';
import type { Scheduler } from '../calls/scheduler';

/** How a computer's message reached the owner; `why` says why it made no ring or notification. */
export interface DeliveredResult {
  messageId: string;
  delivery: 'ring' | 'push' | 'none';
  why?: ConnectorDeliveryWhy;
  /** Only for a message with an urgency (ADR-073). */
  ring?: MessageRing;
  created: boolean;
}

/** What came of giving an agent the jobs its calls left open (ADR-084). Only `sent` stored a message. */
export type AfterCallSent =
  | { kind: 'sent'; count: number }
  /** `none`: no job is open any more, or the agent was asked before. */
  | { kind: 'none' | 'private' | 'on_call' | 'offline' | 'moved_on' };

/** How long a `soon` message may still ring after it was sent, however long a call goes on. */
export const SOON_RING_GIVE_UP_MS = 30 * 60_000;
/** The least time a `soon` ring has to find its moment, for people who chose a long wait. */
export const SOON_RING_WINDOW_MS = 10 * 60_000;

export interface ThreadTurnTimeouts {
  connectMs: number;
  firstEventMs: number;
  idleMs: number;
  totalMs: number;
  /** The whole of a control turn (ADR-065). */
  controlMs: number;
}
/** Past the total turn cap, how long a `sent`/`working` turn with no live run is left alone. */
const STALE_TURN_MARGIN_MS = 5 * 60_000;
/** Task retention is counted in days; the sweep it runs in is every few seconds. */
const TASK_SWEEP_MS = 60_000;

export const THREAD_TURN_TIMEOUTS: ThreadTurnTimeouts = {
  connectMs: 10_000,
  firstEventMs: 60_000,
  idleMs: 120_000,
  totalMs: 30 * 60_000,
  controlMs: 60_000,
};
/** Control turns one chat may have in flight; a link carries at most 8 channels (ADR-065). */
export const MAX_CONTROL_TURNS = 2;
/** How long a finished turn waits for its adapter to close before freeing the agent. */
export const ADAPTER_CLOSE_MS = 5_000;
export interface ThreadServiceOptions {
  store: SqliteThreadStore;
  files?: FileService;
  fileFetchEnv?: 'development' | 'staging' | 'production';
  agents: Pick<AgentRepository, 'get'>;
  /** `control`: for a control turn (ADR-065), which must not start a new conversation. */
  agentFactory(userId: string, record: AgentRecord, control?: boolean): AgentFactory;
  agentStatus(userId: string, record: AgentRecord): 'online' | 'offline' | 'agent_missing';
  /** Commands the agent's computer takes while a turn runs (ADR-065); absent means none. */
  controlCommands?: (record: AgentRecord) => ReadonlySet<string>;
  /** Commands for the chat's `/` menu (ADR-074), from the agent's connected computer. */
  commands?: (record: AgentRecord) => readonly AgentCommand[];
  /** Questions to tap and the `/` menu (`CHAT_CHOICES_ENABLED`); absent means on. */
  choices?: boolean;
  /** Whether the agent's connected computer said it knows `feature`; absent means none does. */
  computerSupports?: (record: AgentRecord, feature: string) => boolean;
  hasLiveCallToAgent(userId: string, agentId: string): boolean;
  /** The saved agent of this person's call, live or just ended (its card may not be written yet). */
  callAgent?: (userId: string, callId: string) => string | undefined;
  ring?: RingService;
  isFocused?: (userId: string, agentId: string) => boolean;
  /** Checks that a focused phone still answers before a push is skipped; falls back to `isFocused`. */
  confirmFocused?: (userId: string, agentId: string) => Promise<boolean>;
  /** A chat's content is being deleted: one agent's, or all of this person's. Must not throw. */
  chatGone?: (userId: string, agentId?: string) => void;
  /** `feature`: only to apps that said they have it. */
  notify(userId: string, frame: ThreadSocketFrame, feature?: string): void;
  log?: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  timeouts?: Partial<ThreadTurnTimeouts>;
  sweepIntervalMs?: number;
  /** Clock for held call transcripts (ADR-050); default Date.now. */
  now?: () => number;
  /** Timers for `tasks.changed` frames; default the system's. */
  scheduler?: Scheduler;
  /** Silence after which a private turn is interrupted (default `SEALED_TURN_IDLE_MS`, ADR-045). */
  privateIdleMs?: number;
  /**
   * Private chats (ADR-044). Absent: no chat can become private, and sealed messages are refused.
   * `computerSupports` is true only when the agent's computer is connected and said `sealed_chat`.
   */
  privateChats?: {
    allowed(userId: string): boolean;
    computerSupports(record: AgentRecord): boolean;
    /** Sends a sealed message unchanged to the agent's computer; false when it cannot. */
    deliver(record: AgentRecord, messageId: string, sealed: SealedEnvelopeV1): boolean;
    /** Sends the phone's sealed approval answer unchanged to the computer (C3 #11). */
    deliverDecision(record: AgentRecord, messageId: string, sealed: SealedEnvelopeV1): boolean;
    /**
     * Tells the computer the phone stopped private turn `turnId` (C3 #11); best effort, false when
     * it is offline or did not say `sealed_cancel`.
     */
    cancel?(record: AgentRecord, turnId: string): boolean;
    /** True when the computer is connected and its hello said `feature` (ADR-045). */
    computerHas?(record: AgentRecord, feature: string): boolean;
  };
}
export class ThreadServiceError extends Error {
  constructor(
    readonly code:
      | 'agent_not_found'
      | 'queue_full'
      | 'bad_attachment'
      | 'approval_conflict'
      | 'approval_unread'
      | 'choice_not_found'
      | 'choice_invalid'
      | 'choice_conflict'
      | 'app_update_needed'
      | 'idempotency_conflict'
      | 'approval_not_found'
      | 'reply_to_not_found'
      | 'message_in_progress'
      | 'message_not_found'
      | 'not_starrable'
      | 'private_chats_off'
      | 'private_unsupported'
      | 'private_thread'
      | 'not_private'
      | 'approvals_full'
      | 'tasks_full'
      | 'task_not_found'
      | 'computer_offline',
    readonly current?: ThreadMessage,
  ) {
    super(code);
    this.name = 'ThreadServiceError';
  }
}

interface Running {
  key: string;
  /** A command sent while this chat's turn runs (ADR-065): in `controls`, never in `running`. */
  control: boolean;
  /** The agent has the turn and it has not ended: the only time a control turn may join it. */
  open: boolean;
  /** The turn a command was typed for; it never reaches another one. */
  joined?: Running;
  /** The turn's progress as it is now; set while an ordinary turn runs. */
  progress?: () => ThreadSocketFrame;
  /** A command was sent after this turn's message, so the message is no longer the newest. */
  commanded: boolean;
  userId: string;
  messageId: string;
  turnId: string;
  controller: AbortController;
  adapter?: TwringAgentAdapter;
  stopped: boolean;
  discarded: boolean;
  timedOut: boolean;
  requeued: boolean;
  /** The agent was told that the owner's app shows the full text of a long request. */
  longApprovals: boolean;
  /** The agent was told that the owner's app shows questions to tap (ADR-074). */
  choices: boolean;
  approval?: {
    messageId: string;
    approvalId: string;
    timer: ReturnType<typeof setTimeout>;
    deciding?: Promise<ThreadMessage>;
  };
  /**
   * Approvals the owner allowed in this turn that the computer has not confirmed yet: approval id
   * to message id. The computer may still say it gave up first.
   */
  allowed: Map<string, string>;
}

/** What the computer sees of its approval (ADR-047). */
function connectorView(message: Extract<ThreadMessage, { kind: 'approval' }>): ConnectorApproval {
  return { approval_id: message.id, status: message.status, expires_at: message.expires_at };
}

/** An adapter that never answers a decision must not hold the turn (or its run slot) forever. */
async function boundedAdapterCall<T>(call: Promise<T> | undefined): Promise<T | undefined> {
  if (!call) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('adapter_decision_timeout')), ADAPTER_CLOSE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const keyOf = (userId: string, agentId: string) => `${userId}\0${agentId}`;
/**
 * The command a typed message starts with, read as Hermes reads one: spaces around it and capitals
 * do not matter, words after it are its arguments, and `/stop@name` is `/stop` (ADR-065).
 */
function commandOf(text: string): string | undefined {
  return /^\s*\/([^\s@]+)/u.exec(text)?.[1]?.toLowerCase();
}
const fileLabels: Record<string, string> = {
  'image/jpeg': 'JPEG image',
  'image/png': 'PNG image',
  'image/webp': 'WebP image',
  'application/pdf': 'PDF',
  'text/plain': 'text',
  'text/markdown': 'Markdown',
  'text/csv': 'CSV',
  'application/json': 'JSON',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel workbook',
};
const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** What a ring about a message without words says. */
const FILES_ONLY_LINE = 'Sent you a file.';

/** What a ring about a message says: its first sentence. */
function firstSentence(text: string): string {
  const clean = text
    .replace(/⟪[^⟫]*⟫/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\s+([.!?])/gu, '$1')
    .trim();
  const end = /[.!?](?= |$)/u.exec(clean);
  return truncateRingText(sanitizeRingText(end ? clean.slice(0, end.index + 1) : clean), 140);
}

/**
 * A sealed message's `client_id` is a UUID in the wire contract, and a computer's Idempotency-Key
 * is any printable string. The same key in the same chat always maps to the same UUID, so a retry
 * stores one message, and the phone's random client ids never collide with it.
 */
function sealedPostClientId(userId: string, agentId: string, key: string): string {
  return keyedUuid(`twring-sealed-post\0${userId}\0${agentId}\0${key}`);
}

export class ThreadService {
  /** Sealed replies dropped as not this account's, not private, or not a known turn (ADR-044). */
  sealedRepliesRejected = 0;
  private readonly running = new Map<string, Running>();
  /** Control turns in flight (ADR-065). They never count as the chat's turn. */
  private readonly controls = new Set<Running>();
  private readonly approvalRings: ApprovalRings;
  /** Questions with answers to tap (ADR-074). */
  private readonly choices: ChoiceCards;
  /** Messages marked `soon` that wait to ring (ADR-073). */
  private readonly soonRings: FollowUpRings;
  /** Full texts of long requests, only while they wait. */
  private readonly approvalDetails = new ApprovalDetails();
  /** Connector approvals (ADR-047): expiry timers and long-poll waiters, by message id. */
  private readonly connectorApprovalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly connectorApprovalWaiters = new Map<string, Set<() => void>>();
  private readonly newSessionNotices = new Map<string, number>();
  private readonly sendLocks = new Map<string, Promise<void>>();
  private readonly timeouts: ThreadTurnTimeouts;
  private readonly idle: PrivateIdle;
  /** Transcripts of calls that just ended, memory only (ADR-050). */
  private readonly heldTranscripts: CallTranscriptHold;
  private timer?: ReturnType<typeof setInterval>;
  private starting?: Promise<void>;
  private epoch = 0;
  private sweeping = false;
  private taskSweepAt = -Infinity;
  private readonly taskFrames: TaskFrames;

  constructor(private readonly options: ThreadServiceOptions) {
    this.timeouts = { ...THREAD_TURN_TIMEOUTS, ...options.timeouts };
    this.idle = new PrivateIdle(options.privateIdleMs ?? SEALED_TURN_IDLE_MS);
    this.heldTranscripts = new CallTranscriptHold(options.now);
    this.taskFrames = new TaskFrames(
      (userId, frame) => options.notify(userId, frame),
      options.scheduler,
    );
    const followUps = {
      ring: options.ring,
      focused: (userId: string, agentId: string) => this.focused(userId, agentId),
      hasLiveCallToAgent: (userId: string, agentId: string) =>
        options.hasLiveCallToAgent(userId, agentId),
    };
    this.soonRings = new FollowUpRings(followUps);
    this.approvalRings = new ApprovalRings({
      ...followUps,
      pending: async (userId, agentId, messageId) => {
        const card = await options.store.findMessageById(userId, agentId, messageId);
        return card?.kind === 'approval' && card.status === 'pending';
      },
    });
    this.choices = new ChoiceCards({
      ...followUps,
      store: options.store,
      upsert: (userId, message) => this.upsert(userId, message),
      announce: (userId, agentId, agentName, card) =>
        void this.notifyCard(userId, agentId, agentName, card.id, choiceLine(card.question)),
      bounded: boundedAdapterCall,
      ...(options.log && { log: options.log }),
    });
  }

  async noteNewSession(userId: string, agentId: string): Promise<void> {
    const key = keyOf(userId, agentId);
    const now = Date.now();
    if (now - (this.newSessionNotices.get(key) ?? -Infinity) < 60_000) return;
    this.newSessionNotices.set(key, now);
    try {
      const message = await this.options.store.appendMessage(userId, agentId, {
        kind: 'notice',
        code: 'new_session',
      });
      this.upsert(userId, message);
    } catch {
      // A notice is best effort and must never fail the agent turn.
    }
  }

  async deliverResult(
    userId: string,
    agentId: string,
    input: {
      text: string;
      origin: 'call_turn' | 'text_turn' | 'agent';
      turnId?: string;
      sessionRef?: string;
      idempotencyKey: string;
      fileIds?: string[];
      /** How soon the owner needs to see it (ADR-073); absent: a plain notification. */
      urgency?: MessageUrgency;
      target: { connectorId?: string; localAgent?: string; agentName: string };
    },
  ): Promise<DeliveredResult> {
    // The hang-up marker is for calls; a chat never shows it. Text without one is kept as sent.
    const stripped = stripHangupMarkers(input.text);
    const text = stripped === input.text.trim() ? input.text : stripped;
    const saved = await this.options.store.appendMessage(userId, agentId, {
      kind: 'agent_text',
      text,
      turn_id: input.turnId,
      partial: false,
      clientId: input.idempotencyKey,
      attachmentIds: input.fileIds,
    });
    const messageId = saved.message.id;
    if (!saved.created)
      return {
        messageId,
        delivery: 'none',
        ...(input.urgency !== undefined && { ring: await this.messageRing(userId, messageId) }),
        created: false,
      };
    this.upsert(userId, saved.message);
    let afterCall = false;
    if (input.turnId) {
      const turn = await this.options.store.findUserMessageByTurn(userId, input.turnId);
      // The connection or the server went away during the jobs of a call: still that call's work.
      afterCall =
        input.origin === 'text_turn' &&
        turn?.kind === 'user_text' &&
        turn.agent_id === agentId &&
        turn.auto === 'after_call' &&
        turn.status !== 'stopped';
      if (
        turn?.kind === 'user_text' &&
        turn.agent_id === agentId &&
        ['sent', 'working', 'interrupted'].includes(turn.status)
      ) {
        const answered = await this.options.store.updateUserMessage(userId, turn.id, {
          status: 'answered',
        });
        if (answered) this.upsert(userId, answered);
      }
    }
    const { delivery, why, ring } = await this.announceResult(userId, agentId, {
      messageId,
      text,
      ring: (input.origin === 'call_turn' || afterCall) && text.trim() !== '',
      ...(input.urgency !== undefined && { urgency: input.urgency }),
      sessionRef: input.sessionRef,
      target: input.target,
    });
    this.options.log?.info(
      {
        event: 'result_delivered',
        agent_id: agentId,
        message_id: messageId,
        origin: input.origin,
        delivery,
        ...(why !== undefined && { why }),
        ...(input.urgency !== undefined && { urgency: input.urgency, ring }),
        length: text.length,
      },
      'result_delivered',
    );
    return {
      messageId,
      delivery,
      ...(why !== undefined && { why }),
      ...(input.urgency !== undefined && { ring: ring ?? 'no' }),
      created: true,
    };
  }

  private async messageRing(userId: string, messageId: string): Promise<MessageRing> {
    if (this.soonRings.has(messageId)) return 'later';
    return (await this.options.ring?.messageRing(userId, messageId)) ?? 'no';
  }

  /** The owner read this chat up to `seq` on one of their phones: every phone stops ringing for it. */
  async markRead(userId: string, agentId: string, seq: number): Promise<void> {
    await this.options.store.markRead(userId, agentId, seq);
    await this.settleMessageRings(userId, agentId);
  }

  /** Stops the rings about this chat's messages that the owner has seen, answered or deleted. */
  private async settleMessageRings(userId: string, agentId: string): Promise<void> {
    try {
      await this.soonRings.endSettled(userId, agentId);
      await this.options.ring?.endMessageRings(userId, agentId);
    } catch {
      /* What waits asks again before it rings. */
    }
  }

  /** The owner started a call with this agent: its messages need no ring any more (ADR-073). */
  callStarted(userId: string, agentId: string): void {
    void this.endMessageRings(userId, agentId);
  }

  /** No message of this person's rings from now on, or none of one chat's. Never throws. */
  async endMessageRings(userId: string, agentId?: string): Promise<void> {
    try {
      await this.soonRings.endAll(userId, agentId);
      await this.options.ring?.endMessageRings(userId, agentId, true);
    } catch {
      /* A ring ends by itself after its 30 seconds. */
    }
  }

  /** True when this person's chat with the agent is private. */
  isPrivate(userId: string, agentId: string): Promise<boolean> {
    return this.options.store.isPrivate(userId, agentId);
  }

  /**
   * Rings or pushes for a delivered result, unless a call is live or the chat is on screen. A
   * private chat's ring and push carry fixed words, never the agent's text (ADR-044); `text` is
   * undefined for a sealed result, which the server cannot read.
   */
  private async announceResult(
    userId: string,
    agentId: string,
    input: {
      messageId: string;
      text: string | undefined;
      ring: boolean;
      urgency?: MessageUrgency;
      sessionRef?: string;
      target: { connectorId?: string; localAgent?: string; agentName: string };
    },
  ): Promise<{
    delivery: 'ring' | 'push' | 'none';
    why?: ConnectorDeliveryWhy;
    ring?: MessageRing;
  }> {
    let ring: MessageRing = 'no';
    let delivery: 'ring' | 'push' | 'none' = 'none';
    let pushed = false;
    if (this.options.hasLiveCallToAgent(userId, agentId)) return { delivery, why: 'on_call' };
    if (!this.options.ring) return { delivery };
    const sentAt = Date.now();
    const settings = await this.options.ring.settings(userId);
    const sealedChat =
      input.text === undefined || (await this.options.store.isPrivate(userId, agentId));
    // A private chat's message says nothing about itself, its urgency included.
    const urgency = sealedChat ? undefined : input.urgency;
    // For work finished after a call, what the owner chose comes before what the agent asks.
    const mayRing = !input.ring || (settings.after_call_result ?? 'ring') === 'ring';
    const urgent = urgency === 'urgent' && mayRing;
    const chatOpen = urgent && (await this.focused(userId, agentId));
    if (urgency === undefined ? input.ring && mayRing : urgent && !chatOpen) {
      const reason = sealedChat
        ? PRIVATE_RING_REASON
        : firstSentence(input.text ?? '') || (urgency === undefined ? '' : FILES_ONLY_LINE);
      const result = await this.options.ring.ring({
        userId,
        agentId,
        ...(input.target.connectorId !== undefined && { connectorId: input.target.connectorId }),
        ...(input.target.localAgent !== undefined && { localAgent: input.target.localAgent }),
        agentName: input.target.agentName,
        reason,
        messageId: input.messageId,
        ...(input.sessionRef && { sessionRef: input.sessionRef }),
        ...(urgency !== undefined && { hold: true, untilSeen: true }),
      });
      if ('invite' in result) {
        delivery = 'ring';
        ring = 'now';
      } else if (result.held !== undefined) ring = 'later';
      // This agent's ring is this one: an older message of its does not ring as well.
      if (urgency !== undefined && ring !== 'no') await this.soonRings.endAll(userId, agentId);
    }
    let later: FollowUp | undefined;
    // An urgent message in a chat on screen rings only if the owner leaves it unread.
    if ((urgency === 'soon' && mayRing) || chatOpen) {
      const delayMs = chatOpen ? FOLLOW_UP_RECHECK_MS : (settings.soon_ring_after_s ?? 120) * 1000;
      const wait: FollowUp = {
        id: input.messageId,
        userId,
        agentId,
        agentName: input.target.agentName,
        line: firstSentence(input.text ?? '') || FILES_ONLY_LINE,
        delayMs,
        deadline: sentAt + Math.max(SOON_RING_GIVE_UP_MS, delayMs + SOON_RING_WINDOW_MS),
        pending: async () =>
          this.options.store.awaitsOwner(userId, agentId, input.messageId) &&
          (await this.options.agents.get(userId, agentId)) !== undefined,
        untilSeen: true,
        notified: () => pushed,
      };
      // Never promise a ring that could not come.
      const due = new Date(Math.max(Date.now(), this.soonRings.dueAt(wait)));
      if (await this.options.ring.couldRingAt(userId, agentId, due)) {
        later = wait;
        ring = 'later';
      }
    }
    if (delivery === 'none') {
      // Read while the ring was being asked for.
      if (
        urgency !== undefined &&
        !this.options.store.awaitsOwner(userId, agentId, input.messageId)
      )
        return { delivery, ring: 'no' };
      if (await this.focused(userId, agentId)) {
        if (later) this.soonRings.start(later);
        return { delivery, why: 'chat_open', ring };
      }
      const attempted = await this.options.ring.pushMessage(userId, {
        type: 'cord.message',
        user_ref: userRef(userId),
        agent_id: agentId,
        agent_name: input.target.agentName,
        message_id: input.messageId,
        preview: sealedChat
          ? PRIVATE_PUSH_TEXT
          : truncateRingText(sanitizeRingText((input.text ?? '').split('\n')[0] ?? ''), 120),
        silent:
          urgency === 'normal' || ownerUnavailable(settings, this.options.ring.nowDate())
            ? '1'
            : '0',
      });
      if (attempted > 0) {
        delivery = 'push';
        pushed = true;
      }
    }
    // Only now: the ring must know whether the message was notified.
    if (later) this.soonRings.start(later);
    return { delivery, ring };
  }

  /**
   * A computer's own message into a private chat, already sealed by the computer (ADR-045). Stored
   * as a sealed agent message with no turn. The caller has checked the chat is private and that
   * every envelope is from this computer. Dedupes by the Idempotency-Key.
   */
  async deliverSealedResult(
    userId: string,
    agentId: string,
    input: {
      sealed: SealedEnvelopeV1[];
      fileIds?: string[];
      origin: 'call_turn' | 'text_turn' | 'agent';
      sessionRef?: string;
      idempotencyKey: string;
      /** A background result that rings the phone (with the private reason). */
      ring?: boolean;
      /** Answered, never obeyed: a private chat's message is announced as any other. */
      urgency?: MessageUrgency;
      target: { connectorId?: string; localAgent?: string; agentName: string };
    },
  ): Promise<DeliveredResult> {
    const saved = await this.options.store.appendSealedMessage(userId, agentId, {
      author: 'agent',
      sealed: input.sealed,
      clientId: sealedPostClientId(userId, agentId, input.idempotencyKey),
      ...(input.fileIds && { attachmentIds: input.fileIds }),
    });
    const messageId = saved.message.id;
    const asked = input.urgency !== undefined;
    if (!saved.created)
      return { messageId, delivery: 'none', ...(asked && { ring: 'no' as const }), created: false };
    this.upsert(userId, saved.message);
    const { delivery, why, ring } = await this.announceResult(userId, agentId, {
      messageId,
      text: undefined,
      ring: input.ring === true,
      sessionRef: input.sessionRef,
      target: input.target,
    });
    this.options.log?.info(
      {
        event: 'sealed_result_delivered',
        agent_id: agentId,
        message_id: messageId,
        origin: input.origin,
        delivery,
        ...(why !== undefined && { why }),
        chunks: input.sealed.length,
        files: input.fileIds?.length ?? 0,
      },
      'sealed_result_delivered',
    );
    return {
      messageId,
      delivery,
      ...(why !== undefined && { why }),
      ...(asked && { ring: ring ?? 'no' }),
      created: true,
    };
  }

  async recordRing(invite: {
    user_id: string;
    agent_id: string;
    id: string;
    reason: string;
    status: 'answered' | 'declined' | 'missed' | 'cancelled';
    note?: string;
  }): Promise<string> {
    const sealedChat = await this.options.store.isPrivate(invite.user_id, invite.agent_id);
    const message = await this.options.store.appendMessage(invite.user_id, invite.agent_id, {
      kind: 'ring',
      invite_id: invite.id,
      reason: sealedChat ? PRIVATE_RING_REASON : invite.reason,
      outcome: invite.status,
      note: invite.note,
    });
    this.upsert(invite.user_id, message);
    return message.id;
  }

  /**
   * The missed-call notification for a ring that never rang (ADR-063), on Android only: the
   * installed app shows its own only for a ring it showed. iPhones get theirs from
   * `cord.ring_cancel`. `messageId` is the ring's card, whose chat has Call back.
   */
  async pushMissedRing(
    invite: { user_id: string; agent_id: string; agent_name: string },
    messageId: string,
  ): Promise<void> {
    const ring = this.options.ring;
    if (!ring || (await this.focused(invite.user_id, invite.agent_id))) return;
    await ring.pushMessage(
      invite.user_id,
      {
        type: 'cord.message',
        user_ref: userRef(invite.user_id),
        agent_id: invite.agent_id,
        agent_name: invite.agent_name,
        message_id: messageId,
        preview: 'Missed call',
        silent: (await ring.wantsQuiet(invite.user_id)) ? '1' : '0',
      },
      'android',
    );
  }

  /**
   * A planned ring that did not come (ADR-081): a missed-call card that says why, and its
   * notification. `text` is Twring's own.
   */
  async recordUnrungCall(
    userId: string,
    agentId: string,
    agentName: string,
    text: string,
  ): Promise<void> {
    const messageId = await this.recordRing({
      user_id: userId,
      agent_id: agentId,
      id: newInviteId(),
      reason: text,
      status: 'missed',
    });
    const ring = this.options.ring;
    if (!ring || (await this.focused(userId, agentId))) return;
    await ring.pushMessage(userId, {
      type: 'cord.message',
      user_ref: userRef(userId),
      agent_id: agentId,
      agent_name: agentName,
      message_id: messageId,
      preview: (await this.options.store.isPrivate(userId, agentId)) ? PRIVATE_PUSH_TEXT : text,
      silent: (await ring.wantsQuiet(userId)) ? '1' : '0',
    });
  }

  /**
   * The call's card in the agent's chat. Its transcript (ADR-050) goes on the card when the owner
   * turned call transcripts on; otherwise it is held in memory for a while, so the call-ended screen
   * can still send it. Never in a private chat, and never to the agent: a card is not a turn.
   */
  async recordCall(
    userId: string,
    item: CallHistoryItem,
    transcript?: CallTranscript,
  ): Promise<void> {
    if (item.kind === 'missed_invite') return;
    try {
      let attach: CallTranscript | undefined;
      // The Twring guide (demo line) never keeps or holds a transcript: the privacy notice
      // says Twring does not keep that call's words (ADR-052).
      if (
        transcript !== undefined &&
        item.agent_id !== DEMO_AGENT_ID &&
        !(await this.options.store.isPrivate(userId, item.agent_id))
      ) {
        // A settings read failing must not lose the call card: hold the transcript instead.
        const settings = await this.options.ring?.settings(userId).catch(() => undefined);
        if (settings?.call_transcripts === true) attach = transcript;
        else
          this.heldTranscripts.put(item.call_id, {
            userId,
            agentId: item.agent_id,
            transcript,
          });
      }
      const message = await this.options.store.appendMessage(userId, item.agent_id, {
        kind: 'call',
        call_id: item.call_id,
        duration_s: item.duration_s,
        outcome: item.outcome,
        end_reason: item.end_reason,
        ...(attach !== undefined && { transcript: attach }),
      });
      this.upsert(userId, message);
    } catch (error) {
      this.options.log?.warn(
        {
          event: 'thread_call_record_failed',
          error: error instanceof Error ? error.name : 'unknown',
        },
        'thread_call_record_failed',
      );
    }
  }

  /**
   * `POST /v1/calls/:callId/transcript` (ADR-050): puts the held transcript on the call's card.
   * `sent` again for a card that already has one; `not_found` once nothing is held for this user;
   * `not_supported` for a private chat (nothing is ever held for one).
   */
  async sendCallTranscript(
    userId: string,
    callId: string,
  ): Promise<'sent' | 'not_found' | 'not_supported'> {
    const card = await this.options.store.findCall(userId, callId);
    const held = this.heldTranscripts.get(userId, callId);
    const agentId = card?.agentId ?? held?.agentId;
    if (agentId !== undefined && (await this.options.store.isPrivate(userId, agentId))) {
      this.heldTranscripts.delete(callId);
      return 'not_supported';
    }
    if (card?.message.transcript !== undefined) {
      if (held !== undefined) this.heldTranscripts.delete(callId);
      return 'sent';
    }
    if (held === undefined || card === undefined) return 'not_found';
    const result = await this.options.store.setCallTranscript(userId, callId, held.transcript);
    this.heldTranscripts.delete(callId);
    if (result === undefined) return 'not_found';
    if (result.changed) this.upsert(userId, result.message);
    this.options.log?.info(
      { event: 'call_transcript_sent', lines: held.transcript.lines.length },
      'call_transcript_sent',
    );
    return 'sent';
  }

  async pushSettledResult(invite: {
    user_id: string;
    agent_id: string;
    agent_name: string;
    status: string;
    message_id?: string;
    notified?: boolean;
  }): Promise<void> {
    if (
      invite.notified === true ||
      (invite.status !== 'declined' && invite.status !== 'missed') ||
      !invite.message_id ||
      !this.options.ring ||
      (await this.focused(invite.user_id, invite.agent_id))
    )
      return;
    const result = await this.options.store.findMessageById(
      invite.user_id,
      invite.agent_id,
      invite.message_id,
    );
    // A sealed agent result has no text the server can read: it gets the fixed private text.
    // Sealed approval cards keep their own push.
    const sealedResult =
      result?.kind === 'sealed' && result.author === 'agent' && result.approval === undefined;
    if (result?.kind !== 'agent_text' && !sealedResult) return;
    const settings = await this.options.ring.settings(invite.user_id);
    await this.options.ring.pushMessage(invite.user_id, {
      type: 'cord.message',
      user_ref: userRef(invite.user_id),
      agent_id: invite.agent_id,
      agent_name: invite.agent_name,
      message_id: invite.message_id,
      preview:
        result.kind !== 'agent_text' ||
        (await this.options.store.isPrivate(invite.user_id, invite.agent_id))
          ? PRIVATE_PUSH_TEXT
          : truncateRingText(sanitizeRingText(result.text.split('\n')[0] ?? ''), 120),
      silent: ownerUnavailable(settings, this.options.ring.nowDate()) ? '1' : '0',
    });
  }

  start(): Promise<void> {
    if (this.timer) return Promise.resolve();
    // Concurrent starts share one run; a stop() in between cancels it (epoch), so no interval leaks.
    this.starting ??= (async () => {
      const epoch = this.epoch;
      await this.settleAppMessages();
      await this.options.store.interruptInFlight();
      await this.options.store.expirePendingCards();
      if (epoch !== this.epoch || this.timer) return;
      this.timer = setInterval(() => void this.sweep(), this.options.sweepIntervalMs ?? 5_000);
      this.timer.unref();
    })().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  stop(): void;
  stop(userId: string, messageId: string): Promise<ThreadMessage | undefined>;
  stop(userId?: string, messageId?: string): void | Promise<ThreadMessage | undefined> {
    if (userId === undefined || messageId === undefined) {
      this.epoch++;
      this.heldTranscripts.clear();
      this.taskFrames.clear();
      clearInterval(this.timer);
      this.timer = undefined;
      for (const timer of this.connectorApprovalTimers.values()) clearTimeout(timer);
      this.connectorApprovalTimers.clear();
      this.approvalRings.clear();
      this.choices.clear();
      this.soonRings.clear();
      this.approvalDetails.clear();
      for (const wake of [...this.connectorApprovalWaiters.values()].flatMap((set) => [...set]))
        wake();
      return;
    }
    return this.stopMessage(userId, messageId);
  }

  private async stopMessage(userId: string, messageId: string): Promise<ThreadMessage | undefined> {
    for (const run of [...this.running.values(), ...this.controls]) {
      if (run.messageId === messageId && run.userId === userId) {
        run.stopped = true;
        this.cancel(run, 'superseded');
        const changed = await this.options.store.updateUserMessage(userId, messageId, {
          status: 'stopped',
        });
        if (changed) this.upsert(userId, changed);
        return changed;
      }
    }
    const sealed = await this.options.store.findMessageForUser(userId, messageId);
    if (sealed?.message.kind === 'sealed' && sealed.message.author === 'user')
      return this.stopSealed(userId, sealed.agentId, sealed.message);
    const threads = await this.options.store.listThreads(userId);
    for (const thread of threads) {
      const queued = await this.options.store.queuedMessages(userId, thread.agent_id);
      if (queued.some((message) => message.id === messageId)) {
        const changed = await this.options.store.updateUserMessage(userId, messageId, {
          status: 'stopped',
        });
        if (changed) this.upsert(userId, changed);
        return changed;
      }
    }
    for (const thread of threads) {
      let beforeSeq: number | undefined;
      while (true) {
        const page = await this.options.store.listMessages(userId, thread.agent_id, {
          limit: 100,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
        });
        const found = page.messages.find((message) => message.id === messageId);
        if (found) return found;
        if (!page.hasMore || page.messages.length === 0) break;
        beforeSeq = page.messages.at(-1)!.seq;
      }
    }
    return undefined;
  }

  /**
   * Stop for a private message (C3 #11). Queued: it is never delivered (the sweep sends only
   * `queued`). Sent or working: marked stopped, then the computer is told, best effort; a reply
   * still arriving is kept and the status stays stopped. Answered or stopped: unchanged.
   */
  private async stopSealed(
    userId: string,
    agentId: string,
    message: Extract<ThreadMessage, { kind: 'sealed' }>,
  ): Promise<ThreadMessage | undefined> {
    const status = message.status;
    if (status !== 'queued' && status !== 'sent' && status !== 'working') return message;
    // Only from a live status: a final reply that landed since the read keeps `answered`.
    const changed = await this.options.store.updateUserMessage(userId, message.id, {
      status: 'stopped',
      from: ['queued', 'sent', 'working'],
    });
    if (!changed) {
      const now = await this.options.store.findMessageForUser(userId, message.id);
      return now?.message;
    }
    this.idle.end(message.id);
    this.upsert(userId, changed);
    let told = false;
    if (status !== 'queued') {
      const record = await this.options.agents.get(userId, agentId);
      told = !!record && this.options.privateChats?.cancel?.(record, message.id) === true;
    }
    this.options.log?.info(
      {
        event: 'thread_sealed_stopped',
        agent_id: agentId,
        message_id: message.id,
        from: status,
        told,
      },
      'thread_sealed_stopped',
    );
    return changed;
  }

  /**
   * The full text of a long request, for the owner, while its card waits. Only a phone that has
   * loaded it may allow the request.
   */
  async openApprovalDetail(userId: string, agentId: string, messageId: string): Promise<string> {
    const card = await this.options.store.findMessageById(userId, agentId, messageId);
    if (card?.kind !== 'approval') throw new ThreadServiceError('approval_not_found');
    if (card.status !== 'pending' || Date.parse(card.expires_at) <= Date.now())
      throw new ThreadServiceError('approval_conflict', card);
    const text = this.approvalDetails.open(userId, agentId, messageId);
    if (text === undefined) throw new ThreadServiceError('approval_not_found');
    return text;
  }

  /**
   * Nobody allows what they could not read in full: a card that says there is more needs a phone
   * that loaded the text. A card whose text is lost can only be denied.
   */
  private requireRead(
    card: Extract<ThreadMessage, { kind: 'approval' }>,
    decision: 'approve' | 'deny',
    read: boolean,
  ): void {
    if (decision === 'deny' || card.detail_chars === undefined) return;
    if (!read || !this.approvalDetails.wasOpened(card.id))
      throw new ThreadServiceError('approval_unread', card);
  }

  /** `read`: this phone says it loaded the full text of a long request. */
  async decideApproval(
    userId: string,
    agentId: string,
    messageId: string,
    decision: 'approve' | 'deny',
    read = false,
  ): Promise<ThreadMessage> {
    const current = await this.options.store.findMessageById(userId, agentId, messageId);
    if (current?.kind !== 'approval') throw new ThreadServiceError('approval_not_found');
    // A computer's approval outside a call (ADR-047) has no turn or relay: decided here.
    const fromComputer = await this.options.store.findConnectorApproval(userId, messageId);
    if (fromComputer !== undefined && fromComputer.agentId === agentId)
      return this.decideConnectorApproval(userId, agentId, fromComputer.message, decision, read);
    const run = this.running.get(keyOf(userId, agentId));
    const pending = run?.approval;
    if (
      current.status !== 'pending' ||
      !pending ||
      pending.messageId !== messageId ||
      !run?.adapter ||
      run.controller.signal.aborted
    ) {
      throw new ThreadServiceError('approval_conflict', current);
    }
    if (pending.deciding) {
      await pending.deciding.catch(() => undefined);
      throw new ThreadServiceError(
        'approval_conflict',
        (await this.options.store.findMessageById(userId, agentId, messageId)) ?? current,
      );
    }
    this.requireRead(current, decision, read);
    const work = (async () => {
      await boundedAdapterCall(
        run.adapter!.decideApproval?.(run.turnId, pending.approvalId, decision),
      );
      clearTimeout(pending.timer);
      const updated = await this.options.store.updateApproval(
        userId,
        agentId,
        messageId,
        decision === 'approve' ? 'allowed' : 'denied',
      );
      this.endAsking(messageId);
      if (!updated)
        throw new ThreadServiceError(
          'approval_conflict',
          (await this.options.store.findMessageById(userId, agentId, messageId)) ?? current,
        );
      if (decision === 'approve') run.allowed.set(pending.approvalId, messageId);
      if (run.approval === pending) run.approval = undefined;
      this.upsert(userId, updated);
      return updated;
    })();
    pending.deciding = work;
    try {
      return await work;
    } catch (error) {
      pending.deciding = undefined;
      throw error;
    }
  }

  /**
   * The owner's answer to a question (ADR-074). It goes to the agent once, for the question it was
   * given to: any later tap, from any phone, gets `choice_conflict` with the card as it is.
   */
  async answerChoice(
    userId: string,
    agentId: string,
    messageId: string,
    answer: ChoiceAnswer,
  ): Promise<ThreadMessage> {
    const current = await this.options.store.findMessageById(userId, agentId, messageId);
    if (current?.kind !== 'choice') throw new ThreadServiceError('choice_not_found');
    if (current.status !== 'pending') throw new ThreadServiceError('choice_conflict', current);
    if (!choiceTakes(current, answer)) throw new ThreadServiceError('choice_invalid');
    const run = this.running.get(keyOf(userId, agentId));
    const { card, reached } = await this.choices.answer(run, messageId, answer);
    if (reached && card) return card;
    throw new ThreadServiceError(
      'choice_conflict',
      card ?? (await this.options.store.findMessageById(userId, agentId, messageId)) ?? current,
    );
  }

  /** The agent's commands for the chat's `/` menu; none in a private chat or when switched off. */
  async commands(userId: string, agentId: string): Promise<readonly AgentCommand[]> {
    if (this.options.choices === false) return [];
    const record = await this.options.agents.get(userId, agentId);
    if (!record || (await this.options.store.isPrivate(userId, agentId))) return [];
    return this.options.commands?.(record) ?? [];
  }

  /** A linked computer asks its owner to allow one action outside a call (ADR-047). */
  async createConnectorApproval(
    userId: string,
    agentId: string,
    input: {
      connectorId: string;
      agentName: string;
      requestId: string;
      title: string;
      description: string;
      /** The whole text, when the card cannot show it. */
      detail?: string;
      originLabel?: string;
      expiresInS: number;
    },
  ): Promise<{ approval: ConnectorApproval; created: boolean }> {
    // A private chat is sealed: this server must never read the command (ADR-044).
    if (await this.options.store.isPrivate(userId, agentId))
      throw new ThreadServiceError('private_thread');
    const title =
      input.originLabel === undefined ? input.title : `${input.title} (${input.originLabel})`;
    const clientId = `connector:${input.connectorId}:${input.requestId}`;
    // A repeat of a request that already has its card is answered whatever app is in use now.
    if (
      input.detail !== undefined &&
      !this.options.store.appHas(userId, APPROVAL_DETAIL_FEATURE) &&
      !(await this.options.store.hasApproval(userId, agentId, clientId))
    )
      throw new ThreadServiceError('app_update_needed');
    let saved;
    try {
      saved = await this.options.store.appendMessage(userId, agentId, {
        kind: 'approval',
        approval_id: input.requestId,
        title,
        ...(input.description !== '' && { description: input.description }),
        status: 'pending',
        expires_at: new Date(Date.now() + input.expiresInS * 1000).toISOString(),
        clientId,
        ...(input.detail !== undefined && {
          detail: { chars: input.detail.length, digest: detailDigest(input.detail) },
        }),
        meta: { origin: 'connector', request_id: input.requestId, connector_id: input.connectorId },
        maxPending: CONNECTOR_APPROVALS_MAX_PENDING,
      });
    } catch (cause) {
      if (cause instanceof ThreadStoreError && cause.code === 'approvals_full')
        throw new ThreadServiceError('approvals_full');
      throw cause;
    }
    const message = saved.message;
    if (message.kind !== 'approval') throw new ThreadServiceError('approval_not_found');
    if (!saved.created) {
      // A reused request_id must carry the same command, or it would inherit another decision.
      if (
        message.title !== title ||
        (message.description ?? '') !== input.description ||
        saved.otherDetail === true
      )
        throw new ThreadServiceError('idempotency_conflict');
      const now = await this.readConnectorApproval(userId, input.connectorId, message.id);
      return { approval: now ?? connectorView(message), created: false };
    }
    if (input.detail !== undefined)
      this.approvalDetails.hold(userId, agentId, message.id, input.detail);
    const timer = setTimeout(
      () => {
        // Even if the card is gone by then, its text never outlives its time.
        this.approvalDetails.forget(message.id);
        void this.expireConnectorApproval(userId, agentId, message.id).catch(() => undefined);
      },
      Math.max(0, Date.parse(message.expires_at) - Date.now()),
    );
    timer.unref();
    this.connectorApprovalTimers.set(message.id, timer);
    this.upsert(userId, message);
    this.options.log?.info(
      { event: 'connector_approval_created', agent_id: agentId, message_id: message.id },
      'connector_approval_created',
    );
    this.announceApproval(userId, agentId, input.agentName, message);
    return { approval: connectorView(message), created: true };
  }

  /** The approval as the computer sees it, long-polled up to `waitMs`. Undefined: not this computer's. */
  async getConnectorApproval(
    userId: string,
    connectorId: string,
    approvalId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ConnectorApproval | undefined> {
    const first = await this.readConnectorApproval(userId, connectorId, approvalId);
    if (first === undefined || first.status !== 'pending' || waitMs <= 0 || signal?.aborted)
      return first;
    await new Promise<void>((resolve) => {
      const set = this.connectorApprovalWaiters.get(approvalId) ?? new Set();
      this.connectorApprovalWaiters.set(approvalId, set);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        set.delete(done);
        if (set.size === 0) this.connectorApprovalWaiters.delete(approvalId);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
      // Settled between the first read and now: no wake-up will come for it.
      // A store error here must not become an unhandled rejection (it would crash the
      // gateway): end the wait and let the final read below surface it.
      void this.readConnectorApproval(userId, connectorId, approvalId)
        .then((now) => {
          if (now?.status !== 'pending') done();
        })
        .catch(() => done());
    });
    return this.readConnectorApproval(userId, connectorId, approvalId);
  }

  /** The computer gave up (timeout, interrupt, answered elsewhere): the card stops asking. */
  async cancelConnectorApproval(
    userId: string,
    connectorId: string,
    approvalId: string,
  ): Promise<ConnectorApproval | undefined> {
    const found = await this.options.store.findConnectorApproval(userId, approvalId);
    if (found === undefined || found.connectorId !== connectorId) return undefined;
    if (found.message.status !== 'pending') return connectorView(found.message);
    const expired = await this.expireConnectorApproval(userId, found.agentId, approvalId);
    return connectorView(expired?.kind === 'approval' ? expired : found.message);
  }

  private async readConnectorApproval(
    userId: string,
    connectorId: string,
    approvalId: string,
  ): Promise<ConnectorApproval | undefined> {
    const found = await this.options.store.findConnectorApproval(userId, approvalId);
    if (found === undefined || found.connectorId !== connectorId) return undefined;
    // Past its time but the timer has not run (or the process slept): never answer pending.
    if (found.message.status === 'pending' && Date.parse(found.message.expires_at) <= Date.now()) {
      const expired = await this.expireConnectorApproval(userId, found.agentId, approvalId);
      return connectorView(
        expired?.kind === 'approval' ? expired : { ...found.message, status: 'expired' },
      );
    }
    return connectorView(found.message);
  }

  private async decideConnectorApproval(
    userId: string,
    agentId: string,
    current: Extract<ThreadMessage, { kind: 'approval' }>,
    decision: 'approve' | 'deny',
    read: boolean,
  ): Promise<ThreadMessage> {
    if (current.status !== 'pending') throw new ThreadServiceError('approval_conflict', current);
    if (Date.parse(current.expires_at) <= Date.now()) {
      const expired = await this.expireConnectorApproval(userId, agentId, current.id);
      throw new ThreadServiceError('approval_conflict', expired ?? current);
    }
    this.requireRead(current, decision, read);
    const updated = await this.options.store.updateApproval(
      userId,
      agentId,
      current.id,
      decision === 'approve' ? 'allowed' : 'denied',
    );
    if (!updated)
      throw new ThreadServiceError(
        'approval_conflict',
        (await this.options.store.findMessageById(userId, agentId, current.id)) ?? current,
      );
    this.settleConnectorApproval(userId, updated);
    this.options.log?.info(
      { event: 'connector_approval_decided', agent_id: agentId, message_id: current.id, decision },
      'connector_approval_decided',
    );
    return updated;
  }

  /** Marks a pending connector approval expired. Undefined when it was no longer pending. */
  private async expireConnectorApproval(
    userId: string,
    agentId: string,
    messageId: string,
  ): Promise<ThreadMessage | undefined> {
    const updated = await this.options.store.updateApproval(userId, agentId, messageId, 'expired');
    if (updated) this.settleConnectorApproval(userId, updated);
    else {
      this.endAsking(messageId);
      clearTimeout(this.connectorApprovalTimers.get(messageId));
      this.connectorApprovalTimers.delete(messageId);
    }
    return updated;
  }

  private settleConnectorApproval(userId: string, message: ThreadMessage): void {
    clearTimeout(this.connectorApprovalTimers.get(message.id));
    this.connectorApprovalTimers.delete(message.id);
    this.endAsking(message.id);
    this.upsert(userId, message);
    for (const wake of [...(this.connectorApprovalWaiters.get(message.id) ?? [])]) wake();
  }

  /** An agent writes down or updates a task on its work list (ADR-064). Makes no notification. */
  async saveTask(
    userId: string,
    agentId: string,
    input: {
      key: string;
      title?: string;
      state?: Task['state'];
      note?: string;
      source?: string;
      reopen?: boolean;
    },
  ): Promise<ConnectorTaskSaved> {
    const { source, ...task } = input;
    const known = source !== undefined && (await this.isTaskSource(userId, agentId, source));
    const saved = await this.options.store.upsertTask(userId, agentId, {
      ...task,
      ...(known && { source }),
    });
    switch (saved.kind) {
      case 'private':
        throw new ThreadServiceError('private_thread');
      case 'full':
        throw new ThreadServiceError('tasks_full');
      case 'not_found':
        throw new ThreadServiceError('task_not_found');
      case 'removed':
        return { key: input.key, state: saved.state, created: false, removed: true };
      case 'saved':
        // The agent was deleted, and its chat with it, just before this wrote the chat again.
        if (!(await this.options.agents.get(userId, agentId))) {
          await this.deleteAgent(userId, agentId);
          throw new ThreadServiceError('agent_not_found');
        }
        if (saved.changed) {
          this.taskFrames.changed(userId, agentId);
          this.options.log?.info(
            {
              event: 'task_saved',
              agent_id: agentId,
              task_id: saved.id,
              state: saved.state,
              created: saved.created,
              title_length: input.title?.length ?? 0,
              note_length: input.note?.length ?? 0,
            },
            'task_saved',
          );
        }
        return { key: input.key, state: saved.state, created: saved.created };
    }
  }

  /** Whether `source` is this person's call or typed message with this agent. */
  private async isTaskSource(userId: string, agentId: string, source: string): Promise<boolean> {
    return (
      this.options.callAgent?.(userId, source) === agentId ||
      (await this.options.store.hasTaskSource(userId, agentId, source))
    );
  }

  /** The open tasks, for the agent. */
  async openTasks(userId: string, agentId: string): Promise<ConnectorTaskList> {
    if (await this.options.store.isPrivate(userId, agentId))
      throw new ThreadServiceError('private_thread');
    return { tasks: await this.options.store.openTasks(userId, agentId) };
  }

  /** Calls that ended after `since` and left jobs the agent was not asked about (ADR-084). */
  callsLeftOpen(
    since: Date,
  ): { userId: string; agentId: string; callId: string; endedAt: string }[] {
    return this.options.store.callsLeftOpen(since);
  }

  /** How many jobs of these calls the agent still has in hand and was not asked about (ADR-084). */
  openAfterCall(userId: string, agentId: string, callIds: readonly string[]): number | 'private' {
    const open = this.options.store.openAfterCall(userId, agentId, callIds);
    return open.private ? 'private' : open.titles.length;
  }

  /**
   * Gives the agent the jobs these calls left open, as one message from Twring in the chat (ADR-084).
   * It then runs as a typed turn. `wanted` is asked last: false when something newer took over.
   * Everything from there to the stored message happens at once, so no call, deletion or second
   * request can come in between.
   */
  async sendAfterCall(
    userId: string,
    agentId: string,
    callIds: readonly string[],
    wanted: () => boolean,
  ): Promise<AfterCallSent> {
    return this.inSendOrder(userId, agentId, async () => {
      const { store } = this.options;
      const record = await this.options.agents.get(userId, agentId);
      if (!record || record.protocol === 'mcp-app') return { kind: 'none' };
      const canStart = await this.canStart(userId, agentId, record);
      if (!wanted()) return { kind: 'moved_on' };
      if (this.options.hasLiveCallToAgent(userId, agentId)) return { kind: 'on_call' };
      if (this.options.agentStatus(userId, record) !== 'online') return { kind: 'offline' };
      const open = store.openAfterCall(userId, agentId, callIds);
      if (open.private) return { kind: 'private' };
      const count = open.titles.length;
      if (count === 0) return { kind: 'none' };
      const ready = canStart && !this.running.has(keyOf(userId, agentId));
      const message = store.appendAfterCall(userId, agentId, {
        clientId: afterCallClientId(open.callIds),
        text: afterCallText(open.titles),
        status: ready ? 'sent' : 'queued',
        callIds: open.callIds,
      });
      if (!message) return { kind: 'none' };
      this.upsert(userId, message);
      if (ready) this.launch(userId, agentId, record, message);
      return { kind: 'sent', count };
    });
  }

  /** The jobs of a call are done: the owner hears of it as of work finished after a call. */
  private async announceAfterCall(
    userId: string,
    record: AgentRecord,
    message: ThreadMessage,
  ): Promise<void> {
    if (message.kind !== 'agent_text') return;
    try {
      const endpoint = parseConnectorEndpoint(record.endpoint_url);
      await this.announceResult(userId, record.id, {
        messageId: message.id,
        text: message.text,
        ring: message.text.trim() !== '',
        target: { agentName: record.name, ...endpoint },
      });
    } catch {
      /* The answer is in the chat. */
    }
  }

  /** The jobs of a call failed: a quiet message, never a ring. */
  private async noteAfterCallFailed(
    userId: string,
    record: AgentRecord,
    messageId: string,
  ): Promise<void> {
    try {
      await this.deliverResult(userId, record.id, {
        text: AFTER_CALL_FAILED_TEXT,
        origin: 'agent',
        urgency: 'normal',
        idempotencyKey: `after-call-failed:${messageId}`,
        target: { agentName: record.name },
      });
    } catch {
      /* The message itself shows that it failed. */
    }
  }

  /** The owner takes a task off the list. The agent is not told, and its work goes on. */
  async removeTask(userId: string, agentId: string, taskId: string): Promise<boolean> {
    if (!(await this.options.store.removeTask(userId, agentId, taskId))) return false;
    this.taskFrames.changed(userId, agentId);
    this.options.log?.info(
      { event: 'task_removed', agent_id: agentId, task_id: taskId },
      'task_removed',
    );
    return true;
  }

  /** The card settled or is gone: no ring from now on, and its full text is dropped. */
  private endAsking(messageId: string): void {
    this.approvalDetails.forget(messageId);
    void this.approvalRings.end(messageId);
  }

  /** The same for every card of this person's, or only those in one chat. */
  private async endAllAsking(userId: string, agentId?: string): Promise<void> {
    this.approvalDetails.forgetAll(userId, agentId);
    await this.approvalRings.endAll(userId, agentId);
    await this.choices.endRings(userId, agentId);
    await this.endMessageRings(userId, agentId);
  }

  /** A new approval card, from a typed turn or a computer: a notification now, a ring later. */
  private announceApproval(
    userId: string,
    agentId: string,
    agentName: string,
    message: ThreadMessage,
  ): void {
    if (message.kind !== 'approval') return;
    void this.notifyCard(userId, agentId, agentName, message.id, approvalLine(message.title));
    this.approvalRings.start(userId, agentId, agentName, message);
  }

  private async expireApproval(run: Running, agentId: string): Promise<void> {
    const pending = run.approval;
    if (!pending) return;
    if (pending.deciding) {
      await pending.deciding.catch(() => undefined);
      if (run.approval === pending) {
        pending.deciding = undefined;
        await this.expireApproval(run, agentId);
      }
      return;
    }
    run.approval = undefined;
    clearTimeout(pending.timer);
    this.endAsking(pending.messageId);
    try {
      await boundedAdapterCall(
        run.adapter?.decideApproval?.(run.turnId, pending.approvalId, 'deny'),
      );
    } catch {
      /* The stored expiry is authoritative. */
    }
    const updated = await this.options.store.updateApproval(
      run.userId,
      agentId,
      pending.messageId,
      'expired',
    );
    if (updated) this.upsert(run.userId, updated);
  }

  /**
   * The computer settled its own request (its time ran out, the action was cancelled, or the owner
   * answered there): the card shows that and the next request gets its own card. Nothing is sent
   * back. A request this turn does not hold is ignored, so a card already denied or expired stays.
   */
  private async resolveApproval(
    run: Running,
    agentId: string,
    event: Extract<AgentEvent, { type: 'approval.resolved' }>,
  ): Promise<void> {
    const pending = run.approval;
    if (pending?.approvalId === event.approval_id) {
      // The owner's tap is on its way: let it land first, then see whether the computer took it.
      await pending.deciding?.catch(() => undefined);
      if (run.approval === pending) {
        run.approval = undefined;
        clearTimeout(pending.timer);
        this.endAsking(pending.messageId);
        const settled = await this.options.store.updateApproval(
          run.userId,
          agentId,
          pending.messageId,
          event.by !== 'owner' ? 'expired' : event.decision === 'approve' ? 'allowed' : 'denied',
        );
        if (settled && !run.discarded) this.upsert(run.userId, settled);
        return;
      }
    }
    const allowedId = run.allowed.get(event.approval_id);
    if (allowedId === undefined) return;
    // The computer's first word on it is final.
    run.allowed.delete(event.approval_id);
    // Denied after all, whoever by: nothing ran.
    if (event.decision !== 'deny') return;
    const corrected = await this.options.store.expireAllowedApproval(
      run.userId,
      agentId,
      allowedId,
      event.approval_id,
    );
    if (corrected && !run.discarded) this.upsert(run.userId, corrected);
  }

  async send(
    userId: string,
    agentId: string,
    input: {
      clientId: string;
      text: string;
      voice?: { duration_s: number };
      attachmentIds?: string[];
      replyTo?: string;
      /** A consented voice note in a private chat (ADR-044). */
      serverReadable?: true;
    },
  ): Promise<{ message: ThreadMessage; created: boolean }> {
    // Written while this question waited, even if a tap ends it before the message is stored.
    const run = this.running.get(keyOf(userId, agentId));
    const question = this.choices.waiting(run);
    return this.inSendOrder(userId, agentId, () =>
      this.sendUnlocked(userId, agentId, input, run && question && { run, question }),
    );
  }

  /** One message of a chat at a time. */
  private async inSendOrder<T>(
    userId: string,
    agentId: string,
    send: () => Promise<T>,
  ): Promise<T> {
    const key = keyOf(userId, agentId);
    const prior = this.sendLocks.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sendLocks.set(key, current);
    await prior;
    try {
      return await send();
    } finally {
      if (this.sendLocks.get(key) === current) this.sendLocks.delete(key);
      release();
    }
  }

  private async sendUnlocked(
    userId: string,
    agentId: string,
    input: {
      clientId: string;
      text: string;
      voice?: { duration_s: number };
      attachmentIds?: string[];
      replyTo?: string;
      serverReadable?: true;
    },
    seen?: { run: Running; question: ChoiceCard },
  ): Promise<{ message: ThreadMessage; created: boolean }> {
    const record = await this.options.agents.get(userId, agentId);
    if (!record) throw new ThreadServiceError('agent_not_found');
    // Nothing goes into a private chat in plain text, so it never silently downgrades.
    if (input.serverReadable !== true && (await this.options.store.isPrivate(userId, agentId))) {
      const prior = await this.options.store.findUserMessageByClientId(
        userId,
        agentId,
        input.clientId,
      );
      if (prior) return { message: prior, created: false };
      throw new ThreadServiceError('private_thread');
    }
    if (input.attachmentIds) {
      if (!this.options.files) throw new ThreadServiceError('bad_attachment');
      const prior = await this.options.store.findUserMessageByClientId(
        userId,
        agentId,
        input.clientId,
      );
      for (const id of input.attachmentIds) {
        const file = this.options.store.findFile(userId, id);
        if (
          !file ||
          file.agentId !== agentId ||
          file.direction !== 'owner' ||
          (file.messageId !== null && file.messageId !== prior?.id)
        )
          throw new ThreadServiceError('bad_attachment');
      }
    }
    const mcpApp = record.protocol === 'mcp-app';
    const ready = !mcpApp && (await this.canStart(userId, agentId, record));
    // The turn the command is for: another may be running by the time it goes out.
    const joined = this.running.get(keyOf(userId, agentId));
    const control =
      !ready &&
      joined !== undefined &&
      input.voice === undefined &&
      input.serverReadable === undefined &&
      input.attachmentIds === undefined &&
      // The agent would read the quote, not a command.
      input.replyTo === undefined &&
      this.controlSlot(userId, agentId) &&
      this.takesCommand(joined, agentId, record, input.text);
    // What is written while a question waits is its answer when it can be one (ADR-074).
    const answerTo = (asked: ChoiceCard | undefined) =>
      asked !== undefined &&
      input.attachmentIds === undefined &&
      // A quoted message is about that message.
      input.replyTo === undefined &&
      commandOf(input.text) === undefined
        ? typedChoiceAnswer(asked, input.text)
        : undefined;
    const open = control ? undefined : this.choices.waiting(joined);
    // Words written during one question never go to a later one.
    const waiting = seen && open?.id !== seen.question.id ? undefined : open;
    const answerToSeen = control ? undefined : answerTo(seen?.question);
    const answer = answerToSeen ?? answerTo(waiting);
    const asked = answerToSeen ? seen : waiting && joined && { run: joined, question: waiting };
    let result: { message: ThreadMessage; created: boolean };
    try {
      result = await this.options.store.appendUserMessage(userId, agentId, {
        ...input,
        // An AI app reads its mailbox (check_replies) and never runs a turn here: the message is
        // delivered, shown as Sent, never as Working (finding 8).
        status: mcpApp ? 'answered' : ready || control || answer ? 'sent' : 'queued',
      });
    } catch (error) {
      if (error instanceof ThreadStoreError && error.code === 'queue_full')
        throw new ThreadServiceError('queue_full');
      if (error instanceof ThreadStoreError && error.code === 'reply_to_not_found')
        throw new ThreadServiceError('reply_to_not_found');
      if (error instanceof FileStoreError && error.code === 'bad_attachment')
        throw new ThreadServiceError('bad_attachment');
      throw error;
    }
    if (!result.created) return result;
    // The owner answered in the chat (ADR-073).
    void this.settleMessageRings(userId, agentId);
    if (asked) return this.sendDuringQuestion(asked.run, asked.question.id, answer, result);
    if (control) {
      // Nothing may run between this check and the launch: it is a control turn or a queued
      // message, never both.
      if (this.takesCommand(joined, agentId, record, input.text)) {
        this.upsert(userId, result.message);
        this.launchControl(joined, agentId, record, result.message);
        return result;
      }
      // The turn ended while the command was being stored: it is an ordinary message.
      const queued = await this.options.store.updateUserMessage(userId, result.message.id, {
        status: 'queued',
      });
      if (queued) result = { message: queued, created: true };
      this.upsert(userId, result.message);
      void this.sweep();
      return result;
    }
    if (ready && this.options.hasLiveCallToAgent(userId, agentId)) {
      // A call went live while the message was being stored: it waits like any other queued message.
      const queued = await this.options.store.updateUserMessage(userId, result.message.id, {
        status: 'queued',
      });
      if (queued) result = { message: queued, created: true };
      this.upsert(userId, result.message);
      return result;
    }
    this.upsert(userId, result.message);
    if (ready) this.launch(userId, agentId, record, result.message);
    return result;
  }

  /**
   * A message written while a question waited. An answer goes to that question; anything else means
   * the owner moved on, so the agent stops waiting and the message follows as usual.
   */
  private async sendDuringQuestion(
    joined: Running,
    questionId: string,
    answer: ChoiceAnswer | undefined,
    result: { message: ThreadMessage; created: boolean },
  ): Promise<{ message: ThreadMessage; created: boolean }> {
    const { userId } = joined;
    const { id } = result.message;
    if (answer === undefined) {
      this.upsert(userId, result.message);
      await this.choices.withdraw(joined, questionId).catch(() => undefined);
      return result;
    }
    const { reached, card } = await this.choices
      .answer(joined, questionId, answer)
      .catch(() => ({ reached: false, card: undefined }));
    // Another answer was first: a number or a label meant only that question, so it goes nowhere else.
    // Other words, or a question that ended without an answer: an ordinary message after all.
    const done = reached || (card?.status === 'answered' && answer.option_ids.length > 0);
    const message =
      (await this.options.store.updateUserMessage(userId, id, {
        status: done ? 'answered' : 'queued',
        from: ['sent'],
      })) ?? result.message;
    if (done) joined.commanded = true;
    this.upsert(userId, message);
    if (done) this.resendProgress(joined);
    else void this.sweep();
    return { message, created: true };
  }

  /**
   * Makes the chat private (ADR-044): only for this person's own computer agent, when private
   * chats are on for them, the computer is connected and supports them, and so does the app.
   */
  async setPrivate(userId: string, agentId: string, appSupports: boolean): Promise<void> {
    const privateChats = this.options.privateChats;
    if (!privateChats?.allowed(userId)) throw new ThreadServiceError('private_chats_off');
    const record = await this.options.agents.get(userId, agentId);
    if (!record) throw new ThreadServiceError('agent_not_found');
    if (
      !appSupports ||
      record.user_id !== userId ||
      record.protocol !== 'cord-connector' ||
      parseConnectorEndpoint(record.endpoint_url) === undefined ||
      !privateChats.computerSupports(record)
    )
      throw new ThreadServiceError('private_unsupported');
    if (await this.options.store.isPrivate(userId, agentId)) return;
    const { tasksGone } = await this.options.store.setPrivate(userId, agentId);
    if (tasksGone) this.taskFrames.changed(userId, agentId);
    this.options.log?.info(
      { event: 'thread_made_private', agent_id: agentId },
      'thread_made_private',
    );
  }

  /** A sealed message from the phone into a private chat. Deduped by client id. */
  async sendSealed(
    userId: string,
    agentId: string,
    input: {
      clientId: string;
      sealed: SealedEnvelopeV1;
      replyTo?: string;
      attachmentIds?: string[];
    },
  ): Promise<{ message: ThreadMessage; created: boolean }> {
    const key = keyOf(userId, agentId);
    const prior = this.sendLocks.get(key);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.sendLocks.set(key, current);
    await prior;
    try {
      const record = await this.options.agents.get(userId, agentId);
      if (!record) throw new ThreadServiceError('agent_not_found');
      if (!(await this.options.store.isPrivate(userId, agentId)))
        throw new ThreadServiceError('not_private');
      // In order: a message goes straight out only when nothing of this chat is still waiting.
      const waiting = (await this.options.store.queuedSealed()).some(
        (entry) => entry.userId === userId && entry.agentId === agentId,
      );
      const online = !waiting && this.options.privateChats?.computerSupports(record) === true;
      // Files go only to a computer that can open them: otherwise the message fails, never
      // delivered with its files dropped (ADR-045). Offline, it waits and is checked on return.
      const files = input.attachmentIds !== undefined && input.attachmentIds.length > 0;
      const cannotOpen =
        online &&
        files &&
        this.options.privateChats?.computerHas?.(record, SEALED_FILES_FEATURE) !== true;
      const ready = online && !cannotOpen;
      let result: { message: ThreadMessage; created: boolean };
      try {
        result = await this.options.store.appendSealedMessage(userId, agentId, {
          author: 'user',
          sealed: input.sealed,
          clientId: input.clientId,
          status: cannotOpen ? 'failed' : ready ? 'sent' : 'queued',
          ...(cannotOpen && { errorCode: 'computer_update' }),
          ...(input.attachmentIds !== undefined && { attachmentIds: input.attachmentIds }),
          ...(input.replyTo !== undefined && { replyTo: input.replyTo }),
        });
      } catch (error) {
        if (error instanceof FileStoreError && error.code === 'bad_attachment')
          throw new ThreadServiceError('bad_attachment');
        if (error instanceof ThreadStoreError && error.code === 'queue_full')
          throw new ThreadServiceError('queue_full');
        if (error instanceof ThreadStoreError && error.code === 'reply_to_not_found')
          throw new ThreadServiceError('reply_to_not_found');
        throw error;
      }
      if (!result.created) return result;
      void this.settleMessageRings(userId, agentId);
      if (ready && !this.options.privateChats?.deliver(record, result.message.id, input.sealed)) {
        // The computer went away between the check and the send: it waits for the next sweep.
        const queued = await this.options.store.updateUserMessage(userId, result.message.id, {
          status: 'queued',
        });
        if (queued) result = { message: queued, created: true };
      }
      if (result.message.kind === 'sealed' && result.message.status === 'sent')
        this.watchTurn(record, result.message.id);
      this.upsert(userId, result.message);
      this.options.log?.info(
        {
          event: 'thread_sealed_received',
          agent_id: agentId,
          message_id: result.message.id,
          keys: input.sealed.keys.length,
          length: input.sealed.body.length,
          files: input.attachmentIds?.length ?? 0,
          status: result.message.kind === 'sealed' ? result.message.status : undefined,
        },
        'thread_sealed_received',
      );
      return result;
    } finally {
      if (this.sendLocks.get(key) === current) this.sendLocks.delete(key);
      release();
    }
  }

  /** A sealed frame from a computer (ADR-044): a reply chunk or an approval request. */
  async receiveSealed(
    from: { connectorId: string; userId: string },
    frame:
      | {
          type: 'sealed.reply';
          agent: string;
          turn_id: string;
          sealed: SealedEnvelopeV1;
          final: boolean;
          file_ids?: string[];
        }
      | {
          type: 'sealed.approval';
          agent: string;
          turn_id: string;
          sealed: SealedEnvelopeV1;
          expires_at: string;
        }
      | { type: 'sealed.working'; agent: string; turn_id: string },
  ): Promise<void> {
    switch (frame.type) {
      case 'sealed.reply':
        return this.receiveSealedReply(from, frame);
      case 'sealed.working':
        return this.receiveSealedWorking(from, frame);
      case 'sealed.approval':
        return this.receiveSealedApproval(from, frame);
      default: {
        const never: never = frame;
        return never;
      }
    }
  }

  /**
   * The private turn `turn_id` of the sending computer's account, in a private chat with an agent
   * on that same computer; undefined (and rejected) otherwise.
   */
  private async sealedTurn(
    from: { connectorId: string; userId: string },
    frame: { agent: string; turn_id: string },
    reject: (reason: string) => void,
  ): Promise<
    | { agentId: string; record: AgentRecord; message: Extract<ThreadMessage, { kind: 'sealed' }> }
    | undefined
  > {
    const found = await this.options.store.findMessageForUser(from.userId, frame.turn_id);
    if (found?.message.kind !== 'sealed' || found.message.author !== 'user') {
      reject('unknown_turn');
      return undefined;
    }
    const { agentId } = found;
    const record = await this.options.agents.get(from.userId, agentId);
    const endpoint =
      record?.protocol === 'cord-connector'
        ? parseConnectorEndpoint(record.endpoint_url)
        : undefined;
    if (
      !record ||
      record.user_id !== from.userId ||
      endpoint?.connectorId !== from.connectorId ||
      endpoint.localAgent !== frame.agent
    ) {
      reject('wrong_computer');
      return undefined;
    }
    if (!(await this.options.store.isPrivate(from.userId, agentId))) {
      reject('not_private');
      return undefined;
    }
    return { agentId, record, message: found.message };
  }

  /**
   * A computer's content-free "still working" frame (ADR-045). Checked like a reply; it refreshes
   * the turn's silence clock and revives an interrupted turn to working. Nothing else is written.
   */
  private async receiveSealedWorking(
    from: { connectorId: string; userId: string },
    frame: { agent: string; turn_id: string },
  ): Promise<void> {
    const reject = (reason: string) => {
      this.sealedRepliesRejected++;
      this.options.log?.warn(
        { event: 'e2e_working_rejected', connector_id: from.connectorId, reason },
        'e2e_working_rejected',
      );
    };
    const turn = await this.sealedTurn(from, frame, reject);
    if (turn === undefined) return;
    let status = turn.message.status;
    if (status === 'interrupted') {
      const revived = await this.options.store.updateUserMessage(from.userId, frame.turn_id, {
        status: 'working',
        from: ['interrupted'],
      });
      if (revived) {
        this.upsert(from.userId, revived);
        status = 'working';
      }
    }
    if (status === 'sent' || status === 'working')
      this.idle.touch(frame.turn_id, from.userId, turn.agentId);
  }

  /**
   * A computer's sealed approval request (C3 #11). Stored as an opaque sealed message the phone
   * opens into an approval card; the server keeps only that it is pending and when it expires, and
   * pushes the fixed private text, never the title.
   */
  async receiveSealedApproval(
    from: { connectorId: string; userId: string },
    frame: { agent: string; turn_id: string; sealed: SealedEnvelopeV1; expires_at: string },
  ): Promise<void> {
    const reject = (reason: string) => {
      this.sealedRepliesRejected++;
      this.options.log?.warn(
        { event: 'e2e_approval_rejected', connector_id: from.connectorId, reason },
        'e2e_approval_rejected',
      );
    };
    // Never held longer than a plain approval card (a minute of clock skew allowed).
    if (!(Date.parse(frame.expires_at) <= Date.now() + APPROVAL_HOLD_MS + 60_000))
      return reject('bad_expiry');
    const turn = await this.sealedTurn(from, frame, reject);
    if (turn === undefined) return;
    const saved = await this.options.store.appendSealedMessage(from.userId, turn.agentId, {
      author: 'agent',
      sealed: frame.sealed,
      approvalExpiresAt: frame.expires_at,
    });
    this.upsert(from.userId, saved.message);
    this.options.log?.info(
      {
        event: 'thread_sealed_approval',
        agent_id: turn.agentId,
        message_id: saved.message.id,
        turn_id: frame.turn_id,
      },
      'thread_sealed_approval',
    );
    void this.notifySealedReply(from.userId, turn.agentId, turn.record.name, saved.message);
  }

  /**
   * The phone's sealed answer to a sealed approval (C3 #11), relayed unchanged to the computer,
   * which alone opens and checks it. The server marks the request answered, never how.
   */
  async decideSealedApproval(
    userId: string,
    agentId: string,
    messageId: string,
    sealed: SealedEnvelopeV1,
  ): Promise<ThreadMessage> {
    const record = await this.options.agents.get(userId, agentId);
    if (!record) throw new ThreadServiceError('approval_not_found');
    const found = await this.options.store.findMessageForUser(userId, messageId);
    const current = found?.agentId === agentId ? found.message : undefined;
    if (current?.kind !== 'sealed' || current.approval === undefined)
      throw new ThreadServiceError('approval_not_found');
    if (
      current.approval.state !== 'pending' ||
      Date.parse(current.approval.expires_at) <= Date.now()
    )
      throw new ThreadServiceError('approval_conflict', current);
    if (!this.options.privateChats?.deliverDecision(record, messageId, sealed))
      throw new ThreadServiceError('computer_offline');
    const updated = await this.options.store.answerSealedApproval(userId, agentId, messageId);
    if (updated === undefined) throw new ThreadServiceError('approval_not_found');
    if (updated === 'answered') throw new ThreadServiceError('approval_conflict', current);
    this.upsert(userId, updated);
    this.options.log?.info(
      { event: 'thread_sealed_decision', agent_id: agentId, message_id: messageId },
      'thread_sealed_decision',
    );
    return updated;
  }

  /**
   * A computer's sealed reply (ADR-044). Kept only when `turn_id` names a sealed message of the
   * computer's own account, in a private chat with an agent on that same computer; anything else
   * is dropped and counted. The user message moves sent, working, answered as for text.
   */
  async receiveSealedReply(
    from: { connectorId: string; userId: string },
    frame: {
      agent: string;
      turn_id: string;
      sealed: SealedEnvelopeV1;
      final: boolean;
      file_ids?: string[];
    },
  ): Promise<void> {
    const reject = (reason: string) => {
      this.sealedRepliesRejected++;
      this.options.log?.warn(
        { event: 'e2e_reply_rejected', connector_id: from.connectorId, reason },
        'e2e_reply_rejected',
      );
    };
    if (!/^msg_[a-z2-7]{20}$/.test(frame.turn_id)) return reject('bad_turn');
    if (frame.sealed.chunk !== undefined && frame.sealed.chunk.final !== frame.final)
      return reject('bad_chunk');
    const turn = await this.sealedTurn(from, frame, reject);
    if (turn === undefined) return;
    const { agentId, record } = turn;
    const found = { message: turn.message };
    let saved;
    try {
      saved = await this.options.store.upsertSealedReply(from.userId, agentId, {
        turnId: frame.turn_id,
        sealed: frame.sealed,
        final: frame.final,
        ...(frame.file_ids !== undefined && { fileIds: frame.file_ids }),
      });
    } catch (error) {
      // A file that is not this computer's sealed upload: the whole reply is dropped.
      if (error instanceof FileStoreError && error.code === 'bad_attachment')
        return reject('bad_attachment');
      throw error;
    }
    // A chunk resent after a reconnect is already stored: nothing changed, nothing to count.
    if (saved === 'duplicate') return;
    if (saved === 'after_final' || saved === 'too_large') return reject(saved);
    // Only a complete reply ends the silence clock: a final chunk that beat a missing one keeps it
    // running, so the turn is interrupted if that chunk never comes.
    if (saved.complete) this.idle.end(frame.turn_id);
    else if (
      this.idle.tracks(frame.turn_id) ||
      this.options.privateChats?.computerHas?.(record, SEALED_WORKING_FEATURE) === true
    )
      this.idle.touch(frame.turn_id, from.userId, agentId);
    this.upsert(from.userId, saved.message);
    const status = saved.complete ? 'answered' : 'working';
    const current = found.message.status;
    if (current !== status && current !== 'answered' && current !== 'stopped') {
      // Never over a Stop or an answer that landed since the turn was read.
      const changed = await this.options.store.updateUserMessage(from.userId, frame.turn_id, {
        status,
        from: ['queued', 'sent', 'working', 'interrupted', 'expired', 'failed'],
      });
      if (changed) this.upsert(from.userId, changed);
    }
    this.options.log?.info(
      {
        event: 'thread_sealed_reply',
        agent_id: agentId,
        message_id: saved.message.id,
        final: frame.final,
        chunk: frame.sealed.chunk?.index ?? 0,
        length: frame.sealed.body.length,
      },
      'thread_sealed_reply',
    );
    if (saved.complete)
      void this.notifySealedReply(from.userId, agentId, record.name, saved.message);
  }

  /** Sends sealed messages that waited for their computer, oldest first, in order per chat. */
  private async deliverQueuedSealed(): Promise<void> {
    const privateChats = this.options.privateChats;
    if (!privateChats) return;
    const blocked = new Set<string>();
    for (const { userId, agentId, message } of await this.options.store.queuedSealed()) {
      const key = keyOf(userId, agentId);
      if (blocked.has(key) || message.kind !== 'sealed') continue;
      const record = await this.options.agents.get(userId, agentId);
      if (!record || !privateChats.computerSupports(record) || !message.sealed[0]) {
        blocked.add(key);
        continue;
      }
      if (
        privateChats.computerHas?.(record, SEALED_FILES_FEATURE) !== true &&
        this.options.store.hasSealedFiles(userId, message.id)
      ) {
        // The computer came back without the word: its files can't be opened, so the message
        // fails here and is never delivered with them dropped (ADR-045).
        const failed = await this.options.store.updateUserMessage(userId, message.id, {
          status: 'failed',
          errorCode: 'computer_update',
          from: ['queued'],
        });
        if (failed) this.upsert(userId, failed);
        continue;
      }
      // Marked sent before it goes out, and only while still queued: a Stop (or expiry) that
      // landed since the queue was read wins, and the message is never delivered.
      const sent = await this.options.store.updateUserMessage(userId, message.id, {
        status: 'sent',
        from: ['queued'],
      });
      if (!sent) continue;
      if (!privateChats.deliver(record, message.id, message.sealed[0])) {
        const back = await this.options.store.updateUserMessage(userId, message.id, {
          status: 'queued',
          from: ['sent'],
        });
        if (back) this.upsert(userId, back);
        blocked.add(key);
        continue;
      }
      this.watchTurn(record, message.id);
      this.upsert(userId, sent);
    }
  }

  /** Starts the silence clock for a delivered private turn, only for a computer that says it works (ADR-045). */
  private watchTurn(record: AgentRecord, turnId: string): void {
    if (this.options.privateChats?.computerHas?.(record, SEALED_WORKING_FEATURE) === true)
      this.idle.touch(turnId, record.user_id, record.id);
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.sweepOnce();
    } catch (error) {
      // Called from timers and finally hooks: it must never reject.
      this.options.log?.warn(
        { event: 'thread_sweep_failed', error: error instanceof Error ? error.name : 'unknown' },
        'thread_sweep_failed',
      );
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOnce(): Promise<void> {
    {
      const queued = await this.options.store.queuedAgents();
      const owners = new Map<string, string>();
      for (const { userId, agentId } of queued)
        for (const message of await this.options.store.queuedMessages(userId, agentId))
          owners.set(message.id, userId);
      for (const { userId, message } of await this.options.store.queuedSealed())
        owners.set(message.id, userId);
      for (const message of await this.options.store.expireQueued()) {
        const owner = owners.get(message.id);
        if (owner) this.upsert(owner, message);
      }
      for (const { userId, agentId } of await this.options.store.queuedAgents()) {
        try {
          const record = await this.options.agents.get(userId, agentId);
          if (
            !record ||
            record.protocol === 'mcp-app' ||
            !(await this.canStart(userId, agentId, record, true))
          )
            continue;
          const [oldest] = await this.options.store.queuedMessages(userId, agentId);
          if (oldest) this.launch(userId, agentId, record, oldest);
        } catch {
          // One agent's failure must not starve the others; it is retried on the next sweep.
        }
      }
      await this.deliverQueuedSealed();
      for (const { userId, turnId } of this.idle.stale()) {
        // Only a live turn: an answer or a Stop that landed since keeps its status.
        const changed = await this.options.store.updateUserMessage(userId, turnId, {
          status: 'interrupted',
          from: ['sent', 'working'],
        });
        if (!changed) continue;
        this.upsert(userId, changed);
        this.options.log?.info(
          { event: 'private_turn_idle', message_id: turnId },
          'private_turn_idle',
        );
      }
      await this.interruptStale();
      const now = this.options.now?.() ?? Date.now();
      if (now - this.taskSweepAt < TASK_SWEEP_MS) return;
      this.taskSweepAt = now;
      for (const { userId, agentId, count } of await this.options.store.sweepTasks()) {
        this.taskFrames.changed(userId, agentId);
        this.options.log?.info(
          { event: 'tasks_expired', agent_id: agentId, count },
          'tasks_expired',
        );
      }
    }
  }

  /**
   * An AI app never runs a turn here, so an owner message an older gateway stored as `sent` was
   * delivered to its mailbox: it becomes answered (Sent) before a restart interrupts in-flight turns.
   */
  private async settleAppMessages(): Promise<void> {
    const all = new Date(Date.now() + 60_000).toISOString();
    for (const { userId, agentId, message } of await this.options.store.staleInFlight(all)) {
      const protocol = await this.options.agents
        .get(userId, agentId)
        .then((record) => record?.protocol)
        .catch(() => undefined);
      if (protocol !== 'mcp-app') continue;
      const changed = await this.options.store.updateUserMessage(userId, message.id, {
        status: 'answered',
        from: ['sent', 'working'],
      });
      if (changed) this.upsert(userId, changed);
    }
  }

  /**
   * Lease expiry for plain turns: one still `sent` or `working` past the total turn cap plus a
   * margin, with no live run here, lost its run (a crash, a failed write). It becomes interrupted.
   */
  private async interruptStale(): Promise<void> {
    const now = Date.now();
    const cutoff = new Date(now - this.timeouts.totalMs - STALE_TURN_MARGIN_MS).toISOString();
    const live = new Set([...this.running.values(), ...this.controls].map((run) => run.messageId));
    for (const { userId, agentId, message } of await this.options.store.staleInFlight(cutoff)) {
      if (live.has(message.id)) continue;
      const protocol = await this.options.agents
        .get(userId, agentId)
        .then((record) => record?.protocol)
        .catch(() => undefined);
      // An AI app never runs a turn here: an old row stored as sent was delivered to its mailbox,
      // so it shows Sent (answered), not Interrupted. An answer or a Stop that landed since keeps
      // its status.
      const changed = await this.options.store.updateUserMessage(userId, message.id, {
        status: protocol === 'mcp-app' ? 'answered' : 'interrupted',
        from: ['sent', 'working'],
      });
      if (!changed) continue;
      this.upsert(userId, changed);
      this.options.log?.info(
        {
          event: 'thread_turn_stale',
          message_id: message.id,
          agent_id: agentId,
          protocol: protocol ?? 'unknown',
          age_ms: now - Date.parse(message.updated_at),
        },
        'thread_turn_stale',
      );
    }
  }

  async deleteAgent(userId: string, agentId: string): Promise<number> {
    this.options.chatGone?.(userId, agentId);
    // Before the chat goes: a stopped ring leaves a card in it.
    await this.endAllAsking(userId, agentId);
    this.discard(userId, agentId);
    this.heldTranscripts.deleteFor(userId, agentId);
    this.taskFrames.clear(userId, agentId);
    const result = await this.options.store.deleteThread(userId, agentId);
    await this.options.files?.deleteBlobs(result.fileIds);
    return result.messages;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    this.options.chatGone?.(userId);
    // Before the chat goes: a stopped ring leaves a card in it.
    await this.endAllAsking(userId);
    this.heldTranscripts.deleteFor(userId);
    this.taskFrames.clear(userId);
    for (const run of [...this.running.values(), ...this.controls])
      if (run.userId === userId) this.discardRun(run);
    const result = await this.options.store.deleteAllForUser(userId);
    await this.options.files?.deleteBlobs(result.fileIds);
    return result.messages;
  }

  /**
   * Deletes one message from Twring only; the agent is never told and may still remember it.
   * Idempotent: a message that is already gone (or never was in this thread) is a success.
   */
  async deleteMessage(userId: string, agentId: string, messageId: string): Promise<void> {
    // A question the owner removes while it waits gets no answer: the agent is told.
    await this.choices.withdraw(this.running.get(keyOf(userId, agentId)), messageId);
    const deleted = await this.options.store.deleteMessage(userId, agentId, messageId);
    if (deleted.result === 'in_progress') throw new ThreadServiceError('message_in_progress');
    if (deleted.result === 'missing') return;
    this.endAsking(messageId);
    void this.settleMessageRings(userId, agentId);
    await this.options.files?.deleteBlobs(deleted.fileIds);
    this.options.notify(userId, {
      type: 'message.deleted',
      agent_id: agentId,
      message_id: messageId,
    });
    this.options.log?.info(
      {
        event: 'thread_message_deleted',
        agent_id: agentId,
        message_id: messageId,
        files: deleted.fileIds.length,
      },
      'thread_message_deleted',
    );
  }

  /**
   * Stars a message, or takes the star off (ADR-076). The person's other phones hear of it on the
   * socket and nowhere else: no push, no ring, nothing unread. A repeat changes and sends nothing.
   */
  star(userId: string, agentId: string, messageId: string, on: boolean): ThreadMessage {
    const saved = this.options.store.setStar(userId, agentId, messageId, on);
    if (!('message' in saved))
      throw new ThreadServiceError(
        saved.result === 'missing' ? 'message_not_found' : 'not_starrable',
      );
    if (saved.result === 'changed')
      this.options.notify(
        userId,
        { type: 'message.upserted', message: saved.message },
        STARS_FEATURE,
      );
    return saved.message;
  }

  async clear(userId: string, agentId: string): Promise<number> {
    this.options.chatGone?.(userId, agentId);
    // Before the chat goes: a stopped ring leaves a card in it.
    await this.endAllAsking(userId, agentId);
    this.discard(userId, agentId);
    const result = await this.options.store.clearThread(userId, agentId);
    await this.options.files?.deleteBlobs(result.fileIds);
    this.options.notify(userId, { type: 'thread.cleared', agent_id: agentId });
    if (result.tasksGone) this.taskFrames.changed(userId, agentId);
    return result.messages;
  }

  private discard(userId: string, agentId: string): void {
    const key = keyOf(userId, agentId);
    for (const run of [...this.running.values(), ...this.controls])
      if (run.key === key) this.discardRun(run);
  }

  private discardRun(run: Running): void {
    run.discarded = true;
    this.cancel(run, 'superseded');
  }

  private async canStart(
    userId: string,
    agentId: string,
    record: AgentRecord,
    ignoreQueued = false,
  ): Promise<boolean> {
    return (
      !this.running.has(keyOf(userId, agentId)) &&
      !this.options.hasLiveCallToAgent(userId, agentId) &&
      this.options.agentStatus(userId, record) === 'online' &&
      (ignoreQueued || (await this.options.store.queuedMessages(userId, agentId)).length === 0)
    );
  }

  /**
   * Whether `text` is a command this chat's agent takes now, beside the turn `joined` (ADR-065).
   * That turn must still be the one running, or `/stop` could stop the next message's work, and the
   * agent must already have it, or `/stop` could arrive before the work it stops.
   */
  private takesCommand(
    joined: Running,
    agentId: string,
    record: AgentRecord,
    text: string,
  ): boolean {
    if (this.running.get(joined.key) !== joined) return false;
    if (!joined.open || joined.controller.signal.aborted) return false;
    const { userId } = joined;
    const name = commandOf(text);
    return (
      name !== undefined &&
      this.options.controlCommands?.(record).has(name) === true &&
      !this.options.hasLiveCallToAgent(userId, agentId) &&
      this.options.agentStatus(userId, record) === 'online'
    );
  }

  private controlSlot(userId: string, agentId: string): boolean {
    const key = keyOf(userId, agentId);
    return [...this.controls].filter((run) => run.key === key).length < MAX_CONTROL_TURNS;
  }

  private newRun(key: string, userId: string, messageId: string, control: boolean): Running {
    return {
      key,
      control,
      open: false,
      commanded: false,
      messageId,
      userId,
      turnId: `turn_${randomUUID()}`,
      controller: new AbortController(),
      stopped: false,
      discarded: false,
      allowed: new Map(),
      timedOut: false,
      requeued: false,
      longApprovals: false,
      choices: false,
    };
  }

  /** The running turn's progress, or undefined when none runs or it is being ended. */
  private progressOf(key: string): ThreadSocketFrame | undefined {
    const run = this.running.get(key);
    return run && !run.stopped && !run.discarded ? run.progress?.() : undefined;
  }

  private resendProgress(run: Running): void {
    const frame = this.progressOf(run.key);
    if (frame) this.options.notify(run.userId, frame);
  }

  /**
   * What a phone that just opened the chat needs to show the running turn (ADR-065): its newest own
   * message may be a command, so without this it would lose Working, or its Stop would name the
   * command, until the turn's next progress. Undefined when no command came after the turn.
   */
  focusProgress(userId: string, agentId: string): ThreadSocketFrame | undefined {
    const key = keyOf(userId, agentId);
    return this.running.get(key)?.commanded === true ? this.progressOf(key) : undefined;
  }

  private launchControl(
    joined: Running,
    agentId: string,
    record: AgentRecord,
    message: ThreadMessage,
  ): void {
    if (message.kind !== 'user_text') return;
    const { key, userId } = joined;
    const run = this.newRun(key, userId, message.id, true);
    run.joined = joined;
    joined.commanded = true;
    this.controls.add(run);
    // The newest message is now the command: Stop must still name the running turn.
    this.resendProgress(joined);
    void this.run(userId, agentId, record, message, run)
      .catch(() => undefined)
      .finally(() => {
        this.controls.delete(run);
        // It never reached the agent and waits as an ordinary message; the turn may be over by now.
        if (run.requeued) void this.sweep();
      });
  }

  private launch(
    userId: string,
    agentId: string,
    record: AgentRecord,
    message: ThreadMessage,
  ): void {
    if (message.kind !== 'user_text') return;
    const key = keyOf(userId, agentId);
    if (this.running.has(key)) return;
    const run = this.newRun(key, userId, message.id, false);
    this.running.set(key, run);
    void this.run(userId, agentId, record, message, run)
      .catch(() => undefined)
      .finally(() => {
        this.running.delete(key);
        if (!run.requeued) void this.sweep();
      });
  }

  private cancel(run: Running, reason: 'superseded' | 'timeout'): void {
    try {
      if (run.adapter) void run.adapter.cancelTurn?.(run.turnId, reason).catch(() => undefined);
    } catch {
      // An adapter's cancellation is best effort; the abort below still stops Twring's turn.
    }
    run.controller.abort();
  }

  private async run(
    userId: string,
    agentId: string,
    record: AgentRecord,
    message: Extract<ThreadMessage, { kind: 'user_text' }>,
    run: Running,
  ): Promise<void> {
    const started = Date.now();
    let reply = '';
    const fileIds: string[] = [];
    const fileEvents = new Set<string>();
    // Fetches and accepted ids both count: an agent cannot make Twring fetch more than five urls.
    let fileAttempts = 0;
    let fileFailure: string | undefined;
    let fileRefusal: string | undefined;
    let cut = false;
    // The hang-up marker is for calls; a chat never shows it and it ends nothing here.
    let markerCarry = '';
    let markerFound = false;
    const addReply = (text: string) => {
      const combined = reply + text;
      if (combined.length > MAX_STORED_AGENT_MESSAGE_CHARS) {
        cut = true;
        const end = MAX_STORED_AGENT_MESSAGE_CHARS;
        const last = combined.charCodeAt(end - 1);
        reply = combined.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
      } else {
        reply = combined;
      }
    };
    let activity: string | undefined;
    let status: UserMessageStatus = 'failed';
    let errorCode: string | undefined;
    let sent = false;
    /** The line to the agent broke during the turn: it may well go on, and deliver its result later. */
    let lineLost = false;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let lastProgress = 0;
    let progressPending = false;
    const progressFrame = (): ThreadSocketFrame => ({
      type: 'turn.progress',
      agent_id: agentId,
      message_id: message.id,
      text: reply,
      ...(activity ? { activity } : {}),
    });
    const progress = () => {
      // The app has one progress line, and it belongs to the turn a command joined.
      if (run.discarded || run.stopped || run.control) return;
      const now = Date.now();
      if (now - lastProgress >= 250) {
        clearTimeout(progressTimer);
        progressTimer = undefined;
        progressPending = false;
        lastProgress = now;
        this.options.notify(userId, progressFrame());
      } else {
        progressPending = true;
        // A timer can fire a millisecond before the clock says so: it must then be set again.
        progressTimer ??= setTimeout(
          () => {
            progressTimer = undefined;
            progress();
          },
          250 - (now - lastProgress),
        );
      }
    };
    const timed = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          run.timedOut = true;
          this.cancel(run, 'timeout');
          reject(new Error('agent_timeout'));
        }, ms);
      });
      const aborted = new Promise<never>((_, reject) => {
        if (run.controller.signal.aborted) reject(new Error('aborted'));
        else
          run.controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
      });
      try {
        return await Promise.race([promise, timeout, aborted]);
      } finally {
        clearTimeout(timer);
      }
    };
    if (!run.control) run.progress = progressFrame;
    this.options.log?.info(
      {
        event: 'thread_turn_started',
        agent_id: agentId,
        message_id: message.id,
        ...(run.control && { control: true }),
      },
      'thread_turn_started',
    );
    try {
      const updated = await this.options.store.updateUserMessage(userId, message.id, {
        status: 'sent',
        turnId: run.turnId,
      });
      if (updated && !run.discarded) this.upsert(userId, updated);
      // Deleted before its turn began: nothing is left to send.
      if (!updated || run.discarded || run.stopped) return;
      // A computer from before Word and Excel files drops the whole turn without a word, so it is
      // never sent there. Offline, the message waits below and is checked when the computer is back.
      if (
        message.attachments?.some((file) => isOfficeMime(file.mime_type)) === true &&
        record.protocol === 'cord-connector' &&
        this.options.agentStatus(userId, record) === 'online' &&
        this.options.computerSupports?.(record, OFFICE_FILES_FEATURE) !== true
      ) {
        errorCode = 'computer_files_update';
        return;
      }
      const adapterPromise = this.options.agentFactory(userId, record, run.control)(message.id);
      void adapterPromise.then(
        (adapter) => {
          if (run.controller.signal.aborted) void adapter.close().catch(() => undefined);
        },
        () => undefined,
      );
      run.adapter = await timed(adapterPromise, this.timeouts.connectMs);
      await timed(
        run.adapter.connect({ callId: message.id, sessionId: agentId }, run.controller.signal),
        this.timeouts.connectMs,
      );
      if (run.stopped || run.discarded) return;
      if (run.joined && !this.takesCommand(run.joined, agentId, record, message.text)) {
        // The turn it was for ended before the command went out: it waits like any other message.
        status = 'queued';
        run.requeued = true;
        return;
      }
      const at = new Date().toISOString();
      const attached = message.kind === 'user_text' ? (message.attachments ?? []) : [];
      const links: TurnAttachment[] = this.options.files
        ? attached.map((file) => {
            const url = this.options.files!.signedLink(file.id, new Date(at));
            return {
              ...file,
              url,
              expires_at: new Date(
                Number(new URL(url).searchParams.get('exp')) * 1000,
              ).toISOString(),
            };
          })
        : [];
      const visibleText = [
        message.kind === 'user_text' ? message.text : '',
        ...attached.map(
          (file) =>
            `[Attached: ${file.name} (${fileLabels[file.mime_type]}, ${fileSize(file.size_bytes)})]`,
        ),
        message.auto === 'after_call' ? `\n${AFTER_CALL_NOTE}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const shown =
        run.control || (await this.options.store.isPrivate(userId, agentId))
          ? []
          : [APPROVAL_DETAIL_FEATURE, ...(this.options.choices === false ? [] : [CHOICES_FEATURE])];
      const appFeatures = shown.filter(
        (feature) =>
          this.options.computerSupports?.(record, feature) === true &&
          this.options.store.appHas(userId, feature),
      );
      run.longApprovals = appFeatures.includes(APPROVAL_DETAIL_FEATURE);
      run.choices = appFeatures.includes(CHOICES_FEATURE);
      if (run.stopped || run.discarded) return;
      // From this point the adapter may have handed the turn to the agent, even if it throws.
      sent = true;
      run.open = true;
      const stream = run.adapter.sendTurn(
        {
          callId: message.id,
          sessionId: agentId,
          turnId: run.turnId,
          role: 'user',
          text:
            message.kind === 'user_text' && message.voice
              ? `[Voice note, transcribed: some words may be wrong]\n${withQuote(message, visibleText)}`
              : withQuote(message, visibleText),
          ...(links.length && { attachments: links }),
          startedAt: at,
          committedAt: at,
          surface: 'text',
          ...(run.control && { delivery: 'control' as const }),
          ...(appFeatures.length && { appFeatures }),
        },
        run.controller.signal,
      );
      const events = stream[Symbol.asyncIterator]();
      const deadline = started + (run.control ? this.timeouts.controlMs : this.timeouts.totalMs);
      let first = true;
      let coming: Promise<IteratorResult<AgentEvent>> | undefined;
      while (true) {
        const question = this.choices.waiting(run);
        const over = this.choices.whenOver(run)?.then(() => undefined);
        coming ??= events.next();
        const next = await timed(
          over ? Promise.race([coming, over]) : coming,
          Math.min(
            first
              ? this.timeouts.firstEventMs
              : run.approval
                ? this.timeouts.totalMs
                : // While a question waits the agent says nothing; after it, the usual silence.
                  this.timeouts.idleMs +
                  (question ? Math.max(0, Date.parse(question.expires_at) - Date.now()) : 0),
            Math.max(0, deadline - Date.now()),
          ),
        );
        // The question is over: the same event is waited for, with the usual silence from now.
        if (next === undefined) continue;
        coming = undefined;
        if (next.done) break;
        first = false;
        const event = next.value;
        if (event.type === 'file') {
          if (fileEvents.has(event.event_id)) continue;
          fileEvents.add(event.event_id);
          if (fileAttempts >= 5) {
            this.options.log?.warn(
              { event: 'agent_file_rejected', code: 'limit' },
              'agent_file_rejected',
            );
            continue;
          }
          fileRefusal = undefined;
          try {
            if (!this.options.files) throw new FetchAgentFileError('blocked');
            if (event.file_id) {
              const file = this.options.store.findFile(userId, event.file_id);
              if (
                !file ||
                file.agentId !== agentId ||
                file.direction !== 'agent' ||
                file.messageId
              ) {
                this.options.log?.warn(
                  { event: 'agent_file_rejected', code: 'bad_attachment' },
                  'agent_file_rejected',
                );
                continue;
              }
              if (fileIds.includes(file.id)) continue;
              fileAttempts++;
              fileIds.push(file.id);
            } else if (event.url) {
              fileAttempts++;
              const fetched = await fetchAgentFile(event.url, run.controller.signal, {
                env: this.options.fileFetchEnv ?? 'production',
              });
              const { type, refusal } = this.options.files.check(
                fetched.bytes,
                fetched.contentType,
                event.name,
              );
              if (refusal !== undefined) {
                fileRefusal = refusal;
                throw new FetchAgentFileError('blocked');
              }
              const saved = await this.options.files.upload({
                userId,
                agentId,
                clientId: `${run.turnId}:${event.event_id}`,
                name: event.name,
                mimeType: type.mimeType,
                bytes: fetched.bytes,
                direction: 'agent',
                ...('width' in type && { width: type.width }),
                ...('height' in type && { height: type.height }),
              });
              if (saved.file.messageId || fileIds.includes(saved.file.id)) continue;
              fileIds.push(saved.file.id);
            }
          } catch (cause) {
            const code =
              cause instanceof FileStoreError
                ? cause.code
                : cause instanceof FetchAgentFileError
                  ? cause.code
                  : 'network';
            this.options.log?.warn({ event: 'agent_file_rejected', code }, 'agent_file_rejected');
            fileFailure ??=
              code === 'storage_full'
                ? "A file couldn't be saved: storage is full."
                : code === 'files_daily_limit'
                  ? "A file couldn't be saved: the daily file limit is reached."
                  : `A file couldn't be saved.${fileRefusal === undefined ? '' : ` ${fileRefusal}`}`;
          }
          continue;
        }
        if (event.type === 'run.started') {
          if (event.new_session === true && !run.control)
            await this.noteNewSession(userId, agentId);
          const working = await this.options.store.updateUserMessage(userId, message.id, {
            status: 'working',
          });
          if (working && !run.discarded) this.upsert(userId, working);
        } else if (event.type === 'text.delta') {
          const stripped = stripStreamedMarkers(markerCarry + event.delta, false);
          markerCarry = stripped.carry;
          markerFound ||= stripped.found;
          const shown = reply;
          addReply(stripped.text);
          // Nothing new to show (a marker, or a piece of one): no empty bubble on the phone.
          if (reply !== shown && reply.trim() !== '') progress();
        } else if (event.type === 'tool.start' || event.type === 'activity') {
          const safe = sanitizeRingText(
            event.type === 'activity' ? event.label : (event.display_label ?? ''),
          ).slice(0, MAX_ACTIVITY_LABEL_CHARS);
          activity = safe || undefined;
          progress();
        } else if (event.type === 'tool.end') {
          activity = undefined;
          progress();
        } else if (event.type === 'approval.required') {
          // A command never asks: its request belongs to the turn it joined, or is not allowed.
          // Nor may the owner be asked about a text their app was not said to show.
          const { detail } = event;
          if (run.approval || run.control || (detail !== undefined && !run.longApprovals)) {
            void run.adapter
              .decideApproval?.(run.turnId, event.approval_id, 'deny')
              .catch(() => undefined);
          } else {
            // Never longer than the computer itself waits: a later Allow would do nothing.
            const holdMs =
              event.expires_in_s === undefined
                ? APPROVAL_HOLD_MS
                : Math.min(event.expires_in_s * 1000, APPROVAL_HOLD_MS);
            const expiresAt = new Date(Date.now() + holdMs).toISOString();
            const approval = await this.options.store.appendMessage(userId, agentId, {
              kind: 'approval',
              approval_id: event.approval_id,
              title: event.title,
              description: event.description,
              status: 'pending',
              expires_at: expiresAt,
              ...(detail !== undefined && {
                detail: { chars: detail.length, digest: detailDigest(detail) },
              }),
            });
            if (run.discarded || run.stopped) {
              void run.adapter
                .decideApproval?.(run.turnId, event.approval_id, 'deny')
                .catch(() => undefined);
              // The card was stored while the turn was ending: never leave it pending.
              const expired = await this.options.store.updateApproval(
                userId,
                agentId,
                approval.id,
                'expired',
              );
              if (expired && !run.discarded) this.upsert(userId, expired);
            } else {
              if (detail !== undefined)
                this.approvalDetails.hold(userId, agentId, approval.id, detail);
              const timer = setTimeout(() => void this.expireApproval(run, agentId), holdMs);
              timer.unref();
              run.approval = { messageId: approval.id, approvalId: event.approval_id, timer };
              this.upsert(userId, approval);
              this.announceApproval(userId, agentId, record.name, approval);
            }
          }
        } else if (event.type === 'approval.resolved') {
          await this.resolveApproval(run, agentId, event);
        } else if (event.type === 'choice.required') {
          await this.choices.ask(run, agentId, record.name, event, run.choices, deadline);
        } else if (event.type === 'choice.resolved') {
          await this.choices.resolved(run, agentId, event);
        } else if (event.type === 'error') {
          errorCode = event.code;
        } else if (event.type === 'done') {
          status =
            event.status === 'completed' && !errorCode
              ? 'answered'
              : event.status === 'cancelled'
                ? 'stopped'
                : 'failed';
          break;
        }
      }
      if (status === 'failed' && !errorCode) errorCode = 'agent_failed';
    } catch (error) {
      if (run.timedOut) errorCode = 'agent_timeout';
      else if (
        !sent &&
        isAdapterError(error) &&
        (error.code === 'agent_offline' || error.code === 'agent_not_on_computer')
      ) {
        status = 'queued';
        run.requeued = true;
      } else {
        errorCode = isAdapterError(error) ? error.code : 'agent_failed';
        lineLost = sent && isAdapterError(error);
      }
    } finally {
      run.open = false;
      run.progress = undefined;
      await this.expireApproval(run, agentId);
      // A store that fails here leaves the card to the next start(), which expires it.
      await this.choices.end(run).catch(() => undefined);
      clearTimeout(progressTimer);
      if (progressPending && !run.discarded && !run.stopped)
        this.options.notify(userId, progressFrame());
      if (run.stopped) status = 'stopped';
      else if (run.timedOut) status = 'failed';
      // A held-back piece that never became a marker is text; in a reply cut short it is dropped.
      if (status === 'answered') addReply(markerCarry);
      if (markerFound) reply = reply.trim();
      if (!run.discarded) {
        if (fileFailure) {
          const budget = MAX_STORED_AGENT_MESSAGE_CHARS - fileFailure.length - (reply ? 1 : 0);
          if (reply.length > budget) {
            reply = reply.slice(0, budget);
            if (/[\uD800-\uDBFF]/u.test(reply.at(-1) ?? '')) reply = reply.slice(0, -1);
            cut = true;
          }
          reply = reply ? `${reply}\n${fileFailure}` : fileFailure;
        }
        if (reply || fileIds.length) {
          try {
            const saved = await this.options.store.appendMessage(userId, agentId, {
              kind: 'agent_text',
              text: reply,
              turn_id: run.turnId,
              partial: status !== 'answered',
              cut,
              attachmentIds: fileIds,
            });
            this.upsert(userId, saved);
            // The owner may have left the chat while the agent worked: tell them, as for a result.
            if (status === 'answered' && message.auto === 'after_call')
              void this.announceAfterCall(userId, record, saved);
            else if (status === 'answered')
              void this.notifyReply(userId, agentId, record.name, saved);
          } catch {
            // The reply could not be saved: say so rather than report an answer that is not there.
            if (status === 'answered') {
              status = 'failed';
              errorCode = 'thread_save_failed';
            }
          }
        }
        try {
          const final = await this.options.store.updateUserMessage(userId, message.id, {
            status,
            ...(status === 'failed' ? { errorCode: errorCode ?? 'agent_failed' } : {}),
          });
          if (final) this.upsert(userId, final);
        } catch {
          // Left as is; the next start() marks anything still in flight as interrupted.
        }
        // Not when only the line broke: the person would ask again for work that still goes on.
        if (status === 'failed' && !lineLost && message.auto === 'after_call')
          void this.noteAfterCallFailed(userId, record, message.id);
        // The command's own messages must not take the running turn's Working line and Stop away.
        if (run.control) this.resendProgress(run);
      }
      // Bounded: an adapter whose close hangs must not hold this agent's run slot forever.
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        run.adapter?.close().catch(() => undefined),
        new Promise<void>((resolve) => (closeTimer = setTimeout(resolve, ADAPTER_CLOSE_MS))),
      ]);
      clearTimeout(closeTimer);
      this.options.log?.info(
        {
          event: 'thread_turn_finished',
          agent_id: agentId,
          message_id: message.id,
          status,
          ...(run.control && { control: true }),
          ...(errorCode ? { code: errorCode } : {}),
          reply_length: reply.length,
          duration_ms: Date.now() - started,
        },
        'thread_turn_finished',
      );
    }
  }

  /** A message notification for a card that waits for the owner, unless that chat is on screen. */
  private async notifyCard(
    userId: string,
    agentId: string,
    agentName: string,
    messageId: string,
    line: string,
  ): Promise<void> {
    const ring = this.options.ring;
    if (!ring || (await this.focused(userId, agentId))) return;
    try {
      const settings = await ring.settings(userId);
      await ring.pushMessage(userId, {
        type: 'cord.message',
        user_ref: userRef(userId),
        agent_id: agentId,
        agent_name: agentName,
        message_id: messageId,
        preview: (await this.options.store.isPrivate(userId, agentId)) ? PRIVATE_PUSH_TEXT : line,
        silent: ownerUnavailable(settings, ring.nowDate()) ? '1' : '0',
      });
    } catch {
      /* The card remains in the chat. */
    }
  }

  /** A message notification for a typed turn's answer, unless that chat is on screen. Never throws. */
  private async notifyReply(
    userId: string,
    agentId: string,
    agentName: string,
    message: ThreadMessage,
  ): Promise<void> {
    const ring = this.options.ring;
    if (!ring || message.kind !== 'agent_text' || (await this.focused(userId, agentId))) return;
    try {
      const settings = await ring.settings(userId);
      await ring.pushMessage(userId, {
        type: 'cord.message',
        user_ref: userRef(userId),
        agent_id: agentId,
        agent_name: agentName,
        message_id: message.id,
        preview: (await this.options.store.isPrivate(userId, agentId))
          ? PRIVATE_PUSH_TEXT
          : truncateRingText(sanitizeRingText(message.text.split('\n')[0] ?? ''), 120),
        silent: ownerUnavailable(settings, ring.nowDate()) ? '1' : '0',
      });
    } catch {
      // A notification is a convenience: the reply is already saved in the chat.
    }
  }

  /**
   * A message notification for a private chat's reply: the fixed text only, since the server
   * cannot read the reply and must not hint at it (ADR-044). Never throws.
   */
  private async notifySealedReply(
    userId: string,
    agentId: string,
    agentName: string,
    message: ThreadMessage,
  ): Promise<void> {
    const ring = this.options.ring;
    if (!ring || message.kind !== 'sealed' || (await this.focused(userId, agentId))) return;
    try {
      const settings = await ring.settings(userId);
      await ring.pushMessage(userId, {
        type: 'cord.message',
        user_ref: userRef(userId),
        agent_id: agentId,
        agent_name: agentName,
        message_id: message.id,
        preview: PRIVATE_PUSH_TEXT,
        silent: ownerUnavailable(settings, ring.nowDate()) ? '1' : '0',
      });
    } catch {
      // A notification is a convenience: the reply is already saved in the chat.
    }
  }

  /** Whether the phone shows this chat, so a push would be redundant. Never throws. */
  private async focused(userId: string, agentId: string): Promise<boolean> {
    try {
      return this.options.confirmFocused
        ? await this.options.confirmFocused(userId, agentId)
        : (this.options.isFocused?.(userId, agentId) ?? false);
    } catch {
      return false;
    }
  }

  private upsert(userId: string, message: ThreadMessage): void {
    this.options.notify(userId, { type: 'message.upserted', message });
  }
}
