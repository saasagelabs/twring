/* eslint-disable @typescript-eslint/no-unsafe-member-access -- Fastify inject JSON is untyped. */
import { randomUUID } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import type { ThreadMessage } from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import { BillingAccounts, type BillingAccount, type Claim } from '../billing/accounts';
import { MinuteMeter, type UsageRow } from '../billing/meter';
import { BillingService } from '../billing/service';
import { TEST_KEYS } from '../connectors/harness';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { MemoryCollection } from '../store/collection';
import { createMemoryStores } from '../store/repositories';
import type { SpeechResolver } from '../voice/speech-resolver';
import { ThreadService } from './service';
import { registerMessageSpeechRoute, type MessageSpeechOptions } from './speech';
import { SqliteThreadStore } from './store';

const NOW = new Date('2027-02-10T12:00:00Z');
const NEW_APP = { 'x-app-version': '0.1.0 (999) android' };
const OLD_APP = { 'x-app-version': '0.1.0 (54) android' };
const agentId = `agt_${'a'.repeat(20)}`;
const messageId = `msg_${'b'.repeat(20)}`;
const speechUrl = `/v1/agents/${agentId}/messages/${messageId}/speech`;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** Billing on and enforcing since before NOW, on memory stores. */
function billing(mode: 'shadow' | 'on' = 'on', startAt = new Date('2027-01-01T00:00:00Z')) {
  const clock = () => NOW;
  const accounts = new BillingAccounts(
    new MemoryCollection<BillingAccount>(),
    new MemoryCollection<Claim>(),
    clock,
  );
  const meter = new MinuteMeter(new MemoryCollection<UsageRow>(), accounts, clock, {
    complimentary: () => false,
  });
  const service = new BillingService({
    mode,
    startAt,
    meter,
    accounts,
    hashKey: 'k'.repeat(32),
    now: clock,
    logger: { warn: () => undefined },
  });
  const makeTester = async (userId: string) => {
    await accounts.ensure(userId);
    await accounts.update(userId, (a) => ({ ...a, tester_until: '2027-03-01T00:00:00.000Z' }));
  };
  return { service, makeTester };
}

/** Seconds left on the person's plan, once queued debits have landed. */
async function leftAfterDebits(service: BillingService, userId: string, expected: number) {
  await vi.waitFor(async () => {
    expect((await service.standing(userId)).secondsLeft).toBe(expected);
  });
}

function listen(options: {
  service: BillingService;
  text?: string;
  ownKey?: boolean;
  allowance?: MessageSpeechOptions['allowance'];
}) {
  const app = Fastify();
  const fetcher = vi.fn(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2, 3]), { status: 200 })),
  );
  const ownKeys = { deepgram: { apiKey: 'own-key', source: 'own' } };
  const speech = options.ownKey
    ? ({ resolve: () => Promise.resolve(ownKeys) } as unknown as SpeechResolver)
    : undefined;
  registerMessageSpeechRoute(app, {
    agents: { get: () => Promise.resolve({ voice_id: 'flux-haley-en' } as never) },
    store: {
      findMessageById: () =>
        Promise.resolve({
          kind: 'agent_text',
          text: options.text ?? 'Hello there.',
        } as ThreadMessage),
    },
    deepgram: { apiKey: 'deepgram-key' },
    ...(speech && { speech }),
    userFor: () => 'alice',
    fetch: fetcher,
    billing: options.service,
    ...(options.allowance && { allowance: options.allowance }),
    planErrorMins: { android: 900 },
  });
  closers.push(() => app.close());
  return { app, fetcher };
}

