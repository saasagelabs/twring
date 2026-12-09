import { describe, expect, it } from 'vitest';

import {
  ENDPOINT_MS,
  FLUSH_TIMEOUT_MS,
  NO_TEXT_MS,
  createCartesiaStt,
  isVoiced,
} from './cartesia-stt';
import { CARTESIA_API_VERSION } from './cartesia-tts';
import { fakeSocketFactory } from './testing';
import { VoiceProviderError, type SttEvent } from './types';

const KEY = 'fake-cartesia-key-for-tests';

/** Manual timers: `advance(ms)` fires every timer due by then, in order. */
function manualTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimeout = (fn: () => void, ms: number) => {
    const id = (seq += 1);
    timers.set(id, { at: now + ms, fn });
    return () => {
      timers.delete(id);
    };
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  return { setTimeout, advance };
}

const loud = () => new Int16Array(320).fill(3000);
const silent = () => new Int16Array(320);

async function openSession() {
  const factory = fakeSocketFactory();
  const timers = manualTimers();
  const events: SttEvent[] = [];
  const stt = createCartesiaStt({
    apiKey: KEY,
    language: 'en',
    socketFactory: factory,
    setTimeout: timers.setTimeout,
  });
  const session = await stt.open((e) => events.push(e), new AbortController().signal);
  const socket = factory.sockets[0]!;
  return { stt, session, socket, events, timers };
}

describe('Cartesia ink-whisper STT', () => {
  it('opens with the model, audio format, language and version, and the key header', async () => {
    const { stt, socket } = await openSession();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe('wss://api.cartesia.ai/stt/websocket');
    expect(url.searchParams.get('model')).toBe('ink-whisper');
    expect(url.searchParams.get('encoding')).toBe('pcm_s16le');
    expect(url.searchParams.get('sample_rate')).toBe('16000');
    expect(url.searchParams.get('language')).toBe('en');
    expect(url.searchParams.get('cartesia_version')).toBe(CARTESIA_API_VERSION);
    expect(socket.headers).toEqual({ 'X-API-Key': KEY });
    expect(socket.url).not.toContain(KEY);
    expect(stt.name).toBe('cartesia-ink-whisper');
  });

  it('starts a turn on the first words, dedups partials and keeps finals', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'transcript', is_final: false, text: '' });
    expect(events).toEqual([]);
    socket.receive({ type: 'transcript', is_final: false, text: 'hello' });
    socket.receive({ type: 'transcript', is_final: false, text: 'hello' });
    socket.receive({ type: 'transcript', is_final: true, text: 'hello there' });
    socket.receive({ type: 'transcript', is_final: false, text: 'friend' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'partial', turnIndex: 0, text: 'hello' },
      { type: 'partial', turnIndex: 0, text: 'hello there' },
      { type: 'partial', turnIndex: 0, text: 'hello there friend' },
    ]);
  });

  it('ends a turn on silence: finalize, then flush_done gives the finals', async () => {
    const { session, socket, events, timers } = await openSession();
    socket.receive({ type: 'transcript', is_final: true, text: 'book a table' });
    session.sendAudio(loud());
    timers.advance(ENDPOINT_MS - 1);
    session.sendAudio(loud());
    timers.advance(ENDPOINT_MS - 1);
    expect(socket.sent).not.toContain('finalize');
    session.sendAudio(silent());
    timers.advance(1);
    expect(socket.sent).toContain('finalize');
    socket.receive({ type: 'transcript', is_final: true, text: 'for two' });
    socket.receive({ type: 'flush_done' });
    expect(events.at(-1)).toEqual({
      type: 'turn_ended',
      turnIndex: 0,
      text: 'book a table for two',
    });
    socket.receive({ type: 'transcript', is_final: false, text: 'next' });
    expect(events.at(-2)).toEqual({ type: 'speech_started', turnIndex: 1 });
  });

  it('ends the turn when flush_done never comes', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'transcript', is_final: true, text: 'yes' });
    timers.advance(ENDPOINT_MS + FLUSH_TIMEOUT_MS);
    expect(events.at(-1)).toEqual({ type: 'turn_ended', turnIndex: 0, text: 'yes' });
  });

  it('discards a turn with no words', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'transcript', is_final: false, text: 'uh' });
    socket.receive({ type: 'transcript', is_final: false, text: ' ' });
    timers.advance(ENDPOINT_MS);
    socket.receive({ type: 'flush_done' });
    expect(events.at(-1)).toEqual({ type: 'speech_discarded', turnIndex: 0 });
  });

  it('ends the turn under steady noise once no new words arrive', async () => {
    const { session, socket, events, timers } = await openSession();
    socket.receive({ type: 'transcript', is_final: true, text: 'call mum' });
    for (let t = 0; t < NO_TEXT_MS; t += 100) {
      session.sendAudio(loud());
      timers.advance(100);
    }
    expect(socket.sent).toContain('finalize');
    socket.receive({ type: 'flush_done' });
    expect(events.at(-1)).toEqual({ type: 'turn_ended', turnIndex: 0, text: 'call mum' });
  });

  it('does not count silence keepalives as voiced', () => {
    expect(isVoiced(silent())).toBe(false);
    expect(isVoiced(loud())).toBe(true);
    expect(isVoiced(new Int16Array(0))).toBe(false);
  });

  it('sends audio as binary frames', async () => {
    const { session, socket } = await openSession();
    session.sendAudio(new Int16Array([1, 2, 3]));
    expect(socket.binarySent()[0]!.byteLength).toBe(6);
  });

  it.each([
    [401, { code: 'auth_failed', recoverable: false, providerStatus: 401 }],
    [403, { code: 'auth_failed', recoverable: false, providerStatus: 403 }],
    [402, { code: 'provider_error', recoverable: true, providerStatus: 402 }],
    [429, { code: 'provider_error', recoverable: true, providerStatus: 429 }],
    [503, { code: 'connection_lost', recoverable: true, providerStatus: 503 }],
  ])('maps a %i handshake', async (status, expected) => {
    const factory = fakeSocketFactory(false);
    const stt = createCartesiaStt({ apiKey: KEY, socketFactory: factory });
    const opening = stt.open(() => undefined, new AbortController().signal);
    factory.sockets[0]!.refuseHandshake(status);
    const error: unknown = await opening.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VoiceProviderError);
    expect((error as VoiceProviderError).error).toEqual(expected);
  });

  it('maps in-session errors, bad JSON and unexpected closes', async () => {
    const a = await openSession();
    a.socket.receive('not json');
    expect(a.events.at(-1)).toEqual({
      type: 'error',
      error: { code: 'protocol_error', recoverable: true },
    });
    a.socket.receive({ type: 'error', status_code: 402, message: 'secret text' });
    expect(a.events.at(-1)).toEqual({
      type: 'error',
      error: { code: 'provider_error', recoverable: true, providerStatus: 402 },
    });
    expect(JSON.stringify(a.events)).not.toContain('secret text');
    const b = await openSession();
    b.socket.drop(1011);
    expect(b.events.at(-1)).toEqual({
      type: 'error',
      error: { code: 'connection_lost', recoverable: true },
    });
  });

  it('closes once: sends close and waits for done', async () => {
    const { session, socket, events } = await openSession();
    const closing = session.close();
    expect(session.close()).toBe(closing);
    expect(socket.sent.filter((d) => d === 'close')).toHaveLength(1);
    socket.receive({ type: 'done' });
    await closing;
    expect(socket.closedWith).toBe(1000);
    expect(events).toEqual([]);
  });
});
