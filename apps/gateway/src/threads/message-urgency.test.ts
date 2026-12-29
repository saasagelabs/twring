import { randomBytes, randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import {
  RING_RATE_PER_AGENT_PER_HOUR,
  type AgentEvent,
  type MessageUrgency,
  type RingSettings,
  type UserTurn,
} from '@twring/contracts';
import type { PushPayload } from '@twring/push';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordingLogger } from '../calls/testing';
import { systemScheduler } from '../calls/scheduler';
import { PRIVATE_RING_REASON } from '../e2e/guard';
import { RingService } from '../ring/service';
import {
  DeviceRepository,
  InviteRepository,
  RingSettingsRepository,
  type InviteRecord,
} from '../ring/store';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { MemoryCollection } from '../store/collection';
import type { AgentRecord } from '../store/repositories';
import { ThreadService } from './service';
import { SqliteThreadStore } from './store';

/** Messages marked `normal`, `soon` or `urgent` (ADR-073), over the real ring service and store. */

const A = `agt_${'a'.repeat(20)}`;
const B = `agt_${'b'.repeat(20)}`;
const MIN = 60_000;
const SOON = 2 * MIN;
const START = new Date('2026-12-29T09:00:00.000Z');
const record = (id: string): AgentRecord => ({
  id,
  user_id: 'u1',
  name: id === A ? 'Hermes' : 'Claude',
  protocol: 'cord-connector',
  endpoint_url: 'cord-connector://con_1/hermes',
  voice_id: 'flux-aura-en',
  status: 'ready',
  created_at: START.toISOString(),
  updated_at: START.toISOString(),
});

/** Answers every typed message at once, with nothing to say. */
class Quiet implements TwringAgentAdapter {
  readonly name = 'quiet';
  readonly capabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: false,
    toolEvents: false,
    approvals: false,
    conversationResume: true,
    serverInitiatedCalls: false,
  };
  connect = () => Promise.resolve();
  // eslint-disable-next-line @typescript-eslint/require-await
  async *sendTurn(turn: UserTurn): AsyncIterable<AgentEvent> {
    yield { type: 'done', event_id: randomUUID(), turn_id: turn.turnId } as AgentEvent;
  }
  cancelTurn = () => Promise.resolve();
  close = () => Promise.resolve();
}

