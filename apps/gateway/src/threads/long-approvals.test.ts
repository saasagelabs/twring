import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  APPROVAL_DETAIL_FEATURE,
  CLIENT_FEATURES_HEADER,
  connectorApprovalSchema,
  errorResponseSchema,
  MAX_APPROVAL_DETAIL_CHARS,
  messagePageResponseSchema,
  threadListResponseSchema,
  type ThreadMessage,
} from '@twring/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  startConnectorGateway,
  type ConnectorGateway,
  type ConnectorGatewayOptions,
} from '../connectors/harness';
import type { FakeConnectorOptions, FakeConnectorScript } from '../connectors/testing';
import { type ApprovalDetails, LONG_APPROVAL_NOTE, messageForApp } from './approval-details';

const SECRET = 'curl-the-secret-thing';
const LONG = `${SECRET} --flag 'é😀'\n`.repeat(100);
const NEW_APP = { [CLIENT_FEATURES_HEADER]: `sealed_chat, ${APPROVAL_DETAIL_FEATURE}` };
const OLD_APP = { [CLIENT_FEATURES_HEADER]: 'sealed_chat' };
type Card = Extract<ThreadMessage, { kind: 'approval' }>;

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});
async function gateway(options: ConnectorGatewayOptions = {}) {
  const g = await startConnectorGateway({ ring: {}, threads: {}, ...options });
  gateways.push(g);
  return g;
}
const code = (res: { json(): unknown }) => errorResponseSchema.parse(res.json()).error.code;
async function until<T>(get: () => T | undefined | false | Promise<T | undefined | false>) {
  for (let i = 0; i < 400; i++) {
    const value = await get();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached');
}

/** A phone of `user`, running an app that says `headers`. */
function phone(g: ConnectorGateway, agentId: string, headers = NEW_APP, user = 'alice') {
  const base = `/v1/agents/${agentId}`;
  return {
    /** Opens the chat. */
    open: () => g.send('GET', `${base}/messages`, { user, headers }),
    list: () => g.send('GET', '/v1/threads', { user, headers }),
    async cards(): Promise<Card[]> {
      const res = await g.send('GET', `${base}/messages`, { user, headers });
      return messagePageResponseSchema
        .parse(res.json())
        .messages.filter((message) => message.kind === 'approval');
    },
    type: (text: string) =>
      g.send('POST', `${base}/messages`, {
        user,
        headers,
        body: { client_id: randomUUID(), text },
      }),
    detail: (id: string) => g.send('GET', `${base}/approvals/${id}/detail`, { user, headers }),
    decide: (id: string, body: Record<string, unknown>) =>
      g.send('POST', `${base}/approvals/${id}`, { user, headers, body }),
  };
}

async function computer(g: ConnectorGateway, options: Partial<FakeConnectorOptions> = {}) {
  const linked = await g.connect('alice', {
    features: [APPROVAL_DETAIL_FEATURE],
    capabilities: { streaming_text: true, cancel: true, approvals: true },
    ...options,
  });
  const agentId = await g.createAgent('alice', linked.connectorId);
  const headers = { authorization: `Bearer ${linked.token}` };
  return {
    ...linked,
    agentId,
    ask: (requestId = 'req-1', extra: Record<string, unknown> = {}) =>
      g.send('POST', '/v1/connectors/approvals', {
        headers: { ...headers, 'idempotency-key': requestId },
        body: {
          local_agent: 'claude-code',
          request_id: requestId,
          title: 'Run a command',
          description: 'Hermes wants to change files.',
          detail: LONG,
          expires_in_s: 300,
          ...extra,
        },
      }),
    withdraw: (id: string) => g.send('DELETE', `/v1/connectors/approvals/${id}`, { headers }),
    status: async (id: string) =>
      connectorApprovalSchema.parse(
        (await g.send('GET', `/v1/connectors/approvals/${id}`, { headers })).json(),
      ).status,
  };
}
const idOf = (res: { json(): unknown }) => connectorApprovalSchema.parse(res.json()).approval_id;

/** Asks once on each turn, then waits to be stopped or answered. */
const asking =
  (extra: Record<string, unknown> = { detail: LONG }): FakeConnectorScript =>
  async (turn, ctx) => {
    const send = (type: string, fields: Record<string, unknown>) =>
      ctx.send({ type, event_id: randomUUID(), turn_id: turn.turn_id, ...fields });
    send('run.started', {});
    send('approval.required', {
      approval_id: `apr-${turn.turn_id}`,
      action: 'run_command',
      title: 'Run a command',
      description: 'Hermes wants to change files.',
      ...extra,
    });
    await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
  };
const decisions = (connector: Awaited<ReturnType<typeof computer>>['connector']) =>
  connector.received.flatMap(({ message }) =>
    message.type === 'approval.decision' ? [message.decision] : [],
  );

/** The computer says its newest request timed out before any answer reached it. */
function gaveUp(connector: Awaited<ReturnType<typeof computer>>['connector']): void {
  const turn = connector.received.at(-1)!;
  const turnId = connector.received
    .flatMap(({ message }) => (message.type === 'user.turn' ? [message.turn_id] : []))
    .at(-1)!;
  connector.send({
    type: 'channel.message',
    channel: turn.channel,
    message: {
      type: 'approval.resolved',
      event_id: randomUUID(),
      turn_id: turnId,
      approval_id: `apr-${turnId}`,
      decision: 'deny',
      by: 'timeout',
    },
  });
}

describe('long approvals from a computer', () => {
  it('needs the full text loaded before Allow; the text is only on its own route', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const g = await gateway({ logger: { level: 'trace', stream } });
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const made = await c.ask();
    expect(made.statusCode).toBe(201);
    const id = idOf(made);

    const [card] = await app.cards();
    expect(card).toMatchObject({
      status: 'pending',
      description: 'Hermes wants to change files.',
      // UTF-16 units, as the phone counts.
      detail_chars: LONG.length,
    });

    for (const body of [{ decision: 'approve' }, { decision: 'approve', read: true }]) {
      const refused = await app.decide(id, body);
      expect([refused.statusCode, code(refused)]).toEqual([409, 'approval_unread']);
      expect(refused.json()).not.toHaveProperty('message');
    }
    expect(await c.status(id)).toBe('pending');

    const loaded = await app.detail(id);
    expect(loaded.json()).toEqual({ detail: LONG });
    expect(loaded.headers['cache-control']).toBe('private, no-store');
    // Another phone, or an old app, that did not load it still cannot.
    expect(code(await app.decide(id, { decision: 'approve' }))).toBe('approval_unread');
    const allowed = await app.decide(id, { decision: 'approve', read: true });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ message: { status: 'allowed' } });
    expect(allowed.json()).not.toHaveProperty('message.detail_chars');
    expect(await c.status(id)).toBe('allowed');

    // Gone as soon as it settled.
    const late = await app.detail(id);
    expect([late.statusCode, code(late)]).toEqual([409, 'approval_already_decided']);
    expect(late.json()).toMatchObject({ message: { status: 'allowed' } });
    expect((await app.cards())[0]).not.toHaveProperty('detail_chars');

    const threads = await app.list();
    for (const seen of [
      JSON.stringify(g.threadFrames),
      JSON.stringify(g.ring!.pushes),
      JSON.stringify(await app.cards()),
      threads.body,
      lines.join(''),
    ])
      expect(seen).not.toContain(SECRET);
    expect(g.threadFrames.length).toBeGreaterThan(0);
  });

  it('denies at any time, without the text', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const id = idOf(await c.ask());
    expect((await app.decide(id, { decision: 'deny' })).statusCode).toBe(200);
    expect(await c.status(id)).toBe('denied');
    expect((await app.detail(id)).statusCode).toBe(409);
  });

  it('gives the text to its owner only', async () => {
    const g = await gateway();
    const c = await computer(g);
    await phone(g, c.agentId).open();
    const id = idOf(await c.ask());
    const bob = phone(g, c.agentId, NEW_APP, 'bob');
    expect((await bob.detail(id)).statusCode).toBe(404);
    const other = await g.createAgent('alice', c.connectorId, 'gemini');
    expect((await phone(g, other).detail(id)).statusCode).toBe(404);
    expect((await g.send('GET', `/v1/agents/${c.agentId}/approvals/${id}/detail`)).statusCode).toBe(
      401,
    );
    expect(code(await phone(g, c.agentId).decide(id, { decision: 'approve', read: true }))).toBe(
      'approval_unread',
    );
  });

  it('is refused while the app in use cannot show it, but a repeat keeps its card', async () => {
    const g = await gateway();
    const c = await computer(g);
    const refusal = async (id: string) => {
      const res = await c.ask(id);
      return [res.statusCode, code(res)];
    };
    expect(await refusal('r1')).toEqual([409, 'approval_needs_app_update']);
    await phone(g, c.agentId, OLD_APP).open();
    expect(await refusal('r1')).toEqual([409, 'approval_needs_app_update']);
    expect(await phone(g, c.agentId, OLD_APP).cards()).toEqual([]);
    // A short request is as before.
    expect((await c.ask('short', { detail: undefined })).statusCode).toBe(201);

    await phone(g, c.agentId).open();
    const first = await c.ask('r1');
    expect(first.statusCode).toBe(201);
    await phone(g, c.agentId, OLD_APP).open();
    const again = await c.ask('r1');
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await refusal('r2')).toEqual([409, 'approval_needs_app_update']);
  });

  it('an old app sees what is missing, can deny, and its Allow never works', async () => {
    const g = await gateway();
    const c = await computer(g);
    await phone(g, c.agentId).open();
    const id = idOf(await c.ask());
    const old = phone(g, c.agentId, OLD_APP);
    const [card] = await old.cards();
    expect(card?.description).toBe(`Hermes wants to change files.\n\n${LONG_APPROVAL_NOTE}`);
    const threads = threadListResponseSchema.parse((await old.list()).json());
    expect(threads.threads[0]?.last_message).toMatchObject({ description: card?.description });
    expect(code(await old.decide(id, { decision: 'approve' }))).toBe('approval_unread');
    expect((await old.decide(id, { decision: 'deny' })).statusCode).toBe(200);
    expect((await old.cards())[0]?.description).toBe('Hermes wants to change files.');
  });

  it('refuses the same id with another text, waiting or settled, and takes a true repeat', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const id = idOf(await c.ask());
    const others = [{ detail: `${LONG}; rm -rf ~` }, { detail: undefined }];
    for (const extra of others) expect(code(await c.ask('req-1', extra))).toBe('invalid_request');
    await app.detail(id);
    await app.decide(id, { decision: 'approve', read: true });
    for (const extra of others) expect(code(await c.ask('req-1', extra))).toBe('invalid_request');
    expect((await c.ask()).json()).toMatchObject({ approval_id: id, status: 'allowed' });
  });

  it('limits the size: 20,000 UTF-16 units and 48,000 bytes, however the JSON is escaped', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const refused = [
      '',
      ' \n',
      'x'.repeat(MAX_APPROVAL_DETAIL_CHARS + 1),
      '😀'.repeat(10_001),
      'ह'.repeat(16_001),
    ];
    for (const detail of refused) expect((await c.ask('big', { detail })).statusCode).toBe(400);
    const longest = '\u0001'.repeat(MAX_APPROVAL_DETAIL_CHARS - 1) + 'x';
    const made = await c.ask('max', { detail: longest });
    expect(made.statusCode).toBe(201);
    expect((await app.detail(idOf(made))).json()).toEqual({ detail: longest });
  });

  it('notes about the app only what is read again', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId, {
      [CLIENT_FEATURES_HEADER]: `${APPROVAL_DETAIL_FEATURE},office_files`,
    });
    await app.open();
    expect(g.threads!.store.appHas('alice', APPROVAL_DETAIL_FEATURE)).toBe(true);
    expect(g.threads!.store.appHas('alice', 'office_files')).toBe(false);
  });

  it('an old phone that is only signed in does not take long requests away', async () => {
    const g = await gateway();
    const c = await computer(g);
    const [newPhone, oldPhone] = [phone(g, c.agentId), phone(g, c.agentId, OLD_APP)];
    // Nothing is noted for someone without a chat.
    await newPhone.list();
    expect(g.threads!.store.appHas('alice', APPROVAL_DETAIL_FEATURE)).toBe(false);
    await newPhone.open();
    await oldPhone.list();
    expect((await c.ask('r1')).statusCode).toBe(201);
    await oldPhone.open();
    expect((await c.ask('r2')).statusCode).toBe(409);
    await newPhone.list();
    expect((await c.ask('r2')).statusCode).toBe(201);
  });

  it('a HEAD of the full text does not count as having read it', async () => {
    const g = await gateway();
    const c = await computer(g);
    await phone(g, c.agentId).open();
    const id = idOf(await c.ask('r1'));
    const [card] = await phone(g, c.agentId).cards();
    const head = await g.app.inject({
      method: 'HEAD',
      url: `/v1/agents/${c.agentId}/approvals/${card!.id}/detail`,
    });
    expect(head.statusCode).toBe(404);
    const allowed = await phone(g, c.agentId).decide(card!.id, {
      decision: 'approve',
      read: true,
    });
    expect(allowed.statusCode).toBe(409);
    expect(await c.status(id)).toBe('pending');
  });

  it('is under the read limit', async () => {
    const g = await gateway({ threads: { readRatePerMinute: 2 } });
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const id = idOf(await c.ask());
    expect((await app.detail(id)).statusCode).toBe(200);
    expect((await app.detail(id)).statusCode).toBe(429);
  });

  it('drops the text when withdrawn, deleted or cleared, and with the agent or the account', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId);
    const held = () =>
      (g.threads!.service as unknown as { approvalDetails: ApprovalDetails }).approvalDetails.size;
    const endings: ((id: string) => Promise<{ statusCode: number }>)[] = [
      (id) => c.withdraw(id),
      (id) => g.send('DELETE', `/v1/agents/${c.agentId}/messages/${id}`, { user: 'alice' }),
      () => g.send('DELETE', `/v1/agents/${c.agentId}/messages`, { user: 'alice' }),
      () => g.send('DELETE', `/v1/agents/${c.agentId}`, { user: 'alice' }),
    ];
    for (const [n, end] of endings.entries()) {
      await app.open();
      const id = idOf(await c.ask(`r${n}`));
      expect(held()).toBe(1);
      expect((await end(id)).statusCode).toBeLessThan(300);
      expect(held()).toBe(0);
      expect((await app.detail(id)).statusCode).not.toBe(200);
    }
    const again = await g.createAgent('alice', c.connectorId);
    await phone(g, again).open();
    expect((await c.ask('last')).statusCode).toBe(201);
    expect(g.threads!.store.appHas('alice', APPROVAL_DETAIL_FEATURE)).toBe(true);
    await g.threads!.service.deleteAllForUser('alice');
    expect(held()).toBe(0);
    expect(g.threads!.store.appHas('alice', APPROVAL_DETAIL_FEATURE)).toBe(false);
  });

  it('expires with its text, and a restart leaves nothing to allow', async () => {
    const g = await gateway();
    const c = await computer(g);
    const app = phone(g, c.agentId);
    await app.open();
    const id = idOf(await c.ask('soon', { expires_in_s: 10 }));
    await app.detail(id);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
    expect((await app.detail(id)).statusCode).toBe(409);
    expect(code(await app.decide(id, { decision: 'approve', read: true }))).toBe(
      'approval_already_decided',
    );
    expect(await c.status(id)).toBe('expired');
    vi.useRealTimers();

    const waiting = idOf(await c.ask('waiting'));
    await app.detail(waiting);
    g.threads!.service.stop();
    // The text is lost with the process: even before the cards expire, only Deny is left.
    expect(code(await app.decide(waiting, { decision: 'approve', read: true }))).toBe(
      'approval_unread',
    );
    await g.threads!.service.start();
    expect(await c.status(waiting)).toBe('expired');
  });
});

