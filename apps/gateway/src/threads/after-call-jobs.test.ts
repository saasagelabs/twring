import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { afterEach, describe, expect, it } from 'vitest';

import { flushMicrotasks, ManualScheduler, recordingLogger } from '../calls/testing';
import type { AgentRecord } from '../store/repositories';

import {
  AFTER_CALL_BUSY_LOOK_MS,
  AFTER_CALL_BUSY_MAX_MS,
  AFTER_CALL_DELAY_MS,
  AFTER_CALL_LOOK_MS,
  AFTER_CALL_OFFLINE_MAX_MS,
  AFTER_CALL_RECOVER_MS,
  AfterCallJobs,
} from './after-call-jobs';
import type { AfterCallSent } from './service';

/** The timers and looks of `AfterCallJobs` (ADR-084), over stand-ins for the chat and the agent. */

const A = `agt_${'a'.repeat(20)}`;
const B = `agt_${'b'.repeat(20)}`;
const call = (callId: string, agentId = A, ownerId = 'u1') => ({ ownerId, agentId, callId });

const open: AfterCallJobs[] = [];
afterEach(async () => {
  for (const jobs of open.splice(0)) {
    jobs.close();
    await jobs.idle();
  }
});

function setup() {
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const state = {
    exists: true,
    protocol: 'cord-connector' as AgentRecord['protocol'],
    shared: false,
    onCall: false,
    status: 'online' as 'online' | 'offline' | 'agent_missing',
    open: 1 as number | 'private',
    busy: undefined as boolean | undefined,
    connect: () => Promise.resolve(),
    answer: undefined as AfterCallSent | undefined,
    left: [] as { userId: string; agentId: string; callId: string; endedAt: string }[],
    opened: 0,
    closed: 0,
    turns: 0,
  };
  const sent: { agentId: string; callIds: string[] }[] = [];
  const adapter = (): TwringAgentAdapter => ({
    name: 'fake',
    capabilities: {} as TwringAgentAdapter['capabilities'],
    busy: state.busy,
    connect: () => {
      state.opened += 1;
      return state.connect();
    },
    sendTurn: () => {
      state.turns += 1;
      throw new Error('no turn');
    },
    close: () => {
      state.closed += 1;
      return Promise.resolve();
    },
  });
  const jobs = new AfterCallJobs({
    threads: {
      callsLeftOpen: () => state.left,
      openAfterCall: () => state.open,
      sendAfterCall: (_userId, agentId, callIds, wanted) => {
        if (!wanted()) return Promise.resolve({ kind: 'moved_on' });
        if (state.answer) return Promise.resolve(state.answer);
        sent.push({ agentId, callIds: [...callIds] });
        return Promise.resolve({ kind: 'sent', count: 1 });
      },
    },
    agents: {
      get: (userId, id) =>
        Promise.resolve(
          state.exists
            ? ({ id, user_id: userId, protocol: state.protocol } as AgentRecord)
            : undefined,
        ),
    },
    isShared: () => Promise.resolve(state.shared),
    agentFactory: () => () => Promise.resolve(adapter()),
    computerSupports: () => true,
    agentStatus: () => state.status,
    hasLiveCallToAgent: () => state.onCall,
    scheduler,
    now: () => new Date(scheduler.now()),
    logger,
  });
  open.push(jobs);
  const pass = async (ms: number) => {
    scheduler.advance(ms);
    await jobs.idle();
  };
  const outcomes = () => logger.events.map((event) => event.fields.outcome);
  return { jobs, scheduler, logger, state, sent, pass, outcomes };
}

