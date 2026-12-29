import { EventEmitter } from 'node:events';

import {
  isSupportedNativeProtocol,
  isSupportedRelayProtocol,
  MAX_RELAY_CHANNELS,
  MAX_RELAY_MESSAGE_BYTES,
  RELAY_CLOSE,
  RELAY_NO_HELLO_REASON,
  RELAY_PROTOCOL,
  RELAY_REFUSAL,
  relayConnectorMessageSchema,
  SCOPED_SESSIONS_FEATURE,
  DEVICES_CHANGED_FEATURE,
  SEALED_CANCEL_FEATURE,
  SEALED_CHAT_FEATURE,
  type AgentCommand,
  type LocalAgent,
  type RelayConnectorMessage,
  type RelayGatewayMessage,
  type RelayRefusal,
} from '@twring/contracts';
import type WebSocket from 'ws';

import { systemScheduler, type Scheduler } from '../calls/scheduler';

import { newChannelId } from './pairing';

/**
 * The live connector sockets (ADR-023), in memory: `connectorId → socket`. One gateway process
 * (BACKEND_SPEC §1), so no cross-process routing; see ADR-023 for what scaling out would need.
 */

export interface HubLogger {
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
}

export interface ConnectorHubOptions {
  features?: string[];
  /** Server ping interval; MAX_MISSED_PONGS unanswered pings in a row end the socket. */
  heartbeatMs?: number;
  /** How long a new socket may take to send `connector.hello`. */
  helloTimeoutMs?: number;
  /** How long a socket the server closed may take to really close before it is terminated. */
  closeTimeoutMs?: number;
  /**
   * Runs after a valid hello: records the agents offered and the time. Resolves false when the
   * connector was revoked meanwhile, which closes the socket.
   */
  onHello?: (connectorId: string, agents: LocalAgent[]) => Promise<boolean>;
  logger?: HubLogger;
  /**
   * The reconnect grace: a computer that dropped within `windowMs`, or any computer while this
   * server started under `windowMs` ago, is likely on its way back (the connector retries about
   * 1 s after a server restart, else within 1, 2, 4, 8 s), so opening a call to it waits up to `waitMs` for its hello first. A computer
   * offline for longer still fails at once. `windowMs: 0` turns it off.
   */
  reconnectGrace?: { windowMs: number; waitMs: number };
  /** Clock and timer for the grace (tests use a manual scheduler). */
  scheduler?: Pick<Scheduler, 'now' | 'setTimeout'>;
  /**
   * Hears each computer come and go, at the same moments `connector_connected` and
   * `connector_disconnected` are logged. A listener that throws never breaks the hub.
   */
  onConnectorChange?: (change: ConnectorChange) => void;
}

/** A computer finished its hello, or a ready computer dropped (reason as logged). */
export type ConnectorChange =
  | { type: 'connected'; connectorId: string; userId: string }
  | {
      type: 'disconnected';
      connectorId: string;
      userId: string;
      reason: string;
      onlineMs?: number;
    };

/**
 * How often the server pings each computer. A ping still unanswered at the next tick is one miss;
 * MAX_MISSED_PONGS misses in a row end the socket, so a dead link is cut after 30 to 45 s and a
 * route blip of 15 to 30 s no longer cuts calls. The connector itself gives up after 42 s without
 * any traffic, so both ends let go at about the same time.
 */
export const CONNECTOR_HEARTBEAT_MS = 15_000;

/**
 * Unanswered heartbeat ticks in a row that end a computer's socket. A pong, or any message from
 * the computer, resets the count.
 */
export const MAX_MISSED_PONGS = 2;

/** A hello's version as logged: letters, digits and `.+-_` only, or nothing. */
export function logSafeVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  const clean = version.replace(/[^\w.+-]/g, '').slice(0, 32);
  return clean === '' ? undefined : clean;
}

/** A refused computer retries within 15 s, for ever: the same reason is logged this often. */
export const REFUSAL_LOG_EVERY_MS = 60 * 60_000;

/** A hello this gateway does not accept, with the reason the connector is told. */
class HelloRefused extends Error {
  constructor(
    readonly reason: RelayRefusal,
    readonly version?: string,
  ) {
    super(reason);
  }
}

/**
 * Which part of a hello was wrong, from where the schema failed. Never the values themselves: they
 * come from the person's computer.
 */
