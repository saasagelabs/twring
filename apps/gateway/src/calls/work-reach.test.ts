import {
  AFTER_CALL_JOBS_FEATURE,
  createCallResponseSchema,
  type RingSettings,
} from '@twring/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import type { FakeChannelContext, FakeConnectorScript } from '../connectors/testing';
import { HANG_UP_OFFER } from '../conversation/presence';

import { createWorkReach } from './work-reach';

/** When a person may be told that they can hang up (ADR-028), on a real gateway with a computer. */

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

async function setup(
  options: {
    features?: string[];
    phone?: false;
    push?: false;
    noMinutes?: boolean;
    settings?: Partial<RingSettings>;
    on?: false;
    script?: FakeConnectorScript;
  } = {},
) {
  const g = await startConnectorGateway({
    calls: {},
    ring: {
      requireRingPhone: true,
      ...(options.push === false && { push: false }),
      noMinutes: () => Promise.resolve(options.noMinutes === true),
    },
    threads: {},
    env: { HANG_UP_OFFER_ENABLED: options.on === false ? 'false' : 'true' },
  });
  gateways.push(g);
  const { connectorId, token, connector } = await g.connect('alice', {
    features: options.features ?? [AFTER_CALL_JOBS_FEATURE],
    ...(options.script && { script: options.script }),
  });
  const agentId = await g.createAgent('alice', connectorId);
  if (options.phone !== false)
    await g.send('PUT', '/v1/me/devices/phone-0001', {
      user: 'alice',
      body: { fcm_token: 'fcm-token-phone-aaaaaaaa', platform: 'android', app_variant: 'beta' },
    });
  const { service, stores } = g.ring!;
  await stores.settings.put('alice', { dnd: false, quiet_hours: null, ...options.settings });
  const work = createWorkReach({
    agents: g.stores.agents,
    computerSupports: (_, feature) => g.hub.supports(connectorId, feature) === true,
    threads: () => g.threads!.service,
    ring: () => service,
  });
  const reach = (secondsLeft = Infinity, userId = 'alice') =>
    work({ userId, agentId, secondsLeft });
  return { g, connector, connectorId, token, agentId, reach };
}
/** The harness's clock says 09:00 UTC. */
const quiet = (start: string, end: string) => ({
  quiet_hours: { enabled: true, start, end, tz: 'UTC' },
});

describe('how work reaches a person after the call', () => {
  it('a ring, or a message for someone who chose that', async () => {
    expect(await (await setup()).reach()).toBe('ring');
    const t = await setup({ settings: { after_call_result: 'message' }, noMinutes: true });
    expect(await t.reach(0)).toBe('message');
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['a computer that does not say it delivers', { features: [] }],
    ['no phone', { phone: false }],
    ['no phone, messages chosen', { phone: false, settings: { after_call_result: 'message' } }],
    ['no push service', { push: false }],
    ['no minutes', { noMinutes: true }],
    ['Do Not Disturb', { settings: { dnd: true } }],
    ['quiet hours', { settings: quiet('08:00', '10:00') }],
    ['quiet hours that begin while the work may go on', { settings: quiet('09:20', '18:00') }],
  ])('neither with %s', async (_, options) => {
    expect(await (await setup(options)).reach()).toBeUndefined();
  });

  it('neither when this call uses up their time, for someone else, or with the computer gone', async () => {
    const t = await setup();
    expect(await t.reach(59)).toBeUndefined();
    expect(await t.reach(60)).toBe('ring');
    expect(await t.reach(Infinity, 'bob')).toBeUndefined();
    t.g.hub.closeAll();
    expect(await t.reach()).toBeUndefined();
  });

  it('neither once the agent rang as often as it may in an hour', async () => {
    const t = await setup();
    for (let n = 0; n < 20 && (await t.reach()) === 'ring'; n += 1) {
      const rang = await t.g.ring!.service.ring({
        userId: 'alice',
        agentId: t.agentId,
        agentName: 'Claude',
        reason: 'Done.',
      });
      if ('invite' in rang) await t.g.ring!.service.cancel('alice', rang.invite.id);
    }
    expect(await t.reach()).toBeUndefined();
  });

  it('neither in a private chat', async () => {
    const t = await setup();
    vi.spyOn(t.g.threads!.service, 'isPrivate').mockResolvedValue(true);
    expect(await t.reach()).toBeUndefined();
  });
});

