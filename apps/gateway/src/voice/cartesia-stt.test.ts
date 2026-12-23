import { describe, expect, it } from 'vitest';

import {
  SAFETY_NET_MS,
  TURN_END_TIMEOUT_MS,
  cartesiaHears,
  cartesiaKeyterms,
  createCartesiaStt,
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

async function openSession() {
  const factory = fakeSocketFactory();
  const timers = manualTimers();
  const events: SttEvent[] = [];
  const stt = createCartesiaStt({
    apiKey: KEY,
    socketFactory: factory,
    setTimeout: timers.setTimeout,
  });
  const session = await stt.open((e) => events.push(e), new AbortController().signal);
  const socket = factory.sockets[0]!;
  return { stt, session, socket, events, timers };
}

describe('Cartesia ink-2 STT', () => {
  it('opens the turns endpoint with the model, audio format, version and turn timeout', async () => {
    const { stt, socket } = await openSession();
    const url = new URL(socket.url);
    expect(url.origin + url.pathname).toBe('wss://api.cartesia.ai/stt/turns/websocket');
    expect(url.searchParams.get('model')).toBe('ink-2');
    expect(url.searchParams.get('encoding')).toBe('pcm_s16le');
    expect(url.searchParams.get('sample_rate')).toBe('16000');
    expect(url.searchParams.get('cartesia_version')).toBe('2026-08-14');
    expect(CARTESIA_API_VERSION).toBe('2026-08-14');
    expect(url.searchParams.get('turn_end_timeout_ms')).toBe(String(TURN_END_TIMEOUT_MS));
    expect(url.searchParams.has('language')).toBe(false);
    expect(url.searchParams.has('language_hint')).toBe(false);
    expect(socket.headers).toEqual({ 'X-API-Key': KEY });
    expect(socket.url).not.toContain(KEY);
    expect(stt.name).toBe('cartesia-ink-2');
  });

  it('sends the language hint to ink-preview, never to ink-2', async () => {
    const hintOf = async (model: 'ink-2' | 'ink-preview') => {
      const factory = fakeSocketFactory();
      const stt = createCartesiaStt({
        apiKey: KEY,
        socketFactory: factory,
        model,
        languageHint: 'id',
      });
      await stt.open(() => {}, new AbortController().signal);
      return new URL(factory.sockets[0]!.url).searchParams.getAll('language_hint');
    };
    expect(await hintOf('ink-preview')).toEqual(['id']);
    expect(await hintOf('ink-2')).toEqual([]);
  });

  it('sends each keyterm as its own parameter', async () => {
    const factory = fakeSocketFactory();
    const stt = createCartesiaStt({
      apiKey: KEY,
      socketFactory: factory,
      keyterms: ['Twring', 'Claude Code'],
    });
    await stt.open(() => {}, new AbortController().signal);
    const url = new URL(factory.sockets[0]!.url);
    expect(url.searchParams.getAll('keyterm')).toEqual(['Twring', 'Claude Code']);
    expect(new URL((await openSession()).socket.url).searchParams.has('keyterm')).toBe(false);
  });

  it('keeps keyterms within the model limits, dropping the longest first', () => {
    const long = Array.from({ length: 30 }, (_, i) => `${i}`.padStart(2, '0').repeat(24));
    const terms = [...long, 'stop', 'Twring'];
    const kept = cartesiaKeyterms(terms, 'ink-2');
    expect(kept.join('').length).toBeLessThanOrEqual(1_200);
    expect(kept.slice(-2)).toEqual(['stop', 'Twring']);
    expect(kept).toHaveLength(26);
    expect(cartesiaKeyterms(terms, 'ink-preview')).toEqual(terms);
    const many = Array.from({ length: 120 }, (_, i) => `t${i}`);
    expect(cartesiaKeyterms(many, 'ink-2')).toEqual(many.slice(0, 100));
  });

  it('hears the five ink-2 languages, English when unset', () => {
    expect([undefined, 'en', 'es', 'fr', 'hi', 'ja'].every((l) => cartesiaHears(l as never))).toBe(
      true,
    );
    expect(['de', 'ru', 'pt', 'it', 'nl'].some((l) => cartesiaHears(l as never))).toBe(false);
  });

  it('follows Cartesia turns: start, cumulative updates, end', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'connected', request_id: 'r' });
    socket.receive({ type: 'turn.start', request_id: 'r', turn_id: 't1' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'book a' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'book a' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'book a table' });
    socket.receive({ type: 'turn.eager_end', request_id: 'r', transcript: 'book a table' });
    socket.receive({ type: 'turn.resume', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'book a table for two' });
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'book a table for two' });
    socket.receive({ type: 'turn.start', request_id: 'r' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'partial', turnIndex: 0, text: 'book a' },
      { type: 'partial', turnIndex: 0, text: 'book a table' },
      { type: 'partial', turnIndex: 0, text: 'book a table for two' },
      { type: 'turn_ended', turnIndex: 0, text: 'book a table for two' },
      { type: 'speech_started', turnIndex: 1 },
    ]);
  });

  it('discards a turn that ends with no words', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: '' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'speech_discarded', turnIndex: 0 },
    ]);
  });

  it('starts a turn on words that arrive without turn.start', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'yes' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'turn_ended', turnIndex: 0, text: 'yes' },
    ]);
  });

  it('ends the turn itself when Cartesia goes quiet, and ignores the late rest', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    timers.advance(SAFETY_NET_MS - 1);
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'call mum' });
    timers.advance(SAFETY_NET_MS - 1);
    expect(events.at(-1)).toEqual({ type: 'partial', turnIndex: 0, text: 'call mum' });
    timers.advance(1);
    expect(events.at(-1)).toEqual({ type: 'turn_ended', turnIndex: 0, text: 'call mum' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'call mum now' });
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'call mum now' });
    expect(events).toHaveLength(3);
    socket.receive({ type: 'turn.start', request_id: 'r' });
    expect(events.at(-1)).toEqual({ type: 'speech_started', turnIndex: 1 });
  });

  it('ends an open turn when a new one starts without turn.end', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'hello' });
    socket.receive({ type: 'turn.start', request_id: 'r' });
    expect(events.slice(-2)).toEqual([
      { type: 'turn_ended', turnIndex: 0, text: 'hello' },
      { type: 'speech_started', turnIndex: 1 },
    ]);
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
    expect((error as VoiceProviderError).error).toMatchObject(expected);
  });

  it('maps in-session errors, bad JSON and unexpected closes', async () => {
    const a = await openSession();
    a.socket.receive('not json');
    expect(a.events.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'protocol_error', recoverable: true },
    });
    a.socket.receive({ type: 'error', status_code: 402, title: 'x', message: 'secret text' });
    expect(a.events.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'provider_error', recoverable: true, providerStatus: 402 },
    });
    expect(JSON.stringify(a.events)).not.toContain('secret text');
    const b = await openSession();
    b.socket.drop(1011);
    expect(b.events.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'connection_lost', recoverable: true },
    });
  });

  it('closes once: sends close and waits for Cartesia to close the socket', async () => {
    const { session, socket, events } = await openSession();
    const closing = session.close();
    expect(session.close()).toBe(closing);
    expect(socket.sent.filter((d) => d === '{"type":"close"}')).toHaveLength(1);
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'late words' });
    socket.drop(1000);
    await closing;
    expect(events).toEqual([]);
  });

  it('closes the socket itself when Cartesia does not', async () => {
    const { session, socket, timers } = await openSession();
    const closing = session.close();
    timers.advance(1000);
    await closing;
    expect(socket.closedWith).toBe(1000);
  });
});
