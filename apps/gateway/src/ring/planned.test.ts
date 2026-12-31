import type { AgentConnectionContext, TwringAgentAdapter } from '@twring/agent-adapter';
import { AdapterError } from '@twring/agent-adapter';
import {
  connectorEndpointUrl,
  DEFAULT_RING_SETTINGS,
  type AgentEvent,
  type TurnCancelReason,
  type UserTurn,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { flushMicrotasks, ManualScheduler, recordingLogger } from '../calls/testing';
import { MemoryCollection, type Collection } from '../store/collection';
import type { AgentRecord } from '../store/repositories';

import {
  FORGET_MS,
  LATE_MS,
  NOT_RUNG_TEXT,
  PlannedRings,
  PREP_LEAD_MS,
  PREP_TURN_MAX_MS,
  plannedRingLine,
  type PlannedRingsOptions,
} from './planned';
import { PlannedRingRepository, type PlannedRingRecord } from './planned-store';
import { RingService } from './service';
import {
  DeviceRepository,
  InviteRepository,
  isHeld,
  RingSettingsRepository,
  type InviteRecord,
  type RingStores,
} from './store';

/** "Ring me tomorrow" (ADR-081): one ring at a time the person picked, at most once. */

const START = Date.parse('2027-01-01T18:00:00.000Z');
const MINUTE = 60_000;
const user = 'user-1';
const agentId = `agt_${'a'.repeat(20)}`;
const otherId = `agt_${'b'.repeat(20)}`;
const connectorId = `con_${'c'.repeat(20)}`;
const LINE = 'Your tests are green.';

function agent(id = agentId, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id,
    user_id: user,
    name: 'Claude',
    protocol: 'cord-connector',
    endpoint_url: connectorEndpointUrl(connectorId, 'claude-code'),
    voice_id: 'v',
    status: 'ok',
    created_at: new Date(START).toISOString(),
    updated_at: new Date(START).toISOString(),
    ...over,
  } as AgentRecord;
}

type Script = (turn: UserTurn, agent: FakeAgent) => AsyncIterable<AgentEvent>;
type EventBody = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, 'event_id' | 'turn_id'>
    : never
  : never;

const event = (turn: UserTurn, body: EventBody) => ({
  event_id: 'e',
  turn_id: turn.turnId,
  ...body,
});

function says(...messages: string[]): Script {
  return async function* (turn) {
    yield event(turn, { type: 'run.started' });
    for (const [i, delta] of messages.entries()) {
      yield event(turn, { type: 'text.delta', message_id: `m${i}`, delta });
      await Promise.resolve();
    }
    yield event(turn, { type: 'done', status: 'completed' });
  };
}
/** Never answers. */
const silent: Script = async function* (turn) {
  yield event(turn, { type: 'run.started' });
  await new Promise(() => undefined);
};

class FakeAgent implements TwringAgentAdapter {
  readonly name = 'fake';
  readonly capabilities = {} as TwringAgentAdapter['capabilities'];
  readonly cancels: TurnCancelReason[] = [];
  readonly decisions: string[] = [];
  closed = 0;
  constructor(
    private readonly script: Script,
    private readonly turns: UserTurn[],
    private readonly connecting: () => Promise<void>,
  ) {}
  connect(_context: AgentConnectionContext) {
    return this.connecting();
  }
  sendTurn(turn: UserTurn) {
    this.turns.push(turn);
    return this.script(turn, this);
  }
  cancelTurn(_id: string, reason: TurnCancelReason) {
    this.cancels.push(reason);
    return Promise.resolve();
  }
  decideApproval(_turn: string, _id: string, decision: 'approve' | 'deny') {
    this.decisions.push(decision);
    return Promise.resolve();
  }
  close() {
    this.closed += 1;
    return Promise.resolve();
  }
}

/** Writes can be made to fail, or to wait. */
class SlowCollection<T> implements Collection<T> {
  gate: Promise<void> | undefined;
  failing = false;
  private readonly inner = new MemoryCollection<T>();
  read() {
    return this.inner.read();
  }
  async update<R>(change: (items: readonly T[]) => { items: readonly T[]; result: R }) {
    if (this.gate) await this.gate;
    if (this.failing) throw new Error('disk full');
    return this.inner.update(change);
  }
}

