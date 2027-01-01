import { randomUUID } from 'node:crypto';

import {
  MAX_STORED_AGENT_MESSAGE_CHARS,
  connectorMessageResponseSchema,
  URGENCY_HEADER,
  errorResponseSchema,
  messageRingSchema,
  ringResponseSchema,
  ringStatusResponseSchema,
  sanitizeRingText,
  sessionRefSchema,
  sessionScopeSchema,
  truncateRingText,
  type InviteStatus,
  type MessageUrgency,
} from '@twring/contracts';
import { z } from 'zod';

import type { LocalAgentConfig } from './agents';
import { apiUrl, checkServerUrl, configDir, type ConnectorConfig } from './config';
import {
  CAN_SEAL,
  isKnownPrivate,
  isSealRequired,
  PrivatePostError,
  sealedPost,
  REFUSED_LINE,
  sealsFirst,
  shouldSendPlain,
  UNPAIRED_LINE,
} from './e2e/post';
import type { SealedPostOptions } from './e2e/post';
import { scopeOfSessionRef } from './pool';
import type { OutboxSendResult } from './outbox';

/**
 * `cord-connect ring` (ADR-024): the agent rings its owner's phone. Uses the saved connector token
 * directly, so the relay daemon need not be running. With `wait`, long-polls until the owner
 * answers, declines, or misses it, and the exit code says which.
 */

/** Exit codes for `ring --wait` (without `--wait`, 0 means the phone is ringing). */
export const RING_EXIT = {
  answered: 0,
  error: 1,
  refused: 2,
  declined: 3,
  missed: 4,
  cancelled: 5,
  /** The owner has no voice minutes left (paid plans): telling them another way beats retrying. */
  no_minutes: 6,
} as const;

/** This connector's version, sent on every gateway request (`x-twring-connector-version`). */
export const CONNECTOR_VERSION = '0.1.0';
const VERSION_HEADER = { 'x-twring-connector-version': CONNECTOR_VERSION };

export const MESSAGE_EXIT = { sent: 0, error: 1 } as const;

export function firstSentence(text: string): string {
  const clean = text
    .replace(/⟪[^⟫]*⟫/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\s+([.!?])/gu, '$1')
    .trim();
  const end = /[.!?](?= |$)/u.exec(clean);
  return end === null ? clean : clean.slice(0, end.index + 1);
}

const DELIVERY_RETRY_MS = [1_000, 5_000, 30_000, 120_000] as const;

/**
 * Delivers a detached turn through chats when supported, falling back to the original call ring.
 * Resolves `retry` when Twring could not be reached at all, so the caller can hold the result and
 * send it again after the link is back (the turn id is the idempotency key). While the same person
 * has a channel open again (they called back), a result is only saved in the chat and never rings.
 */
