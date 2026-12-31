import { describe, expect, it, vi } from 'vitest';

import { AdapterError, FakeAgentAdapter, type TwringAgentAdapter } from '@twring/agent-adapter';

import { LINES } from '../conversation/lines';
import { DuckDetector } from '../voice/duck';
import type { SpeechDetector } from '../voice/speech-detector';
import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { createDeepgramTts } from '../voice/deepgram-tts';
import { FakeSttProvider, FakeTtsProvider, fakeSocketFactory } from '../voice/testing';
import type { SttCall } from '../voice/types';

import { builtInAgentFactory } from './agents';
import { CALL_TIMEOUTS } from './limits';
import {
  CallRuntime,
  MAX_SPEECH_BACKLOG_FRAMES,
  type CallRuntimeOptions,
  type EndReason,
} from './runtime';
import {
  FakeTransport,
  ManualScheduler,
  flushMicrotasks,
  recordingLogger,
  type LoggedEvent,
} from './testing';

const CALL_ID = 'call_aaaaaaaaaaaaaaaaaaaa';
/** 30 ms of 48 kHz audio as linear16 bytes: one full 20 ms frame plus a 10 ms remainder. */
const speechBytes = (value = 1000) => {
  const samples = new Int16Array(1440).fill(value);
  return new Uint8Array(samples.buffer);
};

function setup(
  ownKeyProviders?: CallRuntimeOptions['ownKeyProviders'],
  extra: Partial<CallRuntimeOptions> = {},
  stt = new FakeSttProvider(),
) {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const tts = new FakeTtsProvider();
  const ended: { reason: EndReason; failed: boolean }[] = [];
  const runtime = new CallRuntime({
    callId: CALL_ID,
    transport,
    audioMode: 'repeat',
    createAgent: builtInAgentFactory('repeat'),
    maxDurationMs: 600_000,
    scheduler,
    logger,
    voice: { stt, tts },
    ...(ownKeyProviders && { ownKeyProviders }),
    onEnded: ({ reason, failed }) => ended.push({ reason, failed }),
    ...extra,
  });
  return { runtime, transport, scheduler, logger, stt, tts, ended };
}

/** One second of 48 kHz audio whose samples all carry `value`, to check order after playout. */
const secondOf = (value: number) => new Uint8Array(new Int16Array(48_000).fill(value).buffer);

/**
 * Holds the first published frame, as real-time playout does while the rest of an answer
 * arrives. Every later frame publishes at once. Returns the release.
 */
function holdFirstPublish(transport: FakeTransport): () => void {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publish = transport.publishFrame.bind(transport);
  let first = true;
  transport.publishFrame = (samples: Int16Array) => {
    if (!first) return publish(samples);
    first = false;
    transport.published.push(samples);
    return held;
  };
  return () => release();
}

/** A factory that hands the runtime this exact adapter. */
const withAgent = (agent: TwringAgentAdapter) => () => Promise.resolve(agent);

async function started(extra: Partial<CallRuntimeOptions> = {}, stt?: FakeSttProvider) {
  const ctx = setup(undefined, extra, stt);
  await ctx.runtime.start();
  ctx.transport.emit({ type: 'caller_joined' });
  return ctx;
}

describe('CallRuntime conversation (repeat agent)', () => {
  it('announces ready only once speech providers are connected', async () => {
    const { transport, stt, tts, logger } = await started();
    expect(stt.opens).toBe(1);
    expect(tts.opens).toBe(1);
    expect(transport.states).toEqual(['ready']);
    expect(logger.names()).toContain('voice_ready');
  });

  it('fails the call without announcing ready when a provider rejects the key', async () => {
    const ctx = setup();
    ctx.stt.failNextOpen = { code: 'auth_failed', recoverable: false };
    const starting = ctx.runtime.start();
    // Nobody joins: the gateway waits out the failure notice, then leaves.
    await vi.waitFor(() => {
      ctx.scheduler.advance(CALL_TIMEOUTS.failureNoticeMs);
      expect(ctx.ended).toHaveLength(1);
    });
    await starting;
    expect(ctx.transport.states).not.toContain('ready');
    expect(ctx.ended).toEqual([{ reason: 'voice_unavailable', failed: true }]);
    expect(ctx.logger.events).toContainEqual({
      level: 'warn',
      fields: { event: 'voice_unavailable', call_id: CALL_ID, error_code: 'auth_failed' },
    });
    expect(ctx.tts.closed).toBe(1);
  });

  async function refusedAtOpen(ownKeyProviders?: CallRuntimeOptions['ownKeyProviders']) {
    const ctx = setup(ownKeyProviders);
    ctx.stt.failNextOpen = { code: 'auth_failed', recoverable: false };
    const starting = ctx.runtime.start();
    await vi.waitFor(() => {
      ctx.scheduler.advance(CALL_TIMEOUTS.failureNoticeMs);
      expect(ctx.ended).toHaveLength(1);
    });
    await starting;
    return ctx;
  }

  it("ends with deepgram_key_refused when the person's own Deepgram key is refused at open", async () => {
    const ctx = await refusedAtOpen({ stt: 'deepgram', tts: 'deepgram' });
    expect(ctx.transport.endReasons).toEqual(['deepgram_key_refused']);
    expect(ctx.ended).toEqual([{ reason: 'deepgram_key_refused', failed: true }]);
  });

  it("keeps voice_unavailable when Twring's key is refused at open", async () => {
    const ctx = await refusedAtOpen({ tts: 'cartesia' });
    expect(ctx.transport.endReasons).toEqual(['voice_unavailable']);
  });

  it("ends with cartesia_key_refused when the person's own Cartesia TTS is refused mid-call", async () => {
    const ctx = setup({ tts: 'cartesia' });
    await ctx.runtime.start();
    ctx.transport.emit({ type: 'caller_joined' });
    ctx.tts.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await flushMicrotasks();
    expect(ctx.ended).toEqual([{ reason: 'cartesia_key_refused', failed: true }]);
    expect(ctx.transport.endReasons).toContain('cartesia_key_refused');
  });

  it('a mid-call STT refusal on own Cartesia TTS stays voice_failed', async () => {
    const ctx = setup({ tts: 'cartesia' });
    await ctx.runtime.start();
    ctx.transport.emit({ type: 'caller_joined' });
    ctx.stt.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await flushMicrotasks();
    expect(ctx.ended).toEqual([{ reason: 'voice_failed', failed: true }]);
  });

  it('streams caller audio to STT at 16 kHz', async () => {
    const { transport, stt } = await started();
    for (let i = 0; i < 3; i += 1) transport.frame(new Int16Array(SAMPLES_PER_FRAME));
    expect(stt.samplesReceived).toBe(3 * 320);
  });

  it('captions the caller, then speaks back the finished turn and plays it', async () => {
    const { transport, stt, tts, scheduler, logger } = await started();
    stt.send({ type: 'speech_started', turnIndex: 0 });
    stt.send({ type: 'partial', turnIndex: 0, text: 'hello' });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'hello world' });
    await flushMicrotasks();
    expect(tts.calls).toEqual(['speak gen_1 You said: hello ', 'speak gen_1 world', 'flush gen_1']);

    scheduler.advance(180);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();

    expect(transport.published).toHaveLength(3); // 60 ms of audio = three 20 ms frames
    const base = { v: 1, call_id: CALL_ID };
    expect(transport.reliableStatuses).toEqual([
      { ...base, type: 'floor', seq: 1, floor: 'user_speaking' },
      { ...base, type: 'caption', turn_index: 0, text: 'hello', final: false },
      { ...base, type: 'caption', turn_index: 0, text: 'hello world', final: true },
      {
        ...base,
        type: 'floor',
        seq: 2,
        floor: 'agent_working',
        turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1',
      },
      {
        ...base,
        type: 'floor',
        seq: 3,
        floor: 'agent_speaking',
        turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1',
      },
      // Captions follow the voice (ADR-050): the reply shows once heard, whole once played out.
      {
        ...base,
        type: 'agent_text',
        turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1',
        text: 'You said: hello world',
        final: true,
      },
      { ...base, type: 'floor', seq: 4, floor: 'listening' },
    ]);
    const names = logger.names();
    expect(names).toEqual(
      expect.arrayContaining([
        'user_speech_started',
        'turn_committed',
        'tts_first_text_enqueued',
        'tts_first_audio',
        'audio_first_published',
        'tts_done',
      ]),
    );
    expect(names.filter((name) => name === 'audio_first_published')).toHaveLength(1);
    expect(
      logger.events.find((e) => e.fields.event === 'tts_first_audio')?.fields.duration_ms,
    ).toBe(180);
    // Transcripts never reach logs; only their length does.
    expect(JSON.stringify(logger.events)).not.toContain('hello');
  });

  it('queues all of a long reply instead of dropping it like live audio', async () => {
    const { transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    const threeSeconds = new Uint8Array(new Int16Array(48_000 * 3).fill(500).buffer);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: threeSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    expect(transport.published).toHaveLength(150);
  });

  it('an answer longer than a minute plays whole and in order, though it arrives far faster than playout', async () => {
    const { transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    // Real playout holds the first frame while the rest arrives: Cartesia streams about 13 times
    // faster than real time, so a long answer is queued within seconds. Cutting the oldest audio
    // off a full queue skipped what the caller was about to hear (garbled answers, 2026-11-28).
    const release = holdFirstPublish(transport);
    const seconds = 90;
    for (let second = 1; second <= seconds; second += 1) {
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(second) });
    }
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    release();
    await flushMicrotasks();
    const heard = transport.published.map((frame) => frame[0]);
    expect(heard).toEqual(Array.from({ length: seconds * 50 }, (_, i) => Math.floor(i / 50) + 1));
  });

  it('past the speech cap the newest audio is dropped, never the start, and the answer still ends', async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'runaway' });
    await flushMicrotasks();
    const release = holdFirstPublish(transport);
    const capSeconds = MAX_SPEECH_BACKLOG_FRAMES / 50;
    for (let second = 1; second <= capSeconds + 30; second += 1) {
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(second) });
    }
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    release();
    await flushMicrotasks();
    const heard = transport.published.map((frame) => frame[0]);
    // Everything up to the cap plays in order from the very first second; only the end is lost.
    expect(heard.length).toBeGreaterThanOrEqual(MAX_SPEECH_BACKLOG_FRAMES - 1);
    expect(heard.length).toBeLessThanOrEqual(MAX_SPEECH_BACKLOG_FRAMES + 1);
    expect(heard).toEqual(Array.from({ length: heard.length }, (_, i) => Math.floor(i / 50) + 1));
    const full = logger.events.filter((e) => e.fields.event === 'speech_backlog_full');
    expect(full).toHaveLength(1);
    expect(full[0]?.level).toBe('warn');
    // The answer's end-of-playback marker survived: the floor goes back to the caller.
    expect(floorsOf(transport).at(-1)).toBe('listening');
  });

  it('drops late audio from a replaced generation', async () => {
    const { transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'two' });
    await flushMicrotasks();
    expect(tts.calls).toContain('cancel gen_1');
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await flushMicrotasks();
    expect(transport.published).toEqual([]);
    tts.send({ type: 'audio', generationId: 'gen_2', bytes: speechBytes() });
    await flushMicrotasks();
    expect(transport.published).toHaveLength(1);
  });

  it('reconnects STT after a drop, and fails the call when retries run out', async () => {
    const { stt, scheduler, ended, logger } = await started();
    stt.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } });
    scheduler.advance(250);
    await flushMicrotasks();
    expect(stt.opens).toBe(2);
    expect(logger.names()).toContain('stt_reconnected');

    for (const delay of [250, 1000, 3000]) {
      stt.failNextOpen = { code: 'connection_lost', recoverable: true };
      if (delay === 250) {
        stt.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } });
      }
      scheduler.advance(delay);
      await flushMicrotasks();
    }
    expect(ended).toEqual([{ reason: 'voice_failed', failed: true }]);
  });

  it('fails the call at once on a non-recoverable provider error', async () => {
    const { tts, ended } = await started();
    tts.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await flushMicrotasks();
    expect(ended).toEqual([{ reason: 'voice_failed', failed: true }]);
  });

  it('a TTS drop naming no generation pauses the answer it interrupted; it goes on after the reconnect', async () => {
    const { transport, stt, tts, scheduler, ended } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await flushMicrotasks();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    tts.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } });
    await flushMicrotasks();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    tts.calls.length = 0;
    scheduler.advance(250);
    await settleAll();
    expect(tts.calls).toEqual(['speak gen_1 You said: one', 'flush gen_1']);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('listening');
    expect(ended).toEqual([]);
  });

  it('closes both providers and stops speech on hang-up', async () => {
    const { runtime, stt, tts, transport } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'bye' });
    await flushMicrotasks();
    await runtime.end('hangup');
    expect(stt.closed).toBe(1);
    expect(tts.closed).toBe(1);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await flushMicrotasks();
    expect(transport.published).toEqual([]);
  });

  it('cuts off an answer still playing out when a new turn commits', async () => {
    const { transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    const fiveSeconds = new Uint8Array(new Int16Array(48_000 * 5).fill(500).buffer);
    transport.holdPublishing = true; // playout is real-time; the queue is still full
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: fiveSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    const clearsBefore = transport.clearCount;
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'two' });
    await flushMicrotasks();
    expect(transport.clearCount).toBeGreaterThan(clearsBefore);
  });
});

