import type { EventEmitter } from 'node:events';

import type { Room } from '@livekit/rtc-node';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { flushMicrotasks } from '../calls/testing';
import type { TransportEvent } from '../calls/transport';

import type { VoiceIsolationProvider } from './voice-isolation';

/** What the fake SDK did, in order, and its live streams. */
const sdk = vi.hoisted(() => ({
  order: [] as string[],
  rooms: [] as unknown[],
  streams: [] as FakeStream[],
  refuseClean: false,
}));

interface FakeStream {
  sid: string;
  clean: boolean;
  cancelled: boolean;
  frame(samples: number): void;
  end(): void;
  fail(): void;
}

vi.mock('@livekit/rtc-node', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeRoom extends Emitter {
    remoteParticipants = new Map();
    localParticipant = { publishTrack: () => Promise.resolve(), setAttributes: () => undefined };
    constructor() {
      super();
      sdk.rooms.push(this);
    }
    connect = () => Promise.resolve();
    disconnect = () => {
      sdk.order.push('disconnect');
      return Promise.resolve();
    };
  }
  class AudioStream extends ReadableStream<{ data: Int16Array }> {
    constructor(track: { sid: string }, options: { noiseCancellation?: unknown }) {
      const clean = options.noiseCancellation !== undefined;
      if (clean && sdk.refuseClean) throw new Error('no filter');
      let controller!: ReadableStreamDefaultController<{ data: Int16Array }>;
      const stream: FakeStream = {
        sid: track.sid,
        clean,
        cancelled: false,
        frame: (samples) => controller.enqueue({ data: new Int16Array(samples) }),
        end: () => controller.close(),
        fail: () => controller.error(new Error('native')),
      };
      super({
        start: (c) => {
          controller = c;
        },
        cancel: () => {
          stream.cancelled = true;
          sdk.order.push(`cancel ${clean ? 'clean' : 'plain'} ${track.sid}`);
        },
      });
      sdk.streams.push(stream);
    }
  }
  return {
    Room: FakeRoom,
    AudioStream,
    AudioFrame: class {},
    AudioSource: class {
      clearQueue = () => undefined;
      close = () => Promise.resolve();
    },
    LocalAudioTrack: { createAudioTrack: () => ({}) },
    TrackPublishOptions: class {},
    DisconnectReason: {},
    TrackKind: { KIND_AUDIO: 1 },
    TrackSource: { SOURCE_MICROPHONE: 2 },
    RoomEvent: new Proxy({}, { get: (_target, name) => String(name) }),
  };
});

const { LiveKitRtcTransport } = await import('./rtc-transport');

const CALLER = { identity: 'caller', trackPublications: new Map() };

function fakeProvider(refused?: 'cap') {
  const state = { active: 0, failed: 0, acquired: 0 };
  const server = { busy: false };
  const provider: VoiceIsolationProvider = {
    acquire() {
      if (refused !== undefined) return { refused };
      state.acquired += 1;
      state.active += 1;
      return {
        filter: { moduleId: 'fake', options: {} },
        release: () => {
          state.active -= 1;
        },
      };
    },
    canReopen: () => !server.busy,
    streamFailed: () => {
      state.failed += 1;
    },
    active: () => state.active,
  };
  return { provider, state, server };
}

async function connected(
  provider?: VoiceIsolationProvider,
  onEvent?: (event: TransportEvent) => void,
) {
  const transport = new LiveKitRtcTransport(
    { url: 'wss://x.livekit.cloud', token: 't', callerIdentity: 'caller' },
    provider,
  );
  const events: TransportEvent[] = [];
  const frames = { plain: 0, clean: 0 };
  await transport.connect(
    {
      onEvent: onEvent ?? ((event) => events.push(event)),
      onCallerFrame: () => (frames.plain += 1),
      onCallerCleanFrame: () => (frames.clean += 1),
    },
    new AbortController().signal,
  );
  const room = sdk.rooms.at(-1) as EventEmitter & Room;
  const track = (sid: string) =>
    (room as EventEmitter).emit('TrackSubscribed', { sid, kind: 1 }, {}, CALLER);
  const stream = (sid: string, clean: boolean) =>
    sdk.streams.find((s) => s.sid === sid && s.clean === clean)!;
  return { transport, room: room as EventEmitter, track, stream, events, frames };
}

