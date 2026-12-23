import { describe, expect, it } from 'vitest';

import { INDONESIAN_STT_MODEL, MULTILINGUAL_STT_MODEL, createCallStt } from './call-stt';
import { CARTESIA_PREVIEW_STT_MODEL, CARTESIA_STT_MODEL } from './cartesia-stt';
import type { ResolvedSpeech } from './speech-resolver';
import { SttHealth } from './stt-health';
import { FakeSttProvider } from './testing';

const DEEPGRAM = {
  apiKey: 'twring-dg',
  sttModel: 'flux-general-en',
  sttLanguageHints: [],
};
const XAI = { endpointingMs: 400 };
const TWRING: ResolvedSpeech = {
  deepgram: { apiKey: 'twring-dg', source: 'twring' },
  cartesia: { apiKey: 'twring-cart', source: 'twring' },
  language: 'id',
};

function chain(options: {
  first?: 'cartesia' | 'deepgram';
  trialCartesia?: string;
  fallbackCartesia?: string;
  backup?: string;
}) {
  const made: { link: string; model: unknown; language?: unknown; keyterms?: unknown }[] = [];
  const fakes = new Map<string, FakeSttProvider>();
  const failovers: unknown[] = [];
  const health = new SttHealth(() => 0);
  const sttFor = createCallStt({
    deepgram: DEEPGRAM,
    xai: XAI,
    keyterms: (terms) => [...terms],
    fallback: {
      ...(options.backup !== undefined && { deepgramBackupApiKey: options.backup }),
      ...(options.fallbackCartesia !== undefined && {
        cartesia: { apiKey: options.fallbackCartesia },
      }),
      health,
      logger: { warn: (fields) => failovers.push(fields), error: () => undefined },
    },
    ...(options.first !== undefined && {
      indonesian: {
        first: options.first,
        ...(options.trialCartesia !== undefined && {
          cartesia: { apiKey: options.trialCartesia },
        }),
      },
    }),
    createDeepgram: (o) => {
      const link = `deepgram:${o.apiKey}`;
      made.push({ link, model: o.model, language: o.languageHints?.[0] });
      const fake = new FakeSttProvider(o.name ?? 'deepgram-flux');
      fakes.set(link, fake);
      return fake;
    },
    createCartesia: (o) => {
      const link = `cartesia:${o.apiKey}`;
      made.push({
        link,
        model: o.model ?? CARTESIA_STT_MODEL,
        keyterms: o.keyterms,
        language: o.languageHint,
      });
      const fake = new FakeSttProvider(`cartesia-${o.model ?? CARTESIA_STT_MODEL}`);
      fakes.set(link, fake);
      return fake;
    },
  });
  return { sttFor, made, fakes, failovers, health };
}

