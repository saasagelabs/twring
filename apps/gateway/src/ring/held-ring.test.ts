import {
  callHistoryResponseSchema,
  createCallResponseSchema,
  errorResponseSchema,
  ringStatusResponseSchema,
  type CallHistoryItem,
} from '@twring/contracts';
import type { PushPayload } from '@twring/push';
import { afterEach, describe, expect, it } from 'vitest';

import { flushMicrotasks, ManualScheduler, recordingLogger } from '../calls/testing';
import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { PRIVATE_RING_REASON } from '../e2e/guard';
import { MemoryCollection, type Collection } from '../store/collection';

import {
  HELD_RING_DELAY_MS,
  HELD_RING_MAX_AGE_MS,
  HELD_RING_RETRY_MS,
  RingService,
  type RingTarget,
} from './service';
import {
  DeviceRepository,
  inviteRecordSchema,
  InviteRepository,
  isHeld,
  neverRang,
  RingSettingsRepository,
  type InviteRecord,
  type RingStores,
} from './store';

/** A ring during another call is held and rings once after it (ADR-063). */

const START = Date.parse('2026-10-01T09:00:00.000Z');
const agentA = `agt_${'a'.repeat(20)}`;
const agentB = `agt_${'b'.repeat(20)}`;
const agentC = `agt_${'c'.repeat(20)}`;
const agentD = `agt_${'d'.repeat(20)}`;

/** An invite list whose writes can be made to fail. */
class FlakyCollection implements Collection<InviteRecord> {
  failing = false;
  private readonly inner = new MemoryCollection<InviteRecord>();
  read() {
    return this.inner.read();
  }
  update<R>(
    change: (items: readonly InviteRecord[]) => { items: readonly InviteRecord[]; result: R },
  ) {
    return this.failing ? Promise.reject<R>(new Error('disk full')) : this.inner.update(change);
  }
}

const services: RingService[] = [];
const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.close();
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

function setup(
  options: {
    rows?: Collection<InviteRecord>;
    stores?: RingStores;
    newInviteId?: () => string;
  } = {},
) {
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const pushes: { userId: string; data: PushPayload }[] = [];
  const history: { userId: string; item: CallHistoryItem }[] = [];
  const settled: InviteRecord[] = [];
  /** user -> the agent they are on a call with. */
  const calls = new Map<string, string>();
  /** Users whose call is still connecting: live, but nobody on it. */
  const connecting = new Set<string>();
  const state = {
    ms: START,
    isPrivate: false,
    noMinutes: false,
    phone: true,
    pushFails: false,
    /** Runs while the release checks whether the phone may ring. */
    onMinutes: undefined as (() => void) | undefined,
  };
  const stores: RingStores = options.stores ?? {
    devices: new DeviceRepository(new MemoryCollection()),
    settings: new RingSettingsRepository(new MemoryCollection()),
    invites: new InviteRepository(options.rows ?? new MemoryCollection()),
  };
  const service = new RingService({
    stores,
    phones: (userId) =>
      Promise.resolve(
        state.phone
          ? [
              {
                target: { token: userId, platform: 'android' as const },
                forget: () => Promise.resolve(),
              },
            ]
          : [],
      ),
    push: {
      send: (target, data) => {
        if (state.pushFails) return Promise.reject(new Error('push down'));
        pushes.push({ userId: target.token, data });
        return Promise.resolve('sent');
      },
    },
    requireRingPhone: true,
    history: {
      record: (userId, item) => {
        history.push({ userId, item });
        return Promise.resolve();
      },
      list: () => Promise.resolve([]),
      delete: () => Promise.resolve(false),
      deleteAllForUser: () => Promise.resolve(0),
      usageRollup: () => Promise.resolve([]),
    },
    privateChat: () => Promise.resolve(state.isPrivate),
    noMinutes: () => {
      state.onMinutes?.();
      return Promise.resolve(state.noMinutes);
    },
    inCall: (userId) => calls.has(userId) && !connecting.has(userId),
    hasLiveCall: (userId) => calls.has(userId),
    inCallWith: (userId, agentId) => calls.get(userId) === agentId,
    onSettled: (invite) => {
      settled.push(invite);
      return Promise.resolve();
    },
    scheduler,
    logger,
    now: () => new Date(state.ms),
    ...(options.newInviteId && { newInviteId: options.newInviteId }),
  });
  services.push(service);
  const target = (agentId: string, extra: Partial<RingTarget> = {}): RingTarget => ({
    userId: 'alice',
    connectorId: 'con_test',
    localAgent: 'claude-code',
    agentId,
    agentName: 'Agent',
    reason: 'The secret build failed',
    hold: true,
    ...extra,
  });
  return {
    service,
    stores,
    scheduler,
    logger,
    pushes,
    history,
    settled,
    calls,
    connecting,
    state,
    rings: () => pushes.filter((p) => p.data.type === 'cord.ring'),
    target,
    async hold(agentId: string, extra?: Partial<RingTarget>): Promise<InviteRecord> {
      const result = await service.ring(target(agentId, extra));
      if (!('refused' in result) || result.held === undefined) throw new Error('not held');
      state.ms += 1_000;
      return result.held;
    },
    end(userId = 'alice') {
      const agentId = calls.get(userId);
      calls.delete(userId);
      connecting.delete(userId);
      service.callEnded(userId, agentId);
    },
    async pass(ms: number) {
      state.ms += ms;
      scheduler.advance(ms);
      await service.idle();
    },
    row: async (id: string, userId = 'alice') => {
      const row = await stores.invites.get(userId, id);
      if (row === undefined) throw new Error('no such invite');
      return row;
    },
  };
}