/** The floors the phone was sent, e.g. `agent_working(Looking that up…)`. */
function floorsOf(transport: FakeTransport): string[] {
  return transport.reliableStatuses.flatMap((m) =>
    m.type === 'floor'
      ? [
          `${m.floor}${m.turn_id !== undefined ? `:${m.turn_id}` : ''}${m.activity !== undefined ? `(${m.activity})` : ''}`,
        ]
      : [],
  );
}

async function settleAll(times = 5): Promise<void> {
  for (let i = 0; i < times; i += 1) await flushMicrotasks();
}

function agentFailureCode(events: LoggedEvent[]): unknown {
  return events.find((e) => e.fields.event === 'agent_unavailable')?.fields.error_code;
}

describe('CallRuntime agent startup', () => {
  async function failingStart(createAgent?: () => Promise<TwringAgentAdapter>) {
    const transport = new FakeTransport();
    const logger = recordingLogger();
    const ended: EndReason[] = [];
    const scheduler = new ManualScheduler();
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'native',
      maxDurationMs: 600_000,
      scheduler,
      logger,
      voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
      ...(createAgent && { createAgent }),
      onEnded: ({ reason }) => ended.push(reason),
    });
    const starting = runtime.start();
    // Nobody joins: the gateway waits out the failure notice, then leaves.
    await vi.waitFor(() => {
      scheduler.advance(CALL_TIMEOUTS.failureNoticeMs);
      expect(ended).toHaveLength(1);
    });
    await starting;
    return { transport, logger, ended };
  }

  /** A native call with no agent configured, started but not driven to its end. */
  function unavailable() {
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const ended: EndReason[] = [];
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'native',
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
      onEnded: ({ reason }) => ended.push(reason),
    });
    const starting = runtime.start();
    return { transport, scheduler, ended, runtime, starting };
  }

  it('stays in the room with the failure reason until the caller joins, then leaves', async () => {
    const { transport, ended, starting } = unavailable();
    await vi.waitFor(() => expect(transport.states).toEqual(['ending']));
    await flushMicrotasks();
    expect(transport.endReasons).toEqual(['agent_unavailable']);
    expect(transport.closeCount).toBe(0);
    expect(ended).toEqual([]);
    transport.emit({ type: 'caller_joined' });
    await starting;
    expect(transport.closeCount).toBe(1);
    expect(ended).toEqual(['agent_unavailable']);
  });

  it('leaves after the failure notice window when nobody joins', async () => {
    const { transport, scheduler, ended, starting } = unavailable();
    await vi.waitFor(() => expect(transport.states).toEqual(['ending']));
    await flushMicrotasks();
    scheduler.advance(CALL_TIMEOUTS.failureNoticeMs - 1);
    await flushMicrotasks();
    expect(transport.closeCount).toBe(0);
    scheduler.advance(1);
    await starting;
    expect(transport.closeCount).toBe(1);
    expect(ended).toEqual(['agent_unavailable']);
  });

  it('a hang-up during the failure notice wait leaves at once', async () => {
    const { transport, ended, runtime, starting } = unavailable();
    await vi.waitFor(() => expect(transport.states).toEqual(['ending']));
    await flushMicrotasks();
    expect(transport.closeCount).toBe(0);
    await runtime.end('hangup');
    await starting;
    expect(transport.closeCount).toBe(1);
    expect(ended).toEqual(['agent_unavailable']);
  });

  it('ends as agent_unavailable, telling the phone why, when the agent cannot be built', async () => {
    const { transport, logger, ended } = await failingStart(() =>
      Promise.reject(new AdapterError('endpoint_rejected', { detail: 'private address' })),
    );
    expect(ended).toEqual(['agent_unavailable']);
    expect(transport.states).toEqual(['ending']);
    expect(transport.endReasons).toEqual(['agent_unavailable']);
    expect(agentFailureCode(logger.events)).toBe('endpoint_rejected');
  });

  it('ends as agent_unavailable when no agent is configured for a conversational mode', async () => {
    const { ended, transport } = await failingStart();
    expect(ended).toEqual(['agent_unavailable']);
    expect(transport.endReasons).toEqual(['agent_unavailable']);
  });

  it('ends as agent_unavailable when the agent fails to connect', async () => {
    const agent = new FakeAgentAdapter();
    agent.connect = () => Promise.reject(new AdapterError('auth_failed', { retryable: false }));
    const { ended, logger } = await failingStart(withAgent(agent));
    expect(ended).toEqual(['agent_unavailable']);
    expect(agentFailureCode(logger.events)).toBe('auth_failed');
  });

  it('tells the phone a hang-up is a hang-up', async () => {
    const { runtime, transport } = await started();
    await runtime.end('hangup');
    expect(transport.endReasons).toEqual(['hangup']);
  });
});

