import { randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { truncateRingText } from '@twring/contracts';

import type { AgentFactory } from '../calls/agents';
import type { Scheduler } from '../calls/scheduler';
import type { AgentRecord } from '../store/repositories';

/** The most of a reply that is kept. */
export const MAX_QUIET_REPLY_CHARS = 2_000;
/** An adapter whose close hangs does not hold the caller for longer. */
const CLOSE_MS = 5_000;

const QUIET_TURN = 'turn_quiet_';

/**
 * A computer whose connection dropped during such a turn finishes it and posts the answer like any
 * other result. It was never the person's question: it must not reach their chat.
 */
export function isQuietTurn(turnId: string | undefined): boolean {
  return turnId?.startsWith(QUIET_TURN) === true;
}

export type QuietTurnResult =
  | {
      ok: true;
      /** The whole reply; messages with work in between are apart by an empty line. */
      text: string;
      /** The last of those messages: the answer itself, not "Let me check". */
      last: string;
      approvalsDenied: number;
    }
  | {
      ok: false;
      why: 'failed' | 'timeout' | 'cancelled';
      /** The agent may have the turn: it must not be sent again. */
      sent: boolean;
      approvalsDenied: number;
    };

/**
 * One typed turn that no chat shows (ADR-081): Twring asks the person's own agent something and
 * reads the reply. Never rejects. Requests for approval and questions are refused at once, files
 * are ignored, and the turn is sent at most once. The caller must not log the reply.
 */
export async function runQuietTurn(options: {
  userId: string;
  agentId: string;
  record: AgentRecord;
  agentFactory(userId: string, record: AgentRecord, control?: boolean): AgentFactory;
  text: string;
  maxMs: number;
  signal: AbortSignal;
  scheduler: Pick<Scheduler, 'setTimeout'>;
}): Promise<QuietTurnResult> {
  const { userId, agentId, record, scheduler } = options;
  const turnId = `${QUIET_TURN}${randomUUID()}`;
  const controller = new AbortController();
  let adapter: TwringAgentAdapter | undefined;
  let sent = false;
  let approvalsDenied = 0;
  let over: 'timeout' | 'cancelled' | undefined;
  const failed = (): QuietTurnResult => ({
    ok: false,
    why: over ?? 'failed',
    sent,
    approvalsDenied,
  });

  const stop = (why: 'timeout' | 'cancelled') => {
    if (over !== undefined) return;
    over = why;
    const reason = why === 'timeout' ? 'timeout' : 'superseded';
    // Before the abort: the computer then drops the turn instead of posting its result to the chat.
    if (sent) void adapter?.cancelTurn?.(turnId, reason).catch(() => undefined);
    controller.abort(new Error(reason));
  };
  const onAbort = () => stop('cancelled');
  options.signal.addEventListener('abort', onAbort, { once: true });
  const cancelTimer = scheduler.setTimeout(() => stop('timeout'), options.maxMs);
  if (options.signal.aborted) stop('cancelled');
  const stopped = new Promise<never>((_, reject) => {
    const end = () => reject(new Error('quiet_turn_stopped'));
    if (controller.signal.aborted) end();
    else controller.signal.addEventListener('abort', end, { once: true });
  });
  stopped.catch(() => undefined);
  const untilStopped = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);

  const messages: { id: string; text: string }[] = [];
  let chars = 0;
  const add = (id: string, delta: string) => {
    if (chars >= MAX_QUIET_REPLY_CHARS) return;
    let current = messages.at(-1);
    if (current?.id !== id) {
      current = { id, text: '' };
      messages.push(current);
    }
    const kept = truncateRingText(delta, MAX_QUIET_REPLY_CHARS - chars);
    current.text += kept;
    chars = kept.length < delta.length ? MAX_QUIET_REPLY_CHARS : chars + kept.length;
  };

  try {
    // A control turn: a new conversation the owner asked for waits for their own next message.
    const made = options.agentFactory(userId, record, true)(turnId);
    made.then(
      (late) => {
        if (over !== undefined && adapter === undefined) void late.close().catch(() => undefined);
      },
      () => undefined,
    );
    adapter = await untilStopped(made);
    const agent = adapter;
    await untilStopped(agent.connect({ callId: turnId, sessionId: agentId }, controller.signal));
    const at = new Date().toISOString();
    // From here the agent may have it, even if this throws.
    sent = true;
    const stream = agent.sendTurn(
      {
        callId: turnId,
        sessionId: agentId,
        turnId,
        role: 'user',
        text: options.text,
        startedAt: at,
        committedAt: at,
        surface: 'text',
      },
      controller.signal,
    );
    const events = stream[Symbol.asyncIterator]();
    for (;;) {
      const next = await untilStopped(events.next());
      if (next.done === true) return failed();
      const event = next.value;
      switch (event.type) {
        case 'text.delta':
          add(event.message_id, event.delta);
          break;
        case 'approval.required':
          approvalsDenied += 1;
          void agent.decideApproval?.(turnId, event.approval_id, 'deny').catch(() => undefined);
          break;
        case 'choice.required':
          void agent.cancelChoice?.(turnId, event.choice_id).catch(() => undefined);
          break;
        case 'error':
          return failed();
        case 'done': {
          if (event.status !== 'completed') return failed();
          const said = messages.map(({ text }) => text.trim()).filter((text) => text !== '');
          return { ok: true, text: said.join('\n\n'), last: said.at(-1) ?? '', approvalsDenied };
        }
        case 'run.started':
        case 'text.start':
        case 'text.end':
        case 'activity':
        case 'tool.start':
        case 'tool.end':
        case 'approval.resolved':
        case 'choice.resolved':
        case 'file':
          break;
        default: {
          const never: never = event;
          return never;
        }
      }
    }
  } catch {
    return failed();
  } finally {
    cancelTimer();
    options.signal.removeEventListener('abort', onAbort);
    await closeBounded(adapter, scheduler);
  }
}

/** Closes an adapter without waiting for one whose close hangs. Never rejects. */
export async function closeBounded(
  adapter: TwringAgentAdapter | undefined,
  scheduler: Pick<Scheduler, 'setTimeout'>,
): Promise<void> {
  if (adapter === undefined) return;
  await new Promise<void>((resolve) => {
    const cancel = scheduler.setTimeout(resolve, CLOSE_MS);
    void Promise.resolve(adapter.close())
      .catch(() => undefined)
      .then(() => {
        cancel();
        resolve();
      });
  });
}