const open: { planned: PlannedRings; ring: RingService }[] = [];
afterEach(async () => {
  for (const { planned, ring } of open.splice(0)) {
    planned.close();
    await planned.idle();
    ring.close();
  }
});

function world() {
  const scheduler = new ManualScheduler();
  const now = () => new Date(START + scheduler.now());
  const logger = recordingLogger();
  const rows = new SlowCollection<PlannedRingRecord>();
  const inviteRows = new SlowCollection<InviteRecord>();
  const stores: RingStores = {
    devices: new DeviceRepository(new MemoryCollection()),
    settings: new RingSettingsRepository(new MemoryCollection()),
    invites: new InviteRepository(inviteRows),
  };
  const state = {
    online: true,
    phone: true,
    noMinutes: false,
    isPrivate: false,
    linked: true,
    script: says(LINE),
    connecting: () => Promise.resolve(),
    /** The agent the person is on a call with. */
    call: undefined as string | undefined,
    pushOutcome: 'sent' as 'sent' | 'failed',
  };
  const agents = new Map<string, AgentRecord>([
    [agentId, agent()],
    [otherId, agent(otherId, { name: 'Codex' })],
  ]);
  const turns: UserTurn[] = [];
  const adapters: FakeAgent[] = [];
  const controls: (boolean | undefined)[] = [];
  const cards: { agentId: string; text: string; at: number }[] = [];
  const rests: { text: string; key: string }[] = [];
  const pushes: { type: string; at: number }[] = [];

  /** One server process on this world's data. */
  const boot = async () => {
    const ring = new RingService({
      stores,
      phones: () =>
        Promise.resolve(
          state.phone
            ? [
                {
                  target: { token: 'phone', platform: 'android' as const },
                  forget: () => Promise.resolve(),
                },
              ]
            : [],
        ),
      push: {
        send: (_target, data) => {
          pushes.push({ type: data.type, at: scheduler.now() });
          return Promise.resolve(state.pushOutcome);
        },
      },
      requireRingPhone: true,
      noMinutes: () => Promise.resolve(state.noMinutes),
      inCall: () => state.call !== undefined,
      inCallWith: (_user, id) => state.call === id,
      onSettled: (invite) => planned.ringSettled(invite),
      scheduler,
      now,
      logger,
    });
    const options: PlannedRingsOptions = {
      store: new PlannedRingRepository(rows),
      ring,
      invites: stores.invites,
      agents: {
        get: (userId, id) => Promise.resolve(userId === user ? agents.get(id) : undefined),
      },
      computerLinked: () => Promise.resolve(state.linked),
      agentFactory: (_user, _record, control) => () => {
        controls.push(control);
        const adapter = new FakeAgent(state.script, turns, state.connecting);
        adapters.push(adapter);
        return Promise.resolve(adapter);
      },
      agentStatus: () => (state.online ? 'online' : 'offline'),
      hasLiveCallToAgent: (_user, id) => state.call === id,
      isPrivate: () => Promise.resolve(state.isPrivate),
      recordUnrung: (_user, id, _name, text) => {
        cards.push({ agentId: id, text, at: scheduler.now() });
        return Promise.resolve();
      },
      deliverRest: (_user, _agent, _name, text, key) => {
        rests.push({ text, key });
        return Promise.resolve();
      },
      scheduler,
      now,
      logger,
    };
    const planned: PlannedRings = new PlannedRings(options);
    open.push({ planned, ring });
    await ring.recover();
    await planned.recover();
    return { planned, ring };
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await flushMicrotasks();
  };
  /** Time passes in small steps, so what a timer starts can finish before the next one. */
  const advance = async (ms: number, step = 5_000) => {
    await settle();
    for (let left = ms; left > 0; left -= step) {
      scheduler.advance(Math.min(step, left));
      await settle();
    }
  };
  const book = async (planned: PlannedRings, inMs = 10 * MINUTE, id = agentId) => {
    const result = await planned.plan(user, agents.get(id)!, new Date(now().getTime() + inMs));
    if ('refused' in result) throw new Error(result.refused);
    return result.planned;
  };
  const invites = () => stores.invites.list(user);
  const outcome = (name: string) =>
    logger.events.filter((e) => e.fields.event === name).map((e) => e.fields);
  return {
    scheduler,
    now,
    logger,
    rows,
    inviteRows,
    stores,
    state,
    agents,
    turns,
    adapters,
    controls,
    cards,
    rests,
    pushes,
    boot,
    settle,
    advance,
    book,
    invites,
    outcome,
  };
}