describe('holding a ring', () => {
  it('keeps the ring without pushing it, and it is not a ring that is going', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    await t.service.idle();
    expect(isHeld(await t.row(held.id))).toBe(true);
    expect(t.pushes).toEqual([]);
    expect(await t.service.listPending('alice')).toEqual([]);
    expect(await t.service.preflight('alice')).toBe('owner_busy');
    t.calls.delete('alice');
    // Neither preflight nor an ordinary ring sees it as pending.
    expect(await t.service.preflight('alice')).toBeUndefined();
    expect('invite' in (await t.service.ring(t.target(agentC)))).toBe(true);
    expect(await t.service.claimAnswer('alice', held.id)).toEqual({ kind: 'expired' });
    expect(await t.service.decline('alice', held.id, undefined)).toEqual({ error: 'expired' });
  });

  it('never holds a ring from the agent on the call, nor one that did not ask to be held', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    expect(await t.service.ring(t.target(agentA))).toEqual({ refused: 'owner_busy' });
    const plain = t.target(agentB);
    delete plain.hold;
    expect(await t.service.ring(plain)).toEqual({ refused: 'owner_busy' });
    expect(await t.stores.invites.list('alice')).toEqual([]);
  });

  it('counts a held ring once in the hourly limit and refuses the seventh at once', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    for (let i = 0; i < 6; i += 1) await t.hold(agentB);
    expect(await t.service.ring(t.target(agentB))).toEqual({ refused: 'ring_rate_limited' });
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
    expect(await t.stores.invites.list('alice')).toHaveLength(6);
  });

  it('reads as a missed ring to a build that does not know held rings', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB, { connectorId: `con_${'a'.repeat(20)}` });
    // A rolled-back gateway does not start when no row in the file parses.
    const older = inviteRecordSchema.omit({ held: true, released_at: true });
    expect(older.parse(await t.row(held.id)).status).toBe('missed');
  });

  it('rings a held ring whose call ended while its row was being written', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const create = t.stores.invites.create.bind(t.stores.invites);
    t.stores.invites.create = async (...args) => {
      t.calls.delete('alice');
      return create(...args);
    };
    await t.hold(agentB);
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
  });
});

