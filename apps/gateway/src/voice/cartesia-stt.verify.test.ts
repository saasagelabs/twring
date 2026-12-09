import { describe, expect, it } from 'vitest';

import { SAFETY_NET_MS, createCartesiaStt } from './cartesia-stt';
import { fakeSocketFactory } from './testing';
import { VoiceProviderError, type SttEvent } from './types';

/** Failure paths of the ink-2 session, checked against fake sockets and manual timers. */

const KEY = 'fake-cartesia-key-for-tests';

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
  return { setTimeout, advance, pending: () => timers.size };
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
  return { session, socket: factory.sockets[0]!, events, timers };
}

describe('Cartesia ink-2 STT failure paths', () => {
  it('arms no timer while idle, so a silent line produces nothing', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'connected', request_id: 'r' });
    expect(timers.pending()).toBe(0);
    timers.advance(60_000);
    expect(events).toEqual([]);
  });

  it('discards a turn whose turn.end never comes and no words arrive, once', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    timers.advance(SAFETY_NET_MS);
    timers.advance(SAFETY_NET_MS * 3);
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'speech_discarded', turnIndex: 0 },
    ]);
    expect(timers.pending()).toBe(0);
  });

  it('keeps the turn open across turn.resume and eager_end with empty text', async () => {
    const { socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'so' });
    socket.receive({ type: 'turn.eager_end', request_id: 'r', transcript: '' });
    timers.advance(SAFETY_NET_MS - 1);
    socket.receive({ type: 'turn.resume', request_id: 'r' });
    timers.advance(SAFETY_NET_MS - 1);
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: '' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'partial', turnIndex: 0, text: 'so' },
      { type: 'turn_ended', turnIndex: 0, text: 'so' },
    ]);
  });

  it('keeps the earlier words when turn.end carries an oversized transcript', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'hello there' });
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'x'.repeat(20_001) });
    expect(events.at(-1)).toEqual({ type: 'turn_ended', turnIndex: 0, text: 'hello there' });
  });

  it('an in-session error mid-turn reports once, stops the safety net and goes deaf', async () => {
    const { session, socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'book' });
    socket.receive({ type: 'error', status_code: 500, title: 't', message: 'm', error_code: 'x' });
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'book it' });
    socket.receive({ type: 'error', status_code: 429 });
    session.sendAudio(new Int16Array([1, 2]));
    timers.advance(SAFETY_NET_MS * 2);
    socket.drop(1011);
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'partial', turnIndex: 0, text: 'book' },
      { type: 'error', error: { code: 'connection_lost', recoverable: true, providerStatus: 500 } },
    ]);
    expect(socket.binarySent()).toHaveLength(0);
  });

  it('an error without a status is a recoverable lost connection', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'error', title: 'oops' });
    expect(events).toEqual([
      { type: 'error', error: { code: 'connection_lost', recoverable: true } },
    ]);
  });

  it('a socket that drops mid-turn reports one error and the safety net never commits', async () => {
    const { session, socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'half a sent' });
    socket.drop(1006);
    timers.advance(SAFETY_NET_MS * 2);
    socket.drop(1006);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.some((e) => e.type === 'turn_ended')).toBe(false);
    await session.close();
    expect(socket.sent).not.toContain('{"type":"close"}');
  });

  it('close mid-turn cancels the safety net and commits nothing', async () => {
    const { session, socket, events, timers } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive({ type: 'turn.update', request_id: 'r', transcript: 'wait' });
    const closing = session.close();
    timers.advance(SAFETY_NET_MS * 2);
    await closing;
    expect(events.some((e) => e.type === 'turn_ended' || e.type === 'error')).toBe(false);
    expect(socket.closedWith).toBe(1000);
    session.sendAudio(new Int16Array([1]));
    expect(socket.binarySent()).toHaveLength(0);
  });

  it('malformed JSON reports a protocol error and keeps the open turn', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.start', request_id: 'r' });
    socket.receive('{"type":');
    socket.receive({ type: 'turn.end', request_id: 'r', transcript: 'ok' });
    expect(events).toEqual([
      { type: 'speech_started', turnIndex: 0 },
      { type: 'error', error: { code: 'protocol_error', recoverable: true } },
      { type: 'turn_ended', turnIndex: 0, text: 'ok' },
    ]);
  });

  it('ignores unknown types, non-objects, binary frames and wrongly typed fields', async () => {
    const { socket, events } = await openSession();
    socket.receive({ type: 'turn.metrics', request_id: 'r' });
    socket.receive('null');
    socket.receive('42');
    socket.receive(new Uint8Array([1, 2, 3]));
    socket.receive({ type: 'turn.update', transcript: 12 });
    socket.receive({ type: 'turn.end', transcript: { a: 1 }, turn_id: 5 });
    expect(events).toEqual([]);
  });

  it('a hang-up while connecting rejects, closes the socket and emits nothing', async () => {
    const factory = fakeSocketFactory(false);
    const events: SttEvent[] = [];
    const stt = createCartesiaStt({ apiKey: KEY, socketFactory: factory });
    const abort = new AbortController();
    const opening = stt.open((e) => events.push(e), abort.signal);
    abort.abort();
    const error: unknown = await opening.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VoiceProviderError);
    expect(factory.sockets[0]!.closedWith).toBe(1000);
    expect(events).toEqual([]);
  });

  it('an already aborted signal never opens a session', async () => {
    const factory = fakeSocketFactory();
    const stt = createCartesiaStt({ apiKey: KEY, socketFactory: factory });
    const abort = new AbortController();
    abort.abort();
    await expect(stt.open(() => undefined, abort.signal)).rejects.toBeInstanceOf(
      VoiceProviderError,
    );
  });
});