describe('long approvals in a typed turn', () => {
  it('tells the agent the app can show them, and Allow needs the text', async () => {
    const g = await gateway();
    const c = await computer(g, { script: asking() });
    const app = phone(g, c.agentId);
    await app.type('clean up');
    const card = await until(async () => (await app.cards())[0]);
    expect(card.detail_chars).toBe(LONG.length);
    expect(c.connector.received.map((r) => r.message)).toContainEqual(
      expect.objectContaining({ type: 'user.turn', app_features: [APPROVAL_DETAIL_FEATURE] }),
    );
    expect(code(await app.decide(card.id, { decision: 'approve', read: true }))).toBe(
      'approval_unread',
    );
    expect(decisions(c.connector)).toEqual([]);
    expect((await app.detail(card.id)).json()).toEqual({ detail: LONG });
    expect((await app.decide(card.id, { decision: 'approve', read: true })).statusCode).toBe(200);
    await until(() => decisions(c.connector).length === 1);
    expect(decisions(c.connector)).toEqual(['approve']);
    expect(JSON.stringify(g.threadFrames)).not.toContain(SECRET);
    expect((await app.detail(card.id)).statusCode).toBe(409);
  });

  it.each([
    ['the app does not know them', OLD_APP, [APPROVAL_DETAIL_FEATURE]],
    ['the computer did not say it knows them', NEW_APP, []],
  ])('says nothing and denies one at once when %s', async (_name, headers, features) => {
    const g = await gateway();
    const c = await computer(g, { script: asking(), features });
    const app = phone(g, c.agentId, headers);
    await app.type('clean up');
    await until(() => decisions(c.connector).length === 1);
    expect(decisions(c.connector)).toEqual(['deny']);
    expect(await app.cards()).toEqual([]);
    for (const { message } of c.connector.received)
      expect(message).not.toHaveProperty('app_features');
  });

  it('a short request in an old app is as before', async () => {
    const g = await gateway();
    const c = await computer(g, { script: asking({}) });
    const app = phone(g, c.agentId, OLD_APP);
    await app.type('clean up');
    const card = await until(async () => (await app.cards())[0]);
    expect(card).not.toHaveProperty('detail_chars');
    expect(card.description).toBe('Hermes wants to change files.');
    expect((await app.decide(card.id, { decision: 'approve' })).statusCode).toBe(200);
  });

  it('a text over the limit fails the turn; it is never cut into a card', async () => {
    const g = await gateway();
    const c = await computer(g, {
      script: asking({ detail: 'x'.repeat(MAX_APPROVAL_DETAIL_CHARS + 1) }),
    });
    const app = phone(g, c.agentId);
    await app.type('clean up');
    await until(() =>
      g.threadFrames.some(
        ({ frame }) =>
          frame.type === 'message.upserted' &&
          frame.message.kind === 'user_text' &&
          frame.message.status === 'failed',
      ),
    );
    expect(await app.cards()).toEqual([]);
  });

  it('an Allow the computer no longer took is corrected to expired', async () => {
    const g = await gateway();
    const c = await computer(g, { script: asking() });
    const app = phone(g, c.agentId);
    await app.type('clean up');
    const card = await until(async () => (await app.cards())[0]);
    await app.detail(card.id);
    await app.decide(card.id, { decision: 'approve', read: true });
    gaveUp(c.connector);
    await until(async () => (await app.cards())[0]?.status === 'expired');
  });

  it('Stop, and the computer settling it, both drop the text', async () => {
    const g = await gateway();
    const c = await computer(g, { script: asking() });
    const app = phone(g, c.agentId);
    const sent = (await app.type('clean up')).json<{ message: { id: string } }>();
    const card = await until(async () => (await app.cards())[0]);
    await app.detail(card.id);
    await g.send('POST', `/v1/agents/${c.agentId}/messages/${sent.message.id}/stop`, {
      user: 'alice',
    });
    await until(async () => (await app.cards())[0]?.status === 'expired');
    expect((await app.detail(card.id)).statusCode).toBe(409);

    await app.type('again');
    const second = await until(async () => (await app.cards()).find((x) => x.status === 'pending'));
    await app.detail(second.id);
    gaveUp(c.connector);
    await until(async () => (await app.cards()).every((x) => x.status === 'expired'));
    expect(code(await app.decide(second.id, { decision: 'approve', read: true }))).toBe(
      'approval_already_decided',
    );
    expect((await app.detail(second.id)).statusCode).toBe(409);
  });
});

describe('messageForApp', () => {
  const card = {
    kind: 'approval',
    status: 'pending',
    title: 'Run a command',
    detail_chars: 900,
  } as Card;

  it('keeps the note whole beside the longest reason, and splits no emoji', () => {
    for (const description of ['r'.repeat(500), '😀'.repeat(250), `x${'😀'.repeat(249)}`]) {
      const shown = messageForApp({ ...card, description }, new Set()).description;
      expect(shown.length).toBeLessThanOrEqual(500);
      expect(shown.endsWith(`\n\n${LONG_APPROVAL_NOTE}`)).toBe(true);
      expect(shown).not.toMatch(/\p{Surrogate}/u);
    }
    expect(messageForApp(card, new Set()).description).toBe(LONG_APPROVAL_NOTE);
  });

  it('changes nothing for an app that knows, or for a card that shows everything', () => {
    expect(messageForApp(card, new Set([APPROVAL_DETAIL_FEATURE]))).toBe(card);
    const short = { ...card, detail_chars: undefined };
    expect(messageForApp(short, new Set())).toBe(short);
  });
});