describe('when it cannot wait or need not', () => {
  it("holds another agent's ring while a call is connecting or its caller is rejoining", async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    t.connecting.add('alice');
    const held = await t.hold(agentB);
    expect(t.pushes).toEqual([]);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings().map((p) => 'invite_id' in p.data && p.data.invite_id)).toEqual([held.id]);
  });

  it('a ring that did not ask to be held is not held back by a call nobody is on', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    t.connecting.add('alice');
    const plain = t.target(agentB);
    delete plain.hold;
    expect(await t.service.ring(plain)).toHaveProperty('invite');
  });

  it.each([
    ['no_minutes', (t: ReturnType<typeof setup>): unknown => (t.state.noMinutes = true)],
    ['no_ring_phone', (t: ReturnType<typeof setup>): unknown => (t.state.phone = false)],
  ] as const)('promises nothing when no ring could come: %s', async (why, change) => {
    const t = setup();
    t.calls.set('alice', agentA);
    change(t);
    expect(await t.service.ring(t.target(agentB))).toEqual({ refused: why });
    expect(await t.stores.invites.list('alice')).toEqual([]);
  });

  it('an agent that rings again takes the place of its own waiting ring, with no missed call', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const older = await t.hold(agentB);
    const newer = await t.hold(agentB);
    const other = await t.hold(agentC);
    await t.service.idle();
    expect((await t.row(older.id)).status).toBe('cancelled');
    expect(isHeld(await t.row(newer.id))).toBe(true);
    expect(isHeld(await t.row(other.id))).toBe(true);
    expect(t.pushes).toEqual([]);
    expect(t.history).toEqual([]);
  });

  it.each([
    ['the higher id is written last', 'a', 'b'],
    ['the higher id is written first', 'b', 'a'],
  ])('of two rings asked at the same moment one stays: %s', async (_, first, second) => {
    const ids = [first, second].map((letter) => `inv_${letter.repeat(26)}`);
    const t = setup({ newInviteId: () => ids.shift()! });
    t.calls.set('alice', agentA);
    await Promise.all([t.service.ring(t.target(agentB)), t.service.ring(t.target(agentB))]);
    await t.service.idle();
    expect(await t.stores.invites.listHeld('alice')).toMatchObject([
      { id: `inv_${'b'.repeat(26)}` },
    ]);
    expect(t.history).toEqual([]);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
  });

  it('its time running out while on a call with that agent is no missed call', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.calls.set('alice', agentB);
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect((await t.row(held.id)).status).toBe('cancelled');
    expect(t.history).toEqual([]);
    expect(t.pushes).toEqual([]);
  });

  it('a call to that agent that nobody joined does not swallow the missed call', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.calls.set('alice', agentB);
    t.connecting.add('alice');
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect((await t.row(held.id)).status).toBe('missed');
    expect(t.history).toHaveLength(1);
  });
});

