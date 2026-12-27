import { describe, expect, it } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { createCallStt } from './call-stt';
import { LanguageDetectGate } from './detecting-stt';
import type { ResolvedSpeech } from './speech-resolver';
import { SttHealth } from './stt-health';
import { FakeSttProvider } from './testing';

const NEVER_CHOSE: ResolvedSpeech = {
  deepgram: { apiKey: 'twring-dg', source: 'twring' },
  listening: 'deepgram',
  detectLanguage: true,
};
const DETECTOR = 'flux-general-multi-v1.5';

function build({ detect = true, sttModel = 'flux-general-en' } = {}) {
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const made: { options: Record<string, unknown>; fake: FakeSttProvider }[] = [];
  const health = new SttHealth(() => 0);
  const make = (options: object) => {
    const fake = new FakeSttProvider('deepgram-flux');
    made.push({ options: { ...options }, fake });
    return fake;
  };
  const sttFor = createCallStt({
    deepgram: { apiKey: 'twring-dg', sttModel, sttLanguageHints: [], sttEotThreshold: 0.85 },
    xai: { endpointingMs: 400 },
    keyterms: (terms) => [...terms],
    fallback: {
      deepgramBackupApiKey: 'dg-backup',
      cartesia: { apiKey: 'cart' },
      health,
      logger: { warn: () => undefined, error: () => undefined },
    },
    ...(detect && {
      detect: { gate: new LanguageDetectGate(() => scheduler.now()), scheduler, logger },
    }),
    createDeepgram: make,
    createXai: make,
    createCartesia: make,
  });
  const detectors = () => made.filter((m) => m.options.model === DETECTOR);
  const call = async (speech: ResolvedSpeech | undefined, before?: () => void) => {
    const stt = sttFor(['Acme'], undefined, speech);
    before?.();
    stt.attachCall?.({ callId: 'call_a', agentAudible: () => false });
    const session = await stt.open(() => undefined, new AbortController().signal);
    await flushMicrotasks();
    return { stt, session };
  };
  return { call, made, detectors, health, logger, scheduler };
}

describe('who is listened to for their language (ADR-068)', () => {
  it('a person who never chose one: a second session with no hint, on the same key', async () => {
    const t = build();
    await t.call(NEVER_CHOSE);
    const [detector] = t.detectors();
    expect(detector!.options).toEqual({
      apiKey: 'twring-dg',
      model: DETECTOR,
      name: `deepgram-${DETECTOR}`,
      keyterms: ['Acme'],
      eotThreshold: 0.85,
    });
    expect(detector!.fake.opens).toBe(1);
    expect(t.logger.names()).toEqual(['lang_detect_started']);
  });

  const never: [string, ResolvedSpeech | undefined][] = [
    ['a call without resolved keys', undefined],
    [
      'a person who chose',
      { deepgram: { apiKey: 'twring-dg', source: 'twring' }, listening: 'deepgram' },
    ],
    ['a person with a language', { ...NEVER_CHOSE, language: 'hi' }],
    ['an own Deepgram key', { ...NEVER_CHOSE, deepgram: { apiKey: 'own', source: 'own' } }],
    [
      'listening on xAI',
      { ...NEVER_CHOSE, listening: 'xai', xai: { apiKey: 'own-xai', source: 'own' } },
    ],
  ];
  it.each(never)('never %s', async (_name, speech) => {
    const t = build();
    const { stt } = await t.call(speech);
    expect(t.detectors()).toEqual([]);
    expect('attachCall' in stt).toBe(false);
    expect(t.logger.events).toEqual([]);
  });

  it('never on a server whose first model is not English only', async () => {
    const t = build({ sttModel: 'flux-general-multi' });
    await t.call(NEVER_CHOSE);
    expect(t.detectors()).toEqual([]);
  });

  it('never while the main Deepgram link is down, or once this call left it', async () => {
    const down = build();
    down.health.markDown('deepgram', 'key', 'open_402');
    await down.call(NEVER_CHOSE);
    expect(down.detectors()[0]!.fake.opens).toBe(0);

    const refused = build();
    await refused.call(NEVER_CHOSE, () => {
      refused.made[0]!.fake.failNextOpen = { code: 'auth_failed', recoverable: false };
    });
    expect(refused.made[1]!.fake.opens).toBe(1); // the backup key hears the call
    expect(refused.detectors()[0]!.fake.opens).toBe(0);
    expect(refused.logger.events.map((e) => e.fields.reason_code)).toEqual(['link_down']);
  });

  it('with the setting off, builds, opens, schedules and logs nothing more', async () => {
    const t = build({ detect: false });
    const { stt } = await t.call(NEVER_CHOSE);
    expect(t.made.map((m) => m.options.apiKey)).toEqual(['twring-dg', 'dg-backup', 'cart']);
    expect('attachCall' in stt).toBe(false);
    expect([t.scheduler.pending, t.logger.events.length]).toEqual([0, 0]);
  });

  it('a second listener that is refused never marks the shared link down', async () => {
    const t = build();
    const { session } = await t.call(NEVER_CHOSE);
    t.detectors()[0]!.fake.send({
      type: 'error',
      error: { code: 'auth_failed', recoverable: false, providerStatus: 429 },
    });
    expect(t.health.isDown('deepgram')).toBe(false);
    await session.close();
  });
});