describe('on a call', () => {
  /** A call whose agent uses a tool and works for 100 s. */
  async function longCall(options: Parameters<typeof setup>[0] = {}) {
    const turns: { id: string; ctx: FakeChannelContext; seq: number }[] = [];
    const t = await setup({
      ...options,
      script: (turn, ctx) => {
        turns.push({ id: turn.turn_id, ctx, seq: 0 });
        return new Promise(() => undefined);
      },
    });
    const send = (message: Record<string, unknown>) => {
      const turn = turns[0]!;
      turn.seq += 1;
      turn.ctx.send({ event_id: `e${turn.seq}`, turn_id: turn.id, seq: turn.seq, ...message });
    };
    const { registry, scheduler, stt, tts, transports } = t.g.calls!;
    const res = await t.g.send('POST', '/v1/calls', {
      user: 'alice',
      body: { agent_id: t.agentId },
    });
    expect(res.statusCode).toBe(201);
    const transport = transports[0]!;
    await vi.waitFor(() => expect(transport.states).toContain('ready'));
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'please run all the tests for me' });
    scheduler.advance(2_000);
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    send({ type: 'run.started' });
    send({ type: 'tool.start', tool_call_id: 't1', tool_name: 'bash' });
    // The voice has no sound here: each line is over as soon as it is asked for.
    let done = 0;
    for (let s = 0; s < 100; s += 1) {
      if (s % 10 === 0) send({ type: 'activity', label: 'Working…' });
      await new Promise((resolve) => setTimeout(resolve, 5));
      scheduler.advance(1_000);
      for (; done < tts.calls.length; done += 1) {
        const [what, generationId] = tts.calls[done]!.split(' ');
        if (what === 'flush') tts.send({ type: 'done', generationId: generationId! });
      }
    }
    const said = tts.calls.filter((c) => c.includes('Still working')).map((c) => c.slice(8));
    const end = () => registry.end(createCallResponseSchema.parse(res.json()).call_id);
    return { ...t, turn: turns[0]!, said, end };
  }

  it('the offer is said, and the work that goes on after the hang-up rings', async () => {
    const t = await longCall();
    expect(t.said.some((line) => line.endsWith(HANG_UP_OFFER.ring))).toBe(true);
    await t.end();
    await vi.waitFor(() =>
      expect(t.connector.received.at(-1)?.message).toMatchObject({
        type: 'turn.cancel',
        reason: 'call_ended',
      }),
    );
    const events = t.g.calls!.logger.events.map((e) => e.fields);
    expect(events.find((e) => e.event === 'hang_up_offer_taken')).toMatchObject({
      by: 'hangup',
      working: true,
    });
    // What the connector sends for a turn that used a tool (session.ts, ring.ts).
    const posted = await t.g.send('POST', '/v1/connectors/messages', {
      headers: { authorization: `Bearer ${t.token}`, 'idempotency-key': t.turn.id },
      body: {
        local_agent: 'claude-code',
        turn_id: t.turn.id,
        origin: 'call_turn',
        text: 'All tests pass.',
      },
    });
    expect(posted.json()).toMatchObject({ delivery: 'ring' });
    await vi.waitFor(() => expect(t.g.ring!.pushes.map((p) => p.data.type)).toContain('cord.ring'));
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['switched off', { on: false }],
    ['an older computer', { features: [] }],
  ])('only the plain line: %s', async (_, options) => {
    const t = await longCall(options);
    expect(t.said.length).toBeGreaterThanOrEqual(2);
    expect(t.said.every((line) => line.endsWith('Still working on it.'))).toBe(true);
  });
});