describe('after the call', () => {
  it('rings once, 5 s after the call, as a normal 30 s ring', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.end();
    await t.pass(HELD_RING_DELAY_MS - 100);
    expect(t.pushes).toEqual([]);
    await t.pass(100);
    expect(t.rings()).toHaveLength(1);
    expect(t.rings()[0]!.data).toMatchObject({
      invite_id: held.id,
      reason: 'The secret build failed',
      expires_at: new Date(t.state.ms + 30_000).toISOString(),
      server_time: new Date(t.state.ms).toISOString(),
    });
    expect((await t.service.listPending('alice')).map((row) => row.id)).toEqual([held.id]);
    // Nobody answers: an ordinary missed ring, and never a second one.
    await t.pass(30_000);
    const row = await t.row(held.id);
    expect(row.status).toBe('missed');
    expect(neverRang(row)).toBe(false);
    expect(t.history).toHaveLength(1);
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect(t.rings()).toHaveLength(1);
    expect(t.history).toHaveLength(1);
    expect(t.logger.names()).toEqual(expect.arrayContaining(['ring_held', 'ring_released']));
  });

  it('rings the newest of several and makes each other one missed call', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const first = await t.hold(agentB);
    const second = await t.hold(agentC);
    const newest = await t.hold(agentD);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings().map((p) => 'invite_id' in p.data && p.data.invite_id)).toEqual([newest.id]);
    expect(t.history.map((h) => h.item.call_id).sort()).toEqual([first.id, second.id].sort());
    expect(t.settled.map((row) => [row.status, neverRang(row)])).toEqual([
      ['missed', true],
      ['missed', true],
    ]);
    const why = t.logger.events.filter((e) => e.fields.event === 'ring_held_missed');
    expect(why.map((e) => e.fields.why)).toEqual(['superseded', 'superseded']);
  });

  it('becomes a missed call after ten minutes, even while the call goes on', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect((await t.row(held.id)).status).toBe('missed');
    expect(isHeld(await t.row(held.id))).toBe(false);
    expect(t.history).toHaveLength(1);
    // The call goes on: its alert makes no sound.
    expect(t.pushes.map((p) => 'silent' in p.data && p.data.silent)).toEqual(['1']);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toEqual([]);
    expect(t.history).toHaveLength(1);
  });

  it.each([
    [
      'owner_unavailable',
      (t: ReturnType<typeof setup>): unknown =>
        t.stores.settings.put('alice', { dnd: true, quiet_hours: null }),
    ],
    [
      'owner_unavailable',
      (t: ReturnType<typeof setup>): unknown =>
        t.stores.settings.put('alice', {
          dnd: false,
          quiet_hours: { enabled: true, start: '00:00', end: '00:00', tz: 'UTC' },
        }),
    ],
    ['no_minutes', (t: ReturnType<typeof setup>): unknown => (t.state.noMinutes = true)],
    ['no_ring_phone', (t: ReturnType<typeof setup>): unknown => (t.state.phone = false)],
  ] as const)('is missed when the phone may not ring by then: %s', async (why, change) => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    await change(t);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toEqual([]);
    expect((await t.row(held.id)).status).toBe('missed');
    expect(t.history).toHaveLength(1);
    expect(t.logger.events).toContainEqual(
      expect.objectContaining({
        fields: expect.objectContaining({ event: 'ring_held_missed', why }) as unknown,
      }),
    );
    // Its missed-call alert makes no sound when the owner asked for quiet meanwhile.
    const alerts = t.pushes.filter((p) => p.data.type === 'cord.ring_cancel');
    expect(alerts.map((p) => 'silent' in p.data && p.data.silent)).toEqual(
      why === 'no_ring_phone' ? [] : [why === 'owner_unavailable' ? '1' : false],
    );
  });

  it('is missed when another ring is already going, which rings on', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.end();
    const other = await t.service.ring(t.target(agentC));
    if (!('invite' in other)) throw new Error('not rung');
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
    expect((await t.row(held.id)).status).toBe('missed');
    expect((await t.row(other.invite.id)).status).toBe('pending');
  });

  it('waits for a new call too, even one nobody has joined yet', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.end();
    t.calls.set('alice', agentC);
    t.connecting.add('alice');
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toEqual([]);
    expect(isHeld(await t.row(held.id))).toBe(true);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
  });

  it('stays held when a new call starts while the release is being checked', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const older = await t.hold(agentB);
    const held = await t.hold(agentD);
    t.state.onMinutes = () => t.calls.set('alice', agentC);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.pushes).toEqual([]);
    expect(isHeld(await t.row(held.id))).toBe(true);
    expect(isHeld(await t.row(older.id))).toBe(true);
    t.state.onMinutes = undefined;
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
  });

  it('drops the ring quietly when the owner called that agent in the meantime', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    const other = await t.hold(agentC);
    t.end();
    t.calls.set('alice', agentB);
    await t.pass(HELD_RING_DELAY_MS);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect((await t.row(held.id)).status).toBe('cancelled');
    expect(t.settled.map((row) => [row.id, row.status])).toEqual([[held.id, 'cancelled']]);
    expect(t.history).toEqual([]);
    // No push about the dropped one; the other agent's ring still rings.
    expect(t.pushes.map((p) => 'invite_id' in p.data && p.data.invite_id)).toEqual([other.id]);
    expect(t.logger.names()).toContain('ring_held_dropped');
  });

  it('keeps the ring when the call to that agent never connected', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    await t.hold(agentB);
    t.end();
    t.service.callEnded('alice');
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()).toHaveLength(1);
  });

  it('rings once when the end is reported twice or releases overlap', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    await t.hold(agentB);
    await t.hold(agentC);
    t.end();
    t.service.callEnded('alice', agentA);
    t.scheduler.advance(HELD_RING_DELAY_MS);
    t.service.callEnded('alice', agentA);
    t.scheduler.advance(HELD_RING_DELAY_MS);
    await t.service.idle();
    expect(t.rings()).toHaveLength(1);
    expect(t.history).toHaveLength(1);
  });

  it("never lets one person's call release another's ring", async () => {
    const t = setup();
    t.calls.set('alice', agentA).set('bob', agentA);
    const alice = await t.hold(agentB);
    await t.hold(agentB, { userId: 'bob' });
    t.end('bob');
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings().map((p) => p.userId)).toEqual(['bob']);
    expect(isHeld(await t.row(alice.id))).toBe(true);
  });

  it('carries fixed words when the chat became private while waiting', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const older = await t.hold(agentC);
    const held = await t.hold(agentB);
    t.state.isPrivate = true;
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.rings()[0]!.data).toMatchObject({ reason: PRIVATE_RING_REASON });
    expect((await t.row(held.id)).reason).toBe(PRIVATE_RING_REASON);
    expect((await t.row(older.id)).reason).toBe(PRIVATE_RING_REASON);
    expect(JSON.stringify([t.pushes, t.history, t.settled])).not.toContain('secret');
  });

  it('holds only fixed words for a private chat', async () => {
    const t = setup();
    t.state.isPrivate = true;
    t.calls.set('alice', agentA);
    expect((await t.hold(agentB)).reason).toBe(PRIVATE_RING_REASON);
  });

  it('logs no words of the agent', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    await t.hold(agentB);
    await t.hold(agentC);
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    await t.pass(30_000);
    expect(JSON.stringify(t.logger.events)).not.toContain('secret');
  });
});