beforeEach(() => {
  sdk.order.length = 0;
  sdk.rooms.length = 0;
  sdk.streams.length = 0;
  sdk.refuseClean = false;
});

describe('LiveKitRtcTransport caller audio', () => {
  it('without isolation reads one plain stream and says nothing about isolation', async () => {
    const { track, stream, events, frames, transport } = await connected();
    track('TR_1');
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(sdk.streams).toHaveLength(1);
    expect(frames).toEqual({ plain: 1, clean: 0 });
    expect(events).toEqual([]);
    await transport.close();
    expect(sdk.order).toEqual(['cancel plain TR_1', 'disconnect']);
  });

  it('with it reads both, and cancels both before the room goes', async () => {
    const { provider, state } = fakeProvider();
    const { track, stream, events, frames, transport } = await connected(provider);
    track('TR_1');
    expect(events).toEqual([{ type: 'isolation_started' }]);
    stream('TR_1', false).frame(960);
    stream('TR_1', true).frame(320);
    await flushMicrotasks();
    expect(frames).toEqual({ plain: 1, clean: 1 });
    await transport.close();
    expect(sdk.order).toEqual(['cancel clean TR_1', 'cancel plain TR_1', 'disconnect']);
    expect(state).toEqual({ active: 0, failed: 0, acquired: 1 });
    await transport.close();
    expect(state.active).toBe(0);
  });

  it('a refused place leaves the plain stream alone', async () => {
    const { provider } = fakeProvider('cap');
    const { track, events } = await connected(provider);
    track('TR_1');
    track('TR_2');
    expect(events).toEqual([{ type: 'isolation_unavailable', reason: 'cap' }]);
    expect(sdk.streams.every((s) => !s.clean)).toBe(true);
  });

  it('a filter that will not start is reported once and counted', async () => {
    sdk.refuseClean = true;
    const { provider, state } = fakeProvider();
    const { track, stream, events, frames } = await connected(provider);
    track('TR_1');
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(events).toEqual([{ type: 'isolation_unavailable', reason: 'start_failed' }]);
    expect(frames.plain).toBe(1);
    expect(state).toMatchObject({ active: 0, failed: 1 });
  });

  it('no isolated frame within two seconds of audio is a failed start', async () => {
    const { provider, state } = fakeProvider();
    const { track, stream, events } = await connected(provider);
    track('TR_1');
    for (let i = 0; i < 99; i += 1) stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(events).toHaveLength(1);
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(events.at(-1)).toEqual({ type: 'isolation_unavailable', reason: 'start_failed' });
    expect(stream('TR_1', true).cancelled).toBe(true);
    expect(state).toMatchObject({ active: 0, failed: 1 });
  });

  it.each([
    ['ends', 'ended' as const],
    ['errors', 'error' as const],
  ])('an isolated stream that %s while the caller goes on is reported', async (_name, reason) => {
    const { provider, state } = fakeProvider();
    const { track, stream, events, frames } = await connected(provider);
    track('TR_1');
    stream('TR_1', true).frame(320);
    await flushMicrotasks();
    if (reason === 'ended') stream('TR_1', true).end();
    else stream('TR_1', true).fail();
    await flushMicrotasks();
    expect(events).toHaveLength(1);
    // The rest of a track that is ending: up to 250 ms is no fault yet.
    for (let i = 0; i < 12; i += 1) stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(events).toHaveLength(1);
    expect(state.failed).toBe(0);
    stream('TR_1', false).frame(960);
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(events.slice(1)).toEqual([{ type: 'isolation_ended', reason }]);
    expect(frames.plain).toBe(14);
    expect(state.failed).toBe(1);
  });

  it('a track that ends takes both streams and is no fault; the next one is isolated again', async () => {
    const { provider, state } = fakeProvider();
    const { room, track, stream, events } = await connected(provider);
    track('TR_1');
    stream('TR_1', true).end();
    stream('TR_1', false).end();
    await flushMicrotasks();
    room.emit('ParticipantDisconnected', CALLER);
    track('TR_2');
    await flushMicrotasks();
    expect(events.map((event) => event.type)).toEqual([
      'isolation_started',
      'caller_left',
      'caller_audio_restarted',
    ]);
    expect(stream('TR_2', true).cancelled).toBe(false);
    expect(state).toEqual({ active: 1, failed: 0, acquired: 1 });
  });

  it('the isolated stream is read even when the event handler throws', async () => {
    const { provider } = fakeProvider();
    const { track, stream, frames } = await connected(provider, () => {
      throw new Error('handler');
    });
    expect(() => track('TR_1')).toThrow('handler');
    stream('TR_1', true).frame(320);
    await flushMicrotasks();
    expect(frames.clean).toBe(1);
  });

  it('a replaced track cancels the old isolated stream at once', async () => {
    const { provider } = fakeProvider();
    const { track, stream, frames } = await connected(provider);
    track('TR_1');
    track('TR_2');
    expect(stream('TR_1', true).cancelled).toBe(true);
    stream('TR_2', true).frame(320);
    await flushMicrotasks();
    expect(frames.clean).toBe(1);
  });

  it('restartIsolation opens a fresh isolated stream on the same track, in the same place', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track, stream, frames, events } = await connected(provider);
    transport.restartIsolation();
    track('TR_1');
    const old = stream('TR_1', true);
    // On its way when the restart comes: the old stream's sound must not follow it.
    old.frame(320);
    transport.restartIsolation();
    await flushMicrotasks();
    expect(old.cancelled).toBe(true);
    expect(frames.clean).toBe(0);
    const streams = sdk.streams.filter((s) => s.clean);
    expect(streams).toHaveLength(2);
    streams[1]!.frame(320);
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(frames).toEqual({ plain: 1, clean: 1 });
    expect(events).toEqual([{ type: 'isolation_started' }]);
    expect(state).toEqual({ active: 1, failed: 0, acquired: 1 });
    transport.stopIsolation();
    transport.restartIsolation();
    expect(sdk.streams.filter((s) => s.clean)).toHaveLength(2);
    expect(state.active).toBe(0);
  });

  it('a fresh isolated stream that will not open ends isolation, not the call', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track, stream, frames, events } = await connected(provider);
    track('TR_1');
    sdk.refuseClean = true;
    transport.restartIsolation();
    expect(events.at(-1)).toEqual({ type: 'isolation_unavailable', reason: 'start_failed' });
    expect(state).toMatchObject({ active: 0, failed: 1 });
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(frames.plain).toBe(1);
  });

  it('no fresh isolated stream on a busy server: isolation ends, and is no fault', async () => {
    const { provider, state, server } = fakeProvider();
    const { transport, track, stream, events } = await connected(provider);
    track('TR_1');
    server.busy = true;
    transport.restartIsolation();
    expect(events.at(-1)).toEqual({ type: 'isolation_unavailable', reason: 'load' });
    expect(stream('TR_1', true).cancelled).toBe(true);
    expect(sdk.streams.filter((s) => s.clean)).toHaveLength(1);
    expect(state).toEqual({ active: 0, failed: 0, acquired: 1 });
  });

  it('a fresh isolated stream that never delivers is a failed start', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track, stream, events } = await connected(provider);
    track('TR_1');
    stream('TR_1', true).frame(320);
    await flushMicrotasks();
    transport.restartIsolation();
    for (let i = 0; i < 100; i += 1) stream('TR_1', false).frame(960);
    await vi.waitFor(() =>
      expect(events.at(-1)).toEqual({ type: 'isolation_unavailable', reason: 'start_failed' }),
    );
    expect(state).toMatchObject({ active: 0, failed: 1 });
  });

  it('after a track change restartIsolation replaces the new track’s stream', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track } = await connected(provider);
    track('TR_1');
    track('TR_2');
    transport.restartIsolation();
    expect(sdk.streams.filter((s) => s.clean).map((s) => [s.sid, s.cancelled])).toEqual([
      ['TR_1', true],
      ['TR_2', true],
      ['TR_2', false],
    ]);
    expect(state).toEqual({ active: 1, failed: 0, acquired: 1 });
  });

  it('stopIsolation ends only the isolated stream, for good', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track, stream, frames, events } = await connected(provider);
    track('TR_1');
    transport.stopIsolation();
    transport.stopIsolation();
    expect(stream('TR_1', true).cancelled).toBe(true);
    stream('TR_1', false).frame(960);
    await flushMicrotasks();
    expect(frames.plain).toBe(1);
    track('TR_2');
    expect(sdk.streams.filter((s) => s.clean)).toHaveLength(1);
    expect(events).toEqual([{ type: 'isolation_started' }]);
    expect(state).toEqual({ active: 0, failed: 0, acquired: 1 });
  });
});