describe('Indonesian hearing (ADR-059)', () => {
  it('hears Indonesian on Deepgram v1.5 with the id hint, and other languages as before', () => {
    const { sttFor, made } = chain({ first: 'deepgram' });
    sttFor([], undefined, TWRING);
    sttFor([], undefined, { deepgram: TWRING.deepgram!, language: 'de' });
    sttFor([], undefined, { deepgram: TWRING.deepgram! });
    expect(made).toEqual([
      { link: 'deepgram:twring-dg', model: INDONESIAN_STT_MODEL, language: 'id' },
      { link: 'deepgram:twring-dg', model: MULTILINGUAL_STT_MODEL, language: 'de' },
      { link: 'deepgram:twring-dg', model: 'flux-general-en', language: undefined },
    ]);
  });

  it('starts with Cartesia ink-preview, then Deepgram, then the backup key', () => {
    const { sttFor, made } = chain({ first: 'cartesia', trialCartesia: 'cart', backup: 'dg-b' });
    const stt = sttFor(['Twring'], undefined, TWRING);
    expect(made.map((m) => [m.link, m.model])).toEqual([
      ['deepgram:twring-dg', INDONESIAN_STT_MODEL],
      ['deepgram:dg-b', INDONESIAN_STT_MODEL],
      ['cartesia:cart', CARTESIA_PREVIEW_STT_MODEL],
    ]);
    expect(made[2]).toMatchObject({ keyterms: ['Twring'], language: 'id' });
    expect(stt.name).toBe(`cartesia-${CARTESIA_PREVIEW_STT_MODEL}`);
  });

  it('puts Cartesia ink-preview last when Deepgram hears first', () => {
    const { sttFor } = chain({ first: 'deepgram', trialCartesia: 'cart' });
    expect(sttFor([], undefined, TWRING).name).toBe(`deepgram-${INDONESIAN_STT_MODEL}`);
  });

  it('moves from Cartesia to Deepgram on an outage, on the preview link only', async () => {
    const { sttFor, fakes, failovers, health } = chain({
      first: 'cartesia',
      trialCartesia: 'cart',
    });
    const stt = sttFor([], undefined, TWRING);
    fakes.get('cartesia:cart')!.failNextOpen = { code: 'connection_lost', recoverable: true };
    await stt.open(() => undefined, new AbortController().signal);
    expect(fakes.get('deepgram:twring-dg')!.opens).toBe(1);
    expect(failovers).toEqual([
      expect.objectContaining({ from: 'cartesia_preview', to: 'deepgram_id', own_key: false }),
    ]);
    expect(health.isDown('cartesia_preview')).toBe(true);
    // ink-2 for everyone else is untouched.
    expect(health.isDown('cartesia')).toBe(false);
  });

  it('uses the server Cartesia key even with STT_FALLBACK off; Deepgram alone without one', () => {
    const on = chain({ first: 'cartesia', trialCartesia: 'cart' });
    on.sttFor([], undefined, TWRING);
    expect(on.made.map((m) => m.link)).toEqual(['deepgram:twring-dg', 'cartesia:cart']);
    const none = chain({ first: 'cartesia' });
    const stt = none.sttFor([], undefined, TWRING);
    expect(stt).toBeInstanceOf(FakeSttProvider);
    expect(stt.name).toBe(`deepgram-${INDONESIAN_STT_MODEL}`);
  });

  it('keeps an own Deepgram key first, never the backup key; Cartesia only after it', () => {
    const { sttFor, made } = chain({ first: 'cartesia', trialCartesia: 'cart', backup: 'dg-b' });
    const stt = sttFor([], undefined, {
      deepgram: { apiKey: 'own-dg', source: 'own' },
      language: 'id',
    });
    expect(made.map((m) => m.link)).toEqual(['deepgram:own-dg', 'cartesia:cart']);
    expect(stt.name).toBe(`deepgram-${INDONESIAN_STT_MODEL}`);
  });

  it('gives an own Deepgram key their own Cartesia key as the fallback', () => {
    const { sttFor, made } = chain({ first: 'cartesia', trialCartesia: 'cart' });
    sttFor([], undefined, {
      deepgram: { apiKey: 'own-dg', source: 'own' },
      cartesia: { apiKey: 'own-cart', source: 'own' },
      language: 'id',
    });
    expect(made.map((m) => m.link)).toEqual(['deepgram:own-dg', 'cartesia:own-cart']);
  });

  it('keeps an own-key refusal on Deepgram instead of moving to Cartesia', async () => {
    const { sttFor, fakes } = chain({ first: 'cartesia', trialCartesia: 'cart' });
    const stt = sttFor([], undefined, {
      deepgram: { apiKey: 'own-dg', source: 'own' },
      language: 'id',
    });
    fakes.get('deepgram:own-dg')!.failNextOpen = { code: 'auth_failed', recoverable: false };
    await expect(stt.open(() => undefined, new AbortController().signal)).rejects.toThrow();
    expect(fakes.get('cartesia:cart')!.opens).toBe(0);
  });

  it("keeps a refusal of the Indonesian model on its own link, not on everyone's Deepgram", async () => {
    const { sttFor, fakes, health, made } = chain({ first: 'deepgram', backup: 'dg-b' });
    const stt = sttFor([], undefined, TWRING);
    fakes.get('deepgram:twring-dg')!.failNextOpen = {
      code: 'provider_error',
      recoverable: false,
      providerStatus: 400,
    };
    // Whether or not a later link takes over, only the Indonesian link is marked down.
    await stt.open(() => undefined, new AbortController().signal).catch(() => undefined);
    expect(health.isDown('deepgram_id')).toBe(true);
    expect(health.isDown('deepgram')).toBe(false);
    made.length = 0;
    sttFor([], undefined, { deepgram: TWRING.deepgram! });
    expect(made[0]).toEqual({
      link: 'deepgram:twring-dg',
      model: 'flux-general-en',
      language: undefined,
    });
  });

  it('never hears Indonesian on ink-2 when the trial hearing is not configured', () => {
    const { sttFor, made } = chain({ fallbackCartesia: 'cart' });
    sttFor([], undefined, TWRING);
    expect(made.map((m) => m.link)).toEqual(['deepgram:twring-dg']);
  });
});