describe('ending the wait early', () => {
  it('cancels a held ring without telling the phones, and nothing rings later', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    expect((await t.service.cancel('alice', held.id))?.status).toBe('cancelled');
    t.end();
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect(t.pushes).toEqual([]);
    expect(t.history).toEqual([]);
  });

  it('forgets held rings and their release when the data is deleted', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    await t.hold(agentB);
    t.end();
    await t.service.deleteAllForUser('alice');
    expect(t.scheduler.pending).toBe(0);
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect(t.pushes).toEqual([]);
    expect(t.history).toEqual([]);
  });

  it.each(['drain', 'close'] as const)('rings nothing after %s', async (stop) => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.end();
    t.service[stop]();
    t.service.callEnded('alice', agentA);
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.pushes).toEqual([]);
    expect(isHeld(await t.row(held.id))).toBe(true);
  });
});

describe('a restart', () => {
  it('rings a fresh held ring after the delay and misses an old one', async () => {
    const before = setup();
    before.calls.set('alice', agentA).set('bob', agentA);
    const old = await before.hold(agentB, { userId: 'bob' });
    before.state.ms += HELD_RING_MAX_AGE_MS - 60_000;
    const fresh = await before.hold(agentB);
    before.service.close();

    const after = setup({ stores: before.stores });
    after.state.ms = before.state.ms + 60_000;
    await after.service.recover();
    expect(after.history.map((h) => h.item.call_id)).toEqual([old.id]);
    expect(after.rings()).toEqual([]);
    await after.pass(HELD_RING_DELAY_MS);
    expect(after.rings().map((p) => 'invite_id' in p.data && p.data.invite_id)).toEqual([fresh.id]);
  });
});

describe('failures', () => {
  it('a store error in the release is logged and the ring still ends as a missed call', async () => {
    const rows = new FlakyCollection();
    const t = setup({ rows });
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    rows.failing = true;
    expect(() => t.end()).not.toThrow();
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.pushes).toEqual([]);
    expect(t.logger.names()).toContain('ring_release_failed');
    // Its time runs out while the disk is still full: tried again until it is recorded.
    await t.pass(HELD_RING_MAX_AGE_MS);
    expect(isHeld(await t.row(held.id))).toBe(true);
    rows.failing = false;
    await t.pass(HELD_RING_RETRY_MS);
    expect((await t.row(held.id)).status).toBe('missed');
    expect(isHeld(await t.row(held.id))).toBe(false);
    expect(t.history).toHaveLength(1);
  });

  it('a push error leaves an ordinary ring that ends', async () => {
    const t = setup();
    t.calls.set('alice', agentA);
    const held = await t.hold(agentB);
    t.state.pushFails = true;
    t.end();
    await t.pass(HELD_RING_DELAY_MS);
    // No phone took it: ended at once, as any ring that reached no phone.
    expect((await t.row(held.id)).status).toBe('declined');
    expect(t.history).toHaveLength(1);
  });
});