export async function deliverBackgroundResult(
  config: ConnectorConfig,
  agentId: string,
  text: string,
  sessionRef: string | undefined,
  turn: { turnId: string; surface: 'call' | 'text'; scope?: string },
  deps: {
    hasOpenChannel(agentId: string, scope?: string): boolean;
    supports(feature: string): boolean;
    /** False while the link is down: what the server supports is then unknown. */
    linked?(): boolean;
    print(line: string): void;
    ring?: typeof ringOwner;
    fetch?: FetchFn;
    signal?: AbortSignal;
    /** Seals a result for a private chat; without it such a result is held, never sent plain. */
    store?: SealedPostOptions['store'];
  },
): Promise<OutboxSendResult> {
  // Asked anew before each try: the same person may call back, or hang up, while one waits.
  const channelOpen = () => deps.hasOpenChannel(agentId, turn.scope);
  if (deps.signal?.aborted) {
    deps.print('background result not delivered: connector stopped');
    return 'dropped';
  }
  if (deps.linked?.() === false) {
    deps.print('background result not delivered yet: not connected');
    return 'retry';
  }
  if (deps.supports('messages')) {
    const server = checkServerUrl(config.server);
    const fields = {
      local_agent: agentId,
      turn_id: turn.turnId,
      ...(turn.scope !== undefined && { session_scope: turn.scope }),
      ...(sessionRef !== undefined &&
        sessionRefSchema.safeParse(sessionRef).success && {
          session_ref: sessionRef,
        }),
    };
    let content: Record<string, unknown> = { text };
    let idempotencyKey = turn.turnId;
    let sealed = false;
    /** Sealing was tried (or is not possible): a plain post is final, never sealed afterwards. */
    let sealTried = false;
    /** This computer knows the chat is private: never plain, whatever the server says. */
    let known = false;
    const seal = async (): Promise<boolean> => {
      sealTried = true;
      try {
        if (deps.store === undefined) throw new PrivatePostError('private_post_unpaired', '');
        const post = await sealedPost({
          store: deps.store,
          config,
          localAgent: agentId,
          text,
          paths: [],
          server,
          token: config.token,
          sessionScope: turn.scope,
          ...(deps.signal !== undefined && { signal: deps.signal }),
        });
        content = { sealed: post.sealed };
        idempotencyKey = `${turn.turnId}:sealed`;
        sealed = true;
        known ||= post.private;
      } catch (error) {
        if (!(error instanceof PrivatePostError)) throw error;
        if (error.code === 'not_private') return true;
        // Never plain: the result waits in the outbox until a phone is paired again.
        deps.print(
          error.code === 'cancelled'
            ? 'background result not delivered: connector stopped'
            : error.code,
        );
        return false;
      }
      return true;
    };
    // A computer with a trusted phone seals first, so nothing plain reaches a private chat.
    // The saved list, not this copy's: a phone paired after the service started counts.
    const fresh = deps.store === undefined ? undefined : await deps.store((current) => current);
    const current = fresh === undefined ? config : { ...config, e2e: fresh };
    known = isKnownPrivate(current.e2e, agentId, turn.scope);
    if (sealsFirst(current, agentId, turn.scope) && !(await seal())) return 'retry';
    for (let attempt = 0; attempt <= DELIVERY_RETRY_MS.length; attempt++) {
      let response: Response | undefined;
      try {
        response = await (deps.fetch ?? fetch)(apiUrl(server, '/v1/connectors/messages'), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.token}`,
            ...VERSION_HEADER,
            'content-type': 'application/json',
            'Idempotency-Key': idempotencyKey,
            ...(!sealed && CAN_SEAL),
          },
          body: JSON.stringify({
            ...fields,
            // Only `call_turn` may ring.
            origin: turn.surface === 'call' && !channelOpen() ? 'call_turn' : 'text_turn',
            ...content,
          }),
          redirect: 'error',
          signal: withTimeout(deps.signal, REQUEST_TIMEOUT_MS),
        });
      } catch {
        if (deps.signal?.aborted) {
          deps.print('background result not delivered: connector stopped');
          return 'dropped';
        }
      }
      if (response?.ok) {
        const parsed = connectorMessageResponseSchema.safeParse(
          await response.json().catch(() => undefined),
        );
        deps.print(
          parsed.success
            ? `background result delivered (${parsed.data.delivery})`
            : 'background result not delivered: invalid response',
        );
        return parsed.success ? 'delivered' : 'dropped';
      }
      if (sealed && (await shouldSendPlain(response))) {
        if (known) {
          deps.print(`background result not delivered yet: ${REFUSED_LINE}`);
          return 'retry';
        }
        // An ordinary chat, or a gateway too old for sealed posts: plain, exactly as before.
        content = { text };
        idempotencyKey = turn.turnId;
        sealed = false;
        attempt--;
        continue;
      }
      if (!sealed && sealTried && (await isSealRequired(response))) {
        // Sealing was refused, then the plain try was: the result waits, never dropped.
        deps.print('background result not delivered yet: chat is private');
        return 'retry';
      }
      if (!sealed && !sealTried && (await isSealRequired(response))) {
        if (!(await seal())) return 'retry';
        attempt--;
        continue;
      }
      if (response?.status === 404 && known) {
        // Never as a ring: its reason is plain.
        deps.print('background result not delivered yet: chat is private');
        return 'retry';
      }
      if (response?.status === 404) break;
      if (response !== undefined && response.status !== 429 && response.status < 500) {
        deps.print(`background result not delivered: HTTP ${response.status}`);
        return 'dropped';
      }
      const delay = DELIVERY_RETRY_MS[attempt];
      if (delay === undefined) {
        deps.print('background result not delivered yet: Twring unreachable');
        return 'retry';
      }
      if (!(await waitForRetry(delay, deps.signal))) {
        deps.print('background result not delivered: connector stopped');
        return 'dropped';
      }
    }
  }
  if (isKnownPrivate(config.e2e, agentId, turn.scope)) {
    deps.print('background result not delivered yet: chat is private');
    return 'retry';
  }
  if (channelOpen()) {
    deps.print('background result not delivered: channel open');
    return 'dropped';
  }
  // A ring would reach the computer's owner, not the person this result is for.
  if (turn.surface === 'text' || turn.scope !== undefined) {
    deps.print('background result not delivered: messages unavailable');
    return 'dropped';
  }
  try {
    const args = [
      config,
      {
        reason: firstSentence(text),
        agent: agentId,
        scope: undefined,
        ...(sessionRef !== undefined &&
          sessionRefSchema.safeParse(sessionRef).success && {
            session: sessionRef,
          }),
        wait: false,
      },
      { print: () => undefined },
    ] satisfies Parameters<typeof ringOwner>;
    const code = await (deps.ring === undefined ? ringOwner(...args) : deps.ring(...args));
    deps.print(
      code === RING_EXIT.answered
        ? 'background result delivered (ring)'
        : `background result not delivered: ring ended with code ${code}`,
    );
    return code === RING_EXIT.answered ? 'delivered' : 'dropped';
  } catch {
    deps.print('background result not delivered: ring failed');
    return 'dropped';
  }
}

/** `signal` plus a deadline. Not `AbortSignal.any`: that needs Node 20.3, and the connector runs on any Node 20. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (signal === undefined) return timeout;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted || timeout.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  timeout.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (completed: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** How long `--wait` follows one ring before giving up (the ring itself lasts 30 s). */
const WAIT_LIMIT_MS = 90_000;
const POLL_WAIT_S = 25;
/**
 * Deadline for the ring and cancel requests, and on top of the long-poll wait for each poll: a hook
 * (or a terminal) never hangs on a server that accepts the connection and then says nothing.
 */
const REQUEST_TIMEOUT_MS = 15_000;

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The team member's session this command runs in (`TWRING_SESSION_SCOPE`, set on a shared server
 * agent's process for someone other than the owner), or undefined.
 */
export function envSessionScope(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parsed = sessionScopeSchema.safeParse(env.TWRING_SESSION_SCOPE);
  return parsed.success ? parsed.data : undefined;
}

/** `options.scope` when given (even as undefined), else the environment's. */
function scopeOf(options: { scope?: string | undefined }): string | undefined {
  return 'scope' in options ? options.scope : envSessionScope();
}

export interface RingOptions {
  reason: string;
  /** A team member's session; defaults to `TWRING_SESSION_SCOPE`. */
  scope?: string | undefined;
  /** Local agent id; defaults to the only (or first) agent in the pairing. */
  agent?: string;
  session?: string;
  wait: boolean;
}

export interface RingDeps {
  fetch?: FetchFn;
  print: (line: string) => void;
  now?: () => number;
  /** Aborts a `--wait` (Ctrl+C): the ring is cancelled on the server. */
  signal?: AbortSignal;
  /** Keeps the new ring's id so `ring --cancel` can cancel it later. */
  remember?: (inviteId: string) => Promise<void>;
}

/** Picks the local agent that rings: `wanted`, else a single agent, else the first one. */
export function pickAgent(
  config: ConnectorConfig,
  wanted: string | undefined,
): LocalAgentConfig | undefined {
  if (wanted !== undefined) return config.agents.find((a) => a.id === wanted);
  return config.agents[0];
}

/** The header that says how soon the owner needs a message (ADR-073); older servers ignore it. */
export const urgencyHeader = (urgency: MessageUrgency | undefined): Record<string, string> =>
  urgency === undefined ? {} : { [URGENCY_HEADER]: urgency };

const sentRingSchema = z.object({ ring: messageRingSchema });
/** What to tell the agent about a sent message; an older server says nothing about the ring. */
export async function sentLine(
  response: Response | undefined,
  urgency: MessageUrgency | undefined,
): Promise<string> {
  const sent = 'Sent to your Twring chat.';
  if (urgency === undefined || urgency === 'normal') return sent;
  const parsed = sentRingSchema.safeParse(await response?.json().catch(() => undefined));
  switch (parsed.data?.ring) {
    case 'now':
      return `${sent} The phone is ringing. Do not ring again for this.`;
    case 'later':
      return `${sent} The phone rings once later if it has not been seen and rings are allowed then. Do not ring again for this.`;
    case 'no':
      return `${sent} The phone did not ring. Do not ring for this.`;
    case undefined:
      return `${sent} This server does not ring for messages yet: it was sent as an ordinary one.`;
  }
}

/** Saves an agent-initiated message in the owner's Twring chat. */
export async function sendMessage(
  config: ConnectorConfig,
  options: {
    text: string;
    agent?: string;
    scope?: string | undefined;
    urgency?: MessageUrgency | undefined;
  },
  deps: {
    print: (line: string) => void;
    fetch?: FetchFn;
    signal?: AbortSignal;
    retryMs?: readonly number[];
    /** Seals the message for a private chat; without it such a message is not sent at all. */
    store?: SealedPostOptions['store'];
  },
): Promise<number> {
  const scope = scopeOf(options);
  const agent = pickAgent(config, options.agent);
  if (agent === undefined) {
    deps.print(
      `No agent "${options.agent ?? ''}" on this computer. Paired agents: ${config.agents.map((a) => a.id).join(', ')}.`,
    );
    return MESSAGE_EXIT.error;
  }
  const text = options.text.trim();
  if (text === '') {
    deps.print('Say what to send, e.g. twring-connect message "The nightly backup finished."');
    return MESSAGE_EXIT.error;
  }
  if (text.length > MAX_STORED_AGENT_MESSAGE_CHARS) {
    deps.print(`The message is too long (maximum ${MAX_STORED_AGENT_MESSAGE_CHARS} characters).`);
    return MESSAGE_EXIT.error;
  }
  const server = checkServerUrl(config.server);
  const refusal = async (res: Response) => {
    const parsed = errorResponseSchema.safeParse(await res.json().catch(() => undefined));
    return parsed.success
      ? parsed.data.error.message
      : `Could not send the message (HTTP ${res.status}).`;
  };
  // One key for every retry of this send, so a retry never makes a second message.
  const idempotencyKey = randomUUID();
  const retryMs = deps.retryMs ?? [1_000, 5_000, 30_000];
  let sealedBody: string | undefined;
  /** Sealing was tried (or is not possible): a plain post is final, never sealed afterwards. */
  let sealTried = false;
  let known = false;
  const seal = async (): Promise<number | undefined> => {
    sealTried = true;
    try {
      if (deps.store === undefined) throw new PrivatePostError('private_post_unpaired', '');
      const post = await sealedPost({
        store: deps.store,
        config,
        localAgent: agent.id,
        text,
        paths: [],
        server,
        token: config.token,
        sessionScope: scope,
        ...(deps.signal !== undefined && { signal: deps.signal }),
      });
      known = post.private;
      sealedBody = JSON.stringify({
        local_agent: agent.id,
        sealed: post.sealed,
        origin: 'agent',
        ...(scope !== undefined && { session_scope: scope }),
      });
      return undefined;
    } catch (error) {
      if (!(error instanceof PrivatePostError)) throw error;
      if (error.code === 'not_private') return undefined;
      deps.print(error.code === 'private_post_unpaired' ? UNPAIRED_LINE : error.message);
      return MESSAGE_EXIT.error;
    }
  };
  // A computer with a trusted phone seals first, so nothing plain reaches a private chat.
  if (sealsFirst(config, agent.id, scope)) {
    const failed = await seal();
    if (failed !== undefined) return failed;
  }
  for (let attempt = 0; ; attempt++) {
    if (deps.signal?.aborted) {
      deps.print('Message sending cancelled.');
      return MESSAGE_EXIT.error;
    }
    let response: Response | undefined;
    try {
      response = await (deps.fetch ?? fetch)(apiUrl(server, '/v1/connectors/messages'), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.token}`,
          ...VERSION_HEADER,
          'content-type': 'application/json',
          'Idempotency-Key': sealedBody === undefined ? idempotencyKey : `${idempotencyKey}:sealed`,
          ...(sealedBody === undefined && CAN_SEAL),
          ...urgencyHeader(options.urgency),
        },
        body:
          sealedBody ??
          JSON.stringify({
            local_agent: agent.id,
            text,
            origin: 'agent',
            ...(scope !== undefined && { session_scope: scope }),
          }),
        redirect: 'error',
        signal: withTimeout(deps.signal, REQUEST_TIMEOUT_MS),
      });
    } catch {
      if (deps.signal?.aborted) {
        deps.print('Message sending cancelled.');
        return MESSAGE_EXIT.error;
      }
    }
    if (sealedBody !== undefined && (await shouldSendPlain(response))) {
      if (known) {
        deps.print(REFUSED_LINE);
        return MESSAGE_EXIT.error;
      }
      // An ordinary chat, or a gateway too old for sealed posts: plain, exactly as before.
      sealedBody = undefined;
      attempt--;
      continue;
    }
    if (sealedBody === undefined && !sealTried && (await isSealRequired(response))) {
      const failed = await seal();
      if (failed !== undefined) return failed;
      attempt--;
      continue;
    }
    if (response?.status === 200 || response?.status === 201) {
      deps.print(await sentLine(response, options.urgency));
      return MESSAGE_EXIT.sent;
    }
    if (response?.status === 404) {
      if (known) {
        // Not "use ring instead": a ring's reason is plain.
        deps.print('Not sent. This chat is private, and the server could not take it sealed.');
        return MESSAGE_EXIT.error;
      }
      deps.print(
        "This Twring server can't take messages yet, or this agent isn't saved there. Use ring instead.",
      );
      return MESSAGE_EXIT.error;
    }
    if (response !== undefined && response.status !== 429 && response.status < 500) {
      deps.print(await refusal(response));
      return MESSAGE_EXIT.error;
    }
    const delay = retryMs[attempt];
    if (delay === undefined) {
      deps.print(
        response === undefined
          ? `Could not reach ${server.origin}. Check your internet connection.`
          : await refusal(response),
      );
      return MESSAGE_EXIT.error;
    }
    if (!(await waitForRetry(delay, deps.signal))) {
      deps.print('Message sending cancelled.');
      return MESSAGE_EXIT.error;
    }
  }
}

