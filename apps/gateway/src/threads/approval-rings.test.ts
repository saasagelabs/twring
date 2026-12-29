import { randomBytes, randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import {
  RING_RATE_PER_AGENT_PER_HOUR,
  type AgentEvent,
  type ThreadMessage,
  type UserTurn,
} from '@twring/contracts';
import type { PushPayload } from '@twring/push';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordingLogger } from '../calls/testing';
import { systemScheduler } from '../calls/scheduler';
import { PRIVATE_RING_REASON } from '../e2e/guard';
import { RingService } from '../ring/service';
import { DeviceRepository, InviteRepository, RingSettingsRepository } from '../ring/store';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { MemoryCollection } from '../store/collection';
import type { AgentRecord } from '../store/repositories';
import { APPROVAL_RING_DELAY_MS, ApprovalRings } from './approval-rings';
import { ThreadService } from './service';
import { SqliteThreadStore } from './store';

const A = `agt_${'a'.repeat(20)}`;
const record: AgentRecord = {
  id: A,
  user_id: 'u1',
  name: 'Hermes',
  protocol: 'cord-connector',
  endpoint_url: 'cord-connector://con_1/hermes',
  voice_id: 'flux-aura-en',
  status: 'ready',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

class Driven implements TwringAgentAdapter {
  readonly name = 'driven';
  readonly capabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: true,
    toolEvents: true,
    approvals: true,
    conversationResume: true,
    serverInitiatedCalls: false,
  };
  private readonly queue: AgentEvent[] = [];
  private wake?: () => void;
  push(type: string, fields: object = {}): void {
    this.queue.push({ type, event_id: randomUUID(), turn_id: 't', ...fields } as AgentEvent);
    this.wake?.();
  }
  connect = () => Promise.resolve();
  async *sendTurn(_turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    while (!signal.aborted) {
      const item = this.queue.shift();
      if (item) yield item;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
    }
  }
  cancelTurn = () => Promise.resolve();
  decideApproval = () => Promise.resolve();
  close = () => Promise.resolve();
}

