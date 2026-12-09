import { describe, expect, it, vi } from 'vitest';

import { createCartesiaTranscriber } from './cartesia-prerecorded';
import { CARTESIA_API_VERSION } from './cartesia-tts';
import { PrerecordedTranscriptionError } from './deepgram-prerecorded';
import { withPrerecordedFallback, type TranscribeVoiceNote } from './prerecorded-fallback';
import { SttHealth } from './stt-health';

const AUDIO = new Uint8Array([1, 2, 3]);

describe('createCartesiaTranscriber', () => {
  it('posts the note, model and language with the key and version headers', async () => {
    const doFetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify({ text: ' hello there ' }))),
    );
    const transcribe = createCartesiaTranscriber('cart-key', doFetch, 0);
    await expect(
      transcribe(AUDIO, 'audio/mp4', undefined, ['Nova'], undefined, 'hi'),
    ).resolves.toBe('hello there');
    const [url, init] = doFetch.mock.calls[0]!;
    expect(url).toBe('https://api.cartesia.ai/stt');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer cart-key',
      'Cartesia-Version': CARTESIA_API_VERSION,
    });
    const form = init?.body as FormData;
    expect(form.get('model')).toBe('ink-whisper');
    expect(form.get('language')).toBe('hi');
    expect((form.get('file') as File).name).toBe('note.m4a');
    expect(form.has('keyterm')).toBe(false);
  });

  it('turns a bad answer into a provider failure and silence into empty', async () => {
    const bad = createCartesiaTranscriber(
      'k',
      () => Promise.resolve(new Response(JSON.stringify({ nope: 1 }))),
      0,
    );
    await expect(bad(AUDIO, 'audio/wav')).rejects.toMatchObject({ code: 'provider_failure' });
    const empty = createCartesiaTranscriber(
      'k',
      () => Promise.resolve(new Response(JSON.stringify({ text: '  ' }))),
      0,
    );
    await expect(empty(AUDIO, 'audio/wav')).rejects.toMatchObject({ code: 'empty' });
    const refused = createCartesiaTranscriber(
      'k',
      () => Promise.resolve(new Response('', { status: 401 })),
      0,
    );
    await expect(refused(AUDIO, 'audio/wav')).rejects.toMatchObject({ status: 401 });
  });
});

function setup(
  primaryFails: Record<string, PrerecordedTranscriptionError | undefined>,
  options: { backup?: boolean; cartesia?: boolean; health?: SttHealth } = {},
) {
  const keys: string[] = [];
  const primary: TranscribeVoiceNote = (_a, _c, _s, _k, key = 'server') => {
    keys.push(`deepgram:${key}`);
    const error = primaryFails[key];
    return error === undefined ? Promise.resolve(`heard on ${key}`) : Promise.reject(error);
  };
  const cartesia: TranscribeVoiceNote = () => {
    keys.push('cartesia');
    return Promise.resolve('heard on cartesia');
  };
  const moves: string[] = [];
  const transcribe = withPrerecordedFallback({
    primary,
    serverKey: 'server',
    ...(options.backup !== false && { backupKey: 'backup' }),
    ...(options.cartesia !== false && { cartesia }),
    ...(options.health !== undefined && { health: options.health }),
    onFailover: (from, to, reason) => moves.push(`${from}>${to}:${reason}`),
  });
  return { transcribe, keys, moves };
}

const failure = (status?: number) => new PrerecordedTranscriptionError('provider_failure', status);

describe('withPrerecordedFallback', () => {
  it('moves a refused key to the backup key, then to Cartesia', async () => {
    const s = setup({ server: failure(402), backup: failure(401) });
    await expect(s.transcribe(AUDIO, 'audio/wav')).resolves.toBe('heard on cartesia');
    expect(s.keys).toEqual(['deepgram:server', 'deepgram:backup', 'cartesia']);
    expect(s.moves).toEqual([
      'deepgram>deepgram_backup:open_402',
      'deepgram_backup>cartesia:open_401',
    ]);
  });

  it('skips the backup key on a Deepgram outage', async () => {
    const s = setup({ server: failure(503) });
    await expect(s.transcribe(AUDIO, 'audio/wav')).resolves.toBe('heard on cartesia');
    expect(s.keys).toEqual(['deepgram:server', 'cartesia']);
  });

  it('never falls back on a person own key, an empty note or a cancelled request', async () => {
    const own = setup({ mine: failure(401) });
    await expect(own.transcribe(AUDIO, 'audio/wav', undefined, [], 'mine')).rejects.toMatchObject({
      status: 401,
    });
    expect(own.keys).toEqual(['deepgram:mine']);

    const empty = setup({ server: new PrerecordedTranscriptionError('empty') });
    await expect(empty.transcribe(AUDIO, 'audio/wav')).rejects.toMatchObject({ code: 'empty' });
    expect(empty.keys).toEqual(['deepgram:server']);

    const controller = new AbortController();
    controller.abort();
    const cancelled = setup({ server: failure(503) });
    await expect(cancelled.transcribe(AUDIO, 'audio/wav', controller.signal)).rejects.toBeDefined();
    expect(cancelled.keys).toEqual(['deepgram:server']);
  });

  it('skips a refused server key for later notes through the shared health', async () => {
    const health = new SttHealth(() => 0);
    const first = setup({ server: failure(402) }, { health });
    await first.transcribe(AUDIO, 'audio/wav');
    const second = setup({}, { health });
    await expect(second.transcribe(AUDIO, 'audio/wav')).resolves.toBe('heard on backup');
    expect(second.keys).toEqual(['deepgram:backup']);
  });

  it('rethrows the Deepgram error when there is no Cartesia', async () => {
    const s = setup({ server: failure(503) }, { cartesia: false });
    await expect(s.transcribe(AUDIO, 'audio/wav')).rejects.toMatchObject({ status: 503 });
  });
});
