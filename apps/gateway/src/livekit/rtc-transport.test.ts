import type { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { flushMicrotasks } from '../calls/testing';
import type { TransportEvent } from '../calls/transport';

import type { VoiceIsolationProvider } from './voice-isolation';

/** What the fake SDK did, in order, and its live streams. */
const sdk = vi.hoisted(() => ({
  order: [] as string[],
  rooms: [] as unknown[],
  streams: [] as FakeStream[],
}));

interface FakeStream {
  sid: string;
  cancelled: boolean;
  frame(samples: number): void;
}

vi.mock('@livekit/rtc-node', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeRoom extends Emitter {
    remoteParticipants = new Map();
    name = 'room';
    token: string | undefined;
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
    constructor(track: { sid: string }) {
      let controller!: ReadableStreamDefaultController<{ data: Int16Array }>;
      const stream: FakeStream = {
        sid: track.sid,
        cancelled: false,
        frame: (samples) => controller.enqueue({ data: new Int16Array(samples) }),
      };
      super({
        start: (c) => {
          controller = c;
        },
        cancel: () => {
          stream.cancelled = true;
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

/** Filters by answering `[7]`; `end` makes it stop with the next frame. */
function fakeProvider(refuse?: 'cap' | 'throw') {
  const state = {
    acquired: 0,
    processed: 0,
    streams: [] as string[],
    credentials: [] as { url: string; token: string }[],
    end: undefined as 'slow' | undefined,
  };
  let ended: 'slow' | undefined;
  const provider: VoiceIsolationProvider = {
    acquire() {
      state.acquired += 1;
      if (refuse === 'cap') return { refused: 'cap' };
      if (refuse === 'throw') throw new Error('native');
      return {
        setStream: (info) =>
          state.streams.push(`${info.roomName} ${info.participantIdentity} ${info.publicationSid}`),
        setCredentials: (credentials) => state.credentials.push(credentials),
        process: (frame) => {
          state.processed += 1;
          ended = state.end;
          return ended === undefined ? Int16Array.of(7) : frame.data;
        },
        ended: () => ended,
        summary: () => ({ isolation_s: state.processed }),
        close: () => sdk.order.push('filter closed'),
      };
    },
    active: () => 0,
  };
  return { provider, state };
}

async function connected(provider?: VoiceIsolationProvider) {
  const transport = new LiveKitRtcTransport(
    { url: 'wss://x.livekit.cloud', token: 't', callerIdentity: 'caller' },
    provider,
  );
  const events: TransportEvent[] = [];
  const frames: Int16Array[] = [];
  await transport.connect(
    { onEvent: (event) => events.push(event), onCallerFrame: (samples) => frames.push(samples) },
    new AbortController().signal,
  );
  const room = sdk.rooms.at(-1) as EventEmitter & { token: string | undefined };
  const track = (sid: string) => room.emit('TrackSubscribed', { sid, kind: 1 }, {}, CALLER);
  const send = async (sid: string, count = 1) => {
    for (let i = 0; i < count; i += 1) sdk.streams.find((s) => s.sid === sid)!.frame(960);
    await flushMicrotasks();
  };
  return { transport, room, track, send, events, frames };
}

beforeEach(() => {
  sdk.order.length = 0;
  sdk.rooms.length = 0;
  sdk.streams.length = 0;
});

describe('LiveKitRtcTransport caller audio', () => {
  it('without isolation delivers the plain samples and says nothing about it', async () => {
    const { track, send, events, frames, transport } = await connected();
    track('TR_1');
    await send('TR_1');
    expect(frames.map((samples) => samples.length)).toEqual([960]);
    expect(events).toEqual([]);
    expect(transport.isolationSummary()).toBeUndefined();
    await transport.close();
    expect(sdk.order).toEqual(['disconnect']);
  });

  it('with it delivers the filtered samples from one stream', async () => {
    const { provider, state } = fakeProvider();
    const { track, send, events, frames } = await connected(provider);
    track('TR_1');
    await send('TR_1', 2);
    expect(sdk.streams).toHaveLength(1);
    expect(frames).toEqual([Int16Array.of(7), Int16Array.of(7)]);
    expect(events).toEqual([{ type: 'isolation_started' }]);
    expect(state.streams).toEqual(['room caller TR_1']);
    expect(state.credentials).toEqual([{ url: 'wss://x.livekit.cloud', token: 't' }]);
  });

  it.each([
    ['refused place', 'cap', 'cap'],
    ['filter that will not start', 'throw', 'start_failed'],
  ] as const)('a %s is reported once, and the caller is heard', async (_name, refuse, reason) => {
    const { provider, state } = fakeProvider(refuse);
    const { track, send, events, frames } = await connected(provider);
    track('TR_1');
    track('TR_2');
    await send('TR_2');
    expect(events).toEqual([{ type: 'isolation_unavailable', reason }]);
    expect(frames.map((samples) => samples.length)).toEqual([960]);
    expect(state.acquired).toBe(1);
  });

  it('a filter that stops by itself is reported once', async () => {
    const { provider, state } = fakeProvider();
    const { track, send, events, frames } = await connected(provider);
    track('TR_1');
    await send('TR_1');
    state.end = 'slow';
    await send('TR_1', 3);
    expect(events.slice(1)).toEqual([{ type: 'isolation_ended', reason: 'slow' }]);
    expect(frames.map((samples) => samples.length)).toEqual([1, 960, 960, 960]);
  });

  it('a new track keeps the filter and tells it the stream', async () => {
    const { provider, state } = fakeProvider();
    const { room, track, send, events, frames } = await connected(provider);
    track('TR_1');
    room.emit('ParticipantDisconnected', CALLER);
    track('TR_2');
    await send('TR_2');
    expect(state.acquired).toBe(1);
    expect(state.streams).toEqual(['room caller TR_1', 'room caller TR_2']);
    expect(events.map((event) => event.type)).toEqual(['isolation_started', 'caller_left']);
    expect(frames).toEqual([Int16Array.of(7)]);
  });

  it('a refreshed room token reaches the filter', async () => {
    const { provider, state } = fakeProvider();
    const { room, track } = await connected(provider);
    room.emit('TokenRefreshed');
    track('TR_1');
    room.token = 'fresh';
    room.emit('TokenRefreshed');
    expect(state.credentials.map(({ token }) => token)).toEqual(['t', 'fresh']);
  });

  it('closes the filter before the room, never filters after, and keeps the summary', async () => {
    const { provider, state } = fakeProvider();
    const { transport, track, send, frames } = await connected(provider);
    track('TR_1');
    await send('TR_1');
    const closing = transport.close();
    await send('TR_1');
    await closing;
    await transport.close();
    expect(sdk.order).toEqual(['filter closed', 'disconnect']);
    expect(state.processed).toBe(1);
    expect(frames).toHaveLength(1);
    expect(transport.isolationSummary()).toEqual({ isolation_s: 1 });
  });
});