const open: { service: ThreadService; ring: RingService; store: SqliteThreadStore }[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-27T09:00:00.000Z'));
});
afterEach(async () => {
  for (const t of open.splice(0)) {
    t.service.stop();
    t.ring.close();
    await t.store.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The thread service over the real ring service; only the push itself is recorded. */
function setup() {
  const state = {
    focused: false,
    callWithAgent: false,
    inCall: false,
    private: false,
    noMinutes: false,
  };
  const store = new SqliteThreadStore(
    ':memory:',
    new CredentialCipher(
      messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
    ),
  );
  const pushes: PushPayload[] = [];
  const logger = recordingLogger();
  const invites = new InviteRepository(new MemoryCollection());
  const settings = new RingSettingsRepository(new MemoryCollection());
  const ring = new RingService({
    stores: { devices: new DeviceRepository(new MemoryCollection()), settings, invites },
    phones: () =>
      Promise.resolve([
        { target: { token: 'tok', platform: 'android' }, forget: () => Promise.resolve() },
      ]),
    push: {
      send: (_target, data) => {
        pushes.push(data);
        return Promise.resolve('sent');
      },
    },
    inCall: () => state.inCall,
    noMinutes: () => Promise.resolve(state.noMinutes),
    scheduler: systemScheduler,
    logger,
    privateChat: () => Promise.resolve(state.private),
    onSettled: async (invite) => {
      if (invite.status === 'pending') return;
      await service.recordRing({ ...invite, status: invite.status });
      await service.pushSettledResult(invite);
    },
  });
  const adapters: Driven[] = [];
  const service: ThreadService = new ThreadService({
    store,
    agents: { get: () => Promise.resolve(record) },
    agentFactory: () => () => {
      const adapter = new Driven();
      adapters.push(adapter);
      return Promise.resolve(adapter);
    },
    agentStatus: () => 'online',
    hasLiveCallToAgent: () => state.callWithAgent,
    isFocused: () => state.focused,
    ring,
    notify: () => undefined,
  });
  open.push({ service, ring, store });
  const of = (type: PushPayload['type']) => pushes.filter((p) => p.type === type);
  return {
    state,
    store,
    service,
    ring,
    settings,
    invites,
    logger,
    adapters,
    pushes,
    rings: () => of('cord.ring'),
    notes: () => of('cord.message'),
    stops: () => of('cord.ring_cancel'),
  };
}
type Setup = ReturnType<typeof setup>;
type Card = Extract<ThreadMessage, { kind: 'approval' }>;
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const messages = async (t: Setup) => (await t.store.listMessages('u1', A, { limit: 50 })).messages;
const card = async (t: Setup) => (await messages(t)).find((m): m is Card => m.kind === 'approval')!;

/** Both ways a card is made. `computer`: ADR-047's route; `turn`: inside a typed turn. */
const ROUTES = {
  turn: async (t: Setup, seconds?: number) => {
    await t.service.send('u1', A, { clientId: randomUUID(), text: 'hi' });
    await wait(0);
    t.adapters.at(-1)!.push('approval.required', {
      approval_id: 'apr-1',
      action: 'run_command',
      title: 'Run a command',
      description: 'rm -rf secret',
      ...(seconds !== undefined && { expires_in_s: seconds }),
    });
    await wait(0);
    return card(t);
  },
  computer: async (t: Setup, seconds = 600) => {
    await t.service.createConnectorApproval('u1', A, {
      connectorId: 'con_1',
      agentName: 'Hermes',
      requestId: 'apr-1',
      title: 'Run a command',
      description: 'rm -rf secret',
      expiresInS: seconds,
    });
    await wait(0);
    return card(t);
  },
};

describe.each(['turn', 'computer'] as const)('an unanswered approval rings later (%s)', (route) => {
  const ask = ROUTES[route];

  it('answered at 1:59: a notification, never a ring', async () => {
    const t = setup();
    const { id } = await ask(t);
    expect(t.notes()).toHaveLength(1);
    await wait(APPROVAL_RING_DELAY_MS - 1_000);
    expect(t.rings()).toEqual([]);
    await t.service.decideApproval('u1', A, id, 'approve');
    await wait(9 * 60_000);
    expect(t.rings()).toEqual([]);
    expect(t.notes()).toHaveLength(1);
  });

  it('unanswered: rings once at 2:00, title only, and opens the chat', async () => {
    const t = setup();
    const { id } = await ask(t);
    await wait(APPROVAL_RING_DELAY_MS);
    expect(t.rings()).toMatchObject([{ reason: 'Needs your OK: Run a command' }]);
    expect(JSON.stringify(t.pushes)).not.toContain('secret');
    const [invite] = await t.ring.listPending('u1');
    expect(invite).toMatchObject({ message_id: id });
    // No computer to call back: answering opens the chat.
    expect(invite).not.toHaveProperty('connector_id');
    await wait(7 * 60_000);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it('chat on screen at 2:00: rings once after the owner leaves it', async () => {
    const t = setup();
    t.state.focused = true;
    await ask(t);
    await wait(APPROVAL_RING_DELAY_MS + 40_000);
    expect(t.pushes).toEqual([]);
    t.state.focused = false;
    await wait(15_000);
    expect(t.rings()).toHaveLength(1);
    await wait(5 * 60_000);
    expect(t.rings()).toHaveLength(1);
  });

  it.each([
    [90, 60_000],
    [180, 90_000],
    [200, 100_000],
    [300, 120_000],
  ])('a %i s request rings after %i ms', async (seconds, at) => {
    const t = setup();
    await ask(t, seconds);
    await wait(at - 1_000);
    expect(t.rings()).toEqual([]);
    await wait(1_000);
    expect(t.rings()).toHaveLength(1);
  });

  it('never rings with under 20 s left', async () => {
    const t = setup();
    await ask(t, 60);
    await wait(61_000);
    expect(t.rings()).toEqual([]);
    const late = setup();
    late.state.focused = true;
    await ask(late, 120);
    await wait(101_000);
    late.state.focused = false;
    await wait(30_000);
    expect(late.rings()).toEqual([]);
  });

  it.each(['dnd', 'no minutes'] as const)(
    'refused (%s): no ring, no second notification, nothing later',
    async (why) => {
      const t = setup();
      await ask(t);
      if (why === 'dnd') await t.settings.put('u1', { dnd: true, quiet_hours: null });
      if (why === 'no minutes') t.state.noMinutes = true;
      await wait(APPROVAL_RING_DELAY_MS - 1_000);
      await wait(2_000);
      expect(t.rings()).toEqual([]);
      if (why === 'dnd') await t.settings.put('u1', { dnd: false, quiet_hours: null });
      t.state.noMinutes = false;
      await wait(5 * 60_000);
      expect(t.rings()).toEqual([]);
      expect(t.notes()).toHaveLength(1);
    },
  );

  it("its own agent's ring is going: no second ring straight after it", async () => {
    const t = setup();
    await ask(t);
    await wait(APPROVAL_RING_DELAY_MS - 1_000);
    await t.ring.ring({ userId: 'u1', agentId: A, agentName: 'A', reason: 'x' });
    await wait(5 * 60_000);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it("another agent's ring is going: rings once after it, with no second notification", async () => {
    const t = setup();
    await ask(t);
    await wait(APPROVAL_RING_DELAY_MS - 1_000);
    const other = { userId: 'u1', agentId: `agt_${'b'.repeat(20)}`, agentName: 'B', reason: 'x' };
    await t.ring.ring(other);
    await wait(25_000);
    expect(t.rings()).toHaveLength(1);
    await wait(25_000);
    expect(t.rings()).toHaveLength(2);
    await wait(4 * 60_000);
    expect(t.rings()).toHaveLength(2);
    expect(t.notes()).toHaveLength(1);
  });

  it.each(['inCall', 'callWithAgent'] as const)(
    'on a call at 2:00 (%s): rings once after it, and asking meanwhile leaves no trace',
    async (call) => {
      const t = setup();
      await ask(t);
      t.state[call] = true;
      const logged = t.logger.events.length;
      await wait(APPROVAL_RING_DELAY_MS + 3 * 60_000);
      expect(t.rings()).toEqual([]);
      // Nothing recorded, so nothing counts toward the hourly limit; nothing logged either.
      expect(await t.invites.list('u1')).toEqual([]);
      expect(t.logger.events).toHaveLength(logged);
      t.state[call] = false;
      await wait(15_000);
      expect(t.rings()).toHaveLength(1);
      await wait(4 * 60_000);
      expect(t.rings()).toHaveLength(1);
      expect(t.notes()).toHaveLength(1);
    },
  );

  it('settled during that call: no ring after it', async () => {
    const t = setup();
    const { id } = await ask(t);
    t.state.inCall = true;
    await wait(APPROVAL_RING_DELAY_MS + 20_000);
    await t.service.decideApproval('u1', A, id, 'deny');
    t.state.inCall = false;
    await wait(5 * 60_000);
    expect(t.rings()).toEqual([]);
  });

  it('counts toward the hourly limit of the agent, and is refused past it', async () => {
    const t = setup();
    const target = { userId: 'u1', agentId: A, agentName: 'Hermes', reason: 'Done' };
    for (let i = 0; i < RING_RATE_PER_AGENT_PER_HOUR; i++) {
      const rang = await t.ring.ring(target);
      if ('invite' in rang) await t.ring.cancel('u1', rang.invite.id);
    }
    await ask(t);
    await wait(APPROVAL_RING_DELAY_MS + 60_000);
    expect(t.rings()).toHaveLength(RING_RATE_PER_AGENT_PER_HOUR);
    expect(t.notes()).toHaveLength(1);
  });

  it('a ring error is quiet too', async () => {
    const t = setup();
    await ask(t);
    vi.spyOn(t.ring, 'ring').mockRejectedValue(new Error('disk full'));
    await wait(APPROVAL_RING_DELAY_MS + 60_000);
    expect(t.notes()).toHaveLength(1);
  });

  it('a chat made private meanwhile: the ring says nothing of the request', async () => {
    const t = setup();
    await ask(t);
    t.state.private = true;
    await wait(APPROVAL_RING_DELAY_MS);
    expect(t.rings()).toMatchObject([{ reason: PRIVATE_RING_REASON }]);
  });

  const settle: Record<string, (t: Setup, c: Card) => Promise<unknown>> = {
    allow: (t, c) => t.service.decideApproval('u1', A, c.id, 'approve'),
    deny: (t, c) => t.service.decideApproval('u1', A, c.id, 'deny'),
    'chat cleared': (t) => t.service.clear('u1', A),
    'agent deleted': (t) => t.service.deleteAgent('u1', A),
    'account deleted': (t) => t.service.deleteAllForUser('u1'),
    'card deleted': (t, c) => t.service.deleteMessage('u1', A, c.id),
    ...(route === 'computer'
      ? { withdrawn: (t, c) => t.service.cancelConnectorApproval('u1', 'con_1', c.id) }
      : {
          'computer settled': (t) => {
            t.adapters[0]!.push('approval.resolved', {
              approval_id: 'apr-1',
              decision: 'deny',
              by: 'timeout',
            });
            return Promise.resolve();
          },
          'turn ended': (t) => {
            t.adapters[0]!.push('done', { status: 'completed' });
            return Promise.resolve();
          },
          Stop: async (t) => {
            const user = (await messages(t)).find((m) => m.kind === 'user_text')!;
            await t.service.stop('u1', user.id);
          },
        }),
  };

  it.each(Object.keys(settle))('%s: before the ring, none comes', async (how) => {
    const t = setup();
    await settle[how]!(t, await ask(t));
    await wait(9 * 60_000);
    expect(t.rings()).toEqual([]);
  });

  it.each(Object.keys(settle))('%s: stops a ringing phone at once', async (how) => {
    const t = setup();
    const c = await ask(t);
    await wait(APPROVAL_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
    await settle[how]!(t, c);
    await wait(0);
    expect(t.stops()).toMatchObject([{ status: 'cancelled' }]);
    expect(await t.ring.listPending('u1')).toEqual([]);
    // Stopping it must not write into a chat that was just emptied.
    if (/cleared|agent|account/.test(how)) expect(await messages(t)).toEqual([]);
    expect(t.notes()).toHaveLength(1);
  });

  it.each(Object.keys(settle))(
    '%s: while the ring is being placed, it is taken back',
    async (how) => {
      const t = setup();
      const c = await ask(t);
      const real = t.ring.ring.bind(t.ring);
      let go: () => void = () => undefined;
      vi.spyOn(t.ring, 'ring').mockImplementation(async (target) => {
        const result = await real(target);
        await new Promise<void>((resolve) => (go = resolve));
        return result;
      });
      await wait(APPROVAL_RING_DELAY_MS);
      const settled = settle[how]!(t, c);
      await wait(0);
      go();
      await settled;
      await wait(0);
      expect(t.rings()).toHaveLength(1);
      expect(t.stops()).toMatchObject([{ status: 'cancelled' }]);
      expect(await t.ring.listPending('u1')).toEqual([]);
    },
  );

  it('expiry stops a ring that is still going', async () => {
    const t = setup();
    // Rings at 60 s with 25 left, five short of the ring's own 30 s.
    await ask(t, 85);
    await wait(84_000);
    expect(t.rings()).toHaveLength(1);
    expect(t.stops()).toEqual([]);
    await wait(1_100);
    expect(t.stops()).toMatchObject([{ status: 'cancelled' }]);
  });

  it('shutdown leaves no timer', async () => {
    const t = setup();
    await ask(t);
    t.service.stop();
    await wait(APPROVAL_RING_DELAY_MS + 60_000);
    expect(t.rings()).toEqual([]);
  });
});

it('a card already waiting is not scheduled twice', async () => {
  const ring = vi.fn(() => Promise.resolve({ refused: 'no_minutes' as const }));
  const rings = new ApprovalRings({
    ring: { ring, cancel: () => Promise.resolve(undefined) },
    focused: () => Promise.resolve(false),
    hasLiveCallToAgent: () => false,
    pending: () => Promise.resolve(true),
  });
  const waiting = await ROUTES.computer(setup());
  rings.start('u1', A, 'Hermes', waiting);
  await wait(60_000);
  rings.start('u1', A, 'Hermes', waiting);
  await wait(5 * 60_000);
  expect(ring).toHaveBeenCalledTimes(1);
});

it('an agent that rings on purpose still rings at once', async () => {
  const t = setup();
  const result = await t.ring.ring({
    userId: 'u1',
    agentId: A,
    agentName: 'Hermes',
    reason: 'Done',
  });
  expect(result).toHaveProperty('invite');
  await wait(0);
  expect(t.rings()).toHaveLength(1);
});