function helloRefusal(
  frame: unknown,
  issues: readonly { path: readonly PropertyKey[]; code?: string }[],
): HelloRefused {
  const hello = (typeof frame === 'object' && frame !== null ? frame : {}) as {
    type?: unknown;
    version?: unknown;
  };
  if (hello.type !== 'connector.hello') return new HelloRefused(RELAY_REFUSAL.invalidHello);
  const version = logSafeVersion(typeof hello.version === 'string' ? hello.version : undefined);
  const inAgents = issues.filter((issue) => issue.path[0] === 'agents');
  const list = inAgents.filter((issue) => issue.path.length === 1);
  const reason = list.some((issue) => issue.code === 'too_big')
    ? RELAY_REFUSAL.tooManyAgents
    : // The list's one custom check: its ids must be unique (`localAgentListSchema`).
      list.some((issue) => issue.code === 'custom')
      ? RELAY_REFUSAL.duplicateAgents
      : inAgents.length > 0
        ? RELAY_REFUSAL.invalidAgents
        : RELAY_REFUSAL.invalidHello;
  return new HelloRefused(reason, version);
}

/**
 * Frames a computer may send after its hello and before it is ready (the hello is being recorded):
 * kept in order and acted on once it is ready. More, or more bytes, closes it as a protocol error.
 */
export const MAX_PENDING_FRAMES = 64;
export const MAX_PENDING_BYTES = 4 * MAX_RELAY_MESSAGE_BYTES;

/**
 * Hellos one socket may send in a minute. A real connector says hello once, then again only when
 * its agents change; far more is a broken or hostile client, closed as a protocol error. Other
 * frames are never rate limited (voice text deltas are legitimately fast).
 */
export const MAX_HELLOS_PER_MINUTE = 60;

/** How long a socket the server closed may take to really close before it is terminated. */
export const CONNECTOR_CLOSE_TIMEOUT_MS = 5_000;

/** Like LiveKit's worker reconnect grace: how long a dropped computer counts as reconnecting. */
export const RECONNECT_GRACE_WINDOW_MS = 30_000;
/**
 * How long opening a call waits for a reconnecting computer. Under the call's 10 s agent connect
 * budget (`CALL_TIMEOUTS.agentConnectMs`), so the channel handshake still fits after the hello.
 */
export const RECONNECT_WAIT_MS = 8_000;

/** Who a socket authenticated as. */
export interface ConnectorIdentity {
  connectorId: string;
  userId: string;
  name: string;
  /** The address the socket came from (compared on replacement, never logged). */
  address?: string;
}

/**
 * The `ws`-shaped end of one relay channel that `NativeWsAdapter` drives as if it were a direct
 * agent socket: its `cord-agent/1` frames are wrapped in `channel.message` envelopes and carried
 * over the connector's socket. Everything the adapter enforces (handshake, heartbeat, the stream
 * guard, size limits, never resending a turn) applies unchanged.
 */
export class RelayChannelSocket extends EventEmitter {
  private closed = false;

  constructor(
    readonly channel: string,
    private readonly forward: (frame: RelayGatewayMessage) => void,
    private readonly onClosed: () => void,
  ) {
    super();
    queueMicrotask(() => {
      if (!this.closed) this.emit('open');
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send(data: string): void {
    if (this.closed) throw new Error('relay channel closed');
    const message = JSON.parse(data) as Record<string, unknown>;
    this.forward({ type: 'channel.message', channel: this.channel, message });
  }

  close(): void {
    this.shut(true);
  }

  terminate(): void {
    this.shut(true);
  }

  /** A frame from the connector for this channel; the adapter validates it. */
  deliver(message: Record<string, unknown>): void {
    if (this.closed) return;
    this.emit('message', Buffer.from(JSON.stringify(message), 'utf8'), false);
  }

  /** The connector closed the channel, or its socket went away. */
  remoteClosed(): void {
    this.shut(false);
  }

  private shut(notify: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    if (notify) {
      try {
        this.forward({ type: 'channel.close', channel: this.channel });
      } catch {
        // The connector socket is already gone.
      }
    }
    queueMicrotask(() => this.emit('close', 1000, Buffer.alloc(0)));
  }
}

/**
 * Stands in for a channel when the computer is not connected: it answers `session.hello` with
 * `session.error agent_offline`, so every connect path reports the same stable code. With
 * `agent_not_on_computer`, the computer is connected but its latest hello left the agent out.
 */
export class OfflineSocket extends EventEmitter {
  constructor(private readonly code: 'agent_offline' | 'agent_not_on_computer' = 'agent_offline') {
    super();
    queueMicrotask(() => this.emit('open'));
  }

  send(data: string): void {
    const message = JSON.parse(data) as { type?: unknown };
    if (message.type !== 'session.hello') return;
    queueMicrotask(() =>
      this.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'session.error', code: this.code })),
        false,
      ),
    );
  }

  close(): void {
    // Nothing to close.
  }

  terminate(): void {
    // Nothing to close.
  }
}