describe('CallRuntime conversation edge cases (verifier)', () => {
  it('a publish failure mid-answer does not leave the floor stuck on the agent', async () => {
    const { transport, stt, tts } = await started();
    let publishes = 0;
    transport.publishFrame = (samples: Int16Array) => {
      transport.published.push(samples);
      publishes += 1;
      return publishes === 2 ? Promise.reject(new Error('track closed')) : Promise.resolve();
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    // TTS is faster than real time: the whole answer (and its end marker) is queued at once.
    const threeSeconds = new Uint8Array(new Int16Array(48_000 * 3).fill(500).buffer);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: threeSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('listening');
  });

  it('a turn cut off mid-playout is replaced by the next one, which completes normally', async () => {
    const { transport, stt, tts } = await started();
    const gates: (() => void)[] = [];
    const realPublish = transport.publishFrame.bind(transport);
    transport.publishFrame = (samples: Int16Array) => {
      transport.published.push(samples);
      return new Promise<void>((resolve) => gates.push(resolve));
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    const fiveSeconds = new Uint8Array(new Int16Array(48_000 * 5).fill(500).buffer);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: fiveSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();

    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'two' });
    await flushMicrotasks();
    transport.publishFrame = realPublish;
    for (const open of gates.splice(0)) open(); // the frame in flight when the cut came
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() }); // late: dropped
    tts.send({ type: 'audio', generationId: 'gen_2', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_2' });
    await settleAll();
    expect(floorsOf(transport)).toEqual([
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_1',
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'listening',
    ]);
  });

  it('a Deepgram TTS drop mid-answer pauses that answer until the reconnect, and the next turn speaks', async () => {
    const factory = fakeSocketFactory();
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const tts = createDeepgramTts({
      apiKey: 'test-key',
      model: 'flux-haley-en',
      socketFactory: factory,
      setInterval: () => () => undefined,
    });
    const ended: EndReason[] = [];
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'repeat',
      createAgent: builtInAgentFactory('repeat'),
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt, tts },
      onEnded: ({ reason }) => ended.push(reason),
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });

    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    const first = factory.sockets[0]!;
    expect(first.jsonSent()).toContainEqual({ type: 'Flush' });
    first.receive({ type: 'SpeechStarted', speech_id: 's1' });
    first.receive(speechBytes());
    await flushMicrotasks();
    first.drop(1006);
    await flushMicrotasks();
    // The answer waits for the voice instead of ending.
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');

    scheduler.advance(250);
    await settleAll();
    const second = factory.sockets[1]!;
    expect(second.jsonSent()).toEqual([
      { type: 'Speak', text: 'You said: one' },
      { type: 'Flush' },
    ]);
    second.receive({ type: 'SpeechStarted', speech_id: 's1b' });
    second.receive(speechBytes());
    second.receive({ type: 'SpeechMetadata', speech_id: 's1b' });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('listening');
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'two' });
    await flushMicrotasks();
    expect(second.jsonSent()).toContainEqual({ type: 'Speak', text: 'two' });
    second.receive({ type: 'SpeechStarted', speech_id: 's2' });
    second.receive(speechBytes());
    second.receive({ type: 'SpeechMetadata', speech_id: 's2' });
    await settleAll();
    expect(floorsOf(transport).slice(-2)).toEqual([
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'listening',
    ]);
    expect(ended).toEqual([]);
  });

  it('agent mode: the fake agent looks something up, answers, and hands the floor back', async () => {
    const transport = new FakeTransport();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler: new ManualScheduler(),
      logger: recordingLogger(),
      voice: { stt, tts },
      createAgent: withAgent(new FakeAgentAdapter({ sleep: instant })),
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'can you check the weather' });
    await settleAll(20);
    expect(tts.calls.at(-1)).toBe('flush gen_1');
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(floorsOf(transport)).toEqual([
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_1',
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_1(Looking that up…)',
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_1',
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1',
      'listening',
    ]);
    const texts = transport.reliableStatuses.filter((m) => m.type === 'agent_text');
    expect(texts.at(-1)).toMatchObject({ final: true, turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1' });
    expect(transport.reliableStatuses.some((m) => m.type === 'notice')).toBe(false);
  });

  it('hanging up while the agent is thinking stops it and leaves no timers or late messages', async () => {
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    let aborted = false;
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt, tts },
      createAgent: withAgent(
        new FakeAgentAdapter({
          sleep: (_ms, signal) =>
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => {
                aborted = true;
                reject(signal.reason as Error);
              }),
            ),
        }),
      ),
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'hello' });
    await flushMicrotasks();
    await runtime.end('hangup');
    await settleAll();
    const count = transport.reliableStatuses.length;
    expect(aborted).toBe(true);
    expect(scheduler.pending).toBe(0);
    scheduler.advance(300_000);
    await settleAll();
    expect(transport.reliableStatuses).toHaveLength(count);
  });

  it('re-sends the current floor when the caller rejoins', async () => {
    const { transport, stt } = await started();
    stt.send({ type: 'speech_started', turnIndex: 0 });
    transport.emit({ type: 'caller_left' });
    transport.emit({ type: 'caller_joined' });
    const floors = transport.reliableStatuses.filter((m) => m.type === 'floor');
    expect(floors.map((m) => [m.seq, m.floor])).toEqual([
      [1, 'user_speaking'],
      [1, 'user_speaking'],
    ]);
  });
});

const instant = (_ms: number, signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.reject(signal.reason as Error) : Promise.resolve();

describe('CallRuntime barge-in (ADR-015)', () => {
  it('caller speech over a playing answer stops it at once, and the answer never resumes', async () => {
    const { transport, stt, tts, scheduler, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await flushMicrotasks();
    // Real-time playout: each frame is held until the test lets it go.
    const gates: (() => void)[] = [];
    const realPublish = transport.publishFrame.bind(transport);
    transport.publishFrame = (samples: Int16Array) => {
      transport.published.push(samples);
      return new Promise<void>((resolve) => gates.push(resolve));
    };
    const fiveSeconds = new Uint8Array(new Int16Array(48_000 * 5).fill(500).buffer);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: fiveSeconds });
    await flushMicrotasks();
    gates.shift()!(); // the first frame has played
    await flushMicrotasks();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');

    // The caller talks over it for 200 ms before STT is confident it is speech.
    const loud = new Int16Array(SAMPLES_PER_FRAME).fill(8000);
    for (let i = 0; i < 10; i += 1) {
      transport.frame(loud);
      scheduler.advance(20);
    }
    const clearsBefore = transport.clearCount;
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    expect(transport.clearCount).toBe(clearsBefore + 1);
    expect(tts.calls).toContain('cancel gen_1');
    expect(floorsOf(transport).at(-1)).toBe('user_speaking');

    transport.publishFrame = realPublish;
    for (const open of gates.splice(0)) open(); // the frame in flight when the cut came
    await settleAll();
    expect(transport.published).toHaveLength(2); // nothing queued behind it was played
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() }); // late: dropped
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(transport.published).toHaveLength(2);

    const fields = (name: string) => logger.events.find((e) => e.fields.event === name)?.fields;
    expect(fields('barge_in')).toMatchObject({
      turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1',
      generation_id: 'gen_1',
      detect_ms: 200,
    });
    expect(fields('tts_cancelled')).toMatchObject({ generation_id: 'gen_1', reason: 'barge_in' });
    // 250 frames queued: one played, one in flight when the cut came, the rest dropped.
    expect(fields('tts_stopped')).toMatchObject({ generation_id: 'gen_1', dropped_ms: 248 * 20 });

    // It was only noise: the old answer stays cut and the floor goes back to listening.
    stt.send({ type: 'speech_discarded', turnIndex: 1 });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('listening');
    expect(transport.published).toHaveLength(2);
  });

  it('empties an answer queued behind a stalled publish: unheard, so it is taken back', async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    transport.holdPublishing = true; // playout is real-time; the queue is still full
    const fiveSeconds = new Uint8Array(new Int16Array(48_000 * 5).fill(500).buffer);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: fiveSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    transport.frame(new Int16Array(SAMPLES_PER_FRAME)); // silence: no onset
    const clearsBefore = transport.clearCount;
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    expect(transport.clearCount).toBe(clearsBefore + 1);
    expect(floorsOf(transport).at(-1)).toBe('user_speaking');
    // Nothing of it was heard: taken back, not cut (ADR-060).
    const takenBack = logger.events.find((e) => e.fields.event === 'speech_taken_back')?.fields;
    expect(takenBack).toMatchObject({
      turn_id: 'turn_aaaaaaaaaaaaaaaaaaaa_1',
      generation_id: 'gen_1',
    });
    expect(logger.names()).not.toContain('barge_in');
    expect(logger.names()).toContain('tts_stopped');
  });
});

