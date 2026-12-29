import { randomUUID } from 'node:crypto';

import {
  CHOICES_FEATURE,
  CLIENT_FEATURES_HEADER,
  errorResponseSchema,
  messagePageResponseSchema,
} from '@twring/contracts';
import { afterEach, expect, it } from 'vitest';

import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import type { FakeConnectorScript } from '../connectors/testing';

const NEW_APP = { [CLIENT_FEATURES_HEADER]: `sealed_chat,${CHOICES_FEATURE}` };
const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});
async function until<T>(get: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await get();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached');
}

/** Asks once a turn, then waits to be stopped. */
const asks: FakeConnectorScript = async (turn, ctx) => {
  ctx.send({
    type: 'choice.required',
    event_id: randomUUID(),
    turn_id: turn.turn_id,
    choice_id: 'q1',
    question: 'Which city?',
    options: [
      { id: 'c1', label: 'Chennai' },
      { id: 'c2', label: 'Pune' },
    ],
  });
  await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
};

async function setup(features = [CHOICES_FEATURE]) {
  const g = await startConnectorGateway({ ring: {}, threads: {} });
  gateways.push(g);
  const linked = await g.connect('alice', { features, script: asks });
  const agentId = await g.createAgent('alice', linked.connectorId);
  const base = `/v1/agents/${agentId}`;
  const page = async (headers: Record<string, string> = NEW_APP) =>
    messagePageResponseSchema.parse(
      (await g.send('GET', `${base}/messages`, { user: 'alice', headers })).json(),
    ).messages;
  await page();
  await g.send('POST', `${base}/messages`, {
    user: 'alice',
    headers: NEW_APP,
    body: { client_id: randomUUID(), text: 'plan' },
  });
  const answer = (id: string, body: unknown, user = 'alice') =>
    g.send('POST', `${base}/choices/${id}`, {
      user,
      headers: NEW_APP,
      body: body as Record<string, unknown>,
    });
  const wire = () =>
    linked.connector.received.map(({ message }) => message).filter((m) => m.type !== 'ping');
  return { g, base, page, answer, wire, connector: linked.connector };
}

it('a tap goes over the relay once; a second phone gets the card as it is', async () => {
  const t = await setup();
  const card = await until(async () => (await t.page()).find((m) => m.kind === 'choice'));
  expect(t.wire().find((m) => m.type === 'user.turn')).toMatchObject({ app_features: ['choices'] });
  // An older app reads the same message as text.
  expect((await t.page({})).find((m) => m.id === card.id)).toMatchObject({ kind: 'agent_text' });

  for (const bad of [{}, { option_ids: [] }, { option_ids: ['c9'] }, { decision: 'approve' }])
    expect((await t.answer(card.id, bad)).statusCode).toBe(400);
  expect((await t.answer(card.id, { option_ids: ['c1'] }, 'bob')).statusCode).toBe(404);

  const ok = await t.answer(card.id, { option_ids: ['c2'] });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toMatchObject({ message: { status: 'answered' } });
  const late = await t.answer(card.id, { option_ids: ['c1'] });
  expect(late.statusCode).toBe(409);
  expect(errorResponseSchema.parse(late.json()).error.code).toBe('choice_settled');
  expect(late.json()).toMatchObject({
    message: { kind: 'choice', status: 'answered', answer: { option_ids: ['c2'] } },
  });
  await until(() => Promise.resolve(t.wire().some((m) => m.type === 'choice.answer')));
  expect(t.wire().filter((m) => m.type === 'choice.answer')).toMatchObject([
    { choice_id: 'q1', option_ids: ['c2'] },
  ]);
});

it('a computer that never said it asks gets nothing it would not know', async () => {
  const t = await setup([]);
  await until(() => Promise.resolve(t.wire().some((m) => m.type === 'choice.cancel')));
  expect(t.wire().find((m) => m.type === 'user.turn')).not.toHaveProperty('app_features');
  expect((await t.page()).some((m) => m.kind === 'choice')).toBe(false);
});

it('the commands a computer lists are on their route, for the owner, while it is connected', async () => {
  const t = await setup();
  const get = async (user = 'alice') => t.g.send('GET', `${t.base}/commands`, { user });
  expect((await get()).json()).toEqual({ commands: [] });
  const commands = [{ name: 'help', description: 'Show help' }];
  t.connector.send({
    type: 'connector.hello',
    protocol: 'cord-relay/1',
    agent_protocol: 'cord-agent/1',
    agents: [{ id: 'claude-code', label: 'Claude Code', kind: 'claude-code' }],
    commands,
  });
  await until(async () => (await get()).json<{ commands: unknown[] }>().commands.length > 0);
  expect((await get()).json()).toEqual({ commands });
  expect((await get('bob')).statusCode).toBe(404);
  t.connector.terminate();
  await until(async () => (await get()).json<{ commands: unknown[] }>().commands.length === 0);
});