const NO_COMMANDS: ReadonlySet<string> = new Set();

interface LiveConnector extends ConnectorIdentity {
  ws: WebSocket;
  ready: boolean;
  /** A valid hello arrived and is being recorded; later frames wait in `pending`. */
  greeting: boolean;
  pending: RelayConnectorMessage[];
  pendingBytes: number;
  /** When each hello in the last minute arrived (scheduler clock). */
  hellos: number[];
  /** The agent list last given to the store (JSON), to skip writing an unchanged one. */
  persistedAgents?: string;
  /** A store write of the agent list is running; `nextAgents` is the latest list waiting. */
  persisting: boolean;
  nextAgents?: LocalAgent[];
  closeTimer?: ReturnType<typeof setTimeout>;
  agents: LocalAgent[];
  /** What the computer said it supports in its latest hello. */
  features: ReadonlySet<string>;
  /** Commands it takes while a turn runs (ADR-065), from its latest hello. */
  controlCommands: ReadonlySet<string>;
  /** For the chat's `/` menu (ADR-074), from its latest hello. */
  commands: readonly AgentCommand[];
  channels: Map<string, RelayChannelSocket>;
  heartbeat?: ReturnType<typeof setInterval>;
  helloTimer?: ReturnType<typeof setTimeout>;
  awaitingPong: boolean;
  /** Heartbeat ticks in a row that found the previous ping unanswered. */
  missedPongs: number;
  /** The connector's own version from its hello, cleaned for the log (older ones send none). */
  version?: string;
  /** When the hello finished (scheduler clock): how long the link was up is logged on drop. */
  readyAt?: number;
  /**
   * Why the server ended this socket, set just before it does; unset when the computer (or the
   * network on its side) closed it. Logged with `connector_disconnected`.
   */
  endReason?: string;
}

/** A private chat reply or sealed approval request from a computer (ADR-044), with who sent it. */
export type SealedReplyListener = (
  from: { connectorId: string; userId: string },
  frame: Extract<
    RelayConnectorMessage,
    { type: 'sealed.reply' | 'sealed.approval' | 'sealed.working' }
  >,
) => void;

export class ConnectorHub {
  private readonly live = new Map<string, LiveConnector>();
  private onSealedReply?: SealedReplyListener;
  /** When each computer last dropped, since this server started (re-link staleness). */
  private readonly dropped = new Map<string, number>();
  private readonly heartbeatMs: number;
  private readonly helloTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private onReplaced?: (identity: ConnectorIdentity) => void;
  /** When each computer last dropped, on the grace clock. */
  private readonly droppedOnClock = new Map<string, number>();
  /** Callers waiting for a computer's hello (reconnect grace). */
  private readonly helloWaiters = new Map<string, Set<() => void>>();
  /** The last refusal logged for each computer that has not got in since. */
  private readonly refusals = new Map<string, { reason: string; at: number }>();
  private readonly scheduler: Pick<Scheduler, 'now' | 'setTimeout'>;
  private readonly startedAt: number;
  private readonly grace: { windowMs: number; waitMs: number };

  constructor(private readonly options: ConnectorHubOptions = {}) {
    this.heartbeatMs = options.heartbeatMs ?? CONNECTOR_HEARTBEAT_MS;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
    this.closeTimeoutMs = options.closeTimeoutMs ?? CONNECTOR_CLOSE_TIMEOUT_MS;
    this.scheduler = options.scheduler ?? systemScheduler;
    this.startedAt = this.scheduler.now();
    this.grace = options.reconnectGrace ?? {
      windowMs: RECONNECT_GRACE_WINDOW_MS,
      waitMs: RECONNECT_WAIT_MS,
    };
  }