async function errorMessage(res: Response): Promise<{ code?: string; message: string }> {
  const parsed = errorResponseSchema.safeParse(await res.json().catch(() => undefined));
  return parsed.success
    ? { code: parsed.data.error.code, message: parsed.data.error.message }
    : { message: `The server refused the ring (HTTP ${res.status}).` };
}

function outcomeLine(status: InviteStatus, note: string | undefined): string {
  switch (status) {
    case 'answered':
      return 'Answered';
    case 'declined':
      return note === undefined ? 'Declined' : `Declined: ${note}`;
    case 'missed':
      return 'Missed: left a voicemail';
    case 'cancelled':
      return 'Cancelled';
    case 'pending':
      return 'Still ringing';
  }
}

/** Rings the owner. Resolves the process exit code. */
export async function ringOwner(
  config: ConnectorConfig,
  options: RingOptions,
  deps: RingDeps,
): Promise<number> {
  const doFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const server = checkServerUrl(config.server);
  const headers = {
    authorization: `Bearer ${config.token}`,
    ...VERSION_HEADER,
    'content-type': 'application/json',
  };
  const agent = pickAgent(config, options.agent);
  if (agent === undefined) {
    deps.print(
      `No agent "${options.agent ?? ''}" on this computer. Paired agents: ${config.agents.map((a) => a.id).join(', ')}.`,
    );
    return RING_EXIT.error;
  }
  const reason = truncateRingText(sanitizeRingText(options.reason), 140);
  if (reason === '') {
    deps.print('Say why you are ringing, e.g. twring-connect ring "The build finished".');
    return RING_EXIT.error;
  }
  const session =
    options.session !== undefined && sessionRefSchema.safeParse(options.session).success
      ? options.session
      : undefined;
  const scope = scopeOf(options);
  // A team member's session is never rung into for the owner.
  if (scope === undefined && session !== undefined && scopeOfSessionRef(configDir(), session)) {
    deps.print('That session belongs to someone else on this Twring server. Not rung.');
    return RING_EXIT.error;
  }
  const scopeQuery = scope === undefined ? '' : `session_scope=${scope}`;

  let res: Response;
  try {
    res = await doFetch(apiUrl(server, '/v1/connectors/ring'), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        local_agent: agent.id,
        reason,
        ...(session !== undefined && { session_ref: session }),
        ...(scope !== undefined && { session_scope: scope }),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    deps.print(`Could not reach ${server.origin}. Check your internet connection.`);
    return RING_EXIT.error;
  }
  if (!res.ok) {
    const { code, message } = await errorMessage(res);
    deps.print(message);
    if (code === 'no_minutes') return RING_EXIT.no_minutes;
    return res.status === 409 || res.status === 404 ? RING_EXIT.refused : RING_EXIT.error;
  }
  const ring = ringResponseSchema.safeParse(await res.json().catch(() => undefined));
  if (!ring.success) {
    deps.print('The server answered the ring in a way this version does not understand.');
    return RING_EXIT.error;
  }
  await deps.remember?.(ring.data.invite_id).catch(() => undefined);
  deps.print('Ringing…');
  if (!options.wait) return 0;

  const baseStatusUrl = apiUrl(server, `/v1/connectors/ring/${ring.data.invite_id}`);
  const statusUrl = scopeQuery === '' ? baseStatusUrl : `${baseStatusUrl}?${scopeQuery}`;
  /**
   * Cancels the ring and says how it actually ended: the owner may have answered or declined just
   * before Ctrl+C, and DELETE then reports that instead. Unknown (offline, odd reply) = cancelled.
   */
  type Ended = { status: Exclude<InviteStatus, 'pending'>; note?: string | undefined };
  const cancel = async (): Promise<Ended> => {
    try {
      const res = await doFetch(statusUrl, {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const parsed = ringStatusResponseSchema.safeParse(await res.json().catch(() => undefined));
      if (res.ok && parsed.success) {
        const { status, note } = parsed.data;
        if (status !== 'pending') return { status, note };
      }
    } catch {
      // Fall through: the ring expires on its own.
    }
    return { status: 'cancelled' };
  };
  const aborted = (): boolean => deps.signal?.aborted === true;
  const deadline = now() + WAIT_LIMIT_MS;
  while (now() < deadline) {
    if (aborted()) {
      const ended = await cancel();
      deps.print(outcomeLine(ended.status, ended.note));
      return RING_EXIT[ended.status];
    }
    let poll: Response;
    const pollDeadline = AbortSignal.timeout(POLL_WAIT_S * 1000 + REQUEST_TIMEOUT_MS);
    try {
      poll = await doFetch(`${statusUrl}${scopeQuery === '' ? '?' : '&'}wait=${POLL_WAIT_S}`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal:
          deps.signal === undefined ? pollDeadline : AbortSignal.any([deps.signal, pollDeadline]),
      });
    } catch {
      if (aborted()) continue;
      deps.print('Lost the connection while ringing.');
      return RING_EXIT.error;
    }
    if (!poll.ok) {
      deps.print((await errorMessage(poll)).message);
      return RING_EXIT.error;
    }
    const status = ringStatusResponseSchema.safeParse(await poll.json().catch(() => undefined));
    if (!status.success) {
      deps.print('The server answered in a way this version does not understand.');
      return RING_EXIT.error;
    }
    if (status.data.status === 'pending') continue;
    deps.print(outcomeLine(status.data.status, status.data.note));
    return RING_EXIT[status.data.status];
  }
  deps.print('Still ringing; stopped waiting.');
  return RING_EXIT.error;
}

/**
 * `ring --cancel`: cancels this computer's last ring if it is still ringing, and says how it
 * ended otherwise. Exit 0 once the ring is over; the ring is kept when the server could not be
 * reached, so the agent can try again.
 */
export async function cancelLastRing(
  config: ConnectorConfig,
  deps: {
    fetch?: FetchFn;
    print: (line: string) => void;
    lastRing: () => Promise<string | undefined>;
    forget: () => Promise<void>;
    scope?: string | undefined;
  },
): Promise<number> {
  const scope = scopeOf(deps);
  const inviteId = await deps.lastRing();
  if (inviteId === undefined) {
    deps.print('No ring to cancel.');
    return RING_EXIT.refused;
  }
  const doFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const server = checkServerUrl(config.server);
  let res: Response;
  try {
    const url = apiUrl(server, `/v1/connectors/ring/${inviteId}`);
    res = await doFetch(scope === undefined ? url : `${url}?session_scope=${scope}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${config.token}`, ...VERSION_HEADER },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    deps.print(`Could not reach ${server.origin}. Check your internet connection.`);
    return RING_EXIT.error;
  }
  if (res.status === 404) {
    await deps.forget().catch(() => undefined);
    deps.print('No ring to cancel.');
    return RING_EXIT.refused;
  }
  if (!res.ok) {
    deps.print((await errorMessage(res)).message);
    return RING_EXIT.error;
  }
  const parsed = ringStatusResponseSchema.safeParse(await res.json().catch(() => undefined));
  if (!parsed.success) {
    deps.print('The server answered in a way this version does not understand.');
    return RING_EXIT.error;
  }
  await deps.forget().catch(() => undefined);
  const { status, note } = parsed.data;
  deps.print(outcomeLine(status === 'pending' ? 'cancelled' : status, note));
  return 0;
}

const TOOL_OUTCOMES: Partial<Record<number, string>> = {
  [RING_EXIT.declined]: 'declined',
  [RING_EXIT.missed]: 'missed',
  [RING_EXIT.cancelled]: 'cancelled',
};

/**
 * Rings for the local MCP tool and returns its one-line result. A refusal keeps the reason the
 * server gave (Do Not Disturb, quiet hours, already ringing, the hourly limit) so the agent can
 * tell the owner another way instead of retrying.
 */
export async function ringForTool(
  config: ConnectorConfig,
  options: RingOptions,
  deps: Omit<RingDeps, 'print'> = {},
): Promise<string> {
  const lines: string[] = [];
  const code = await ringOwner(config, options, { ...deps, print: (line) => lines.push(line) });
  if (code === RING_EXIT.answered) return options.wait ? 'answered' : 'ringing';
  if (code === RING_EXIT.refused || code === RING_EXIT.no_minutes) {
    const reason = lines.at(-1)?.trim();
    return reason ? `refused: ${reason}` : 'refused';
  }
  const outcome = TOOL_OUTCOMES[code];
  if (outcome === undefined)
    throw new Error('Could not ring your phone. Check the Twring connection.');
  return outcome;
}