describe('through the gateway', () => {
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  async function waitFor(check: () => boolean): Promise<void> {
    const until = Date.now() + 2_000;
    while (!check()) {
      if (Date.now() > until) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Alice's computer with two saved agents, two phones, and a call to the first agent. */
  async function onCall() {
    const g = await startConnectorGateway({
      ring: { requireRingPhone: true, ringPlatforms: ['android', 'ios'] },
      calls: { allowance: { callSeconds: 0, calls: 5 } },
      threads: {},
    });
    gateways.push(g);
    const { token, connectorId } = await g.connect('alice');
    const callee = await g.createAgent('alice', connectorId, 'claude-code');
    const ringer = await g.createAgent('alice', connectorId, 'gemini');
    for (const [id, platform] of [
      ['phone-0001', 'android'],
      ['iphone-0001', 'ios'],
    ] as const) {
      const res = await g.send('PUT', `/v1/me/devices/${id}`, {
        user: 'alice',
        body: { fcm_token: `fcm-token-${id}-aaaaaaaa`, platform, app_variant: 'beta' },
      });
      expect(res.statusCode).toBe(204);
    }
    const call = async (agentId: string) => {
      const n = g.calls!.transports.length;
      const res = await g.send('POST', '/v1/calls', { user: 'alice', body: { agent_id: agentId } });
      expect(res.statusCode).toBe(201);
      const transport = g.calls!.transports[n]!;
      await waitFor(() => transport.states.includes('ready'));
      transport.emit({ type: 'caller_joined' });
      return createCallResponseSchema.parse(res.json()).call_id;
    };
    const ring = (localAgent: string) =>
      g.send('POST', '/v1/connectors/ring', {
        headers: bearer(token),
        body: { local_agent: localAgent, reason: 'The build failed' },
      });
    const pass = async (ms: number) => {
      await flushMicrotasks();
      g.ring!.clock.ms += ms;
      g.ring!.scheduler.advance(ms);
      await g.ring!.service.idle();
    };
    const cards = async (agentId: string) =>
      (await g.threads!.store.listMessages('alice', agentId, { limit: 20 })).messages.filter(
        (m) => m.kind === 'ring',
      );
    return { g, token, callee, ringer, callId: await call(callee), call, ring, pass, cards };
  }

  it('answers 409 with the held id, then rings after the hang-up and connects', async () => {
    const t = await onCall();
    const res = await t.ring('gemini');
    expect(res.statusCode).toBe(409);
    const { error } = errorResponseSchema.parse(res.json());
    expect(error.code).toBe('owner_busy');
    expect(error.message).toBe(
      "You're on another call, so your phone isn't ringing now. Twring will ring it once when that call ends. Don't ring again for this.",
    );
    const id = error.held_invite_id!;
    expect(id).toMatch(/^inv_/);
    await t.g.ring!.service.idle();
    expect(t.g.ring!.pushes).toEqual([]);
    expect((await t.g.send('GET', '/v1/invites', { user: 'alice' })).json()).toEqual({
      invites: [],
    });
    expect((await t.g.send('GET', `/v1/invites/${id}`, { user: 'alice' })).statusCode).toBe(404);

    await t.g.calls!.registry.end(t.callId);
    await t.pass(HELD_RING_DELAY_MS);
    const rung = t.g.ring!.pushes.filter((p) => p.data.type === 'cord.ring');
    expect(rung).toHaveLength(2); // One ring, two phones.
    expect(new Set(rung.map((p) => 'invite_id' in p.data && p.data.invite_id))).toEqual(
      new Set([id]),
    );
    const answer = await t.g.send('POST', `/v1/invites/${id}/answer`, { user: 'alice' });
    expect(answer.statusCode).toBe(201);
    expect(answer.json()).toMatchObject({ mode: 'call' });
  });

  it("holds another agent's ring while the call is still connecting", async () => {
    const t = await onCall();
    await t.g.calls!.registry.end(t.callId);
    const res = await t.g.send('POST', '/v1/calls', {
      user: 'alice',
      body: { agent_id: t.callee },
    });
    expect(res.statusCode).toBe(201);
    const rung = await t.ring('gemini');
    expect(rung.statusCode).toBe(409);
    expect(errorResponseSchema.parse(rung.json()).error.held_invite_id).toMatch(/^inv_/);
    await t.g.ring!.service.idle();
    expect(t.g.ring!.pushes).toEqual([]);
  });

  it('says nothing will ring when the agent is the one on the call', async () => {
    const t = await onCall();
    const res = await t.ring('claude-code');
    expect(res.statusCode).toBe(409);
    expect(errorResponseSchema.parse(res.json()).error).toEqual({
      code: 'owner_busy',
      message: "You're on a call with this agent right now, so your phone won't ring.",
      request_id: expect.any(String) as unknown,
    });
    expect(await t.g.ring!.stores.invites.list('alice')).toEqual([]);
    await t.g.calls!.registry.end(t.callId);
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.g.ring!.pushes).toEqual([]);
  });

  it('a ring that never rang leaves one Recents entry, one card and an Android notification', async () => {
    const t = await onCall();
    await t.ring('gemini');
    await t.g.send('PUT', '/v1/me/ring-settings', {
      user: 'alice',
      body: { dnd: true, quiet_hours: null },
    });
    await t.g.calls!.registry.end(t.callId);
    await t.pass(HELD_RING_DELAY_MS);
    expect(await t.cards(t.ringer)).toMatchObject([{ kind: 'ring', outcome: 'missed' }]);
    const recents = callHistoryResponseSchema.parse(
      (await t.g.send('GET', '/v1/calls/history', { user: 'alice' })).json(),
    );
    expect(recents.calls.filter((c) => c.kind === 'missed_invite')).toHaveLength(1);
    const messages = t.g.ring!.pushes.filter((p) => p.data.type === 'cord.message');
    expect(messages).toMatchObject([
      {
        token: 'fcm-token-phone-0001-aaaaaaaa',
        data: { agent_id: t.ringer, preview: 'Missed call', silent: '1' },
      },
    ]);
    expect(
      t.g.ring!.pushes.filter((p) => p.data.type === 'cord.ring_cancel').map((p) => p.data),
    ).toMatchObject([{ status: 'missed' }, { status: 'missed' }]);
  });

  it('a ring that rang out gets no extra Android notification', async () => {
    const t = await onCall();
    await t.ring('gemini');
    await t.g.calls!.registry.end(t.callId);
    await t.pass(HELD_RING_DELAY_MS);
    await t.pass(30_000);
    expect(await t.cards(t.ringer)).toMatchObject([{ outcome: 'missed' }]);
    expect(t.g.ring!.pushes.filter((p) => p.data.type === 'cord.message')).toEqual([]);
  });

  it('calling the ringing agent leaves a quiet cancelled card', async () => {
    const t = await onCall();
    await t.ring('gemini');
    await t.g.calls!.registry.end(t.callId);
    await flushMicrotasks();
    const second = await t.call(t.ringer);
    await t.pass(HELD_RING_DELAY_MS);
    await t.g.calls!.registry.end(second);
    await t.pass(HELD_RING_DELAY_MS);
    expect(await t.cards(t.ringer)).toMatchObject([{ outcome: 'cancelled' }]);
    expect(t.g.ring!.pushes).toEqual([]);
  });

  it('long-polls a held id as pending, and cancels it', async () => {
    const t = await onCall();
    const id = errorResponseSchema.parse((await t.ring('gemini')).json()).error.held_invite_id!;
    const url = `/v1/connectors/ring/${id}`;
    const before = t.g.ring!.scheduler.pending;
    const waiting = t.g.send('GET', `${url}?wait=25`, { headers: bearer(t.token) });
    await waitFor(() => t.g.ring!.scheduler.pending > before);
    t.g.ring!.scheduler.advance(25_000);
    expect(ringStatusResponseSchema.parse((await waiting).json())).toEqual({ status: 'pending' });
    const cancelled = await t.g.send('DELETE', url, { headers: bearer(t.token) });
    expect(cancelled.json()).toEqual({ status: 'cancelled' });
    await t.g.calls!.registry.end(t.callId);
    await t.pass(HELD_RING_DELAY_MS);
    expect(t.g.ring!.pushes).toEqual([]);
  });
});