  /**
   * True while a computer that is not connected is likely reconnecting: it dropped within the
   * grace window, or this server itself started within it (every computer is dialling back in).
   */
  reconnecting(connectorId: string): boolean {
    if (this.live.get(connectorId)?.ready === true) return false;
    const now = this.scheduler.now();
    if (now - this.startedAt < this.grace.windowMs) return true;
    const at = this.droppedOnClock.get(connectorId);
    return at !== undefined && now - at < this.grace.windowMs;
  }

  /**
   * Waits up to the grace for the user's computer to say hello again, when it is `reconnecting`.
   * Resolves true once it is connected, false when it is not (at once if it was not reconnecting).
   * Aborting ends the wait at once and clears its timer and listener.
   */
  async waitForComputer(
    userId: string,
    connectorId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.isOnline(userId, connectorId)) return true;
    if (!this.reconnecting(connectorId) || signal.aborted) return false;
    const startedAt = this.scheduler.now();
    const ok = await new Promise<boolean>((resolve) => {
      let waiters = this.helloWaiters.get(connectorId);
      if (waiters === undefined) {
        waiters = new Set();
        this.helloWaiters.set(connectorId, waiters);
      }
      const set = waiters;
      const finish = (result: boolean) => {
        cancelTimer();
        signal.removeEventListener('abort', onAbort);
        set.delete(onHello);
        if (set.size === 0 && this.helloWaiters.get(connectorId) === set) {
          this.helloWaiters.delete(connectorId);
        }
        resolve(result);
      };
      const onHello = () => finish(true);
      const onAbort = () => finish(false);
      const cancelTimer = this.scheduler.setTimeout(() => finish(false), this.grace.waitMs);
      set.add(onHello);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const online = ok && this.isOnline(userId, connectorId);
    this.options.logger?.info(
      {
        event: 'connector_wait',
        connector_id: connectorId,
        waited_ms: Math.round(this.scheduler.now() - startedAt),
        ok: online,
      },
      'waited for a computer to reconnect',
    );
    return online;
  }

  /**
   * Self-hosted only: told when a live computer link is replaced by a socket from another address
   * (its token may be in someone else's hands). Hosted Twring sets none, so nothing changes there.
   */
  setReplacedListener(listener: (identity: ConnectorIdentity) => void): void {
    this.onReplaced = listener;
  }

  /** Told of each `sealed.reply` and `sealed.approval`; none set means they are ignored. */
  setSealedReplyListener(listener: SealedReplyListener): void {
    this.onSealedReply = listener;
  }

  /**
   * Sends a private chat message or sealed approval answer (ADR-044) unchanged to the user's own
   * computer. False when it is not connected, not theirs, or did not say `sealed_chat` in its
   * latest hello. A `sealed.cancel` also needs `sealed_cancel` in that hello.
   */
  sendSealed(
    userId: string,
    connectorId: string,
    frame: Extract<
      RelayGatewayMessage,
      { type: 'sealed.message' | 'sealed.decision' | 'sealed.cancel' }
    >,
  ): boolean {
    const entry = this.live.get(connectorId);
    if (entry === undefined || !entry.ready || entry.userId !== userId) return false;
    if (!entry.features.has(SEALED_CHAT_FEATURE)) return false;
    if (frame.type === 'sealed.cancel' && !entry.features.has(SEALED_CANCEL_FEATURE)) return false;
    try {
      entry.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Tells the account's connected computers that a private chat device was removed (C3 #11), so
   * they read the device list now instead of at their next 10-minute sync. Only computers that
   * said `sealed_chat` and `devices_changed` in their latest hello get it. Answers how many did.
   */
  notifyDevicesChanged(userId: string): number {
    let sent = 0;
    for (const entry of this.live.values()) {
      if (!entry.ready || entry.userId !== userId) continue;
      if (!entry.features.has(SEALED_CHAT_FEATURE) || !entry.features.has(DEVICES_CHANGED_FEATURE))
        continue;
      try {
        entry.ws.send(JSON.stringify({ type: 'e2e.devices_changed' }));
        sent++;
      } catch {
        // That socket is already gone; it syncs when it reconnects.
      }
    }
    return sent;
  }

  /** Takes over an authenticated socket. A second socket for the same connector replaces the first. */
  accept(ws: WebSocket, identity: ConnectorIdentity): void {
    const previous = this.live.get(identity.connectorId);
    if (previous !== undefined) {
      this.drop(previous, RELAY_CLOSE.replaced, 'replaced');
      if (
        this.onReplaced !== undefined &&
        previous.address !== undefined &&
        identity.address !== undefined &&
        previous.address !== identity.address
      ) {
        this.options.logger?.warn(
          { event: 'connector_replaced', connector_id: identity.connectorId },
          'a computer link was opened from another address',
        );
        this.onReplaced(identity);
      }
    }
    const entry: LiveConnector = {
      ...identity,
      ws,
      ready: false,
      greeting: false,
      pending: [],
      pendingBytes: 0,
      hellos: [],
      persisting: false,
      agents: [],
      features: new Set(),
      controlCommands: new Set(),
      commands: [],
      channels: new Map(),
      awaitingPong: false,
      missedPongs: 0,
    };
    this.live.set(identity.connectorId, entry);
    entry.helloTimer = setTimeout(
      () => this.refuse(entry, RELAY_NO_HELLO_REASON),
      this.helloTimeoutMs,
    );
    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      // A removed or replaced socket that has not closed yet: nothing it sends counts.
      if (this.live.get(entry.connectorId) !== entry) return;
      // Any frame from the computer proves the link as well as a pong does.
      entry.awaitingPong = false;
      entry.missedPongs = 0;
      try {
        this.onMessage(entry, data, isBinary);
      } catch (error) {
        if (entry.ready) this.drop(entry, RELAY_CLOSE.protocolError, 'bad frame');
        else if (error instanceof HelloRefused) this.refuse(entry, error.reason, error.version);
        else this.refuse(entry, RELAY_REFUSAL.invalidHello);
      }
    });
    ws.on('pong', () => {
      entry.awaitingPong = false;
      entry.missedPongs = 0;
    });
    ws.on('error', () => undefined);
    ws.on('close', (code: number) => {
      clearTimeout(entry.closeTimer);
      this.release(entry, code);
    });
    entry.heartbeat = setInterval(() => {
      if (entry.awaitingPong) {
        entry.missedPongs += 1;
        if (entry.missedPongs >= MAX_MISSED_PONGS) {
          entry.endReason = 'no_pong';
          ws.terminate();
          return;
        }
      }
      entry.awaitingPong = true;
      try {
        ws.ping();
      } catch {
        entry.endReason = 'no_pong';
        ws.terminate();
      }
    }, this.heartbeatMs);
  }

  /** True when the user's own connector is connected and has said hello. */
  /** When this computer last dropped, if it has since this server started. */
  droppedAt(connectorId: string): number | undefined {
    return this.dropped.get(connectorId);
  }

  /**
   * Whether a connected computer supports `feature` (from its hello); undefined when it is not
   * connected, so nothing is known.
   */
  supports(connectorId: string, feature: string): boolean | undefined {
    const entry = this.live.get(connectorId);
    return entry === undefined || !entry.ready ? undefined : entry.features.has(feature);
  }

  /** The commands a connected computer takes while a turn runs (ADR-065); empty when none. */
  controlCommands(connectorId: string): ReadonlySet<string> {
    const entry = this.live.get(connectorId);
    return entry === undefined || !entry.ready ? NO_COMMANDS : entry.controlCommands;
  }

  /** The commands a connected computer lists for the chat's `/` menu (ADR-074). */
  commands(connectorId: string): readonly AgentCommand[] {
    const entry = this.live.get(connectorId);
    return entry === undefined || !entry.ready ? [] : entry.commands;
  }

  isOnline(userId: string, connectorId: string): boolean {
    const entry = this.live.get(connectorId);
    return entry !== undefined && entry.ready && entry.userId === userId;
  }

  /**
   * Whether a call to `localAgent` on the user's connector can start: `online`, `offline` (not
   * connected, or not this user's), or `agent_missing` (connected, but its latest hello does not
   * offer that agent any more).
   */
  agentStatus(
    userId: string,
    connectorId: string,
    localAgent: string,
  ): 'online' | 'offline' | 'agent_missing' {
    const entry = this.live.get(connectorId);
    if (entry === undefined || !entry.ready || entry.userId !== userId) return 'offline';
    return entry.agents.some((agent) => agent.id === localAgent) ? 'online' : 'agent_missing';
  }

  /**
   * The socket a `cord-connector` adapter drives for one call. Never another user's connector:
   * an unknown, foreign, or offline connector gets an `OfflineSocket`.
   */
  socketFor(
    userId: string,
    connectorId: string,
    localAgent: string,
    resumeRef?: string,
    freshSession = false,
    sessionScope?: string,
  ): RelayChannelSocket | OfflineSocket {
    const entry = this.live.get(connectorId);
    if (entry === undefined || !entry.ready || entry.userId !== userId) return new OfflineSocket();
    // Someone else's session on a computer that cannot keep one apart: never the owner's session.
    if (sessionScope !== undefined && !entry.features.has(SCOPED_SESSIONS_FEATURE)) {
      return new OfflineSocket();
    }
    if (entry.channels.size >= MAX_RELAY_CHANNELS) return new OfflineSocket();
    if (!entry.agents.some((agent) => agent.id === localAgent)) {
      return new OfflineSocket('agent_not_on_computer');
    }
    const channel = newChannelId();
    const send = (frame: RelayGatewayMessage) => {
      if (this.live.get(connectorId) !== entry) throw new Error('connector gone');
      entry.ws.send(JSON.stringify(frame));
    };
    const socket = new RelayChannelSocket(channel, send, () => entry.channels.delete(channel));
    entry.channels.set(channel, socket);
    try {
      send({
        type: 'channel.open',
        channel,
        agent: localAgent,
        ...(freshSession
          ? { fresh_session: true as const }
          : resumeRef !== undefined
            ? { resume_ref: resumeRef }
            : {}),
        ...(sessionScope !== undefined && { session_scope: sessionScope }),
      });
    } catch {
      socket.remoteClosed();
    }
    return socket;
  }

  /** Ends a connector's socket (revoked). Resolves nothing; calls on it fail as connection lost. */
  disconnect(connectorId: string, code: number = RELAY_CLOSE.revoked): void {
    const entry = this.live.get(connectorId);
    if (entry !== undefined) this.drop(entry, code, 'revoked');
  }

  disconnectUser(userId: string): void {
    for (const entry of [...this.live.values()]) {
      if (entry.userId === userId) this.drop(entry, RELAY_CLOSE.revoked, 'revoked');
    }
  }

  /** Every socket, at shutdown. */
  closeAll(): void {
    for (const entry of [...this.live.values()]) this.drop(entry, 1001, 'shutting down');
  }

  private onMessage(entry: LiveConnector, data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) throw new Error('binary frame');
    const buffer = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    if (buffer.byteLength > MAX_RELAY_MESSAGE_BYTES) throw new Error('oversized frame');
    const frame: unknown = JSON.parse(buffer.toString('utf8'));
    const parsed = relayConnectorMessageSchema.safeParse(frame);
    if (!parsed.success) throw helloRefusal(frame, parsed.error.issues);
    const message = parsed.data;
    if (message.type === 'connector.hello' && this.tooManyHellos(entry)) {
      this.drop(entry, RELAY_CLOSE.protocolError, 'too many hellos');
      return;
    }
    if (!entry.ready && entry.greeting) {
      // Recording the hello: keep the frame for when it is ready (a second hello included, so
      // the latest agent list wins).
      if (
        message.type === 'connector.hello' &&
        (!isSupportedRelayProtocol(message.protocol) ||
          !isSupportedNativeProtocol(message.agent_protocol))
      ) {
        throw new HelloRefused(RELAY_REFUSAL.unsupportedProtocol, logSafeVersion(message.version));
      }
      entry.pendingBytes += buffer.byteLength;
      if (entry.pending.length >= MAX_PENDING_FRAMES || entry.pendingBytes > MAX_PENDING_BYTES) {
        entry.pending = [];
        this.drop(entry, RELAY_CLOSE.protocolError, 'too many frames before ready');
        return;
      }
      entry.pending.push(message);
      return;
    }
    if (!entry.ready) {
      if (message.type !== 'connector.hello') throw new HelloRefused(RELAY_REFUSAL.invalidHello);
      const version = logSafeVersion(message.version);
      if (
        !isSupportedRelayProtocol(message.protocol) ||
        !isSupportedNativeProtocol(message.agent_protocol)
      ) {
        throw new HelloRefused(RELAY_REFUSAL.unsupportedProtocol, version);
      }
      clearTimeout(entry.helloTimer);
      entry.agents = message.agents;
      entry.features = new Set(message.features ?? []);
      entry.controlCommands = new Set(message.control_commands ?? []);
      entry.commands = message.commands ?? [];
      if (version !== undefined) entry.version = version;
      entry.greeting = true;
      entry.persistedAgents = JSON.stringify(message.agents);
      void this.greet(entry, message.agents);
      return;
    }
    this.handle(entry, message);
  }