/** A world with one ring planned 10 minutes from now. */
async function planned() {
  const w = world();
  const server = await w.boot();
  await w.book(server.planned);
  return { ...w, ...server };
}
const DUE = 10 * MINUTE;
const TO_PREP = DUE - PREP_LEAD_MS;

describe('plannedRingLine', () => {
  it.each([
    ['Your build is done.', 'Your build is done.'],
    ['# **Your build** is `done`. Want the details?', 'Your build is done. Want the details?'],
    ['Good morning. The draft is ready.', 'Good morning. The draft is ready.'],
    ['Your 9 a.m. meeting moved.', 'Your 9 a.m. meeting moved.'],
    ['- First item is ready\n- Second', 'First item is ready Second'],
    ['1. The PR is merged! Next?', 'The PR is merged! Next?'],
    ['> 3 tests fail in v1.2 today', '3 tests fail in v1.2 today'],
    ['Good morning. ⟪hangup⟫', 'Good morning.'],
    ['Pay \u202e100\u202c now.', 'Pay 100 now.'],
  ])('reads %j', (reply, line) => {
    expect(plannedRingLine(reply)).toBe(line);
  });

  it('keeps the whole sentences that fit when the reply is longer', () => {
    const more = `It ${'really '.repeat(30)}works.`;
    expect(plannedRingLine(`Good morning. The draft is ready. ${more}`)).toBe(
      'Good morning. The draft is ready.',
    );
    expect(plannedRingLine(`ड्राफ़्ट तैयार है। ${more}`)).toBe('ड्राफ़्ट तैयार है।');
    expect(plannedRingLine(`下書きができました。${more}`)).toBe('下書きができました。');
  });

  it('says nothing for a reply with no words', () => {
    for (const reply of ['', '  \n', '⟪hangup⟫', '***', '...'])
      expect(plannedRingLine(reply)).toBeUndefined();
  });

  it('fits the ring, without half an emoji', () => {
    const line = plannedRingLine(`${'a'.repeat(138)}😀${'b'.repeat(200)}`)!;
    expect(line).toBe(`${'a'.repeat(138)}…`);
    expect(plannedRingLine('word '.repeat(60))!.length).toBeLessThanOrEqual(140);
  });
});