describe('CallRuntime barge-in edge cases (verifier)', () => {
  /** Agent mode with the fake agent paced by the test's clock. */
  async function paced() {
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler,
      logger,
      voice: { stt, tts },
      createAgent: withAgent(
        new FakeAgentAdapter({
          sleep: (ms, signal) =>
            new Promise<void>((resolve, reject) => {
              if (signal.aborted) {
                reject(signal.reason as Error);
                return;
              }
              const cancel = scheduler.setTimeout(resolve, ms);
              signal.addEventListener(
                'abort',
                () => {
                  cancel();
                  reject(signal.reason as Error);
                },
                { once: true },
              );
            }),
        }),
      ),
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    const step = async (ms: number) => {
      for (let t = 0; t < ms; t += 20) {
        scheduler.advance(20);
        await settleAll(3);
      }
    };
    return { runtime, transport, scheduler, logger, stt, tts, step };
  }

  it('the rest of a streaming answer is never sent to TTS after a barge-in, even if it was noise', async () => {
    const { transport, stt, tts, step, logger } = await paced();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await step(400); // thinking, then the first words
    expect(tts.calls[0]).toMatch(/^speak gen_1 /);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');

    stt.send({ type: 'speech_started', turnIndex: 1 });

    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    const callsAtBargeIn = tts.calls.length;
    expect(tts.calls.at(-1)).toBe('cancel gen_1');
    await step(500);
    stt.send({ type: 'speech_discarded', turnIndex: 1 });
    expect(floorsOf(transport).at(-1)).toBe('agent_working:turn_aaaaaaaaaaaaaaaaaaaa_1');
    await step(10_000); // the agent streams the rest of the story and finishes
    expect(tts.calls.slice(callsAtBargeIn)).toEqual([]);
    const published = transport.published.length;
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(transport.published).toHaveLength(published);
    expect(floorsOf(transport).at(-1)).toBe('listening');
    const texts = transport.reliableStatuses.filter((m) => m.type === 'agent_text');
    expect(texts.at(-1)).toMatchObject({ final: true });
    expect(texts.at(-1)?.type === 'agent_text' && texts.at(-1)?.text).toMatch(/whole story\.$/);
    // Nothing of what was said reaches the logs.
    expect(JSON.stringify(logger.events)).not.toMatch(/lighthouse|story/i);
  });

  it('caller barges in then asks something new: the old agent run is cancelled, the new answer plays', async () => {
    const { transport, stt, tts, step } = await paced();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await step(400);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    stt.send({ type: 'speech_started', turnIndex: 1 });
    await step(300); // the old agent keeps working while the caller talks
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'hello' });
    await step(5000);
    expect(tts.calls.some((c) => c.startsWith('speak gen_2 '))).toBe(true);
    expect(tts.calls.at(-1)).toBe('flush gen_2');
    tts.send({ type: 'audio', generationId: 'gen_2', bytes: speechBytes() });
    tts.send({ type: 'done', generationId: 'gen_2' });
    await settleAll();
    expect(floorsOf(transport).slice(-3)).toEqual([
      'agent_working:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'listening',
    ]);
  });

  it('a barge-in of only "wait" cuts the answer, sends no turn, and leaves the floor listening (ADR-017)', async () => {
    const { transport, stt, tts, step, logger } = await paced();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await step(400);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'Wait.' });
    const callsAtCut = tts.calls.length;
    expect(tts.calls.at(-1)).toBe('cancel gen_1');
    await step(10_000); // the agent finishes its story, muted
    expect(tts.calls.slice(callsAtCut)).toEqual([]);
    expect(floorsOf(transport).at(-1)).toBe('listening');
    expect(floorsOf(transport).some((f) => f.endsWith(':turn_aaaaaaaaaaaaaaaaaaaa_2'))).toBe(false);
    expect(logger.events.some((e) => e.fields.event === 'floor_control')).toBe(true);
    expect(logger.events.some((e) => e.fields.event === 'agent_turn_superseded')).toBe(false);
  });

  it('a Deepgram barge-in end to end: Interrupt sent, late socket audio dropped, next turn speaks', async () => {
    const factory = fakeSocketFactory();
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const tts = createDeepgramTts({
      apiKey: 'test-key',
      model: 'flux-haley-en',
      socketFactory: factory,
      setInterval: () => () => undefined,
    });
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'repeat',
      createAgent: builtInAgentFactory('repeat'),
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt, tts },
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    const socket = factory.sockets[0]!;

    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    socket.receive({ type: 'SpeechStarted', speech_id: 's1' });
    socket.receive(speechBytes());
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    const publishedAtCut = transport.published.length;

    stt.send({ type: 'speech_started', turnIndex: 1 });

    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    expect(socket.jsonSent()).toContainEqual({ type: 'Interrupt' });
    socket.receive(speechBytes()); // in flight before Deepgram saw the Interrupt
    await settleAll();
    stt.send({ type: 'speech_discarded', turnIndex: 1 });
    expect(floorsOf(transport).at(-1)).toBe('listening');

    stt.send({ type: 'turn_ended', turnIndex: 2, text: 'two' });
    await flushMicrotasks();
    socket.receive(speechBytes()); // still the interrupted turn's
    socket.receive({ type: 'SpeechInterrupted', audio_played_ms: 30 });
    await settleAll();
    expect(transport.published).toHaveLength(publishedAtCut);
    socket.receive({ type: 'SpeechStarted', speech_id: 's2' });
    socket.receive(speechBytes());
    socket.receive({ type: 'SpeechMetadata', speech_id: 's2' });
    await settleAll();
    expect(transport.published.length).toBeGreaterThan(publishedAtCut);
    expect(floorsOf(transport).slice(-2)).toEqual([
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'listening',
    ]);
  });

  it('caller speech while TTS is reconnecting drops the paused answer (no barge-in), and the next turn still speaks', async () => {
    const factory = fakeSocketFactory();
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const logger = recordingLogger();
    const tts = createDeepgramTts({
      apiKey: 'test-key',
      model: 'flux-haley-en',
      socketFactory: factory,
      setInterval: () => () => undefined,
    });
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'repeat',
      createAgent: builtInAgentFactory('repeat'),
      maxDurationMs: 600_000,
      scheduler,
      logger,
      voice: { stt, tts },
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    factory.sockets[0]!.receive({ type: 'SpeechStarted', speech_id: 's1' });
    factory.sockets[0]!.receive(speechBytes());
    await settleAll();
    factory.sockets[0]!.drop(1006);
    await settleAll();
    stt.send({ type: 'speech_started', turnIndex: 1 });
    expect(logger.names()).not.toContain('barge_in');
    expect(floorsOf(transport).at(-1)).toBe('user_speaking');
    scheduler.advance(250);
    await settleAll();
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'two' });
    await flushMicrotasks();
    const second = factory.sockets[1]!;
    expect(second.jsonSent()).toContainEqual({ type: 'Speak', text: 'two' });
    second.receive({ type: 'SpeechStarted', speech_id: 's2' });
    second.receive(speechBytes());
    second.receive({ type: 'SpeechMetadata', speech_id: 's2' });
    await settleAll();
    expect(floorsOf(transport).slice(-2)).toEqual([
      'agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_2',
      'listening',
    ]);
  });

  // CONFIRMED BUG. The answer is held while the caller talks over the working agent (ADR-015),
  // released only by STT's discard or dropped by its commit. When STT drops mid-utterance and
  // reconnects, neither ever arrives: the agent's finished answer is never spoken and the floor
  // stays on user_speaking until the caller speaks again (a commit then drops the answer).
  it('an STT reconnect while the caller talks over a working agent does not strand its answer', async () => {
    const { transport, stt, tts, scheduler } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    stt.send({ type: 'speech_started', turnIndex: 1 }); // the caller keeps going
    stt.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } });
    await settleAll(); // the repeat agent answers and finishes while held
    scheduler.advance(250);
    await settleAll();
    expect(stt.opens).toBe(2);
    scheduler.advance(10_000);
    await settleAll();
    expect(tts.calls.some((c) => c.startsWith('speak gen_1'))).toBe(true);
    expect(floorsOf(transport).at(-1)).not.toBe('user_speaking');
  });
});

describe('CallRuntime tts_stopped.dropped_ms, second pass (verifier)', () => {
  const droppedMs = (logger: ReturnType<typeof recordingLogger>) =>
    logger.events.find((e) => e.fields.event === 'tts_stopped')?.fields.dropped_ms;

  it('counts queued frames only: the in-flight frame and the end-of-speech marker are excluded', async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    transport.holdPublishing = true;
    const fiveSeconds = new Uint8Array(new Int16Array(48_000 * 5).fill(500).buffer); // 250 frames
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: fiveSeconds });
    tts.send({ type: 'done', generationId: 'gen_1' }); // adds only a marker (no partial frame)
    await flushMicrotasks();
    expect(transport.published).toHaveLength(1); // in flight
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    expect(droppedMs(logger)).toBe(249 * 20);
  });

  it('a partial frame still in the assembler counts pro rata; nothing queued is zero, never negative', async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() }); // 1.5 frames
    await settleAll(); // the whole frame is published; half a frame waits in the assembler
    expect(transport.published).toHaveLength(1);
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // not echo: confirms
    expect(droppedMs(logger)).toBe(10);
  });
});

describe('CallRuntime echo rejection (ADR-015)', () => {
  it("the agent's own voice picked up by STT neither cuts the answer nor becomes a turn", async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');

    stt.send({ type: 'speech_started', turnIndex: 1 });
    // Only the start of "You said: tell me a story" has played: that is what is audible.
    stt.send({ type: 'partial', turnIndex: 1, text: 'you said' });
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'you said tell me' });
    await settleAll();
    expect(tts.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
    expect(logger.names()).not.toContain('barge_in');
    expect(logger.names().filter((n) => n === 'echo_rejected')).toHaveLength(2);
    expect(logger.names()).not.toContain('agent_turn_superseded');
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
  });
});

describe('CallRuntime echo rejection, attack pass (verifier)', () => {
  // CONFIRMED BUG, end to end. A partial proves the caller is not echo and cuts the answer; the
  // commit ("um" + the agent's words) is then judged echo and dropped. The cut answer never
  // resumes and the caller's turn is lost: the call goes silent.
  it('a caller turn whose barge-in was confirmed is not dropped as echo at commit', async () => {
    const { transport, stt, tts, logger } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me about the blue one' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');

    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'um' }); // not echo: confirms
    expect(tts.calls).toContain('cancel gen_1');
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'um the blue one' });
    await settleAll();
    expect(logger.names()).not.toContain('echo_rejected');
    expect(floorsOf(transport)).toContain('agent_working:turn_aaaaaaaaaaaaaaaaaaaa_2');
  });

  it('an STT drop during a pending barge-in leaves the answer playing and nothing pending', async () => {
    const { transport, stt, tts, scheduler } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'tell me a story' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() });
    await settleAll();
    stt.send({ type: 'speech_started', turnIndex: 1 }); // pending, not yet confirmed
    stt.send({ type: 'error', error: { code: 'connection_lost', recoverable: true } });
    scheduler.advance(250);
    await settleAll();
    expect(stt.opens).toBe(2);
    expect(tts.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    // A stray partial from the new session without a speech start cannot cut the answer.
    stt.send({ type: 'partial', turnIndex: 0, text: 'hold on' });
    expect(tts.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
  });
});

describe('CallRuntime playout position for the echo window (verifier)', () => {
  const voiceOf = (runtime: CallRuntime) =>
    (
      runtime as unknown as {
        voice: { playedMs(id: string): number; totalAudioMs(id: string): number | undefined };
      }
    ).voice;

  it('a one-frame chunk reports playing and counts its frame; the whole answer counts once published', async () => {
    const { runtime, transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    tts.send({
      type: 'audio',
      generationId: 'gen_1',
      bytes: new Uint8Array(new Int16Array(SAMPLES_PER_FRAME).fill(900).buffer),
    });
    await settleAll();
    expect(floorsOf(transport).at(-1)).toBe('agent_speaking:turn_aaaaaaaaaaaaaaaaaaaa_1');
    expect(voiceOf(runtime).playedMs('gen_1')).toBe(20);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: speechBytes() }); // 1.5 frames
    tts.send({ type: 'done', generationId: 'gen_1' });
    await settleAll();
    expect(voiceOf(runtime).totalAudioMs('gen_1')).toBe(60);
    expect(voiceOf(runtime).playedMs('gen_1')).toBe(60);
  });

  it('clearOutput mid-chunk: the in-flight chunk is not counted, the position stays put', async () => {
    const { runtime, transport, stt, tts } = await started();
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'one' });
    await flushMicrotasks();
    transport.holdPublishing = true;
    tts.send({
      type: 'audio',
      generationId: 'gen_1',
      bytes: new Uint8Array(new Int16Array(SAMPLES_PER_FRAME * 10).fill(900).buffer),
    });
    await settleAll();
    expect(transport.published).toHaveLength(1); // first frame in flight
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'hold on' }); // real: cut
    expect(voiceOf(runtime).playedMs('gen_1')).toBe(0);
  });
});

