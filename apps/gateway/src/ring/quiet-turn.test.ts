import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { AgentEvent, UserTurn } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { flushMicrotasks, ManualScheduler } from '../calls/testing';
import type { AgentRecord } from '../store/repositories';

import { isQuietTurn, MAX_QUIET_REPLY_CHARS, runQuietTurn } from './quiet-turn';

const record = { id: 'a', user_id: 'u' } as AgentRecord;
const never = new Promise<never>(() => undefined);

function start(
  events: (turn: UserTurn) => AsyncIterable<AgentEvent>,
  over: Partial<TwringAgentAdapter> = {},
  factory?: () => Promise<TwringAgentAdapter>,
) {
  const scheduler = new ManualScheduler();
  const controller = new AbortController();
  const calls: string[] = [];
  const controls: (boolean | undefined)[] = [];
  const adapter: TwringAgentAdapter = {
    name: 'fake',
    capabilities: {} as TwringAgentAdapter['capabilities'],
    connect: () => Promise.resolve(),
    sendTurn: (turn) => {
      calls.push('send');
      return events(turn);
    },
    cancelTurn: (_id, reason) => {
      calls.push(`cancel:${reason}`);
      return Promise.resolve();
    },
    decideApproval: (_turn, id, decision) => {
      calls.push(`${decision}:${id}`);
      return Promise.resolve();
    },
    cancelChoice: (_turn, id) => {
      calls.push(`no-choice:${id}`);
      return Promise.resolve();
    },
    close: () => {
      calls.push('close');
      return Promise.resolve();
    },
    ...over,
  };
  const result = runQuietTurn({
    userId: 'u',
    agentId: 'a',
    record,
    agentFactory: (_user, _record, control) => () => {
      controls.push(control);
      return factory?.() ?? Promise.resolve(adapter);
    },
    text: 'question',
    maxMs: 1_000,
    signal: controller.signal,
    scheduler,
  });
  return { scheduler, controller, calls, controls, adapter, result };
}

const base = (turn: UserTurn) => ({ event_id: 'e', turn_id: turn.turnId });
const delta = (turn: UserTurn, text: string, id = 'm'): AgentEvent => ({
  ...base(turn),
  type: 'text.delta',
  message_id: id,
  delta: text,
});
const done = (turn: UserTurn, status: 'completed' | 'failed' = 'completed'): AgentEvent => ({
  ...base(turn),
  type: 'done',
  status,
});
async function* silent(): AsyncIterable<AgentEvent> {
  yield await never;
}

describe('runQuietTurn', () => {
  it('has a turn id that tells it from a question of the person', async () => {
    const ids: string[] = [];
    const t = start(async function* (turn) {
      ids.push(turn.turnId);
      await flushMicrotasks();
      yield done(turn);
    });
    await t.result;
    expect(ids.map(isQuietTurn)).toEqual([true]);
    expect([isQuietTurn('turn_1'), isQuietTurn(undefined)]).toEqual([false, false]);
  });

  it('sends one control turn, refuses what the agent asks, and closes', async () => {
    const t = start(async function* (turn) {
      yield {
        ...base(turn),
        type: 'approval.required',
        approval_id: 'a1',
        action: 'other',
        title: 'May I?',
      };
      yield {
        ...base(turn),
        type: 'choice.required',
        choice_id: 'c1',
        question: 'Which?',
        options: [{ id: '1', label: 'One' }] as never,
      };
      yield delta(turn, 'Let me ', 'm1');
      yield delta(turn, 'look.', 'm1');
      yield delta(turn, 'All ', 'm2');
      yield delta(turn, 'good.', 'm2');
      await Promise.resolve();
      yield done(turn);
    });
    expect(await t.result).toEqual({
      ok: true,
      text: 'Let me look.\n\nAll good.',
      last: 'All good.',
      approvalsDenied: 1,
    });
    expect(t.controls).toEqual([true]);
    expect(t.calls).toEqual(['send', 'deny:a1', 'no-choice:c1', 'close']);
    expect(t.scheduler.pending).toBe(0);
  });

  it('keeps at most 2,000 characters', async () => {
    const t = start(async function* (turn) {
      for (let i = 0; i < 5; i++) yield delta(turn, 'x'.repeat(900));
      await Promise.resolve();
      yield done(turn);
    });
    const result = await t.result;
    expect(result.ok && result.text.length).toBe(MAX_QUIET_REPLY_CHARS);
  });

  it('tells the agent to stop when the time is up, then closes', async () => {
    const t = start(silent);
    await flushMicrotasks();
    t.scheduler.advance(1_000);
    expect(await t.result).toMatchObject({ ok: false, why: 'timeout', sent: true });
    expect(t.calls).toEqual(['send', 'cancel:timeout', 'close']);
    expect(t.scheduler.pending).toBe(0);
  });

  it('stops when it is cancelled', async () => {
    const t = start(silent);
    await flushMicrotasks();
    t.controller.abort();
    expect(await t.result).toMatchObject({ ok: false, why: 'cancelled', sent: true });
    expect(t.calls).toEqual(['send', 'cancel:superseded', 'close']);
  });

  it('knows when the agent never got the turn', async () => {
    const refused = start(silent, { connect: () => Promise.reject(new Error('offline')) });
    expect(await refused.result).toMatchObject({ ok: false, why: 'failed', sent: false });
    expect(refused.calls).toEqual(['close']);
    const hanging = start(silent, { connect: () => never });
    await flushMicrotasks();
    hanging.controller.abort();
    expect(await hanging.result).toMatchObject({ ok: false, why: 'cancelled', sent: false });
    expect(hanging.calls).toEqual(['close']);
  });

  it('closes an adapter that is made after the end', async () => {
    let make!: (adapter: TwringAgentAdapter) => void;
    const t = start(silent, {}, () => new Promise((resolve) => (make = resolve)));
    t.controller.abort();
    expect(await t.result).toMatchObject({ why: 'cancelled', sent: false });
    make(t.adapter);
    await flushMicrotasks();
    expect(t.calls).toEqual(['close']);
  });

  it('does not wait for ever for an adapter that does not close', async () => {
    const t = start(
      async function* (turn) {
        await Promise.resolve();
        yield done(turn, 'failed');
      },
      { close: () => never },
    );
    await flushMicrotasks();
    t.scheduler.advance(5_000);
    expect(await t.result).toMatchObject({ ok: false, why: 'failed', sent: true });
    expect(t.scheduler.pending).toBe(0);
  });
});