describe('AfterCallJobs', () => {
  it('looks 20 seconds after the call and gives the jobs once, without a turn of its own', async () => {
    const t = setup();
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS - 1);
    expect(t.sent).toEqual([]);
    await t.pass(1);
    expect(t.sent).toEqual([{ agentId: A, callIds: ['call_1'] }]);
    expect([t.state.opened, t.state.closed, t.state.turns]).toEqual([1, 1, 0]);
    expect(t.logger.events[0]!.fields).toEqual({
      event: 'after_call_jobs',
      agent_id: A,
      call_id: 'call_1',
      calls: 1,
      outcome: 'sent',
      count: 1,
    });
    await t.pass(2 * AFTER_CALL_OFFLINE_MAX_MS);
    expect(t.sent).toHaveLength(1);
    expect(t.scheduler.pending).toBe(0);
  });

  it('ignores a call nobody was on', () => {
    const t = setup();
    t.jobs.callOver({ ownerId: 'u1' });
    expect(t.scheduler.pending).toBe(0);
  });

  it.each([
    ['none', { open: 0 }],
    ['private', { open: 'private' }],
    ['shared', { shared: true }],
    ['ai_app', { protocol: 'mcp-app' }],
    ['agent_gone', { exists: false }],
  ] as const)('ends with %s, and never opens a connection', async (outcome, state) => {
    const t = setup();
    Object.assign(t.state, state);
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS);
    expect(t.outcomes()).toEqual([outcome]);
    expect([t.sent, t.state.opened, t.scheduler.pending]).toEqual([[], 0, 0]);
  });

  it('takes two calls shortly after each other together', async () => {
    const t = setup();
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS - 1);
    t.jobs.callOver(call('call_2'));
    await t.pass(AFTER_CALL_DELAY_MS - 1);
    expect(t.sent).toEqual([]);
    await t.pass(1);
    expect(t.sent).toEqual([{ agentId: A, callIds: ['call_1', 'call_2'] }]);
  });

  it('waits for the end of a new call and keeps the first call', async () => {
    const t = setup();
    t.jobs.callOver(call('call_1'));
    t.state.onCall = true;
    await t.pass(2 * AFTER_CALL_OFFLINE_MAX_MS);
    expect(t.sent).toEqual([]);
    t.state.onCall = false;
    t.jobs.callOver(call('call_2'));
    await t.pass(AFTER_CALL_DELAY_MS);
    expect(t.sent).toEqual([{ agentId: A, callIds: ['call_1', 'call_2'] }]);
    await t.pass(AFTER_CALL_LOOK_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('stops a look that a newer call overtook while the agent was asked', async () => {
    const t = setup();
    let connected = () => undefined as void;
    t.state.connect = () => new Promise((resolve) => (connected = resolve));
    t.jobs.callOver(call('call_1'));
    t.scheduler.advance(AFTER_CALL_DELAY_MS);
    await flushMicrotasks();
    expect(t.state.opened).toBe(1);
    t.jobs.callOver(call('call_2'));
    connected();
    await t.jobs.idle();
    expect([t.sent, t.state.closed]).toEqual([[], 1]);
    t.state.connect = () => Promise.resolve();
    await t.pass(AFTER_CALL_DELAY_MS);
    expect(t.sent).toEqual([{ agentId: A, callIds: ['call_1', 'call_2'] }]);
  });

  it('keeps two agents and two people apart', async () => {
    const t = setup();
    t.jobs.callOver(call('call_1'));
    t.jobs.callOver(call('call_2', B));
    t.jobs.callOver(call('call_3', A, 'u2'));
    t.jobs.forget('u2');
    await t.pass(AFTER_CALL_DELAY_MS);
    expect(t.sent).toEqual([
      { agentId: A, callIds: ['call_1'] },
      { agentId: B, callIds: ['call_2'] },
    ]);
  });

  it('waits for a computer that is off, and gives up after 30 minutes', async () => {
    const t = setup();
    t.state.status = 'offline';
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS + 3 * AFTER_CALL_LOOK_MS);
    expect([t.sent, t.state.opened]).toEqual([[], 0]);
    t.state.status = 'online';
    await t.pass(AFTER_CALL_LOOK_MS);
    expect(t.sent).toHaveLength(1);

    t.state.status = 'offline';
    t.jobs.callOver(call('call_2'));
    for (let ms = 0; ms <= AFTER_CALL_OFFLINE_MAX_MS; ms += AFTER_CALL_LOOK_MS)
      await t.pass(AFTER_CALL_LOOK_MS);
    expect(t.outcomes()).toEqual(['sent', 'offline_gave_up']);
    expect([t.sent.length, t.scheduler.pending]).toEqual([1, 0]);
  });

  it('waits while the agent is busy, and gives up after 31 minutes', async () => {
    const t = setup();
    t.state.busy = true;
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS);
    await t.pass(AFTER_CALL_BUSY_LOOK_MS);
    expect([t.sent, t.state.opened, t.state.closed]).toEqual([[], 2, 2]);
    t.state.busy = false;
    await t.pass(AFTER_CALL_BUSY_LOOK_MS);
    expect(t.sent).toHaveLength(1);

    t.state.busy = true;
    t.jobs.callOver(call('call_2'));
    for (let ms = 0; ms <= AFTER_CALL_BUSY_MAX_MS; ms += AFTER_CALL_BUSY_LOOK_MS)
      await t.pass(AFTER_CALL_BUSY_LOOK_MS);
    expect(t.outcomes()).toEqual(['sent', 'busy_gave_up']);
    expect(t.scheduler.pending).toBe(0);
  });

  it('treats an agent that cannot be asked, or does not answer, as off', async () => {
    const t = setup();
    t.state.connect = () => Promise.reject(new Error('down'));
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS);
    expect([t.sent, t.state.closed]).toEqual([[], 1]);
    t.state.connect = () => new Promise(() => undefined);
    t.scheduler.advance(AFTER_CALL_LOOK_MS);
    await flushMicrotasks();
    await t.pass(10_000);
    expect([t.sent, t.state.closed]).toEqual([[], 2]);
    t.state.connect = () => Promise.resolve();
    await t.pass(AFTER_CALL_LOOK_MS);
    expect(t.sent).toHaveLength(1);
  });

  it('looks again when a call or a lost computer came in at the last moment', async () => {
    const t = setup();
    t.state.answer = { kind: 'on_call' };
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS);
    t.state.answer = { kind: 'offline' };
    await t.pass(AFTER_CALL_LOOK_MS);
    t.state.answer = undefined;
    await t.pass(AFTER_CALL_LOOK_MS);
    expect([t.sent.length, t.outcomes()]).toEqual([1, ['sent']]);
  });

  it('takes up calls after a restart a minute later, and counts from the end of the call', async () => {
    const t = setup();
    t.scheduler.advance(AFTER_CALL_OFFLINE_MAX_MS);
    t.state.left = [
      { userId: 'u1', agentId: A, callId: 'call_1', endedAt: new Date(60_000).toJSON() },
    ];
    t.jobs.recover();
    t.state.status = 'offline';
    await t.pass(AFTER_CALL_RECOVER_MS - 1);
    expect(t.outcomes()).toEqual([]);
    await t.pass(1);
    expect(t.outcomes()).toEqual(['offline_gave_up']);
  });

  it('waits for nothing once the chat is gone or the server stops', async () => {
    const t = setup();
    t.jobs.callOver(call('call_1'));
    t.jobs.callOver(call('call_2', B));
    t.jobs.forget('u1', A);
    expect(t.scheduler.pending).toBe(1);

    // In the middle of asking the agent.
    t.state.connect = () => new Promise(() => undefined);
    t.scheduler.advance(AFTER_CALL_DELAY_MS);
    await flushMicrotasks();
    t.jobs.close();
    await t.jobs.idle();
    t.jobs.callOver(call('call_3'));
    t.jobs.recover();
    expect([t.sent, t.state.closed, t.scheduler.pending]).toEqual([[], 1, 0]);
  });

  it('swallows a failure and logs no words of it', async () => {
    const t = setup();
    Object.defineProperty(t.state, 'open', {
      get: () => {
        throw new Error('the secret title');
      },
    });
    t.jobs.callOver(call('call_1'));
    await t.pass(AFTER_CALL_DELAY_MS);
    expect(t.outcomes()).toEqual(['failed']);
    expect(JSON.stringify(t.logger.events)).not.toContain('secret');
    expect(t.scheduler.pending).toBe(0);
  });
});