describe('CallRuntime spoken acknowledgement switch (ADR-032)', () => {
  /** The agent thinks until the call ends, saying nothing. */
  const quiet = (_ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason as Error)),
    );

  async function silentAgentCall(switches: { presenceCues?: boolean; acknowledge?: boolean }) {
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt, tts },
      createAgent: withAgent(new FakeAgentAdapter({ sleep: quiet })),
      ...switches,
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'speech_started', turnIndex: 0 });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'check the build please' });
    await settleAll(20);
    scheduler.advance(2_500);
    await settleAll();
    return { runtime, tts };
  }

  it('speaks "one moment" in the agent’s voice when switched on', async () => {
    const { runtime, tts } = await silentAgentCall({ presenceCues: true, acknowledge: true });
    expect(tts.calls).toContain('speak gen_1 Okay, one moment.');
    await runtime.end('hangup');
  });

  it('stays quiet when switched off', async () => {
    for (const switches of [{ presenceCues: true }, { acknowledge: true }]) {
      const { runtime, tts } = await silentAgentCall(switches);
      expect(tts.calls, JSON.stringify(switches)).toEqual([]);
      await runtime.end('hangup');
    }
  });
});

describe('CallRuntime heard-line switch (ADR-028, 2026-12-29)', () => {
  /** The agent's tool runs until the call ends; the caller's second turn waits behind it. */
  async function waitingCall(switches: { presenceCues?: boolean; heardLine?: boolean }) {
    const transport = new FakeTransport();
    const scheduler = new ManualScheduler();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
      ms === 0
        ? Promise.resolve()
        : new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason as Error)),
          );
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler,
      logger: recordingLogger(),
      voice: { stt, tts },
      createAgent: withAgent(new FakeAgentAdapter({ sleep, thinkMs: 0 })),
      ...switches,
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    for (const [turnIndex, text] of ['check my calendar please', 'and the weather too'].entries()) {
      stt.send({ type: 'speech_started', turnIndex });
      stt.send({ type: 'turn_ended', turnIndex, text });
      await settleAll(20);
      // The line that names the tool comes first, so only the heard-line is left to come.
      if (turnIndex === 0) scheduler.advance(5_000);
      await settleAll();
    }
    const heard = () => tts.calls.filter((call) => call.endsWith(LINES.en.heardWorking)).length;
    return { runtime, transport, scheduler, heard };
  }

  it('says the words were heard, but not while the phone is away', async () => {
    const { runtime, transport, scheduler, heard } = await waitingCall({
      presenceCues: true,
      heardLine: true,
    });
    transport.emit({ type: 'caller_left' });
    scheduler.advance(3_000);
    await settleAll();
    expect(heard()).toBe(0);
    transport.emit({ type: 'caller_joined' });
    scheduler.advance(1_000);
    await settleAll();
    expect(heard()).toBe(1);
    await runtime.end('hangup');
  });

  it('stays quiet when switched off', async () => {
    for (const switches of [{ presenceCues: true }, { heardLine: true }]) {
      const { runtime, scheduler, heard } = await waitingCall(switches);
      scheduler.advance(3_500);
      await settleAll();
      expect(heard(), JSON.stringify(switches)).toBe(0);
      await runtime.end('hangup');
    }
  });
});

describe('CallRuntime failure reason for a shared agent (ADR-032, 2026-12-29)', () => {
  it.each([
    [false, LINES.en.failed.sign_in_expired],
    [true, LINES.en.agentFailed],
  ])('shared %s: speaks the line that is true for this caller', async (sharedAgent, line) => {
    const transport = new FakeTransport();
    const stt = new FakeSttProvider();
    const tts = new FakeTtsProvider();
    const agent: TwringAgentAdapter = {
      name: 'cord-connector',
      capabilities: new FakeAgentAdapter().capabilities,
      connect: () => Promise.resolve(),
      // eslint-disable-next-line @typescript-eslint/require-await
      async *sendTurn(turn) {
        yield { type: 'error', event_id: 'e', turn_id: turn.turnId, code: 'agent_signed_out' };
      },
      close: () => Promise.resolve(),
    };
    const runtime = new CallRuntime({
      callId: CALL_ID,
      transport,
      audioMode: 'agent',
      maxDurationMs: 600_000,
      scheduler: new ManualScheduler(),
      logger: recordingLogger(),
      voice: { stt, tts },
      createAgent: withAgent(agent),
      sharedAgent,
    });
    await runtime.start();
    transport.emit({ type: 'caller_joined' });
    stt.send({ type: 'speech_started', turnIndex: 0 });
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'check my calendar please' });
    await settleAll(20);
    expect(tts.calls.filter((call) => call.endsWith(line))).toHaveLength(1);
    await runtime.end('hangup');
  });
});

describe('CallRuntime barge-in duck (ADR-015, 2026-12-05)', () => {
  const loud = () => new Int16Array(SAMPLES_PER_FRAME).fill(8_000); // about -12 dBFS
  const level = (frames: Int16Array[]) =>
    Math.max(0, ...frames.map((f) => Math.max(...Array.from(f, (s) => Math.abs(s)))));

  async function answering() {
    const ctx = await started();
    ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    // Two seconds of answer, all handed to the transport (the phone still has the last of it).
    ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
    ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
    await flushMicrotasks();
    return ctx;
  }

  it('a voice rising over the answer lowers it at once, re-sending what the phone still had queued', async () => {
    const { transport, logger } = await answering();
    const before = transport.published.length;
    const clears = transport.clearCount;
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    await flushMicrotasks();
    expect(logger.names()).toContain('barge_in_ducked');
    expect(transport.clearCount).toBe(clears + 1);
    const replay = transport.published.slice(before);
    expect(replay).toHaveLength(10); // 200 ms
    // The first frame fades down across its 20 ms (no click); the rest are fully ducked.
    const ducked = Math.ceil(10_000 * 10 ** (-24 / 20));
    expect(Math.abs(replay[0]!.at(-1)!)).toBeLessThanOrEqual(ducked);
    expect(level(replay.slice(1))).toBeLessThanOrEqual(ducked);
  });

  describe('quieter on an Android loudspeaker (2026-12-30)', () => {
    const HALF = 10_000 * 10 ** (-6 / 20);
    type Info = { platform?: 'android' | 'ios'; route: 'speaker' | 'earpiece' | 'bluetooth' };
    const report = (ctx: Awaited<ReturnType<typeof started>>, info: Info) =>
      ctx.transport.emit({ type: 'device_info', info: { v: 1, type: 'device_info', ...info } });
    /** The level of a second of answer after the phone reported `info`, first frame left out. */
    async function levelOn(info: Info, speakerQuietDb?: number) {
      const ctx = await started(speakerQuietDb === undefined ? {} : { speakerQuietDb });
      report(ctx, info);
      ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
      await flushMicrotasks();
      const before = ctx.transport.published.length;
      ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
      await flushMicrotasks();
      return { ctx, heard: level(ctx.transport.published.slice(before + 1)) };
    }

    it('lowers the agent there and nowhere else, and not when it is off', async () => {
      const speaker = await levelOn({ platform: 'android', route: 'speaker' }, 6);
      expect(speaker.heard).toBe(Math.round(HALF));
      expect(
        speaker.ctx.logger.events.find((e) => e.fields.event === 'call_route')?.fields,
      ).toMatchObject({ route: 'speaker', quiet_db: 6 });
      for (const [info, db] of [
        [{ platform: 'android', route: 'earpiece' }, 6],
        [{ platform: 'android', route: 'bluetooth' }, 6],
        [{ platform: 'ios', route: 'speaker' }, 6],
        [{ route: 'speaker' }, 6],
        [{ platform: 'android', route: 'speaker' }, 0],
        [{ platform: 'android', route: 'speaker' }, undefined],
      ] as const) {
        expect((await levelOn(info, db)).heard).toBe(10_000);
      }
    });

    it('follows a route change in the middle of an answer across one frame', async () => {
      const { ctx } = await levelOn({ platform: 'android', route: 'earpiece' }, 6);
      const next = async () => {
        const before = ctx.transport.published.length;
        ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
        await flushMicrotasks();
        return ctx.transport.published.slice(before);
      };
      report(ctx, { platform: 'android', route: 'speaker' });
      const down = await next();
      expect(down[0]![0]).toBeGreaterThan(9_900);
      expect(down[0]!.at(-1)).toBe(Math.round(HALF));
      expect(level(down.slice(1))).toBe(Math.round(HALF));
      report(ctx, { platform: 'android', route: 'earpiece' });
      expect(level((await next()).slice(1))).toBe(10_000);
    });

    it('still follows the phone after the log has stopped taking its reports', async () => {
      const { ctx } = await levelOn({ platform: 'android', route: 'speaker' }, 6);
      for (let i = 0; i < 60; i += 1) report(ctx, { platform: 'android', route: 'speaker' });
      report(ctx, { platform: 'android', route: 'earpiece' });
      const before = ctx.transport.published.length;
      ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
      await flushMicrotasks();
      expect(level(ctx.transport.published.slice(before + 1))).toBe(10_000);
    });

    it('a duck goes under the quieter level, and its replay is not lowered twice', async () => {
      const { ctx } = await levelOn({ platform: 'android', route: 'speaker' }, 6);
      ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
      await flushMicrotasks();
      const before = ctx.transport.published.length;
      for (let i = 0; i < 3; i += 1) ctx.transport.frame(loud());
      await flushMicrotasks();
      const replay = ctx.transport.published.slice(before);
      expect(replay).toHaveLength(10);
      expect(level(replay.slice(1))).toBe(Math.round(HALF * 10 ** (-24 / 20)));
    });
  });

  it('no word follows: the volume comes back, ramped, for the rest of the answer', async () => {
    const { transport, tts, scheduler, logger } = await answering();
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    const released = () => logger.events.filter((e) => e.fields.event === 'duck_released');
    const quiet = (frames: number) => {
      for (let i = 0; i < frames; i += 1) transport.frame(new Int16Array(SAMPLES_PER_FRAME));
    };
    // A click, then the caller is quiet: the duck lifts on the 15th quiet frame (300 ms), no timer.
    quiet(14);
    await flushMicrotasks();
    expect(released()).toEqual([]);
    quiet(1);
    await flushMicrotasks();
    expect(released().map((e) => e.fields)).toMatchObject([{ reason: 'quiet', click: true }]);
    const before = transport.published.length;
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
    await flushMicrotasks();
    const after = transport.published.slice(before);
    expect(level(after.slice(0, 1))).toBeLessThan(10_000);
    expect(level(after.slice(3))).toBe(10_000);
    // The next voice ducks again within 60 ms; so soon after, quiet does not lift it (no pumping).
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    quiet(15);
    await flushMicrotasks();
    expect(logger.names().filter((n) => n === 'barge_in_ducked')).toHaveLength(2);
    scheduler.advance(1_199);
    expect(released()).toHaveLength(1);
    scheduler.advance(1);
    expect(released().map((e) => e.fields.reason)).toEqual(['quiet', 'timeout']);
  });

  /** Frames numbered by level: frame i carries 300 * (i + 1), so order survives the gain. */
  const numbered = (from: number, count: number) => {
    const samples = new Int16Array(count * SAMPLES_PER_FRAME);
    for (let i = 0; i < count; i += 1) {
      samples.fill(300 * (from + i + 1), i * SAMPLES_PER_FRAME, (i + 1) * SAMPLES_PER_FRAME);
    }
    return new Uint8Array(samples.buffer);
  };
  const duckedIndex = (f: Int16Array) => Math.round(f.at(-1)! / (300 * 10 ** (-24 / 20))) - 1;

  it('a duck while a frame is still being handed over replays it last, in order, never early', async () => {
    const ctx = await started();
    const { transport, stt, tts } = ctx;
    let release: () => void = () => undefined;
    const publish = transport.publishFrame.bind(transport);
    transport.publishFrame = (samples: Int16Array) => {
      if (transport.published.length !== 59) return publish(samples);
      transport.published.push(samples); // frame 59 is in flight: playout is pacing the pump
      return new Promise<void>((resolve) => (release = resolve));
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    // Over a second played (a chunk counts once its last frame is out): past the answer's start.
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(0, 55) });
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(55, 25) });
    await flushMicrotasks();
    expect(transport.published).toHaveLength(60);
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    await flushMicrotasks();
    transport.publishFrame = publish;
    release();
    await flushMicrotasks();
    const after = transport.published.slice(60).map(duckedIndex);
    expect(after.slice(0, 12)).toEqual([49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
    expect(after).toHaveLength(11 + 20);
  });

  it('an onset that came to nothing is learned: the same level does not duck the answer again', async () => {
    const { transport, tts, scheduler, logger } = await answering();
    const quiet = new Int16Array(SAMPLES_PER_FRAME);
    // Over 200 ms of sound in all (no click), broken by a gap so it never pauses the answer.
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    for (let i = 0; i < 4; i += 1) transport.frame(quiet);
    for (let i = 0; i < 10; i += 1) transport.frame(loud());
    for (let i = 0; i < 15; i += 1) transport.frame(quiet);
    await flushMicrotasks();
    scheduler.advance(1_200); // nothing followed: a false duck
    expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields.reason).toBe(
      'timeout',
    );
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: secondOf(10_000) });
    await flushMicrotasks();
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    await flushMicrotasks();
    expect(logger.names().filter((n) => n === 'barge_in_ducked')).toHaveLength(1);
  });

  it('a frame still in flight when a barge-in cuts the answer is never replayed into the next one', async () => {
    const ctx = await started();
    const { transport, stt, tts, logger } = ctx;
    let release: () => void = () => undefined;
    const publish = transport.publishFrame.bind(transport);
    transport.publishFrame = (samples: Int16Array) => {
      if (transport.published.length !== 59) return publish(samples);
      transport.published.push(samples);
      return new Promise<void>((resolve) => (release = resolve));
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(0, 80) });
    await flushMicrotasks();
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'tell me more' }); // cuts the answer
    await flushMicrotasks();
    expect(logger.names()).toContain('barge_in');
    transport.publishFrame = publish;
    release(); // frame 59 of the cut answer finishes going out after the cut
    await flushMicrotasks();
    stt.send({ type: 'turn_ended', turnIndex: 1, text: 'tell me more' });
    await flushMicrotasks();
    const before = transport.published.length;
    // A second of the new answer first: ducks wait for an answer's first second to play.
    tts.send({ type: 'audio', generationId: 'gen_2', bytes: numbered(0, 50) });
    tts.send({ type: 'audio', generationId: 'gen_2', bytes: numbered(90, 5) });
    await flushMicrotasks();
    for (let i = 0; i < 3; i += 1) transport.frame(loud());
    await flushMicrotasks();
    expect(logger.names()).toContain('barge_in_ducked');
    // The last 200 ms the phone had, all of the new answer: never frame 59 of the cut one.
    const replayed = transport.published.slice(before + 55).map(duckedIndex);
    expect(replayed).toEqual([45, 46, 47, 48, 49, 90, 91, 92, 93, 94]);
  });

  it('a barge-in with no duck carries what the detector saw', async () => {
    const { stt, logger } = await answering();
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'tell me more' });
    await flushMicrotasks();
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      duck_armed: true,
      duck_frozen: false,
      duck_loud_frames: 0,
    });
  });
});