describe('a planned ring', () => {
  it('asks the agent 3 minutes before and rings at the time with its line', async () => {
    const w = await planned();
    await w.advance(TO_PREP - 5_000);
    expect(w.turns).toHaveLength(0);
    await w.advance(5_000);
    expect(w.turns).toHaveLength(1);
    expect(w.turns[0]).toMatchObject({ surface: 'text', role: 'user' });
    expect(w.turns[0]!.appFeatures).toBeUndefined();
    expect(w.controls).toEqual([true]);
    expect(w.adapters[0]!.closed).toBe(1);
    await w.advance(PREP_LEAD_MS - 5_000);
    expect(await w.invites()).toHaveLength(0);
    await w.advance(5_000);
    expect(await w.invites()).toMatchObject([
      {
        status: 'pending',
        reason: LINE,
        agent_name: 'Claude',
        connector_id: connectorId,
        local_agent: 'claude-code',
      },
    ]);
    expect(await w.rows.read()).toEqual([]);
    expect(w.outcome('planned_ring_rang')).toMatchObject([{ late_ms: 0, held: false }]);
    await w.advance(20 * MINUTE);
    expect(await w.invites()).toHaveLength(1);
    expect(w.turns).toHaveLength(1);
    expect(w.scheduler.pending).toBe(0);
  });

  it('keeps the answer after some work, not the words before it', async () => {
    const w = await planned();
    w.state.script = says('Let me check.', 'The deploy finished.');
    await w.advance(DUE);
    expect((await w.invites())[0]!.reason).toBe('The deploy finished.');
  });

  it('never logs the reply, the line or the question', async () => {
    const w = await planned();
    w.state.script = says(`${LINE} And a secret second sentence.`);
    await w.advance(DUE + MINUTE);
    const logs = JSON.stringify(w.logger.events);
    expect(logs).not.toContain('green');
    expect(logs).not.toContain('secret');
    expect(logs).not.toContain('Twring note');
    expect(w.outcome('planned_ring_prep')).toMatchObject([{ outcome: 'ok', reply_chars: 51 }]);
  });

  it('rings when a slow reply is there', async () => {
    const w = await planned();
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    w.state.script = async function* (turn) {
      await answered;
      yield* says(LINE)(turn, undefined as never);
    };
    await w.advance(DUE + 60_000);
    expect(await w.invites()).toHaveLength(0);
    answer();
    await w.settle();
    expect(await w.invites()).toMatchObject([{ status: 'pending', reason: LINE }]);
  });

  it('rings late when the computer comes back within 15 minutes', async () => {
    const w = await planned();
    w.state.online = false;
    await w.advance(DUE + 10 * MINUTE);
    expect(w.turns).toHaveLength(0);
    w.state.online = true;
    await w.advance(15_000);
    expect(w.turns).toHaveLength(1);
    expect(await w.invites()).toMatchObject([{ status: 'pending' }]);
    expect(w.cards).toEqual([]);
  });

  it('gives up on a computer that stays off, without a turn', async () => {
    const w = await planned();
    w.state.online = false;
    await w.advance(DUE + LATE_MS);
    expect(w.cards).toMatchObject([{ agentId, text: NOT_RUNG_TEXT.agent_offline }]);
    w.state.online = true;
    await w.advance(20 * MINUTE);
    expect(w.turns).toHaveLength(0);
    expect(await w.invites()).toHaveLength(0);
    expect(w.scheduler.pending).toBe(0);
  });

  it('asks again only while the agent never got the turn', async () => {
    const w = await planned();
    w.state.connecting = () =>
      Promise.reject(new AdapterError('agent_offline', { retryable: false }));
    await w.advance(TO_PREP + 30_000);
    expect(w.adapters.length).toBeGreaterThan(1);
    expect(w.turns).toHaveLength(0);
    expect((await w.rows.read())[0]!.claimed_at).toBeUndefined();
    w.state.connecting = () => Promise.resolve();
    await w.advance(PREP_LEAD_MS);
    expect(w.turns).toHaveLength(1);
    expect(await w.invites()).toHaveLength(1);
    expect(w.adapters.every((a) => a.closed === 1)).toBe(true);
  });

  it('cancels a turn that takes too long, once, and says so', async () => {
    const w = await planned();
    w.state.script = silent;
    await w.advance(TO_PREP + PREP_TURN_MAX_MS);
    expect(w.adapters[0]!.cancels).toEqual(['timeout']);
    expect(w.adapters[0]!.closed).toBe(1);
    expect(w.cards).toMatchObject([{ text: NOT_RUNG_TEXT.agent_failed }]);
    await w.advance(20 * MINUTE);
    expect(w.turns).toHaveLength(1);
    expect(await w.invites()).toHaveLength(0);
  });

  it.each<[string, Script]>([
    [
      'an error',
      async function* (turn) {
        yield event(turn, { type: 'error', code: 'agent_failed' });
        await Promise.resolve();
      },
    ],
    ['an empty reply', says('  ')],
    [
      'a stream that breaks',
      // eslint-disable-next-line require-yield -- it breaks before its first event
      async function* () {
        await Promise.resolve();
        throw new Error('socket closed');
      },
    ],
  ])('shows a card at the time, not before, for %s', async (_name, script) => {
    const w = await planned();
    w.state.script = script;
    await w.advance(DUE - 5_000);
    expect(w.cards).toEqual([]);
    await w.advance(5_000);
    expect(w.cards).toEqual([{ agentId, text: NOT_RUNG_TEXT.agent_failed, at: DUE }]);
    expect(w.turns).toHaveLength(1);
  });

  it('denies an approval at once and counts it', async () => {
    const w = await planned();
    w.state.script = async function* (turn) {
      yield event(turn, {
        type: 'approval.required',
        approval_id: 'a1',
        action: 'run_command',
        title: 'Run rm',
      });
      yield* says(LINE)(turn, undefined as never);
    };
    await w.advance(DUE);
    expect(w.adapters[0]!.decisions).toEqual(['deny']);
    expect(w.outcome('planned_ring_prep')).toMatchObject([{ approvals_denied: 1 }]);
    expect(await w.invites()).toHaveLength(1);
  });

  describe('when a ring could not come', () => {
    it.each<[keyof typeof NOT_RUNG_TEXT, (w: Awaited<ReturnType<typeof planned>>) => unknown]>([
      [
        'owner_unavailable',
        (w) => w.stores.settings.put(user, { ...DEFAULT_RING_SETTINGS, dnd: true }),
      ],
      ['no_minutes', (w) => (w.state.noMinutes = true)],
      ['no_ring_phone', (w) => (w.state.phone = false)],
      [
        'ring_rate_limited',
        async (w) => {
          for (let i = 0; i < 6; i++) {
            const result = await w.ring.ring({
              userId: user,
              agentId,
              agentName: 'Claude',
              reason: 'x',
            });
            if (!('invite' in result)) throw new Error(result.refused);
            await w.ring.cancel(user, result.invite.id);
          }
        },
      ],
    ])('%s: no turn, and one card at the time', async (why, arrange) => {
      const w = await planned();
      await arrange(w);
      const before = (await w.invites()).length;
      await w.advance(DUE + 20 * MINUTE);
      expect(w.turns).toHaveLength(0);
      expect(w.cards).toEqual([{ agentId, text: NOT_RUNG_TEXT[why], at: DUE }]);
      expect(await w.invites()).toHaveLength(before);
      expect(w.scheduler.pending).toBe(0);
    });

    it('asks after all when Do Not Disturb is turned off before the time', async () => {
      const w = await planned();
      await w.stores.settings.put(user, { ...DEFAULT_RING_SETTINGS, dnd: true });
      await w.advance(TO_PREP + MINUTE);
      await w.stores.settings.put(user, DEFAULT_RING_SETTINGS);
      await w.advance(2 * MINUTE);
      expect(await w.invites()).toHaveLength(1);
    });

    it('does not ring when Do Not Disturb came on after the turn, and keeps the reply', async () => {
      const w = await planned();
      w.state.script = says(`${LINE} ${'Two were flaky. '.repeat(10)}`.trim());
      await w.advance(TO_PREP + 5_000);
      await w.stores.settings.put(user, { ...DEFAULT_RING_SETTINGS, dnd: true });
      await w.advance(PREP_LEAD_MS);
      expect(w.cards).toMatchObject([{ text: NOT_RUNG_TEXT.owner_unavailable }]);
      expect(w.rests).toMatchObject([{ text: `${LINE} ${'Two were flaky. '.repeat(10)}`.trim() }]);
      expect(await w.invites()).toHaveLength(0);
    });

    it.each<[string, (w: Awaited<ReturnType<typeof planned>>) => unknown]>([
      ['agent_gone', (w) => w.agents.delete(agentId)],
      ['agent_gone', (w) => (w.state.linked = false)],
      ['private', (w) => (w.state.isPrivate = true)],
    ])('drops it without a word: %s', async (why, arrange) => {
      const w = await planned();
      arrange(w);
      await w.advance(DUE + MINUTE);
      expect(w.turns).toHaveLength(0);
      expect(w.cards).toEqual([]);
      expect(await w.rows.read()).toEqual([]);
      expect(w.outcome('planned_ring_dropped')).toMatchObject([{ why }]);
    });
  });

  describe('and calls', () => {
    it('is held during a call with another agent', async () => {
      const w = await planned();
      w.state.call = otherId;
      await w.advance(DUE);
      const [invite] = await w.invites();
      expect(isHeld(invite!)).toBe(true);
      expect(await w.rows.read()).toEqual([]);
      w.state.call = undefined;
      w.ring.callEnded(user, otherId);
      await w.advance(10_000);
      expect(await w.invites()).toMatchObject([{ status: 'pending', reason: LINE }]);
    });

    it('can still be cancelled while it is held', async () => {
      const w = await planned();
      w.state.call = otherId;
      await w.advance(DUE);
      await w.planned.cancel(user, agentId, 'owner');
      w.state.call = undefined;
      w.ring.callEnded(user, otherId);
      await w.advance(10_000);
      expect(await w.invites()).toMatchObject([{ status: 'cancelled' }]);
    });

    it('is dropped when the person is with this agent at the time', async () => {
      const w = await planned();
      w.state.call = agentId;
      await w.advance(DUE + MINUTE);
      expect(w.turns).toHaveLength(0);
      expect(w.cards).toEqual([]);
      expect(w.outcome('planned_ring_dropped')).toMatchObject([{ why: 'called_agent' }]);
    });

    it('gives way at once to a call that starts while the agent is asked', async () => {
      const w = await planned();
      w.state.script = silent;
      await w.advance(TO_PREP + 5_000);
      w.planned.callStarted(user, otherId);
      expect(w.adapters[0]!.cancels).toEqual([]);
      w.planned.callStarted(user, agentId);
      expect(w.adapters[0]!.cancels).toEqual(['superseded']);
      await w.advance(20 * MINUTE);
      expect(w.adapters[0]!.closed).toBe(1);
      expect(w.cards).toEqual([]);
      expect(await w.invites()).toHaveLength(0);
      expect(await w.rows.read()).toEqual([]);
    });

    it('stays planned when a call starts long before', async () => {
      const w = await planned();
      w.planned.callStarted(user, agentId);
      await w.advance(DUE);
      expect(await w.invites()).toHaveLength(1);
    });

    it('waits for another ring to end', async () => {
      const w = await planned();
      await w.advance(DUE - 10_000);
      await w.ring.ring({ userId: user, agentId: otherId, agentName: 'Codex', reason: 'first' });
      await w.advance(15_000);
      expect(await w.invites()).toHaveLength(1);
      await w.advance(MINUTE);
      expect((await w.invites()).map((i) => i.reason)).toEqual([LINE, 'first']);
      expect(w.turns).toHaveLength(1);
    });
  });

  describe('exactly once', () => {
    const cancel = (w: Awaited<ReturnType<typeof planned>>) =>
      w.planned.cancel(user, agentId, 'owner');

    it.each([
      ['before the agent is asked', TO_PREP - MINUTE, 0],
      ['after the reply', TO_PREP + MINUTE, 1],
    ])('a cancel %s ends it', async (_name, at, turns) => {
      const w = await planned();
      await w.advance(at);
      expect(await cancel(w)).toBe(1);
      await w.advance(30 * MINUTE);
      expect(w.turns).toHaveLength(turns);
      expect(await w.invites()).toHaveLength(0);
      expect(w.cards).toEqual([]);
      expect(w.scheduler.pending).toBe(0);
      expect(await cancel(w)).toBe(0);
    });

    it('a cancel stops the turn that runs', async () => {
      const w = await planned();
      w.state.script = silent;
      await w.advance(TO_PREP);
      await cancel(w);
      await w.advance(30 * MINUTE);
      expect(w.adapters[0]!.cancels).toEqual(['superseded']);
      expect(w.adapters[0]!.closed).toBe(1);
      expect(w.cards).toEqual([]);
      expect(await w.invites()).toHaveLength(0);
    });

    it('a cancel while the ring is being saved stops that ring', async () => {
      const w = await planned();
      await w.advance(DUE - 5_000);
      let go!: () => void;
      w.inviteRows.gate = new Promise((resolve) => (go = resolve));
      await w.advance(5_000);
      let done = false;
      const cancelled = cancel(w).then(() => (done = true));
      await w.settle();
      expect(done).toBe(false);
      go();
      await cancelled;
      expect(await w.invites()).toMatchObject([{ status: 'cancelled' }]);
      expect(w.cards).toEqual([]);
    });

    it('a cancel once it rings leaves the ring alone', async () => {
      const w = await planned();
      await w.advance(DUE);
      expect(await cancel(w)).toBe(0);
      expect(await w.invites()).toMatchObject([{ status: 'pending' }]);
    });

    it('a new time while the agent is asked takes its place', async () => {
      const w = await planned();
      w.state.script = silent;
      await w.advance(TO_PREP + 5_000);
      w.state.script = says(LINE);
      const moved = await w.book(w.planned, 20 * MINUTE);
      expect(await w.rows.read()).toMatchObject([{ id: moved.id }]);
      await w.advance(20 * MINUTE - 5_000);
      expect(await w.invites()).toHaveLength(0);
      await w.advance(5_000);
      expect(await w.invites()).toHaveLength(1);
      expect(w.cards).toEqual([]);
      expect(w.turns).toHaveLength(2);
    });

    it('the same time twice is one ring', async () => {
      const w = world();
      const { planned: rings } = await w.boot();
      const first = await w.book(rings);
      expect(await w.book(rings)).toEqual(first);
      await w.advance(DUE + MINUTE);
      expect(await w.invites()).toHaveLength(1);
      expect(w.outcome('planned_ring_booked')).toHaveLength(1);
    });

    it('a ring that may have been made is not tried again', async () => {
      const w = await planned();
      await w.advance(DUE - 5_000);
      w.inviteRows.failing = true;
      await w.advance(MINUTE);
      w.inviteRows.failing = false;
      await w.advance(20 * MINUTE);
      expect(await w.invites()).toHaveLength(0);
      expect(w.cards).toMatchObject([{ text: NOT_RUNG_TEXT.too_late }]);
    });
  });

  describe('across a restart', () => {
    /** Ends this process cleanly and starts another on the same data. */
    async function restart(w: Awaited<ReturnType<typeof planned>>, downMs = 0) {
      w.planned.close();
      await w.planned.idle();
      w.ring.close();
      expect(w.scheduler.pending).toBe(0);
      if (downMs > 0) await w.advance(downMs, downMs);
      return w.boot();
    }

    it('rings once at its time', async () => {
      const w = await planned();
      await w.advance(MINUTE);
      await restart(w);
      await w.advance(DUE);
      expect(w.turns).toHaveLength(1);
      expect(await w.invites()).toHaveLength(1);
    });

    it('rings a little late when the server was down at the time', async () => {
      const w = await planned();
      await restart(w, DUE + 10 * MINUTE);
      await w.advance(5_000);
      expect(await w.invites()).toMatchObject([{ status: 'pending' }]);
      expect(w.outcome('planned_ring_rang')).toMatchObject([{ late_ms: 10 * MINUTE + 5_000 }]);
    });

    it('says so when it was down for longer', async () => {
      const w = await planned();
      await restart(w, DUE + LATE_MS + MINUTE);
      await w.advance(5_000);
      expect(w.turns).toHaveLength(0);
      expect(w.cards).toMatchObject([{ text: NOT_RUNG_TEXT.too_late }]);
      expect(await w.rows.read()).toEqual([]);
    });

    it('says nothing about a ring missed more than a day ago', async () => {
      const w = await planned();
      await restart(w, DUE + FORGET_MS + MINUTE);
      await w.advance(5_000);
      expect(w.cards).toEqual([]);
      expect(await w.rows.read()).toEqual([]);
    });

    it('never asks twice: a turn cut off by the restart ends in a card at the time', async () => {
      const w = await planned();
      w.state.script = silent;
      await w.advance(TO_PREP + 5_000);
      w.state.script = says(LINE);
      await restart(w);
      await w.advance(PREP_LEAD_MS - 10_000);
      expect(w.cards).toEqual([]);
      await w.advance(20 * MINUTE);
      expect(w.turns).toHaveLength(1);
      expect(w.cards).toEqual([{ agentId, text: NOT_RUNG_TEXT.too_late, at: DUE }]);
      expect(await w.invites()).toHaveLength(0);
    });

    it('gives the claim back when the agent had not got the turn', async () => {
      const w = await planned();
      w.state.connecting = () => new Promise(() => undefined);
      await w.advance(TO_PREP);
      expect((await w.rows.read())[0]!.claimed_at).toBeDefined();
      w.state.connecting = () => Promise.resolve();
      await restart(w);
      await w.advance(PREP_LEAD_MS);
      expect(w.turns).toHaveLength(1);
      expect(await w.invites()).toHaveLength(1);
      expect(w.cards).toEqual([]);
    });

    it('a crash after it rang does not ring again', async () => {
      const w = await planned();
      await w.advance(DUE - 5_000);
      const [row] = await w.rows.read();
      await w.advance(5_000);
      // As if the process died between the ring and the removal of the row.
      await w.rows.update((items) => ({ items: [...items, row!], result: undefined }));
      await restart(w);
      await w.advance(20 * MINUTE);
      expect(await w.invites()).toHaveLength(1);
      expect(w.cards).toEqual([]);
      expect(await w.rows.read()).toEqual([]);
    });

    it('a shutdown while the ring is being saved still counts as rung', async () => {
      const w = await planned();
      await w.advance(DUE - 5_000);
      let go!: () => void;
      w.inviteRows.gate = new Promise((resolve) => (go = resolve));
      await w.advance(5_000);
      w.planned.close();
      go();
      await w.planned.idle();
      w.ring.close();
      await w.boot();
      await w.advance(20 * MINUTE);
      expect(await w.invites()).toHaveLength(1);
      expect(w.cards).toEqual([]);
      expect(w.turns).toHaveLength(1);
    });

    it('takes a booking during the shutdown up after it', async () => {
      const w = world();
      const server = await w.boot();
      server.planned.close();
      await w.book(server.planned);
      expect(w.scheduler.pending).toBe(0);
      await w.boot();
      await w.advance(DUE);
      expect(await w.invites()).toHaveLength(1);
    });
  });

  describe('a reply longer than the line', () => {
    const LONG = `${LINE} Two were flaky, so I ran them again, and both passed three times in a row after I gave the slow one a longer wait on the build machine.`;
    async function rung(reply: string) {
      const w = await planned();
      w.state.script = says(reply);
      await w.advance(DUE);
      return { ...w, invite: (await w.invites())[0]! };
    }

    it('goes to the chat once when nobody answers', async () => {
      const w = await rung(LONG);
      expect(w.invite.reason).toBe(LINE);
      expect(w.rests).toEqual([]);
      await w.advance(5 * MINUTE);
      expect(w.rests).toHaveLength(1);
      expect(w.rests[0]!.text).toBe(LONG);
      expect(w.rests[0]!.key).toMatch(/^planned:plr_/);
      expect(w.outcome('planned_ring_outcome')).toMatchObject([{ status: 'missed' }]);
    });

    it('goes to the chat after a decline', async () => {
      const w = await rung(LONG);
      await w.ring.decline(user, w.invite.id, 'later');
      expect(w.rests).toHaveLength(1);
    });

    it('does not when the ring is answered', async () => {
      const w = await rung(LONG);
      const claim = await w.ring.claimAnswer(user, w.invite.id);
      if (claim.kind !== 'claimed') throw new Error(claim.kind);
      await claim.release(true);
      await w.advance(5 * MINUTE);
      expect(w.rests).toEqual([]);
      expect(w.outcome('planned_ring_outcome')).toMatchObject([{ status: 'answered' }]);
    });

    it('does not when the line was all of it, or the chat became private', async () => {
      const short = await rung(`**${LINE}**`);
      await short.advance(5 * MINUTE);
      expect(short.rests).toEqual([]);
      const secret = await rung(LONG);
      secret.state.isPrivate = true;
      await secret.advance(5 * MINUTE);
      expect(secret.rests).toEqual([]);
    });

    it('goes to the chat when the ring reached no phone', async () => {
      const w = await planned();
      w.state.script = says(LONG);
      w.state.pushOutcome = 'failed';
      await w.advance(DUE + 5_000);
      expect(await w.invites()).toMatchObject([{ status: 'declined' }]);
      expect(w.rests).toHaveLength(1);
    });
  });

  it('plans at most five, and deletes only its own person’s', async () => {
    const w = world();
    const { planned: rings } = await w.boot();
    for (let i = 0; i < 6; i++) {
      const id = `agt_${'cdefgh'[i]!.repeat(20)}`;
      w.agents.set(id, agent(id));
      const result = await rings.plan(user, agent(id), new Date(START + DUE));
      if (i < 5) expect(result).toHaveProperty('planned');
      else expect(result).toEqual({ refused: 'limit' });
    }
    expect(await rings.cancel('someone-else', undefined, 'data_deleted')).toBe(0);
    expect(await rings.cancel(user, undefined, 'data_deleted')).toBe(5);
    expect(w.scheduler.pending).toBe(0);
    await w.advance(DUE + MINUTE);
    expect(await w.invites()).toHaveLength(0);
  });
});