  /** A frame from a ready computer. */
  private handle(entry: LiveConnector, message: RelayConnectorMessage): void {
    switch (message.type) {
      case 'connector.hello':
        // A repeated hello updates the agent list (in memory now, and in the store so the app
        // sees it) and changes nothing else.
        entry.agents = message.agents;
        entry.features = new Set(message.features ?? []);
        entry.controlCommands = new Set(message.control_commands ?? []);
        entry.commands = message.commands ?? [];
        this.queuePersist(entry, message.agents);
        return;
      case 'channel.message':
        entry.channels.get(message.channel)?.deliver(message.message);
        return;
      case 'channel.close':
        entry.channels.get(message.channel)?.remoteClosed();
        return;
      case 'sealed.reply':
      case 'sealed.approval':
      case 'sealed.working':
        // Private chats (ADR-044): the chat service checks the thread is this account's and
        // private; the hub only says which computer and account it came from.
        this.onSealedReply?.({ connectorId: entry.connectorId, userId: entry.userId }, message);
        return;
    }
  }

  private async greet(entry: LiveConnector, agents: LocalAgent[]): Promise<void> {
    let allowed: boolean;
    try {
      allowed = (await this.options.onHello?.(entry.connectorId, agents)) ?? true;
    } catch {
      allowed = true; // A store hiccup must not block the connector; auth already passed.
      entry.persistedAgents = undefined; // not written: the next hello writes it
    }
    if (this.live.get(entry.connectorId) !== entry) {
      entry.pending = [];
      return;
    }
    if (!allowed) {
      entry.pending = [];
      this.drop(entry, RELAY_CLOSE.revoked, 'revoked');
      return;
    }
    entry.ready = true;
    entry.greeting = false;
    this.refusals.delete(entry.connectorId);
    entry.readyAt = this.scheduler.now();
    const ready: RelayGatewayMessage = {
      type: 'connector.ready',
      ...(this.options.features && { features: this.options.features }),
      protocol: RELAY_PROTOCOL,
      connector_id: entry.connectorId,
      name: entry.name,
    };
    entry.ws.send(JSON.stringify(ready));
    const waiters = this.helloWaiters.get(entry.connectorId);
    if (waiters !== undefined) for (const wake of [...waiters]) wake();
    this.options.logger?.info(
      {
        event: 'connector_connected',
        connector_id: entry.connectorId,
        agents: agents.length,
        // Which connector build it runs: tells an old release from a network problem.
        ...(entry.version !== undefined && { version: entry.version }),
      },
      'connector connected',
    );
    this.emitChange({ type: 'connected', connectorId: entry.connectorId, userId: entry.userId });
    // Frames sent while the hello was recorded, in order, now that connector.ready is out.
    const pending = entry.pending;
    entry.pending = [];
    entry.pendingBytes = 0;
    for (const message of pending) {
      if (this.live.get(entry.connectorId) !== entry) return;
      try {
        this.handle(entry, message);
      } catch {
        this.drop(entry, RELAY_CLOSE.protocolError, 'bad frame');
        return;
      }
    }
  }