async function voiceNotes(service: BillingService) {
  const stores = createMemoryStores(TEST_KEYS);
  const store = new SqliteThreadStore(':memory:', new CredentialCipher(messageKeys(TEST_KEYS)));
  const at = new Date().toISOString();
  await stores.agents.create({
    id: agentId,
    user_id: 'alice',
    name: 'Agent',
    protocol: 'cord-rest',
    endpoint_url: 'https://example.com/agent',
    voice_id: 'flux-aura-en',
    status: 'ready',
    created_at: at,
    updated_at: at,
  });
  const adapter: TwringAgentAdapter = {
    name: 'fake',
    capabilities: {
      streamingText: true,
      cancellation: true,
      resumableStream: false,
      activityEvents: false,
      toolEvents: false,
      approvals: false,
      conversationResume: false,
      serverInitiatedCalls: false,
    },
    connect: () => Promise.resolve(),
    async *sendTurn(turn) {
      await Promise.resolve();
      yield { type: 'done', event_id: randomUUID(), turn_id: turn.turnId, status: 'completed' };
    },
    close: () => Promise.resolve(),
  };
  const threadService = new ThreadService({
    store,
    agents: stores.agents,
    agentFactory: () => () => Promise.resolve(adapter),
    agentStatus: () => 'online',
    hasLiveCallToAgent: () => false,
    notify: () => undefined,
  });
  await threadService.start();
  const transcribe = vi.fn(() => Promise.resolve('hello there'));
  const app = buildApp({
    env: loadGatewayEnv(gatewayEnvFixture()),
    userFor: () => 'alice',
    agents: { stores, policy: { env: 'development' }, writeRatePerMinute: 100 },
    threads: {
      service: threadService,
      store,
      writeRatePerMinute: 30,
      readRatePerMinute: 120,
      messagesPerDay: 500,
      transcribeVoiceNote: transcribe,
    },
    billing: { service, planErrorMins: { android: 900 } },
  });
  closers.push(() => app.close());
  const send = (
    ms: number,
    headers: Record<string, string> = NEW_APP,
    clientId: string = randomUUID(),
    payload: Buffer = Buffer.from([1, 2, 3]),
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/agents/${agentId}/voice-notes?client_id=${clientId}&duration_ms=${ms}`,
      headers: { 'content-type': 'audio/mp4', ...headers },
      payload,
    });
  return { send, transcribe };
}

describe('Listen spends voice minutes when billing is on', () => {
  it('the daily allowance holds in shadow and for testers, not where plan minutes count', async () => {
    const reserve = vi.fn(() => Promise.resolve(() => undefined));
    const { service: shadow } = billing('shadow');
    await listen({ service: shadow, allowance: { reserve } }).app.inject(speechUrl);
    expect(reserve).toHaveBeenCalledTimes(1);

    const { service, makeTester } = billing();
    await listen({ service, allowance: { reserve } }).app.inject(speechUrl);
    expect(reserve).toHaveBeenCalledTimes(1);
    await makeTester('alice');
    await listen({ service, allowance: { reserve } }).app.inject(speechUrl);
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it('Listen on a 0-minute account is refused with minutes_used_up and is not synthesized', async () => {
    const { service } = billing();
    await service.debit('alice', 900, 'call');
    const { app, fetcher } = listen({ service });
    const res = await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatchObject({
      code: 'minutes_used_up',
      resets_at: '2027-03-01T00:00:00.000Z',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('an old app is refused with daily_limit_reached and the same plain message', async () => {
    const { service } = billing();
    await service.debit('alice', 900, 'call');
    const { app } = listen({ service });
    const res = await app.inject({ method: 'GET', url: speechUrl, headers: OLD_APP });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('daily_limit_reached');
    expect(res.json().error.message).toContain('voice minutes');
  });

  it('Listen debits ceil(chars * 60 / 900) seconds', async () => {
    const { service } = billing();
    const { app } = listen({ service, text: 'x'.repeat(1800) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
    await leftAfterDebits(service, 'alice', 900 - 120);
  });

  it('a cache hit is free: the second Listen of the same reply debits nothing', async () => {
    const { service } = billing();
    const { app, fetcher } = listen({ service, text: 'x'.repeat(900) });
    await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP });
    await leftAfterDebits(service, 'alice', 900 - 60);
    await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(900 - 60);
  });

  it("Listen on the person's own key is not debited", async () => {
    const { service } = billing();
    const { app } = listen({ service, text: 'x'.repeat(900), ownKey: true });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(900);
  });
});

describe('voice notes spend voice minutes when billing is on', () => {
  it('a voice note debits its seconds and is refused when nothing is left', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    expect((await notes.send(30_000)).statusCode).toBe(201);
    await leftAfterDebits(service, 'alice', 870);
    await service.debit('alice', 870, 'call');
    const refused = await notes.send(5_000);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe('minutes_used_up');
    expect(notes.transcribe).toHaveBeenCalledTimes(1);
  });

  it('rounds a voice note up to the next whole second', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    expect((await notes.send(1_200)).statusCode).toBe(201);
    await leftAfterDebits(service, 'alice', 898);
  });

  it('charges the server-measured length, never less than the phone declared', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    // 100 kB the server cannot read a length from: sized at 16 kbps, it is at least 50 s.
    const sent = await notes.send(2_000, NEW_APP, randomUUID(), Buffer.alloc(100_000));
    expect(sent.statusCode).toBe(201);
    // The stored length stays the phone's.
    expect(sent.json().message.voice).toEqual({ duration_s: 2 });
    await leftAfterDebits(service, 'alice', 850);
  });
});

describe('testers', () => {
  it("testers' Listen and voice notes are not debited", async () => {
    const { service, makeTester } = billing();
    await makeTester('alice');
    // A tester who has used today's calling time can still Listen and send voice notes.
    await service.debit('alice', 3600, 'call');
    const { app } = listen({ service, text: 'x'.repeat(900) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
    const notes = await voiceNotes(service);
    expect((await notes.send(30_000)).statusCode).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const standing = await service.standing('alice');
    expect(standing.plan.id).toBe('tester');
    expect(standing.dayUsed).toBe(3600);
  });
});

describe('edge cases (verifier)', () => {
  it('a voice note sent again with the same client id is neither transcribed nor debited twice', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    const clientId = randomUUID();
    expect((await notes.send(30_000, NEW_APP, clientId)).statusCode).toBe(201);
    await leftAfterDebits(service, 'alice', 870);
    expect((await notes.send(30_000, NEW_APP, clientId)).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notes.transcribe).toHaveBeenCalledTimes(1);
    expect((await service.standing('alice')).secondsLeft).toBe(870);
  });

  it('two voice notes with the same client id at once are debited once', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    const clientId = randomUUID();
    const [a, b] = await Promise.all([
      notes.send(30_000, NEW_APP, clientId),
      notes.send(30_000, NEW_APP, clientId),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    await leftAfterDebits(service, 'alice', 870);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notes.transcribe).toHaveBeenCalledTimes(1);
    expect((await service.standing('alice')).secondsLeft).toBe(870);
  });

  it('a failed transcription is not debited', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    notes.transcribe.mockRejectedValueOnce(new Error('provider down'));
    expect((await notes.send(30_000)).statusCode).toBeGreaterThanOrEqual(400);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(900);
  });

  it('a note heard as nothing (empty transcript) is not saved and not debited', async () => {
    const { service } = billing();
    const notes = await voiceNotes(service);
    notes.transcribe.mockResolvedValueOnce('   ');
    expect((await notes.send(30_000)).statusCode).toBeGreaterThanOrEqual(400);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(900);
  });

  it('a voice note with exactly 1 second left is admitted', async () => {
    const { service } = billing();
    await service.debit('alice', 899, 'call');
    const notes = await voiceNotes(service);
    expect((await notes.send(30_000)).statusCode).toBe(201);
    await leftAfterDebits(service, 'alice', 0);
  });

  it('two Listens of the same reply at once synthesize and debit once', async () => {
    const { service } = billing();
    const { app, fetcher } = listen({ service, text: 'x'.repeat(900) });
    const [a, b] = await Promise.all([
      app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP }),
      app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await leftAfterDebits(service, 'alice', 840);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(840);
  });

  it('a failed synthesis is not debited and a refusal is not cached', async () => {
    const { service } = billing();
    const { app, fetcher } = listen({ service, text: 'x'.repeat(900) });
    fetcher.mockImplementation(() => Promise.resolve(new Response('no', { status: 500 })));
    expect(
      (await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode,
    ).toBeGreaterThanOrEqual(500);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await service.standing('alice')).secondsLeft).toBe(900);
  });

  it('a refusal is not left in flight: the next Listen is checked again', async () => {
    const { service } = billing();
    await service.debit('alice', 900, 'call');
    const { app } = listen({ service, text: 'x'.repeat(90) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      429,
    );
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      429,
    );
  });

  it('when billing cannot be read, Listen is admitted', async () => {
    const broken = billing().service;
    // A meter that throws: admitSpeech logs and admits.
    vi.spyOn(
      (broken as unknown as { opts: { meter: MinuteMeter } }).opts.meter,
      'standing',
    ).mockRejectedValue(new Error('disk'));
    const { app } = listen({ service: broken, text: 'x'.repeat(90) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
  });
});

describe('shadow (verifier)', () => {
  it('shadow never refuses Listen or voice notes but still debits them', async () => {
    const { service } = billing('shadow');
    await service.debit('alice', 900, 'call');
    const { app } = listen({ service, text: 'x'.repeat(900) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
    const notes = await voiceNotes(service);
    expect((await notes.send(30_000)).statusCode).toBe(201);
    await vi.waitFor(async () => {
      expect((await service.standing('alice')).periodUsed).toBe(900 + 60 + 30);
    });
  });

  it('mode on before BILLING_START_AT behaves like shadow', async () => {
    const { service } = billing('on', new Date('2027-06-01T00:00:00Z'));
    await service.debit('alice', 900, 'call');
    const { app } = listen({ service, text: 'x'.repeat(90) });
    expect((await app.inject({ method: 'GET', url: speechUrl, headers: NEW_APP })).statusCode).toBe(
      200,
    );
    const notes = await voiceNotes(service);
    expect((await notes.send(5_000)).statusCode).toBe(201);
  });
});