const open: { stop: () => void; store: SqliteThreadStore }[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(async () => {
  for (const t of open.splice(0)) {
    t.stop();
    await t.store.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Sent {
  phone: string;
  at: number;
  data: PushPayload;
}

function setup(onPush: (sent: Sent) => void = () => undefined) {
  const state = {
    /** The agents whose chat is on screen. */
    focused: new Set<string>(),
    /** The agent on the call, if any. */
    call: undefined as string | undefined,
    private: false,
    noMinutes: false,
    offline: false,
    phones: ['one', 'two'],
    agents: new Set([A, B]),
  };
  const store = new SqliteThreadStore(
    ':memory:',
    new CredentialCipher(
      messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
    ),
  );
  const sent: Sent[] = [];
  const logger = recordingLogger();
  const invites = new InviteRepository(new MemoryCollection());
  const settings = new RingSettingsRepository(new MemoryCollection());
  const devices = new DeviceRepository(new MemoryCollection());
  const start = () => {
    const ring = new RingService({
      stores: { devices, settings, invites },
      phones: () =>
        Promise.resolve(
          state.phones.map((token) => ({
            target: { token, platform: 'android' as const },
            forget: () => Promise.resolve(),
          })),
        ),
      push: {
        send: (target, data) => {
          if (state.offline) return Promise.resolve('unavailable' as never);
          const push = { phone: target.token, at: Date.now(), data };
          sent.push(push);
          onPush(push);
          return Promise.resolve('sent');
        },
      },
      requireRingPhone: true,
      inCall: () => state.call !== undefined,
      noMinutes: () => Promise.resolve(state.noMinutes),
      scheduler: systemScheduler,
      logger,
      privateChat: () => Promise.resolve(state.private),
      messageWaits: (userId, agentId, id) => store.awaitsOwner(userId, agentId, id),
      onSettled: async (invite) => {
        if (invite.status === 'pending') return;
        await service.recordRing({ ...invite, status: invite.status });
        await service.pushSettledResult(invite);
      },
    });
    const service: ThreadService = new ThreadService({
      store,
      agents: {
        get: (_user, id) => Promise.resolve(state.agents.has(id) ? record(id) : undefined),
      },
      agentFactory: () => () => Promise.resolve(new Quiet()),
      agentStatus: () => 'online',
      hasLiveCallToAgent: (_user, id) => state.call === id,
      isFocused: (_user, id) => state.focused.has(id),
      ring,
      log: logger,
      notify: () => undefined,
    });
    return { ring, service };
  };
  let running = start();
  const stop = () => {
    running.service.stop();
    running.ring.close();
  };
  const t = {
    state,
    store,
    settings,
    invites,
    logger,
    sent,
    get service() {
      return running.service;
    },
    get ring() {
      return running.ring;
    },
    stop,
    /** The process goes away and comes back over the same data. */
    restart: async () => {
      stop();
      state.call = undefined;
      running = start();
      await running.ring.recover();
    },
    post: (
      text: string,
      urgency?: MessageUrgency,
      agentId = A,
      key: string = randomUUID(),
      origin: 'agent' | 'call_turn' = 'agent',
    ) =>
      t.service.deliverResult('u1', agentId, {
        text,
        origin,
        idempotencyKey: key,
        ...(urgency !== undefined && { urgency }),
        target: { connectorId: 'con_1', localAgent: 'hermes', agentName: record(agentId).name },
      }),
    ask: (agentId = A) =>
      t.service.createConnectorApproval('u1', agentId, {
        connectorId: 'con_1',
        agentName: record(agentId).name,
        requestId: randomUUID(),
        title: 'Run the tests',
        description: 'pnpm test',
        expiresInS: 600,
      }),
    set: (change: Partial<RingSettings>) =>
      settings.put('u1', { dnd: false, quiet_hours: null, ...change }),
    readAll: async (agentId = A) => {
      const page = await store.listMessages('u1', agentId, { limit: 1 });
      const seq = page.messages.at(-1)?.seq ?? 0;
      await t.service.markRead('u1', agentId, seq);
    },
    startCall: (agentId: string) => {
      state.call = agentId;
      t.service.callStarted('u1', agentId);
    },
    endCall: async () => {
      const agentId = state.call!;
      state.call = undefined;
      await t.service.recordCall('u1', {
        kind: 'call',
        call_id: `call_${randomBytes(10).toString('hex')}`,
        agent_id: agentId,
        agent_name: record(agentId).name,
        started_at: new Date().toISOString(),
        duration_s: 5,
        outcome: 'completed',
        end_reason: 'hangup',
      } as never);
      t.ring.callEnded('u1', agentId);
    },
    of: (type: PushPayload['type'], phone = 'one') =>
      sent.filter((push) => push.data.type === type && push.phone === phone),
    rings: (phone?: string) => t.of('cord.ring', phone),
    notes: () => t.of('cord.message'),
    stops: (phone?: string) => t.of('cord.ring_cancel', phone),
  };
  open.push(t);
  return t;
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('a normal message', () => {
  it('notifies without a sound and never rings', async () => {
    const t = setup();
    expect(await t.post('The report is ready.', 'normal')).toMatchObject({
      delivery: 'push',
      ring: 'no',
    });
    await wait(40 * MIN);
    expect(t.notes()).toMatchObject([{ data: { silent: '1', preview: 'The report is ready.' } }]);
    expect(t.rings()).toEqual([]);
  });

  it('without an urgency nothing changes: a notification with sound, no `ring` in the answer', async () => {
    const t = setup();
    const sent = await t.post('The report is ready.');
    expect(sent).toMatchObject({ delivery: 'push' });
    expect(sent).not.toHaveProperty('ring');
    await wait(40 * MIN);
    expect(t.notes()).toMatchObject([{ data: { silent: '0' } }]);
    expect(t.rings()).toEqual([]);
  });
});

describe('a soon message', () => {
  it('notifies now and rings every phone once after 2 minutes, then opens the chat', async () => {
    const t = setup();
    const sent = await t.post('The build failed. See the log.', 'soon');
    expect(sent).toMatchObject({ delivery: 'push', ring: 'later' });
    expect(t.notes()).toMatchObject([{ data: { silent: '0' } }]);
    await wait(SOON - 1);
    expect(t.rings()).toEqual([]);
    await wait(1);
    expect(t.rings('one')).toMatchObject([{ data: { reason: 'The build failed.' } }]);
    expect(t.rings('two')).toHaveLength(1);
    const [invite] = await t.ring.listPending('u1');
    expect(invite).toMatchObject({ message_id: sent.messageId });
    // Answering opens the chat, not a call.
    expect(invite).not.toHaveProperty('connector_id');
    // Nobody takes it: one missed ring, no second notification, never again.
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it.each([60, 300, 600, 1800])('waits the %i seconds the owner chose', async (seconds) => {
    const t = setup();
    await t.set({ soon_ring_after_s: seconds });
    await t.post('Look.', 'soon');
    await wait(seconds * 1000 - 1);
    expect(t.rings()).toEqual([]);
    await wait(1);
    expect(t.rings()).toHaveLength(1);
  });

  it('read on another phone at 119 s: no ring', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await wait(119_000);
    await t.readAll();
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it('read while it rings: every phone stops, and no missed call or second notification', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await wait(SOON + 3_000);
    expect(t.rings()).toHaveLength(1);
    await t.readAll();
    await wait(0);
    expect(t.stops('one')).toHaveLength(1);
    expect(t.stops('two')).toHaveLength(1);
    expect(await t.ring.listPending('u1')).toEqual([]);
    expect((await t.invites.list('u1'))[0]).toMatchObject({ status: 'cancelled' });
    await wait(10 * MIN);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it('read up to an older message: the newer one still rings', async () => {
    const t = setup();
    await t.post('First.');
    await t.readAll();
    await t.post('Look.', 'soon');
    await t.service.markRead('u1', A, 1);
    await wait(SOON);
    expect(t.rings()).toHaveLength(1);
  });

  // The read lands at each step of placing the ring: it never rings, or it stops at once.
  it.each(Array.from({ length: 14 }, (_, i) => i))(
    'read in the same instant the ring starts, %i steps in: no phone goes on ringing',
    async (steps) => {
      const t = setup();
      await t.post('Look.', 'soon');
      await wait(SOON - 1);
      vi.advanceTimersByTime(1);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      await t.readAll();
      await wait(0);
      expect(await t.ring.listPending('u1')).toEqual([]);
      // A phone that got the ring got the stop after it.
      for (const phone of ['one', 'two']) {
        const types = t.sent.filter((push) => push.phone === phone).map((push) => push.data.type);
        if (types.includes('cord.ring')) expect(types.at(-1)).toBe('cord.ring_cancel');
      }
      await wait(10 * MIN);
      expect(await t.ring.listPending('u1')).toEqual([]);
      expect(t.rings().length).toBeLessThanOrEqual(1);
    },
  );

  it('answered in the chat, or with a call to that agent: no ring', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await t.service.send('u1', A, { clientId: randomUUID(), text: 'On it' });
    await wait(10 * MIN);
    await t.post('Look again.', 'soon');
    t.startCall(A);
    await wait(MIN);
    await t.endCall();
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it('writing back while it rings stops every phone', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await wait(SOON + 1_000);
    await t.service.send('u1', A, { clientId: randomUUID(), text: 'On it' });
    await wait(0);
    expect(t.stops('one')).toHaveLength(1);
    expect(t.stops('two')).toHaveLength(1);
  });

  it.each(['message', 'chat', 'agent', 'account'] as const)(
    'the %s is deleted: the wait ends, and so does a ring in progress',
    async (what) => {
      const remove = async (t: ReturnType<typeof setup>, id: string) => {
        if (what === 'message') await t.service.deleteMessage('u1', A, id);
        if (what === 'chat') await t.service.clear('u1', A);
        if (what === 'agent') await t.service.deleteAgent('u1', A);
        if (what === 'account') await t.service.deleteAllForUser('u1');
      };
      const waiting = setup();
      await remove(waiting, (await waiting.post('Look.', 'soon')).messageId);
      await wait(40 * MIN);
      expect(waiting.rings()).toEqual([]);
      const ringing = setup();
      const { messageId } = await ringing.post('Look.', 'soon');
      await wait(SOON + 1_000);
      expect(ringing.rings()).toHaveLength(1);
      await remove(ringing, messageId);
      await wait(0);
      expect(ringing.stops('one')).toHaveLength(1);
      expect(ringing.stops('two')).toHaveLength(1);
    },
  );

  it('the agent was removed some other way: no ring', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    t.state.agents.delete(A);
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it('three in a row ring once, for the newest, and not later than the first asked', async () => {
    const t = setup();
    await t.post('One.', 'soon');
    await wait(50_000);
    await t.post('Two.', 'soon');
    await wait(50_000);
    await t.post('Three.', 'soon');
    await wait(20_000);
    expect(t.rings()).toMatchObject([{ data: { reason: 'Three.' } }]);
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
  });

  it('two agents each ring once, one after the other', async () => {
    const t = setup();
    await t.post('From Hermes.', 'soon', A);
    await t.post('From Claude.', 'soon', B);
    await wait(SOON);
    expect(t.rings()).toHaveLength(1);
    await wait(2 * MIN);
    expect(t.rings().map((ring) => (ring.data as { reason: string }).reason)).toEqual([
      'From Hermes.',
      'From Claude.',
    ]);
  });

  it('chat on screen but not read: rings once it is left; a call with another agent delays it', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    t.state.focused.add(A);
    await wait(5 * MIN);
    expect(t.rings()).toEqual([]);
    t.state.focused.clear();
    t.startCall(B);
    await wait(5 * MIN);
    expect(t.rings()).toEqual([]);
    await t.endCall();
    await wait(15_000);
    expect(t.rings()).toHaveLength(1);
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
  });

  it('a newer one joins at the time first asked, not at the next look 15 seconds on', async () => {
    const t = setup();
    await t.post('One.', 'soon');
    t.state.focused.add(A);
    await wait(SOON + 5_000);
    t.state.focused.clear();
    await t.post('Two.', 'soon');
    await wait(0);
    expect(t.rings()).toMatchObject([{ data: { reason: 'Two.' } }]);
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
  });

  it('no ring can come: it says so, and nothing waits', async () => {
    const hours = (start: string, end: string) => ({
      quiet_hours: { enabled: true, start, end, tz: 'UTC' },
    });
    const refusals: ((t: ReturnType<typeof setup>) => unknown)[] = [
      (t) => t.set({ dnd: true }),
      (t) => t.set(hours('08:00', '10:00')),
      // Not quiet yet, but it will be when the ring would go out.
      (t) => t.set(hours('09:01', '10:00')),
      (t) => (t.state.phones = []),
      (t) => (t.state.noMinutes = true),
    ];
    for (const refuse of refusals) {
      vi.setSystemTime(START);
      const t = setup();
      await refuse(t);
      expect((await t.post('Look.', 'soon')).ring).toBe('no');
      await t.set({});
      t.state.phones = ['one'];
      t.state.noMinutes = false;
      await wait(40 * MIN);
      expect(t.rings()).toEqual([]);
      expect(await t.invites.list('u1')).toEqual([]);
    }
  });

  it('quiet hours that end before the wait is over: it rings then', async () => {
    const t = setup();
    await t.set({ quiet_hours: { enabled: true, start: '08:00', end: '09:01', tz: 'UTC' } });
    expect(await t.post('Look.', 'soon')).toMatchObject({ delivery: 'push', ring: 'later' });
    expect(t.notes()).toMatchObject([{ data: { silent: '1' } }]);
    await wait(SOON);
    expect(t.rings()).toHaveLength(1);
  });

  it('a call that goes on past 30 minutes: it is given up', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    t.startCall(B);
    await wait(31 * MIN);
    await t.endCall();
    await wait(10 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it('Do Not Disturb, quiet hours, no phone left or no minutes by then: no ring, not tried again', async () => {
    const stops: ((t: ReturnType<typeof setup>) => unknown)[] = [
      (t) => t.set({ dnd: true }),
      (t) => t.set({ quiet_hours: { enabled: true, start: '09:01', end: '09:30', tz: 'UTC' } }),
      (t) => (t.state.phones = []),
      (t) => (t.state.noMinutes = true),
    ];
    for (const stop of stops) {
      vi.setSystemTime(START);
      const t = setup();
      await t.post('Look.', 'soon');
      await stop(t);
      await wait(SOON + 1_000);
      await t.set({});
      t.state.phones = ['one'];
      t.state.noMinutes = false;
      await wait(40 * MIN);
      expect(t.rings()).toEqual([]);
    }
  });

  it('phones that cannot be reached: the ring ends once, with no retry loop', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    t.state.offline = true;
    await wait(40 * MIN);
    const mine = await t.invites.list('u1');
    expect(mine).toHaveLength(1);
    expect(mine[0]!.status).not.toBe('pending');
  });

  it('a restart drops the wait cleanly; one already ringing still stops when read', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await wait(MIN);
    await t.restart();
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
    await t.post('Look again.', 'soon');
    await wait(SOON + 1_000);
    await t.restart();
    await t.readAll();
    await wait(0);
    expect(t.stops('one')).toHaveLength(1);
    expect(t.stops('two')).toHaveLength(1);
  });
});

describe('an urgent message', () => {
  it('rings now in the agent words, and answering calls it', async () => {
    const t = setup();
    const sent = await t.post('The server is down. Restart it?', 'urgent');
    await wait(0);
    expect(sent).toMatchObject({ delivery: 'ring', ring: 'now' });
    expect(t.rings('two')).toMatchObject([{ data: { reason: 'The server is down.' } }]);
    expect(t.notes()).toEqual([]);
    expect((await t.ring.listPending('u1'))[0]).toMatchObject({ connector_id: 'con_1' });
    // Missed: the message is notified, as for any other ring about one.
    await wait(MIN);
    expect(t.notes()).toHaveLength(1);
    expect(t.rings()).toHaveLength(1);
  });

  it('read or answered while it rings: every phone stops', async () => {
    const t = setup();
    await t.post('Down.', 'urgent');
    await wait(1_000);
    await t.readAll();
    await wait(0);
    expect(t.stops('one')).toHaveLength(1);
    expect(t.stops('two')).toHaveLength(1);
    await wait(10 * MIN);
    expect(t.notes()).toEqual([]);
  });

  it.each(['dnd', 'quiet'] as const)(
    'never rings through %s: a silent notification',
    async (off) => {
      const t = setup();
      await t.set(
        off === 'dnd'
          ? { dnd: true }
          : { quiet_hours: { enabled: true, start: '08:00', end: '10:00', tz: 'UTC' } },
      );
      expect(await t.post('Down.', 'urgent')).toMatchObject({ delivery: 'push', ring: 'no' });
      expect(t.notes()).toMatchObject([{ data: { silent: '1' } }]);
      await wait(3 * 60 * MIN);
      expect(t.rings()).toEqual([]);
    },
  );

  it('the seventh in an hour is a notification; soon shares the same limit', async () => {
    const t = setup();
    for (let i = 0; i < RING_RATE_PER_AGENT_PER_HOUR; i++) {
      expect((await t.post(`Down ${i}.`, 'urgent')).ring).toBe('now');
      await wait(MIN);
    }
    expect(await t.post('Down again.', 'urgent')).toMatchObject({ delivery: 'push', ring: 'no' });
    await t.post('Look.', 'soon');
    await wait(10 * MIN);
    expect(t.rings()).toHaveLength(RING_RATE_PER_AGENT_PER_HOUR);
  });

  it('on a call with another agent: a notification now, one ring after the call', async () => {
    const t = setup();
    t.startCall(B);
    expect(await t.post('Down.', 'urgent')).toMatchObject({ delivery: 'push', ring: 'later' });
    await wait(MIN);
    expect(t.rings()).toEqual([]);
    await t.endCall();
    await wait(15_000);
    expect(t.rings()).toHaveLength(1);
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it.each(['read', 'answered', 'deleted'] as const)(
    'held during that call, then %s: no ring after it, and no missed call',
    async (what) => {
      const t = setup();
      t.startCall(B);
      const { messageId } = await t.post('Down.', 'urgent');
      if (what === 'read') await t.readAll();
      if (what === 'answered')
        await t.service.send('u1', A, { clientId: randomUUID(), text: 'On it' });
      if (what === 'deleted') await t.service.deleteMessage('u1', A, messageId);
      await t.endCall();
      await wait(40 * MIN);
      expect(t.rings()).toEqual([]);
      expect(t.notes()).toHaveLength(1);
    },
  );

  it('on a call with this agent, or read in its chat on screen: no ring', async () => {
    const t = setup();
    t.startCall(A);
    expect(await t.post('Down.', 'urgent')).toMatchObject({ why: 'on_call', ring: 'no' });
    expect(await t.post('Look.', 'soon')).toMatchObject({ why: 'on_call', ring: 'no' });
    await t.endCall();
    t.state.focused.add(A);
    expect(await t.post('Down.', 'urgent')).toMatchObject({ why: 'chat_open', ring: 'later' });
    await t.readAll();
    t.state.focused.clear();
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it('its chat was on screen and is left with it unread: one ring, then the notification', async () => {
    const t = setup();
    t.state.focused.add(A);
    expect(await t.post('Down. Restart?', 'urgent')).toMatchObject({
      delivery: 'none',
      why: 'chat_open',
      ring: 'later',
    });
    await wait(3 * MIN);
    expect(t.rings()).toEqual([]);
    t.state.focused.clear();
    await wait(15_000);
    expect(t.rings()).toMatchObject([{ data: { reason: 'Down.' } }]);
    expect(t.notes()).toEqual([]);
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(1);
    expect(t.notes()).toHaveLength(1);
  });

  it('its chat is on screen in Do Not Disturb: no ring, and it says so', async () => {
    const t = setup();
    await t.set({ dnd: true });
    t.state.focused.add(A);
    expect(await t.post('Down.', 'urgent')).toMatchObject({ why: 'chat_open', ring: 'no' });
    await t.set({});
    t.state.focused.clear();
    await wait(40 * MIN);
    expect(t.rings()).toEqual([]);
  });

  it.each(['urgent', 'soon'] as const)(
    'finished work marked %s only notifies someone who chose a message for it',
    async (urgency) => {
      const t = setup();
      await t.set({ after_call_result: 'message' });
      const sent = await t.post('Done.', urgency, A, 'k-1', 'call_turn');
      expect(sent).toMatchObject({ delivery: 'push', ring: 'no' });
      await wait(40 * MIN);
      expect(t.rings()).toEqual([]);
      expect(t.notes()).toHaveLength(1);
      // Only finished work: the agent's other messages ring as they say.
      expect((await t.post('Down.', 'urgent')).ring).toBe('now');
    },
  );

  it('leaves approval rings their own six an hour, and counts them in its own', async () => {
    const t = setup();
    for (let i = 0; i < RING_RATE_PER_AGENT_PER_HOUR; i++) {
      await t.post(`Down ${i}.`, 'urgent');
      await wait(MIN);
    }
    await t.ask();
    await wait(SOON);
    expect(t.rings()).toHaveLength(RING_RATE_PER_AGENT_PER_HOUR + 1);
    expect(t.rings().at(-1)).toMatchObject({ data: { reason: 'Needs your OK: Run the tests' } });
    const u = setup();
    await u.ask();
    await wait(SOON + MIN);
    expect(u.rings()).toHaveLength(1);
    for (let i = 1; i < RING_RATE_PER_AGENT_PER_HOUR; i++) {
      expect((await u.post(`Down ${i}.`, 'urgent')).ring).toBe('now');
      await wait(MIN);
    }
    expect((await u.post('Down again.', 'urgent')).ring).toBe('no');
  });

  it('takes the place of a soon message that was waiting', async () => {
    const t = setup();
    await t.post('Look.', 'soon');
    await t.post('Down.', 'urgent');
    await wait(40 * MIN);
    expect(t.rings()).toMatchObject([{ data: { reason: 'Down.' } }]);
  });

  it('the same key never rings twice, and says what the first one does', async () => {
    const t = setup();
    const again = () => t.post('Down.', 'urgent', A, 'k-1');
    const [first, second] = await Promise.all([again(), again()]);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    await wait(1_000);
    expect(await again()).toMatchObject({ created: false, delivery: 'none', ring: 'now' });
    await wait(5 * MIN);
    expect(await again()).toMatchObject({ created: false, ring: 'no' });
    expect(t.rings()).toHaveLength(1);
    await t.post('Look.', 'soon', B, 'k-2');
    expect(await t.post('Look.', 'soon', B, 'k-2')).toMatchObject({
      created: false,
      ring: 'later',
    });
    await wait(40 * MIN);
    expect(t.rings()).toHaveLength(2);
  });
});

it('a private chat keeps its urgency to itself: an ordinary message, no ring', async () => {
  const t = setup();
  vi.spyOn(t.store, 'isPrivate').mockResolvedValue(true);
  for (const urgency of ['normal', 'soon', 'urgent'] as const)
    expect((await t.post('Secret.', urgency)).ring).toBe('no');
  await wait(40 * MIN);
  expect(t.rings()).toEqual([]);
  expect(JSON.stringify(t.sent)).not.toContain('Secret');
  expect(PRIVATE_RING_REASON).not.toContain('Secret');
});

it('no message text reaches the log', async () => {
  const t = setup();
  await t.post('Zebra one.', 'soon');
  await wait(3 * MIN);
  await t.post('Zebra two.', 'urgent');
  await wait(3 * MIN);
  const lines = JSON.stringify(t.logger);
  expect(lines).toContain('result_delivered');
  expect(lines).not.toContain('Zebra');
});

/** A small seeded generator, so a failure can be run again. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const SEEDS = Number(process.env.RING_STRESS_SEEDS ?? 40);

describe('random messages, reads, replies, calls, quiet times and restarts', () => {
  it(`never rings when it should not (${SEEDS} runs)`, async () => {
    let rang = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      vi.setSystemTime(START);
      const next = random(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
      const problems: string[] = [];
      /** When each message was over: seen, answered or gone. */
      const over = new Map<string, number>();
      const alive = new Map<string, string>();
      /** Messages the agent was told have no ring. */
      const never = new Set<string>();
      let quiet = false;
      let finishedWork: 'ring' | 'message' = 'ring';
      const first = new Map<string, InviteRecord>();
      const checks: Promise<void>[] = [];
      const t = setup(({ phone, data, at }) => {
        if (phone !== 'one' || data.type !== 'cord.ring') return;
        rang++;
        if (quiet) problems.push('rang in a quiet time');
        checks.push(
          t.invites.list('u1').then((mine) => {
            const invite = mine.find((row) => row.id === data.invite_id)!;
            const id = invite.message_id!;
            if (first.has(id)) problems.push(`rang twice for ${id}`);
            first.set(id, invite);
            if (never.has(id)) problems.push(`rang for ${id}, said not to ring`);
            const ended = over.get(id);
            if (ended !== undefined && ended < at) problems.push(`rang for ${id}, already over`);
            const hour = mine.filter(
              (row) =>
                row.agent_id === invite.agent_id &&
                // An approval's ring has its own allowance.
                (invite.until_seen === true || row.until_seen !== true) &&
                Date.parse(row.created_at) > Date.parse(invite.created_at) - 60 * MIN &&
                Date.parse(row.created_at) <= Date.parse(invite.created_at),
            );
            if (hour.length > RING_RATE_PER_AGENT_PER_HOUR) problems.push('over the hourly limit');
          }),
        );
      });
      /** What is in this chat now: only that is over by what the owner does next. */
      const here = (agentId: string) => {
        const ids = [...alive].filter(([, agent]) => agent === agentId).map(([id]) => id);
        return () => {
          for (const id of ids) {
            alive.delete(id);
            over.set(id, Date.now());
          }
        };
      };
      const setQuiet = async (kind: 'off' | 'dnd' | 'hours') => {
        const clock = (ms: number) => new Date(Date.now() + ms).toISOString().slice(11, 16);
        if (kind !== 'off') quiet = true;
        finishedWork = pick(['ring', 'message'] as const);
        await t.set({
          dnd: kind === 'dnd',
          after_call_result: finishedWork,
          soon_ring_after_s: pick([60, 120, 300]),
          quiet_hours: {
            enabled: kind === 'hours',
            start: clock(-MIN),
            end: clock(12 * 60 * MIN),
            tz: 'UTC',
          },
        });
        if (kind === 'off') quiet = false;
      };
      const keys: [string, MessageUrgency | undefined, string, 'agent' | 'call_turn'][] = [];
      const steps: (() => Promise<unknown>)[] = [];
      const post = async () => {
        const again = keys.length > 0 && next() < 0.2;
        const [key, urgency, agent, origin] = again
          ? pick(keys)
          : ([
              randomUUID(),
              pick([undefined, 'normal', 'soon', 'soon', 'urgent'] as const),
              pick([A, B]),
              next() < 0.3 ? 'call_turn' : 'agent',
            ] as const);
        if (!again) keys.push([key, urgency, agent, origin]);
        const phones = t.state.phones.length;
        // Finished work with no word rings as it always did: these runs are about the words.
        const from = urgency === undefined ? 'agent' : origin;
        const sent = await t.post('Something happened.', urgency, agent, key, from);
        if (sent.created && sent.ring === 'no') never.add(sent.messageId);
        if (sent.created && sent.ring !== undefined && sent.ring !== 'no') {
          if (phones === 0) problems.push('promised a ring without a phone');
          if (origin === 'call_turn' && finishedWork === 'message')
            problems.push('promised a ring for finished work that only notifies');
        }
        if (sent.created && !over.has(sent.messageId)) {
          if (t.store.awaitsOwner('u1', agent, sent.messageId)) alive.set(sent.messageId, agent);
          else over.set(sent.messageId, Date.now());
        }
      };
      const read = async () => {
        const agent = pick([A, B]);
        const end = here(agent);
        await t.readAll(agent);
        end();
      };
      const reply = async () => {
        const agent = pick([A, B]);
        const end = here(agent);
        try {
          await t.service.send('u1', agent, { clientId: randomUUID(), text: 'ok' });
          end();
        } catch (error) {
          // Turns a restart cut off fill the queue: that reply was not taken.
          expect(error).toMatchObject({ code: 'queue_full' });
        }
      };
      const call = async () => {
        if (t.state.call !== undefined) return t.endCall();
        const agent = pick([A, B]);
        const end = here(agent);
        t.startCall(agent);
        end();
      };
      const remove = async () => {
        const [id, agent] = [...alive][0] ?? [];
        if (id === undefined) return;
        await t.service.deleteMessage('u1', agent!, id);
        alive.delete(id);
        over.set(id, Date.now());
      };
      const pickUp = async () => {
        const [invite] = await t.ring.listPending('u1');
        if (invite === undefined) return;
        if (next() < 0.5) return t.ring.decline('u1', invite.id, undefined);
        const claim = await t.ring.claimAnswer('u1', invite.id, 'phone-one');
        if (claim.kind === 'claimed') await claim.release(true);
      };
      const look = () => {
        if (t.state.focused.size > 0) t.state.focused.clear();
        else t.state.focused.add(pick([A, B]));
        return Promise.resolve();
      };
      const ask = () => t.ask(pick([A, B])).catch(() => undefined);
      steps.push(post, post, post, post, post, post, read, reply, call, remove, pickUp, look, ask);
      for (let i = 0; i < 90; i++) {
        const roll = next();
        if (quiet ? roll < 0.2 : roll < 0.02)
          await setQuiet(quiet ? 'off' : pick(['off', 'dnd', 'hours'] as const));
        else if (roll < 0.06) await t.restart();
        else if (roll < (t.state.phones.length === 0 ? 0.3 : 0.08))
          t.state.phones = t.state.phones.length === 0 ? ['one', 'two'] : [];
        else if (roll < 0.35) {
          // Two things at once, while timers fire.
          const both = Promise.all([pick(steps)(), pick(steps)()]);
          await wait(Math.floor(next() * 200));
          await both;
        } else await pick(steps)();
        await wait(next() < 0.3 ? 0 : Math.floor(next() * 75_000));
        await Promise.all(checks);
        // Whatever still rings is about a message nobody has seen.
        for (const invite of await t.ring.listPending('u1'))
          if (
            invite.until_seen === true &&
            !t.store.awaitsOwner('u1', invite.agent_id, invite.message_id!)
          )
            problems.push(`${invite.message_id!} goes on ringing after it was over`);
      }
      await Promise.all(checks);
      expect({ seed, problems }).toEqual({ seed, problems: [] });
      open.pop();
      t.stop();
      await t.store.close();
    }
    // The runs did ring: the rules above were tested on something.
    expect(rang).toBeGreaterThan(SEEDS * 5);
  }, 240_000);

  it(`rings once for every soon message, and every urgent one left unread, nothing stops (${SEEDS} runs)`, async () => {
    let expected = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      vi.setSystemTime(START);
      const next = random(seed * 7919);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
      const t = setup();
      /** The one message of each agent that should ring; `rang` once it did. */
      const waiting = new Map<string, { id: string; due: number }>();
      const should: string[] = [];
      const ringsFor = async (id: string) =>
        (await t.invites.list('u1')).filter((row) => row.message_id === id && !row.held).length;
      const settle = async () => {
        for (const [agent, item] of waiting)
          if ((await ringsFor(item.id)) > 0) {
            should.push(item.id);
            waiting.delete(agent);
          }
      };
      let soon = 0;
      for (let i = 0; i < 60; i++) {
        await settle();
        const agent = pick([A, B]);
        const roll = next();
        if (roll < 0.1 && soon < RING_RATE_PER_AGENT_PER_HOUR && t.state.call === undefined) {
          // Urgent with its chat on screen: it rings once the chat is left.
          soon++;
          t.state.focused.add(agent);
          const { messageId, ring } = await t.post('Down.', 'urgent', agent);
          expect(ring).toBe('later');
          waiting.set(agent, { id: messageId, due: Date.now() });
          await wait(Math.floor(next() * 40_000));
          t.state.focused.clear();
        } else if (roll < 0.35 && soon < RING_RATE_PER_AGENT_PER_HOUR) {
          if (t.state.call !== agent) {
            soon++;
            const { messageId } = await t.post('Look.', 'soon', agent);
            waiting.set(agent, { id: messageId, due: Date.now() + SOON });
          }
        } else if (roll < 0.55) await t.post('For later.', pick([undefined, 'normal']), agent);
        else if (roll < 0.65) {
          await t.readAll(agent);
          await wait(0);
          await settle();
          waiting.delete(agent);
        } else if (roll < 0.7) {
          await t.service.send('u1', agent, { clientId: randomUUID(), text: 'ok' });
          await wait(0);
          await settle();
          waiting.delete(agent);
        } else if (roll < 0.85) {
          // A short call or a look at the chat only puts the ring off.
          if (roll < 0.78) {
            t.startCall(agent);
            waiting.delete(agent);
            await wait(Math.floor(next() * 40_000));
            await t.endCall();
          } else {
            t.state.focused.add(agent);
            await wait(Math.floor(next() * 40_000));
            t.state.focused.clear();
          }
        }
        await wait(Math.floor(next() * 50_000));
      }
      await wait(10 * MIN);
      await settle();
      expect({ seed, left: [...waiting.values()] }).toEqual({ seed, left: [] });
      for (const id of should) expect(await ringsFor(id)).toBe(1);
      expected += should.length;
      open.pop();
      t.stop();
      await t.store.close();
    }
    expect(expected).toBeGreaterThan(SEEDS);
  }, 240_000);
});