describe('CallRuntime voice pause (ADR-015, 2026-12-05)', () => {
  const loud = () => new Int16Array(SAMPLES_PER_FRAME).fill(8_000);
  const quiet = () => new Int16Array(SAMPLES_PER_FRAME);
  /** Frames numbered by level: frame i carries 300 * (i + 1). */
  const numbered = (from: number, count: number) => {
    const samples = new Int16Array(count * SAMPLES_PER_FRAME);
    for (let i = 0; i < count; i += 1) {
      samples.fill(300 * (from + i + 1), i * SAMPLES_PER_FRAME, (i + 1) * SAMPLES_PER_FRAME);
    }
    return new Uint8Array(samples.buffer);
  };

  async function paused() {
    const ctx = await started();
    ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(0, 80) });
    await flushMicrotasks();
    const played = () => ctx.runtime['voice']?.playedMs('gen_1');
    const playedBefore = played();
    const clears = ctx.transport.clearCount;
    for (let i = 0; i < 13; i += 1) ctx.transport.frame(loud());
    await flushMicrotasks();
    expect(ctx.logger.names()).toContain('voice_paused');
    expect(ctx.transport.clearCount).toBeGreaterThan(clears);
    return { ...ctx, played, playedBefore };
  }

  it('publishes nothing while paused, keeps what TTS sends, and cancels nothing', async () => {
    const { transport, tts, logger, scheduler, played } = await paused();
    const before = transport.published.length;
    const playedAtPause = played();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 20) });
    await flushMicrotasks();
    scheduler.advance(1_000);
    await flushMicrotasks();
    expect(transport.published.length).toBe(before);
    expect(logger.names()).not.toContain('tts_stopped');
    expect(logger.names()).not.toContain('barge_in');
    // Time spent paused is not playout.
    expect(played()).toBe(playedAtPause);
  });

  it('resumes 1 s after the caller went quiet, in order from the pause point, ramped', async () => {
    const { transport, tts, logger, scheduler } = await paused();
    const before = transport.published.length;
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 20) });
    for (let i = 0; i < 35; i += 1) transport.frame(quiet()); // the episode ends after 700 ms
    await flushMicrotasks();
    scheduler.advance(299);
    await flushMicrotasks();
    expect(transport.published.length).toBe(before);
    scheduler.advance(1);
    await flushMicrotasks();
    expect(logger.names()).toContain('voice_resumed');
    const after = transport.published.slice(before);
    // The last 200 ms the phone held came back first, then the rest: nothing skipped or doubled.
    const gains = [1 / 3, 2 / 3];
    const index = after.map((f, k) => Math.round(f.at(-1)! / (300 * (gains[k] ?? 1))) - 1);
    expect(index).toEqual(Array.from({ length: 30 }, (_, k) => 70 + k));
    // Ramped up from silence: the first frame starts near zero.
    expect(Math.abs(after[0]![0]!)).toBeLessThan(100);
  });

  it('an STT barge-in while paused drops the held audio', async () => {
    const { transport, stt, logger } = await paused();
    const before = transport.published.length;
    stt.send({ type: 'speech_started', turnIndex: 1 });
    stt.send({ type: 'partial', turnIndex: 1, text: 'tell me more' });
    await flushMicrotasks();
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields.source).toBe('voice');
    expect(transport.published.length).toBe(before);
  });

  it('a publish that fails as the pause starts leaves nothing held: the next answer is heard', async () => {
    const { transport, stt, tts, logger, runtime } = await started();
    let publishes = 0;
    let fail: ((error: Error) => void) | undefined;
    transport.publishFrame = (samples: Int16Array) => {
      transport.published.push(samples);
      publishes += 1;
      return publishes === 60
        ? new Promise<void>((_, reject) => (fail = reject))
        : Promise.resolve();
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    for (let k = 0; k < 20; k += 1) {
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(k * 10, 10) });
    }
    tts.send({ type: 'done', generationId: 'gen_1' });
    await flushMicrotasks();
    for (let i = 0; i < 13; i += 1) transport.frame(loud());
    await flushMicrotasks();
    expect(logger.names()).toContain('voice_paused');
    fail?.(new Error('track closed'));
    await settleAll();
    expect(logger.names()).toContain('audio_publish_failed');
    expect(runtime['paused']).toBe(false);
  });

  it('a publish that fails while paused mid-stream keeps holding: nothing plays over the caller', async () => {
    const { transport, stt, tts, logger, runtime, scheduler } = await started();
    let publishes = 0;
    let fail: ((error: Error) => void) | undefined;
    transport.publishFrame = (samples: Int16Array) => {
      transport.published.push(samples);
      publishes += 1;
      return publishes === 60
        ? new Promise<void>((_, reject) => (fail = reject))
        : Promise.resolve();
    };
    stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    for (let k = 0; k < 20; k += 1) {
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(k * 10, 10) });
    }
    await flushMicrotasks();
    for (let i = 0; i < 13; i += 1) transport.frame(loud());
    await flushMicrotasks();
    expect(logger.names()).toContain('voice_paused');
    fail?.(new Error('track closed'));
    await settleAll();
    const before = transport.published.length;
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(200, 20) });
    await settleAll();
    // Still paused on both sides: the new audio waits.
    expect(runtime['paused']).toBe(true);
    expect(transport.published.length).toBe(before);
    scheduler.advance(10_000);
    await settleAll();
    expect(logger.names()).toContain('voice_resumed');
    expect(transport.published.length).toBeGreaterThan(before);
  });

  it('the call ending while paused publishes nothing after', async () => {
    const { runtime, transport, scheduler } = await paused();
    const before = transport.published.length;
    await runtime.end('hangup');
    scheduler.advance(10_000);
    await flushMicrotasks();
    expect(transport.published.length).toBe(before);
  });
});

