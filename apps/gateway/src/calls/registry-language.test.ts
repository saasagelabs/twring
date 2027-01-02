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
const englishTts = vi.hoisted(() => [] as RuntimeModule.CallRuntimeOptions['englishTts'][]);
const holdLineTts = vi.hoisted(() => [] as RuntimeModule.CallRuntimeOptions['holdLineTts'][]);
vi.mock('./runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof RuntimeModule>();
  class RecordingCallRuntime extends actual.CallRuntime {
    constructor(options: ConstructorParameters<typeof actual.CallRuntime>[0]) {
      runtimeLanguages.push(options.language);
      ttsForLanguage.push(options.ttsForLanguage);
      holdLineTts.push(options.holdLineTts);
      englishTts.push(options.englishTts);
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
  env: Parameters<typeof gatewayEnvFixture>[0] = {},
) {
  return new CallRegistry({
    env: loadGatewayEnv(gatewayEnvFixture(env)),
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
    expect(asked.at(-1)).toEqual([voiceId, { ...speech, language: 'ta' }, { noBackup: true }]);
  });
});

describe('the voice of a call in letters an English voice cannot read (ADR-069)', () => {
  const dg = { apiKey: 'dg', source: 'twring' as const };
  const own = { apiKey: 'ct', source: 'own' as const };
  const cartesia = { apiKey: 'ct', source: 'twring' as const };
  async function asked(language: 'ta' | 'hi' | 'es', key: typeof own | typeof cartesia) {
    englishTts.length = 0;
    const voices: unknown[] = [];
    const r = registry((_voice, speech, options) => {
      voices.push([speech?.language, options?.noBackup === true]);
      return new FakeTtsProvider();
    });
    const speech = { deepgram: dg, cartesia: key, language };
    await r.create({ ...agentFor('asha'), voiceId: 'flux-haley-en' }, 'asha', { speech });
    return { voices, english: englishTts[0] };
  }

  it('has no English backup of its own, and an English voice to go on in', async () => {
    for (const language of ['ta', 'hi'] as const) {
      const { voices, english } = await asked(language, cartesia);
      expect(voices).toEqual([
        [language, true],
        [undefined, false],
      ]);
      expect(english!.unless({ code: 'auth_failed', recoverable: false })).toBe(false);
    }
  });

  it('a refused key of their own still ends the call; Spanish keeps its backup', async () => {
    const { english } = await asked('ta', own);
    expect(english!.unless({ code: 'auth_failed', recoverable: false })).toBe(true);
    expect(english!.unless({ code: 'connection_lost', recoverable: true })).toBe(false);
    const spanish = await asked('es', cartesia);
    expect(spanish.voices).toEqual([['es', false]]);
    expect(spanish.english).toBeUndefined();
  });
});

describe('the voice of the short "Yes?" in a hold (ADR-015)', () => {
  const dg = { apiKey: 'dg', source: 'twring' as const };
  const cartesia = { apiKey: 'ct', source: 'twring' as const };
  const on = { SPEAKER_HOLD: 'on', SPEAKER_HOLD_LINE: 'true' };

  it('is the voice of the call: its own settings for its language, another only after a switch', async () => {
    for (const [speech, own] of [
      [{ deepgram: dg, cartesia }, 'en'],
      [{ deepgram: dg, cartesia, language: 'hi' as const }, 'hi'],
    ] as const) {
      holdLineTts.length = 0;
      const asked: unknown[] = [];
      const r = registry((...args) => {
        asked.push(args);
        return new FakeTtsProvider();
      }, on);
      await r.create(agentFor('asha'), 'asha', { speech });
      holdLineTts[0]!(own);
      expect(asked.at(-1)).toEqual(['flux-aura-en', speech, { noBackup: true }]);
      expect('language' in speech).toBe('language' in (asked.at(-1) as object[])[1]!);
      holdLineTts[0]!('ta');
      expect(asked.at(-1)).toEqual([
        'flux-aura-en',
        { ...speech, language: 'ta' },
        { noBackup: true },
      ]);
    }
  });

  it('is absent unless both switches are on', async () => {
    for (const env of [{}, { SPEAKER_HOLD: 'on' }, { ...on, SPEAKER_HOLD: 'shadow' }]) {
      holdLineTts.length = 0;
      await registry(undefined, env).create(agentFor('asha'), 'asha', { speech: { deepgram: dg } });
      expect(holdLineTts).toEqual([undefined]);
    }
  });
});