  /** Counts a hello; true when this socket sent more than MAX_HELLOS_PER_MINUTE in a minute. */
  private tooManyHellos(entry: LiveConnector): boolean {
    const now = this.scheduler.now();
    entry.hellos = entry.hellos.filter((at) => now - at < 60_000);
    entry.hellos.push(now);
    return entry.hellos.length > MAX_HELLOS_PER_MINUTE;
  }

  /**
   * Records a repeated hello's agent list: skipped when unchanged from the last one written, and
   * at most one write per computer at a time, keeping only the latest list that waits.
   */
  private queuePersist(entry: LiveConnector, agents: LocalAgent[]): void {
    const key = JSON.stringify(agents);
    if (entry.persisting) {
      entry.nextAgents = agents; // the same list again is skipped below, unless this write fails
      return;
    }
    if (key === entry.persistedAgents) return;
    entry.persistedAgents = key;
    void this.persistAgents(entry, agents);
  }

  /** How many computers are connected and have said hello. */
  liveCount(): number {
    let count = 0;
    for (const entry of this.live.values()) if (entry.ready) count += 1;
    return count;
  }

  private emitChange(change: ConnectorChange): void {
    try {
      this.options.onConnectorChange?.(change);
    } catch {
      // A listener must never break the hub.
    }
  }