describe('CallRuntime voice pause speech gate (ADR-015, 2026-12-06)', () => {
  /** A detector that always reports `probability`, counting the frames pushed to it. */
  function fakeDetector(probability: number | undefined) {
    const seen = { pushed: 0, closed: false };
    const detector: SpeechDetector = {
      push: () => {
        seen.pushed += 1;
      },
      probability: () => probability ?? undefined,
      close: () => {
        seen.closed = true;
      },
    };
    return { detector, seen };
  }

  async function loudOverAnswer(probability: number | undefined) {
    const { detector, seen } = fakeDetector(probability);
    const ctx = await started({ speechDetector: () => detector });
    ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    const answer = new Uint8Array(new Int16Array(80 * SAMPLES_PER_FRAME).fill(500).buffer);
    ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: answer });
    await flushMicrotasks();
    const loud = new Int16Array(SAMPLES_PER_FRAME).fill(8_000);
    for (let i = 0; i < 50; i += 1) ctx.transport.frame(loud);
    await flushMicrotasks();
    return { ...ctx, seen };
  }

  it('loud caller noise the detector calls not speech never pauses the agent', async () => {
    const { logger, seen, runtime } = await loudOverAnswer(0.1);
    expect(seen.pushed).toBeGreaterThanOrEqual(50);
    expect(logger.names()).not.toContain('voice_paused');
    await runtime.end('hangup');
    expect(seen.closed).toBe(true);
  });

  it('a noise duck still counts false (no click) and is learned: the same noise ducks no more', async () => {
    const { logger, transport, scheduler } = await loudOverAnswer(0.1);
    const quiet = new Int16Array(SAMPLES_PER_FRAME);
    const released = () => logger.events.filter((e) => e.fields.event === 'duck_released');
    for (let i = 0; i < 100; i += 1) transport.frame(quiet);
    scheduler.advance(5_000);
    await flushMicrotasks();
    expect(released()[0]?.fields).toMatchObject({ reason: 'timeout' });
    expect(released()[0]?.fields).not.toHaveProperty('click');
    const loud = new Int16Array(SAMPLES_PER_FRAME).fill(8_000);
    for (let i = 0; i < 50; i += 1) transport.frame(loud);
    for (let i = 0; i < 100; i += 1) transport.frame(quiet);
    scheduler.advance(5_000);
    await flushMicrotasks();
    expect(logger.names().filter((n) => n === 'barge_in_ducked')).toHaveLength(1);
  });

  it('loud caller speech pauses as before, logging the probability', async () => {
    const { logger } = await loudOverAnswer(0.9);
    expect(logger.events.find((e) => e.fields.event === 'voice_paused')?.fields).toMatchObject({
      voice_ms: 200,
      speech_prob: 0.9,
    });
  });

  it('a detector with no result yet keeps the level-only rule', async () => {
    const { logger } = await loudOverAnswer(undefined);
    const paused = logger.events.find((e) => e.fields.event === 'voice_paused')?.fields;
    expect(paused).toMatchObject({ voice_ms: 200 });
    expect(paused).not.toHaveProperty('speech_prob');
  });
});

