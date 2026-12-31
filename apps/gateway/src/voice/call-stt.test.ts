import { describe, expect, it } from 'vitest';

import { createCallStt } from './call-stt';
import { SttHealth } from './stt-health';
import { FakeSttProvider } from './testing';

const DEEPGRAM = {
  apiKey: 'twring-dg',
  sttModel: 'flux-general-en',
  sttLanguageHints: [],
  sttKeyterms: ['Twring'],
  sttEotThreshold: 0.7,
  sttEotTimeoutMs: 5000,
};
const XAI = { endpointingMs: 400, smartTurn: 0.5, smartTurnTimeoutMs: 900 };

function build(extra: { sttEagerEotThreshold?: number } = {}) {
  const made: { provider: string; options: Record<string, unknown> }[] = [];
  const sttFor = createCallStt({
    deepgram: { ...DEEPGRAM, ...extra },
    xai: XAI,
    keyterms: (terms, name) => [...terms, ...(name ? [name] : [])],
    createDeepgram: (options) => {
      made.push({ provider: 'deepgram', options: { ...options } });
      return new FakeSttProvider();
    },
    createXai: (options) => {
      made.push({ provider: 'xai', options: { ...options } });
      return new FakeSttProvider();
    },
  });
  return { sttFor, made };
}

describe('createCallStt', () => {
  it('measures the early end on the English model only (ADR-080)', () => {
    const { sttFor, made } = build({ sttEagerEotThreshold: 0.6 });
    const deepgram = { apiKey: 'twring-dg', source: 'twring' as const };
    sttFor([], undefined, { deepgram });
    sttFor([], undefined, { deepgram, language: 'hi' });
    sttFor([], undefined, { deepgram, language: 'ta' });
    expect(made.map((m) => m.options.eagerEotThreshold)).toEqual([0.6, undefined, undefined]);
  });

  it('listens on xAI with the own key, the merged keyterms and the XAI_STT settings', () => {
    const { sttFor, made } = build();
    sttFor(['Acme'], 'Nova', {
      deepgram: { apiKey: 'twring-dg', source: 'twring' },
      xai: { apiKey: 'own-xai', source: 'own' },
      listening: 'xai',
    });
    expect(made).toEqual([
      {
        provider: 'xai',
        options: {
          apiKey: 'own-xai',
          keyterms: ['Acme', 'Nova'],
          endpointingMs: 400,
          smartTurn: 0.5,
          smartTurnTimeoutMs: 900,
        },
      },
    ]);
  });

  it('listens on Deepgram otherwise, on the own key when there is one', () => {
    const { sttFor, made } = build();
    sttFor(['Acme'], 'Nova', {
      deepgram: { apiKey: 'own-dg', source: 'own' },
      xai: { apiKey: 'own-xai', source: 'own' },
      listening: 'deepgram',
    });
    sttFor(['Acme'], 'Nova');
    expect(made.map((m) => [m.provider, m.options.apiKey, m.options.keyterms])).toEqual([
      ['deepgram', 'own-dg', ['Acme', 'Nova']],
      ['deepgram', 'twring-dg', ['Acme', 'Nova']],
    ]);
  });

  it('never builds xAI listening without an xAI key', () => {
    const { sttFor, made } = build();
    sttFor([], undefined, { listening: 'xai' });
    expect(made.map((m) => m.provider)).toEqual(['deepgram']);
  });
});

describe('createCallStt fallback chain (ADR-056)', () => {
  const logged: Record<string, unknown>[] = [];
  const logger = {
    warn: (fields: Record<string, unknown>) => logged.push(fields),
    error: (fields: Record<string, unknown>) => logged.push(fields),
  };
  function chain(fallback: { backup?: string; cartesia?: string }) {
    const keys: string[] = [];
    const words: (readonly string[] | undefined)[] = [];
    const fakes: FakeSttProvider[] = [];
    const sttFor = createCallStt({
      deepgram: DEEPGRAM,
      xai: XAI,
      keyterms: (terms) => [...terms],
      fallback: {
        ...(fallback.backup !== undefined && { deepgramBackupApiKey: fallback.backup }),
        ...(fallback.cartesia !== undefined && { cartesia: { apiKey: fallback.cartesia } }),
        health: new SttHealth(() => 0),
        logger,
      },
      createDeepgram: (options) => {
        keys.push(`deepgram:${options.apiKey}`);
        const fake = new FakeSttProvider('deepgram-flux');
        fakes.push(fake);
        return fake;
      },
      createCartesia: (options) => {
        keys.push(`cartesia:${options.apiKey}`);
        words.push(options.keyterms);
        return new FakeSttProvider('cartesia-ink-2');
      },
    });
    return { sttFor, keys, words, fakes };
  }

  it('chains the server key, the backup key and Cartesia for Twring keys', () => {
    const { sttFor, keys } = chain({ backup: 'dg-backup', cartesia: 'cart' });
    const stt = sttFor([], undefined, { deepgram: { apiKey: 'twring-dg', source: 'twring' } });
    expect(keys).toEqual(['deepgram:twring-dg', 'deepgram:dg-backup', 'cartesia:cart']);
    expect(stt).not.toBeInstanceOf(FakeSttProvider);
    expect(stt.name).toBe('deepgram-flux');
  });

  it("gives Cartesia the call's keyterms too", () => {
    const { sttFor, words } = chain({ cartesia: 'cart' });
    sttFor(['Rishfits'], undefined, { deepgram: { apiKey: 'twring-dg', source: 'twring' } });
    expect(words).toEqual([['Rishfits']]);
  });

  it('leaves Cartesia out for a language ink-2 does not hear', () => {
    const { sttFor, keys } = chain({ backup: 'dg-backup', cartesia: 'cart' });
    sttFor([], undefined, { deepgram: { apiKey: 'twring-dg', source: 'twring' }, language: 'de' });
    sttFor([], undefined, { deepgram: { apiKey: 'twring-dg', source: 'twring' }, language: 'hi' });
    expect(keys).toEqual([
      'deepgram:twring-dg',
      'deepgram:dg-backup',
      'deepgram:twring-dg',
      'deepgram:dg-backup',
      'cartesia:cart',
    ]);
  });

  it('returns the bare provider when there is nothing to fall back to', () => {
    const { sttFor } = chain({});
    expect(sttFor([], undefined, undefined)).toBeInstanceOf(FakeSttProvider);
  });

  it('never gives an own key the backup Deepgram key; Cartesia on their own key first', () => {
    const { sttFor, keys } = chain({ backup: 'dg-backup', cartesia: 'cart' });
    sttFor([], undefined, {
      deepgram: { apiKey: 'own-dg', source: 'own' },
      cartesia: { apiKey: 'own-cart', source: 'own' },
    });
    expect(keys).toEqual(['deepgram:own-dg', 'cartesia:own-cart']);
  });

  it('keeps an own-key refusal so the phone can say the key was refused', async () => {
    const { sttFor, fakes } = chain({ cartesia: 'cart' });
    const stt = sttFor([], undefined, { deepgram: { apiKey: 'own-dg', source: 'own' } });
    const events: unknown[] = [];
    await stt.open((e) => events.push(e), new AbortController().signal);
    fakes[0]!.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    expect(events).toEqual([{ type: 'error', error: { code: 'auth_failed', recoverable: false } }]);
  });
});
