import {
  DEFAULT_RING_SETTINGS,
  errorResponseSchema,
  PLANNED_RING_MAX_AHEAD_MS,
  plannedRingResponseSchema,
  planRingResponseSchema,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { flushMicrotasks } from '../calls/testing';
import {
  startConnectorGateway,
  type ConnectorGateway,
  type ConnectorGatewayOptions,
} from '../connectors/harness';

import { NOT_RUNG_TEXT, PREP_LEAD_MS } from './planned';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

async function start(
  planned: 'on' | 'off' = 'on',
  ring: ConnectorGatewayOptions['ring'] = {},
  options: ConnectorGatewayOptions = {},
) {
  const g = await startConnectorGateway({ ...options, threads: {}, ring: { ...ring, planned } });
  gateways.push(g);
  const computer = await g.connect('ada');
  const agentId = await g.createAgent('ada', computer.connectorId);
  const url = `/v1/agents/${agentId}/planned-ring`;
  const at = (ms: number) => new Date(g.ring!.clock.ms + ms).toISOString();
  const put = (dueAt: string, user = 'ada') =>
    g.send('PUT', url, { user, body: { due_at: dueAt } });
  const view = async () =>
    plannedRingResponseSchema.parse((await g.send('GET', url, { user: 'ada' })).json());
  const code = (res: { json(): unknown }) => errorResponseSchema.parse(res.json()).error.code;
  /** Both clocks of the harness, then what they started. */
  const advance = async (ms: number) => {
    g.ring!.clock.ms += ms;
    g.ring!.scheduler.advance(ms);
    await flushMicrotasks();
  };
  const messages = async () =>
    (await g.threads!.store.listMessages('ada', agentId, { limit: 50 })).messages;
  return { g, ...computer, agentId, url, at, put, view, code, advance, messages };
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('never happened');
}

describe('/v1/agents/:agentId/planned-ring', () => {
  it('plans, shows, moves and cancels one ring', async () => {
    const t = await start();
    expect(await t.view()).toEqual({ planned: null, can_plan: true });
    const first = await t.put(t.at(15 * HOUR));
    expect(first.statusCode).toBe(200);
    const { planned } = planRingResponseSchema.parse(first.json());
    expect(planned).toEqual({
      id: planned.id,
      agent_id: t.agentId,
      due_at: t.at(15 * HOUR),
      created_at: t.at(0),
    });
    expect((await t.put(t.at(15 * HOUR))).json()).toEqual({ planned });
    const moved = planRingResponseSchema.parse((await t.put(t.at(20 * HOUR))).json()).planned;
    expect(moved.id).not.toBe(planned.id);
    expect((await t.view()).planned).toEqual(moved);
    for (let i = 0; i < 2; i++)
      expect((await t.g.send('DELETE', t.url, { user: 'ada' })).statusCode).toBe(204);
    expect((await t.view()).planned).toBeNull();
    expect(t.g.ring!.scheduler.pending).toBe(0);
  });

  it('refuses times it cannot ring at', async () => {
    const t = await start();
    for (const bad of [
      t.at(4 * MINUTE),
      t.at(-HOUR),
      t.at(PLANNED_RING_MAX_AHEAD_MS + 1),
      'tomorrow',
    ]) {
      const res = await t.put(bad);
      expect(res.statusCode).toBe(400);
      expect(t.code(res)).toBe('bad_request');
    }
    const extra = await t.g.send('PUT', t.url, {
      user: 'ada',
      body: { due_at: t.at(HOUR), topic: 'news' },
    });
    expect(extra.statusCode).toBe(400);
    // 09:00 UTC now: quiet from 22:00 to 07:00.
    await t.g.ring!.stores.settings.put('ada', {
      ...DEFAULT_RING_SETTINGS,
      quiet_hours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' },
    });
    const quiet = await t.put(t.at(14 * HOUR));
    expect(quiet.statusCode).toBe(409);
    expect(t.code(quiet)).toBe('owner_unavailable');
    expect((await t.put(t.at(22 * HOUR))).statusCode).toBe(200);
  });

  it('is only for the person whose agent it is', async () => {
    const t = await start();
    expect((await t.put(t.at(HOUR))).statusCode).toBe(200);
    for (const res of [
      await t.g.send('GET', t.url, { user: 'bob' }),
      await t.put(t.at(2 * HOUR), 'bob'),
      await t.g.send('DELETE', t.url, { user: 'bob' }),
      await t.g.send('GET', '/v1/agents/nope/planned-ring', { user: 'ada' }),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(t.code(res)).toBe('not_found');
    }
    expect((await t.g.send('GET', t.url)).statusCode).toBe(401);
    expect((await t.view()).planned?.due_at).toBe(t.at(HOUR));
  });

  it('is not offered where a ring could not come', async () => {
    const noPhone = await start('on', { requireRingPhone: true });
    expect(await noPhone.view()).toEqual({ planned: null, can_plan: false });
    const refused = await noPhone.put(noPhone.at(HOUR));
    expect(refused.statusCode).toBe(409);
    expect(noPhone.code(refused)).toBe('planned_ring_unavailable');
    const noMinutes = await start('on', { noMinutes: () => Promise.resolve(true) });
    expect((await noMinutes.view()).can_plan).toBe(false);
  });

  it('drops what is planned when the chat becomes private or the computer is removed', async () => {
    const secret = await start();
    await secret.put(secret.at(HOUR));
    await secret.g.threads!.store.setPrivate('ada', secret.agentId);
    expect(await secret.view()).toEqual({ planned: null, can_plan: false });
    expect(await secret.g.ring!.plannedStore.all()).toEqual([]);
    const removed = await start();
    await removed.put(removed.at(HOUR));
    await removed.g.send('DELETE', `/v1/connectors/${removed.connectorId}`, { user: 'ada' });
    expect(await removed.view()).toEqual({ planned: null, can_plan: false });
    expect(removed.g.ring!.scheduler.pending).toBe(0);
  });

  it('allows five at once', async () => {
    const t = await start();
    for (const id of 'bcdef')
      await t.g.ring!.plannedStore.put(
        {
          id: `plr_${id.repeat(20)}`,
          user_id: 'ada',
          agent_id: `agt_${id.repeat(20)}`,
          due_at: t.at(HOUR),
          created_at: t.at(0),
        },
        5,
      );
    const sixth = await t.put(t.at(HOUR));
    expect(sixth.statusCode).toBe(409);
    expect(t.code(sixth)).toBe('planned_ring_limit');
  });

  it('does not exist with the feature off, and its data still goes with its owner', async () => {
    const t = await start('off');
    for (const method of ['GET', 'PUT', 'DELETE'] as const)
      expect((await t.g.send(method, t.url, { user: 'ada' })).statusCode).toBe(404);
    const row = (user: string, id: string) => ({
      id: `plr_${id.repeat(20)}`,
      user_id: user,
      agent_id: t.agentId,
      due_at: t.at(HOUR),
      created_at: t.at(0),
    });
    await t.g.ring!.plannedStore.put(row('ada', 'a'), 5);
    await t.g.ring!.plannedStore.put(row('bob', 'b'), 5);
    expect((await t.g.send('DELETE', '/v1/me/data', { user: 'ada' })).statusCode).toBe(200);
    expect((await t.g.ring!.plannedStore.all()).map((r) => r.user_id)).toEqual(['bob']);
  });

  it.each(['the agent', 'all data'])('is gone once %s is deleted', async (what) => {
    const t = await start();
    await t.put(t.at(HOUR));
    const res =
      what === 'the agent'
        ? await t.g.send('DELETE', `/v1/agents/${t.agentId}`, { user: 'ada' })
        : await t.g.send('DELETE', '/v1/me/data', { user: 'ada' });
    expect(res.statusCode).toBeLessThan(300);
    expect(await t.g.ring!.plannedStore.all()).toEqual([]);
    expect(t.g.ring!.scheduler.pending).toBe(0);
  });
});

describe('a planned ring through a real computer link', () => {
  it('asks quietly and rings with the answer; answering it is an ordinary ring answer', async () => {
    const t = await start('on', {}, { calls: {} });
    await t.put(t.at(HOUR));
    await t.advance(HOUR - PREP_LEAD_MS);
    const turns = () => t.connector.received.filter((r) => r.message.type === 'user.turn');
    await until(() => t.connector.closedByGateway.length === 1);
    expect(turns()).toHaveLength(1);
    expect(turns()[0]!.message).toMatchObject({ surface: 'text' });
    // Nothing of it is in the chat.
    expect(await t.messages()).toEqual([]);
    await t.advance(PREP_LEAD_MS);
    let invites = await t.g.ring!.stores.invites.list('ada');
    await until(async () => (invites = await t.g.ring!.stores.invites.list('ada')).length === 1);
    expect(invites[0]).toMatchObject({
      status: 'pending',
      reason: 'Hello from your computer.',
      agent_name: 'Laptop Claude',
    });
    const answer = await t.g.send('POST', `/v1/invites/${invites[0]!.id}/answer`, {
      user: 'ada',
      body: {},
    });
    expect(answer.statusCode).toBe(201);
    expect(answer.json()).toMatchObject({ mode: 'call' });
    expect(await t.messages()).toMatchObject([{ kind: 'ring', outcome: 'answered' }]);
  });

  it('leaves a missed-call card and a notification when the computer stays off', async () => {
    const t = await start();
    await t.g.ring!.stores.devices.upsert({
      user_id: 'ada',
      device_id: 'phone-0001',
      fcm_token: 'f'.repeat(30),
      platform: 'android',
      app_variant: 'staging',
      updated_at: t.at(0),
    });
    await t.put(t.at(HOUR));
    t.connector.terminate();
    await t.connector.closed;
    for (const ms of [HOUR, 15 * MINUTE]) {
      await t.advance(ms);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await until(async () => (await t.messages()).length === 1);
    expect(await t.messages()).toMatchObject([
      { kind: 'ring', outcome: 'missed', reason: NOT_RUNG_TEXT.agent_offline },
    ]);
    await until(() => t.g.ring!.pushes.length === 1);
    expect(t.g.ring!.pushes[0]!.data).toMatchObject({
      type: 'cord.message',
      preview: NOT_RUNG_TEXT.agent_offline,
      silent: '0',
    });
  });
});
