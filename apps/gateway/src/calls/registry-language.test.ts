import { FakeAgentAdapter } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import type { CallHistoryItem } from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it, vi } from 'vitest';

import type { RoomService } from '../livekit/rooms';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import type * as RuntimeModule from './runtime';
import { CallRegistry, type SavedAgentCall } from './registry';
import { FakeTransport, ManualScheduler, recordingLogger } from './testing';

const runtimeLanguages = vi.hoisted(() => [] as (string | undefined)[]);
const ttsForLanguage = vi.hoisted(() => [] as RuntimeModule.CallRuntimeOptions['ttsForLanguage'][]);
vi.mock('./runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof RuntimeModule>();
  class RecordingCallRuntime extends actual.CallRuntime {
    constructor(options: ConstructorParameters<typeof actual.CallRuntime>[0]) {
      runtimeLanguages.push(options.language);
      ttsForLanguage.push(options.ttsForLanguage);
      super(options);
    }
  }
  return { ...actual, CallRuntime: RecordingCallRuntime };
});

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

const agentFor = (userId: string): SavedAgentCall => ({
  userId,
  agentId: `agt_${'a'.repeat(20)}`,
  agentName: 'Agent',
  protocol: 'cord-rest',
  voiceId: 'flux-aura-en',
  keyterms: [],
  createAgent: () => Promise.resolve(new FakeAgentAdapter()),
});

function registry(
  ttsForVoice: ConstructorParameters<typeof CallRegistry>[0]['ttsForVoice'] = () =>
    new FakeTtsProvider(),
) {
  return new CallRegistry({
    env: loadGatewayEnv(gatewayEnvFixture({})),
    liveKitUrl: 'wss://cord-test.livekit.invalid',
    rooms,
    tokens: { caller: () => Promise.resolve('c'), gateway: () => Promise.resolve('g') },
    transports: () => new FakeTransport(),
    voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
    sttForKeyterms: () => new FakeSttProvider(),
    ttsForVoice,
    history: {
      record: (_u: string, _i: CallHistoryItem) => Promise.resolve(),
      list: () => Promise.resolve([]),
    } as never,
    scheduler: new ManualScheduler(),
    logger: recordingLogger(),
  });
}

describe('account words on a call (ADR-042)', () => {
  it('reach the STT builder, and a mid-call refresh rebuilds only the owner’s live calls', async () => {
    const seen: unknown[] = [];
    const r = new CallRegistry({
      env: loadGatewayEnv(gatewayEnvFixture({})),
      liveKitUrl: 'wss://cord-test.livekit.invalid',
      rooms,
      tokens: { caller: () => Promise.resolve('c'), gateway: () => Promise.resolve('g') },
      transports: () => new FakeTransport(),
      voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
      sttForKeyterms: (_terms, _name, _speech, account) => {
        seen.push(account);
        return new FakeSttProvider();
      },
      ttsForVoice: () => new FakeTtsProvider(),
      scheduler: new ManualScheduler(),
      logger: recordingLogger(),
    });
    const account = { ownerName: 'Ada Lovelace', words: ['SaaSage'] };
    await r.create({ ...agentFor('asha'), account }, 'asha');
    await r.create(agentFor('bob'), 'bob');
    expect(seen).toEqual([account, undefined]);
    const rebuilt: string[] = [];
    await r.refreshKeyterms('asha', (agent) => {
      rebuilt.push(agent.userId);
      return Promise.resolve(['Twring']);
    });
    expect(rebuilt).toEqual(['asha']);
  });
});

describe('the call runtime gets the language the person speaks', () => {
  it('Hindi reaches the runtime; English stays unset', async () => {
    runtimeLanguages.length = 0;
    const r = registry();
    const dg = { apiKey: 'dg', source: 'twring' as const };
    await r.create(agentFor('asha'), 'asha', { speech: { deepgram: dg, language: 'hi' } });
    await r.create(agentFor('bob'), 'bob', { speech: { deepgram: dg } });
    expect(runtimeLanguages).toEqual(['hi', undefined]);
  });
});

describe('which calls may switch language by themselves (ADR-069)', () => {
  const dg = { apiKey: 'dg', source: 'twring' as const };
  const cartesia = { apiKey: 'ct', source: 'twring' as const };
  type Speech = NonNullable<NonNullable<Parameters<CallRegistry['create']>[2]>['speech']>;
  const cases: [string, Speech, string, boolean][] = [
    [
      'one that never chose, with Cartesia',
      { deepgram: dg, cartesia, detectLanguage: true },
      'flux-aura-en',
      true,
    ],
    ['no Cartesia key', { deepgram: dg, detectLanguage: true }, 'flux-aura-en', false],
    ['a Grok voice', { deepgram: dg, cartesia, detectLanguage: true }, 'xai-eve-en', false],
    ['one that chose', { deepgram: dg, cartesia }, 'flux-aura-en', false],
  ];
  it.each(cases)('%s', async (_name, speech, voiceId, may) => {
    ttsForLanguage.length = 0;
    const asked: unknown[] = [];
    const r = registry((...args) => {
      asked.push(args);
      return new FakeTtsProvider();
    });
    await r.create({ ...agentFor('asha'), voiceId }, 'asha', { speech });
    expect(ttsForLanguage[0] !== undefined).toBe(may);
    if (!may) return;
    ttsForLanguage[0]!('ta');
    expect(asked.at(-1)).toEqual([voiceId, { ...speech, language: 'ta' }, { primaryFirst: true }]);
  });
});