  /** Records a repeated hello's agent list; a connector revoked meanwhile is closed. */
  private async persistAgents(entry: LiveConnector, agents: LocalAgent[]): Promise<void> {
    entry.persisting = true;
    let allowed = true;
    try {
      allowed = (await this.options.onHello?.(entry.connectorId, agents)) ?? true;
    } catch {
      // A store hiccup must not drop a working connector; the next hello writes again.
      entry.persistedAgents = undefined;
    } finally {
      entry.persisting = false;
    }
    if (this.live.get(entry.connectorId) !== entry) return;
    if (!allowed) {
      this.drop(entry, RELAY_CLOSE.revoked, 'revoked');
      return;
    }
    const next = entry.nextAgents;
    entry.nextAgents = undefined;
    if (next !== undefined) this.queuePersist(entry, next);
  }

  /** Ends a socket that never became ready, telling the computer why and logging it. */
  private refuse(entry: LiveConnector, closeReason: string, version?: string): void {
    if (this.live.get(entry.connectorId) === entry) {
      const reason = closeReason.replace(/ /g, '_');
      const now = this.scheduler.now();
      const last = this.refusals.get(entry.connectorId);
      if (last?.reason !== reason || now - last.at >= REFUSAL_LOG_EVERY_MS) {
        this.refusals.set(entry.connectorId, { reason, at: now });
        this.options.logger?.warn(
          {
            event: 'connector_refused',
            connector_id: entry.connectorId,
            reason,
            ...(version !== undefined && { version }),
          },
          'connector refused before it was ready',
        );
      }
    }
    this.drop(entry, RELAY_CLOSE.protocolError, closeReason);
  }