describe('CallRuntime loudspeaker hold (ADR-015, 2026-12-30)', () => {
  const frameOf = (value: number) => new Int16Array(SAMPLES_PER_FRAME).fill(value);
  /** Frames numbered by level: frame i carries 300 * (i + 1). */
  const numbered = (from: number, count: number) => {
    const samples = new Int16Array(count * SAMPLES_PER_FRAME);
    for (let i = 0; i < count; i += 1) {
      samples.fill(300 * (from + i + 1), i * SAMPLES_PER_FRAME, (i + 1) * SAMPLES_PER_FRAME);
    }
    return new Uint8Array(samples.buffer);
  };
  type Info = { platform?: 'android' | 'ios'; route: 'speaker' | 'earpiece' | 'bluetooth' };
  const SPEAKER: Info = { platform: 'android', route: 'speaker' };

  async function answering(
    info: Info,
    speakerHold?: CallRuntimeOptions['speakerHold'],
    voiceTrace?: boolean,
    probability: number | null | (() => number) = 0.98,
    speakerHoldSecond?: CallRuntimeOptions['speakerHoldSecond'],
    hearing?: FakeSttProvider,
    speakerHoldLoud?: CallRuntimeOptions['speakerHoldLoud'],
    holdLineTts?: CallRuntimeOptions['holdLineTts'],
  ) {
    const detector: SpeechDetector = {
      push: () => undefined,
      probability: () =>
        typeof probability === 'function' ? probability() : (probability ?? undefined),
      close: () => undefined,
    };
    const extra: Partial<CallRuntimeOptions> = {
      speechDetector: () => detector,
      ...(speakerHold !== undefined && { speakerHold }),
      ...(speakerHoldSecond !== undefined && { speakerHoldSecond }),
      ...(speakerHoldLoud !== undefined && { speakerHoldLoud }),
      ...(holdLineTts !== undefined && { holdLineTts }),
      ...(voiceTrace !== undefined && { voiceTrace }),
    };
    const ctx = await started(extra, hearing);
    const report = (next: Info) =>
      ctx.transport.emit({ type: 'device_info', info: { v: 1, type: 'device_info', ...next } });
    /** Caller frames in real time. */
    const caller = async (frames: number, value: number) => {
      for (let i = 0; i < frames; i += 1) {
        ctx.transport.frame(frameOf(value));
        ctx.scheduler.advance(20);
      }
      await flushMicrotasks();
    };
    /** What is left of a short word after the phone's echo canceller: 40 ms since its onset. */
    const word = () => caller(4, 8_000);
    const count = (event: string) => ctx.logger.names().filter((n) => n === event).length;
    report(info);
    ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
    await flushMicrotasks();
    ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(0, 80) });
    await flushMicrotasks();
    return { ...ctx, report, caller, word, count };
  }

  it('traces levels only on an Android loudspeaker, only when asked, and ends with the route', async () => {
    const on = await answering(SPEAKER, 'off', true);
    await on.caller(100, 8_000);
    expect(on.count('voice_trace')).toBeGreaterThanOrEqual(1);
    on.report({ platform: 'android', route: 'earpiece' });
    const lines = on.count('voice_trace');
    await on.caller(200, 8_000);
    expect(on.count('voice_trace')).toBe(lines);
    const off = await answering(SPEAKER, 'off');
    await off.caller(200, 8_000);
    expect(off.count('voice_trace')).toBe(0);
    const iphone = await answering({ platform: 'ios', route: 'speaker' }, 'off', true);
    await iphone.caller(200, 8_000);
    expect(iphone.count('voice_trace')).toBe(0);
  });

  it('one short word silences the agent; it goes on 3 s later, nothing skipped or doubled', async () => {
    const { transport, tts, caller, word, count } = await answering(SPEAKER, 'on');
    await word();
    expect(count('voice_hold')).toBe(1);
    const before = transport.published.length;
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 20) });
    await caller(148, 0);
    expect(transport.published.length).toBe(before);
    await caller(3, 0);
    expect(count('voice_resumed')).toBe(1);
    const gains = [1 / 3, 2 / 3];
    const played = transport.published
      .slice(before)
      .map((f, k) => Math.round(f.at(-1)! / (300 * (gains[k] ?? 1))) - 1);
    expect(played).toEqual(Array.from({ length: 30 }, (_, k) => 70 + k));
  });

  it('says a soft "Yes?" in the hold, and the answer still goes on with nothing lost', async () => {
    const line = new FakeTtsProvider();
    const asked: string[] = [];
    const ctx = await answering(
      SPEAKER,
      'on',
      undefined,
      0.98,
      undefined,
      undefined,
      undefined,
      (language) => {
        asked.push(language);
        return line;
      },
    );
    expect(asked).toEqual(['en']);
    expect(line.calls).toEqual(['speak hold_line Yes?', 'flush hold_line']);
    line.send({
      type: 'audio',
      generationId: 'hold_line',
      bytes: new Uint8Array(new Int16Array(5 * SAMPLES_PER_FRAME).fill(1_000).buffer),
    });
    line.send({ type: 'done', generationId: 'hold_line' });
    await flushMicrotasks();
    await ctx.word();
    const before = ctx.transport.published.length;
    await ctx.caller(60, 0);
    expect(ctx.count('hold_line')).toBe(1);
    const said = ctx.transport.published.slice(before).map((f) => f.at(-1));
    expect(said).toEqual([650, 650, 650, 650, 650]);
    await ctx.caller(160, 0);
    expect(ctx.count('voice_resumed')).toBe(1);
    const rest = ctx.transport.published.slice(before + 5);
    expect(rest).toHaveLength(10);
    expect(rest.slice(2).map((f) => f.at(-1)! / 300 - 1)).toEqual([72, 73, 74, 75, 76, 77, 78, 79]);
  });

  it('a second word later in the hold keeps the agent listening for 3 s more', async () => {
    const { caller, word, count } = await answering(SPEAKER, 'on');
    await word();
    await caller(100, 0);
    await caller(2, 8_000);
    await caller(147, 0);
    expect(count('voice_resumed')).toBe(0);
    await caller(4, 0);
    expect(count('voice_resumed')).toBe(1);
  });

  it('a word with 100 ms of clear speech is waited for 4.5 s', async () => {
    const { caller, count } = await answering(SPEAKER, 'on');
    await caller(7, 8_000); // the onset on the third frame, 100 ms from there
    await caller(223, 0);
    expect(count('voice_resumed')).toBe(0);
    await caller(3, 0);
    expect(count('voice_resumed')).toBe(1);
  });

  it('once the hold is off for the call the echo guard ends too, and stays off', async () => {
    const guard = vi.spyOn(DuckDetector.prototype, 'setSpeechGuard');
    const { tts, report, caller, word, count } = await answering(SPEAKER, 'on');
    expect(guard).toHaveBeenLastCalledWith(true);
    for (let i = 0; i < 3; i += 1) {
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 60) });
      await word();
      await caller(151, 0);
      expect(count('voice_resumed')).toBe(i + 1);
    }
    expect(count('voice_hold_disabled')).toBe(1);
    expect(guard).toHaveBeenLastCalledWith(false);
    report({ platform: 'android', route: 'earpiece' });
    report(SPEAKER);
    expect(guard).toHaveBeenLastCalledWith(false);
    guard.mockRestore();
  });

  it('without a speech detector result, words 1 s into a hold are the caller, before that echo', async () => {
    for (const [frames, echo] of [
      [30, true],
      [60, false],
    ] as const) {
      const { runtime, transport, stt, caller, count } = await answering(
        SPEAKER,
        'on',
        undefined,
        null,
      );
      await caller(14, 8_000);
      expect(count('voice_hold')).toBe(1);
      await caller(frames, 0);
      const said = transport.reliableStatuses.flatMap((m) =>
        m.type === 'agent_text' ? [m.text] : [],
      );
      stt.send({ type: 'speech_started', turnIndex: 1 });
      stt.send({ type: 'partial', turnIndex: 1, text: said.at(-1) ?? 'long' });
      await flushMicrotasks();
      expect(count('echo_rejected')).toBe(echo ? 1 : 0);
      expect(count('barge_in')).toBe(echo ? 0 : 1);
      await runtime.end('hangup');
    }
  });

  it('is still armed right after the agent goes on', async () => {
    const { tts, caller, word, count } = await answering(SPEAKER, 'on');
    await word();
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 20) });
    // This transport takes the answer at once, so the detector stays warm longer than on a call:
    // a second word makes the hold long enough to outlast that and its grace.
    await caller(50, 0);
    await caller(1, 8_000);
    await caller(151, 0);
    expect(count('voice_resumed')).toBe(1);
    await word();
    expect(count('voice_hold')).toBe(2);
  });

  it('never on an iPhone, the earpiece, Bluetooth, an unknown phone, or when it is off', async () => {
    for (const [info, mode] of [
      [{ platform: 'ios', route: 'speaker' }, 'on'],
      [{ platform: 'android', route: 'earpiece' }, 'on'],
      [{ platform: 'android', route: 'bluetooth' }, 'on'],
      [{ route: 'speaker' }, 'on'],
      [SPEAKER, 'off'],
      [SPEAKER, undefined],
    ] as const) {
      const { caller, word, count } = await answering(info, mode);
      await word();
      expect(count('voice_hold') + count('voice_hold_shadow') + count('voice_paused')).toBe(0);
      expect(count('barge_in_ducked')).toBe(1);
      // A voice of 200 ms pauses for 1 s, as before.
      await caller(8, 8_000);
      expect(count('voice_paused')).toBe(1);
      await caller(51, 0);
      expect(count('voice_resumed')).toBe(1);
    }
  });

  it('follows a route change in the middle of the call, also past the capped reports', async () => {
    const { tts, report, caller, word, count } = await answering(SPEAKER, 'on');
    for (let i = 0; i < 60; i += 1) report(SPEAKER);
    report({ platform: 'android', route: 'earpiece' });
    await word();
    expect(count('voice_hold')).toBe(0);
    await caller(20, 0); // the detector re-arms
    report(SPEAKER);
    tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 60) });
    await flushMicrotasks();
    await word();
    expect(count('voice_hold')).toBe(1);
  });

  it('shadow changes no audio', async () => {
    const run = async (mode: 'off' | 'shadow') => {
      const { transport, tts, caller, word, count } = await answering(SPEAKER, mode);
      await word();
      await caller(40, 0);
      tts.send({ type: 'audio', generationId: 'gen_1', bytes: numbered(80, 20) });
      await caller(12, 8_000);
      await caller(80, 0);
      return { published: transport.published, clears: transport.clearCount, count };
    };
    const off = await run('off');
    const shadow = await run('shadow');
    expect(shadow.count('voice_hold_shadow')).toBeGreaterThan(0);
    expect(shadow.published).toEqual(off.published);
    expect(shadow.clears).toBe(off.clears);
  });

  type Loud = CallRuntimeOptions['speakerHoldLoud'];
  const scraps = (
    info: Info,
    loud: Loud,
    score: number | (() => number) = 0.4,
    hold: Loud = 'on',
  ) => answering(info, hold, undefined, score, undefined, undefined, loud);

  it('100 ms of loud scraps silence the agent for 1.5 s of quiet, 80 ms do not', async () => {
    const short = await scraps(SPEAKER, 'on');
    await short.caller(4, 8_000);
    await short.caller(20, 0);
    expect(short.count('voice_hold')).toBe(0);
    const { transport, caller, count } = await scraps(SPEAKER, 'on');
    await caller(5, 8_000);
    expect(count('voice_hold')).toBe(1);
    const before = transport.published.length;
    await caller(73, 0);
    expect(count('voice_resumed')).toBe(0);
    expect(transport.published.length).toBe(before);
    await caller(3, 0);
    expect(count('voice_resumed')).toBe(1);
    expect(transport.published.length).toBeGreaterThan(before);
  });

  it('a voice that comes through once the agent is silent keeps it silent for 3 s', async () => {
    let score = 0.4;
    const { caller, count } = await scraps(SPEAKER, 'on', () => score);
    await caller(5, 8_000);
    await caller(20, 0);
    score = 0.8;
    await caller(2, 8_000);
    score = 0;
    await caller(147, 0);
    expect(count('voice_resumed')).toBe(0);
    await caller(4, 0);
    expect(count('voice_resumed')).toBe(1);
  });

  it('a route change or the end of the call during such a hold', async () => {
    const { report, caller, count } = await scraps(SPEAKER, 'on');
    await caller(5, 8_000);
    report({ platform: 'android', route: 'earpiece' });
    await caller(77, 0);
    expect(count('voice_resumed')).toBe(1);
    await caller(9, 8_000);
    expect(count('voice_hold')).toBe(1);
    const ended = await scraps(SPEAKER, 'on');
    await ended.caller(5, 8_000);
    await ended.runtime.end('hangup');
    ended.scheduler.advance(20_000);
    expect(ended.count('voice_resumed')).toBe(0);
  });

  it('loud scraps change nothing when off, in shadow, or on another phone or route', async () => {
    const run = async (info: Info, loud: Loud, hold: Loud = 'on') => {
      const ctx = await scraps(info, loud, 0.4, hold);
      await ctx.caller(7, 8_000);
      await ctx.caller(40, 0);
      const { published, clearCount } = ctx.transport;
      return { sound: [published, clearCount], lines: ctx.logger.names(), count: ctx.count };
    };
    for (const info of [
      SPEAKER,
      { platform: 'ios', route: 'speaker' },
      { platform: 'android', route: 'earpiece' },
      { platform: 'android', route: 'bluetooth' },
    ] as const) {
      const before = await run(info, undefined);
      expect(before.count('voice_hold')).toBe(0);
      expect((await run(info, 'off')).lines).toEqual(before.lines);
      const shadow = await run(info, 'shadow');
      expect(shadow.sound).toEqual(before.sound);
      expect(shadow.count('voice_hold_shadow')).toBe(info === SPEAKER ? 1 : 0);
      const on = await run(info, 'on');
      expect(on.count('voice_hold')).toBe(info === SPEAKER ? 1 : 0);
      if (info !== SPEAKER) expect([on.sound, on.lines]).toEqual([before.sound, before.lines]);
      for (const hold of ['off', 'shadow'] as const) {
        const without = await run(info, 'on', hold);
        expect(without.lines).toEqual((await run(info, 'off', hold)).lines);
      }
    }
  });

  /** A hearing with a second listener beside it: `beside` is what the call takes of it. */
  async function withSecond(
    info: Info,
    speakerHold: CallRuntimeOptions['speakerHold'],
    speakerHoldSecond?: CallRuntimeOptions['speakerHoldSecond'],
  ) {
    const attached: SttCall[] = [];
    const stt = Object.assign(new FakeSttProvider(), {
      attachCall: (call: SttCall) => {
        attached.push(call);
        return { detectAudioMs: () => undefined };
      },
    });
    const ctx = await answering(info, speakerHold, undefined, 0.98, speakerHoldSecond, stt);
    const [call] = attached;
    await ctx.caller(12, 8_000); // a hold on the loudspeaker, a pause elsewhere
    call?.besideHeard?.({ type: 'speech_started', turnIndex: 0 });
    call?.besideHeard?.({ type: 'turn_ended', turnIndex: 0, text: 'what about tomorrow then' });
    await ctx.caller(76, 0);
    return { ...ctx, call };
  }

  it('words only the second listener heard become the turn 1.5 s after them', async () => {
    const t = await withSecond(SPEAKER, 'on', 'on');
    expect(t.count('voice_hold')).toBe(1);
    expect(t.count('second_turn_committed')).toBe(1);
    expect(t.count('barge_in')).toBe(1);
    t.call?.besideGone?.();
    await t.runtime.end('hangup');
  });

  it('never without the switch, without the hold, or on another route', async () => {
    for (const [info, hold, second] of [
      [SPEAKER, 'on', undefined],
      [SPEAKER, 'on', 'off'],
      [SPEAKER, 'off', 'on'],
      [{ platform: 'ios', route: 'speaker' }, 'on', 'on'],
      [{ platform: 'android', route: 'earpiece' }, 'on', 'on'],
      [{ platform: 'android', route: 'bluetooth' }, 'on', 'on'],
    ] as const) {
      const t = await withSecond(info, hold, second);
      expect(t.call?.besideHeard === undefined).toBe(second !== 'on');
      expect(t.count('voice_hold') + t.count('voice_paused')).toBe(1);
      expect(t.logger.names().filter((name) => name.includes('second'))).toEqual([]);
      expect(t.count('barge_in')).toBe(0);
      await t.runtime.end('hangup');
    }
  });
});
