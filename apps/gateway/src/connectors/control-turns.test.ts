/* eslint-disable @typescript-eslint/no-unsafe-member-access -- Fastify inject JSON is untyped. */
import { randomUUID } from 'node:crypto';

import { messagePageResponseSchema } from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { startConnectorGateway, type ConnectorGateway } from './harness';
import type { FakeConnectorScript } from './testing';

/** Control turns (ADR-065) over a real relay link. */

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Answers a control turn at once; any other turn works until it is cancelled. */
const script: FakeConnectorScript = async (turn, ctx) => {
  let seq = 0;
  const ev = (body: Record<string, unknown>) =>
    ctx.send({
      event_id: `evt_${turn.turn_id}_${seq}`,
      turn_id: turn.turn_id,
      seq: seq++,
      ...body,
    });
  ev({ type: 'run.started' });
  if (turn.delivery === 'control' && turn.text !== '/hold') {
    ev({ type: 'text.delta', message_id: 'm', delta: 'Busy.' });
    ev({ type: 'done', status: 'completed' });
    return;
  }
  ev({ type: 'text.delta', message_id: 'm', delta: 'half' });
  await new Promise<void>((resolve) =>
    ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
  );
};

async function chat(controlCommands?: unknown) {
  const g = await startConnectorGateway({ threads: {}, env: { THREADS_ENABLED: 'true' } });
  gateways.push(g);
  const { connectorId, connector } = await g.connect('u1', {
    script,
    ...(controlCommands !== undefined && { controlCommands }),
  });
  const agentId = await g.createAgent('u1', connectorId);
  const post = async (text: string) => {
    const res = await g.send('POST', `/v1/agents/${agentId}/messages`, {
      user: 'u1',
      body: { client_id: randomUUID(), text },
    });
    expect(res.statusCode).toBe(201);
    return res.json().message as { id: string; status: string };
  };
  const list = async () =>
    messagePageResponseSchema.parse(
      (await g.send('GET', `/v1/agents/${agentId}/messages`, { user: 'u1' })).json(),
    ).messages;
  const turns = () =>
    connector.received.flatMap(({ message }) => (message.type === 'user.turn' ? [message] : []));
  await post('do the job');
  await waitFor(async () => (await list()).some((m) => 'status' in m && m.status === 'working'));
  return { g, connector, connectorId, agentId, post, list, turns };
}

describe('control turns over a link', () => {
  it('delivers a declared command on its own channel while the turn runs', async () => {
    const t = await chat(['status', 'stop']);
    const sent = await t.post('/status');
    expect(sent.status).toBe('sent');
    await waitFor(async () => (await t.list()).some((m) => m.kind === 'agent_text'));
    expect(t.turns()).toMatchObject([
      { text: 'do the job', surface: 'text' },
      { text: '/status', surface: 'text', delivery: 'control' },
    ]);
    expect(t.turns()[0]).not.toHaveProperty('delivery');
    expect(new Set(t.connector.opened.map((open) => open.channel)).size).toBe(2);
    expect((await t.list()).find((m) => m.kind === 'agent_text')).toMatchObject({ text: 'Busy.' });
    expect(t.connector.received.some(({ message }) => message.type === 'turn.cancel')).toBe(false);
  });

  it.each([
    ['none (an older computer)', undefined],
    ['a malformed name', ['stop', 'Not Ok']],
    ['too many names', Array.from({ length: 17 }, (_, i) => `c${i}`)],
    ['not a list', 'stop'],
  ])('keeps the link and queues commands when the hello has %s', async (_name, commands) => {
    const t = await chat(commands);
    expect(t.g.hub.controlCommands(t.connectorId).size).toBe(0);
    expect((await t.post('/stop')).status).toBe('queued');
    expect(t.turns()).toHaveLength(1);
  });

  it('follows the latest hello and forgets a computer that left', async () => {
    const t = await chat(['stop']);
    expect([...t.g.hub.controlCommands(t.connectorId)]).toEqual(['stop']);
    const hello = (extra: object) =>
      t.connector.send({
        type: 'connector.hello',
        protocol: 'cord-relay/1',
        agent_protocol: 'cord-agent/1',
        agents: [{ id: 'claude-code', label: 'Claude Code', kind: 'claude-code' }],
        ...extra,
      });
    hello({ control_commands: ['status'] });
    await waitFor(() => t.g.hub.controlCommands(t.connectorId).has('status'));
    expect(t.g.hub.controlCommands(t.connectorId).has('stop')).toBe(false);
    hello({});
    await waitFor(() => t.g.hub.controlCommands(t.connectorId).size === 0);
    hello({ control_commands: ['stop'] });
    await waitFor(() => t.g.hub.controlCommands(t.connectorId).size === 1);
    t.connector.terminate();
    await waitFor(() => t.g.hub.controlCommands(t.connectorId).size === 0);
  });

  it('leaves a new conversation the owner asked for to the next ordinary turn', async () => {
    const t = await chat(['status']);
    expect(await t.g.stores.agents.requestFreshSession('u1', t.agentId)).toBe(true);
    await t.post('/status');
    await waitFor(async () => (await t.list()).some((m) => m.kind === 'agent_text'));
    expect(t.connector.opened[1]).not.toHaveProperty('fresh_session');
    const first = (await t.list()).find((m) => m.kind === 'user_text' && m.text === 'do the job')!;
    await t.g.threads!.service.stop('u1', first.id);
    await t.post('again');
    await waitFor(() => t.connector.opened.length === 3);
    expect(t.connector.opened[2]).toMatchObject({ fresh_session: true });
  });

  it('ends with the link when the server shuts down', async () => {
    const t = await chat(['hold']);
    // `/hold` is never answered, so both turns are in flight when the links are closed.
    await t.post('/hold');
    await waitFor(() => t.turns().length === 2);
    t.g.hub.closeAll();
    await waitFor(async () =>
      (await t.list()).every((m) => !('status' in m) || !['sent', 'working'].includes(m.status!)),
    );
  });
});