  private drop(entry: LiveConnector, code: number, reason: string): void {
    entry.endReason = reason.replace(/ /g, '_');
    this.release(entry);
    try {
      entry.ws.close(code, reason);
    } catch {
      entry.ws.terminate();
      return;
    }
    // A peer that never answers the close would hold the socket open: end it after a while.
    if (entry.closeTimer === undefined) {
      entry.closeTimer = setTimeout(() => entry.ws.terminate(), this.closeTimeoutMs);
      entry.closeTimer.unref?.();
    }
  }

  private release(entry: LiveConnector, code?: number): void {
    clearTimeout(entry.helloTimer);
    clearInterval(entry.heartbeat);
    if (this.live.get(entry.connectorId) !== entry) return;
    this.live.delete(entry.connectorId);
    for (const channel of [...entry.channels.values()]) channel.remoteClosed();
    entry.channels.clear();
    if (entry.ready) {
      this.dropped.set(entry.connectorId, Date.now());
      this.droppedOnClock.set(entry.connectorId, this.scheduler.now());
      const reason = entry.endReason ?? 'closed';
      const onlineMs =
        entry.readyAt !== undefined
          ? Math.max(0, Math.round(this.scheduler.now() - entry.readyAt))
          : undefined;
      // The reason tells a network stall (no_pong) from a computer that closed its end (closed).
      this.options.logger?.info(
        {
          event: 'connector_disconnected',
          connector_id: entry.connectorId,
          reason,
          ...(entry.endReason === undefined && code !== undefined && { code }),
          // A sleeping laptop's brief wake-ups last ~30 s; the owner alert skips those.
          ...(onlineMs !== undefined && { online_ms: onlineMs }),
        },
        'connector disconnected',
      );
      this.emitChange({
        type: 'disconnected',
        connectorId: entry.connectorId,
        userId: entry.userId,
        reason,
        ...(onlineMs !== undefined && { onlineMs }),
      });
    }
  }
}
