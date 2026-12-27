import { describe, expect, it } from 'vitest';

import type { AudioRoute } from '@twring/contracts';

import { SAMPLES_PER_FRAME } from '../audio/pcm';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';
import type { SttEvent, SttSession } from '../voice/types';

import { builtInAgentFactory } from './agents';
import { CallRuntime, type CallRuntimeOptions } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

/** Keeps every chunk STT was sent. */
class RecordingStt extends FakeSttProvider {
  readonly chunks: Int16Array[] = [];
  override async open(onEvent: (event: SttEvent) => void): Promise<SttSession> {
    const session = await super.open(onEvent);
    return {
      ...session,
      sendAudio: (samples) => {
        this.chunks.push(Int16Array.from(samples));
        session.sendAudio(samples);
      },
    };
  }
}

const LOUD = 6_000;
/** The cleaned stream's marker level: the same loudness as LOUD, one step off. */
const CLEAN_LOUD = 6_001;

async function started(extra: Partial<CallRuntimeOptions> = {}, route: AudioRoute = 'earpiece') {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const stt = new RecordingStt();
  const tts = new FakeTtsProvider();
  const runtime = new CallRuntime({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    transport,
    audioMode: 'repeat',
    createAgent: builtInAgentFactory('repeat'),
    maxDurationMs: 600_000,
    scheduler,
    logger,
    voice: { stt, tts },
    ...extra,
  });
  await runtime.start();
  transport.emit({ type: 'caller_joined' });
  transport.emit({ type: 'device_info', info: { v: 1, type: 'device_info', route } });
  /** Both streams for `ms`: plain at `plain`, cleaned at `clean` (undefined: no cleaned frame). */
  const run = (ms: number, plain: number, clean?: number) => {
    for (let t = 0; t < ms; t += 20) {
      transport.frame(new Int16Array(SAMPLES_PER_FRAME).fill(plain));
      if (clean !== undefined) transport.cleanFrame(new Int16Array(320).fill(clean));
      scheduler.advance(20);
    }
  };
  const prove = () => {
    run(600, LOUD, CLEAN_LOUD);
    run(300, 0, 0);
  };
  const logged = (event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
  return { runtime, transport, scheduler, logger, stt, tts, run, prove, logged };
}

describe('CallRuntime voice isolation (ADR-067)', () => {
  it('with no isolated audio, STT hears exactly what it does without the setting', async () => {
    const without = await started();
    const withMode = await started({ isolationMode: 'on' });
    for (const ctx of [without, withMode]) {
      ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
      await flushMicrotasks();
      ctx.run(500, 0);
      ctx.run(1_000, LOUD);
      ctx.run(1_000, 200);
      await flushMicrotasks();
      await ctx.runtime.end('hangup');
    }
    expect(withMode.stt.chunks).toEqual(without.stt.chunks);
    expect(withMode.logger.events).toEqual(without.logger.events);
    expect(withMode.logged('call_usage')[0]).not.toHaveProperty('isolation_mode');
  });

  it('isolated audio nobody asked for is ignored', async () => {
    const { transport, run, stt, logged } = await started();
    transport.emit({ type: 'isolation_started' });
    run(1_000, 0, CLEAN_LOUD);
    expect(stt.chunks).toHaveLength(50);
    expect(logged('isolation_started')).toEqual([]);
  });

  it('STT moves to the cleaned stream once proven, and hears the caller again when it drops them', async () => {
    const { runtime, transport, run, prove, stt, logged } = await started({ isolationMode: 'on' });
    transport.emit({ type: 'isolation_started' });
    expect(logged('isolation_started')).toMatchObject([{ mode: 'on', route: 'earpiece' }]);
    prove();
    expect(logged('isolation_promoted')).toMatchObject([{ route: 'held', trips_before: 0 }]);
    stt.chunks.length = 0;
    run(200, LOUD, CLEAN_LOUD);
    expect(stt.chunks).toHaveLength(10);
    expect(stt.chunks.every((chunk) => chunk[0] === CLEAN_LOUD)).toBe(true);

    run(1_000, 0, 0);
    stt.chunks.length = 0;
    run(1_000, LOUD, 0);
    expect(logged('isolation_tripped')).toMatchObject([
      { reason: 'mismatch', lost_ms: 0, route: 'held', stt_in_turn: false },
    ]);
    // Every loud plain frame arrived, though the first ones were held back at first.
    const loud = stt.chunks.filter((chunk) => Math.abs(chunk[160]! - LOUD) < 50);
    expect(loud.length).toBeGreaterThanOrEqual(49);
    await runtime.end('hangup');
    expect(logged('call_usage')[0]).toMatchObject({
      isolation_mode: 'on',
      isolation_promotions: 1,
      isolation_trips: 1,
      isolation_trips_mismatch: 1,
      isolation_lost_ms: 0,
      isolation_final: 'plain',
    });
  });

  it('the duck and the speech gate hear every plain frame once, live, whatever STT hears', async () => {
    const pushed = { count: 0 };
    const speechDetector = () => ({
      push: () => {
        pushed.count += 1;
      },
      probability: () => 0.9,
      close: () => undefined,
    });
    const ducks: unknown[] = [];
    const levels: unknown[] = [];
    for (const isolated of [false, true]) {
      pushed.count = 0;
      const ctx = await started({ isolationMode: 'on', speechDetector });
      if (isolated) ctx.transport.emit({ type: 'isolation_started' });
      const clean = isolated ? CLEAN_LOUD : undefined;
      ctx.run(600, LOUD, clean);
      ctx.run(300, 0, isolated ? 0 : undefined);
      ctx.stt.send({ type: 'turn_ended', turnIndex: 0, text: 'long' });
      await flushMicrotasks();
      const answer = new Uint8Array(new Int16Array(80 * SAMPLES_PER_FRAME).fill(500).buffer);
      ctx.tts.send({ type: 'audio', generationId: 'gen_1', bytes: answer });
      await flushMicrotasks();
      // Isolation removes the caller talking over the answer: it is ducked and paused as ever.
      ctx.run(1_200, 12_000, isolated ? 0 : undefined);
      await flushMicrotasks();
      if (isolated) expect(ctx.logged('isolation_tripped')).toHaveLength(1);
      expect(pushed.count).toBe(105);
      ducks.push([ctx.logged('barge_in_ducked'), ctx.logged('voice_paused')]);
      expect(ctx.logged('voice_paused')).toHaveLength(1);
      await ctx.runtime.end('hangup');
      const { speech_rms_dbfs, speech_peak_dbfs, hf_ratio } = ctx.logged('call_usage')[0]!;
      levels.push({ speech_rms_dbfs, speech_peak_dbfs, hf_ratio });
    }
    expect(ducks[1]).toEqual(ducks[0]);
    expect(levels[1]).toEqual(levels[0]);
  });

  it('shadow mode logs the same and never changes what STT hears', async () => {
    const plain = await started();
    const shadow = await started({ isolationMode: 'shadow' });
    shadow.transport.emit({ type: 'isolation_started' });
    for (const ctx of [plain, shadow]) {
      ctx.prove();
      ctx.run(1_000, LOUD, 0);
    }
    expect(shadow.logged('isolation_tripped')).toMatchObject([{ mode: 'shadow' }]);
    expect(shadow.stt.chunks).toEqual(plain.stt.chunks);
  });

  it('the phone leaving the ear puts STT on plain at once, after any number of reports', async () => {
    const { transport, run, prove, logged, stt } = await started({ isolationMode: 'on' });
    transport.emit({ type: 'isolation_started' });
    const report = (route: AudioRoute) =>
      transport.emit({ type: 'device_info', info: { v: 1, type: 'device_info', route } });
    for (let i = 0; i < 60; i += 1) report('earpiece');
    prove();
    report('speaker');
    expect(logged('isolation_tripped')).toMatchObject([{ reason: 'route', route: 'open' }]);
    stt.chunks.length = 0;
    run(100, LOUD, CLEAN_LOUD);
    expect(stt.chunks).toHaveLength(5);
    expect(stt.chunks.some((chunk) => chunk[0] === CLEAN_LOUD)).toBe(false);
  });

  it('an isolated stream that falls behind is replaced, and logged', async () => {
    const { transport, run, prove, logged } = await started({ isolationMode: 'on' });
    transport.emit({ type: 'isolation_started' });
    prove();
    // The isolated stream says nothing more.
    run(1_800, LOUD);
    expect(logged('isolation_tripped')).toMatchObject([{ reason: 'stall', lost_ms: 0 }]);
    expect(logged('isolation_reopened')).toMatchObject([{ behinds: 1 }]);
    expect(transport.isolationRestarts).toBe(1);
    expect(transport.isolationStops).toBe(0);
  });

  it('a replacement that cannot open leaves the call on plain, every frame heard', async () => {
    const { transport, run, prove, logged, stt } = await started({ isolationMode: 'on' });
    transport.isolationRestartFails = true;
    transport.emit({ type: 'isolation_started' });
    prove();
    run(1_800, LOUD);
    expect(logged('isolation_unavailable')).toMatchObject([{ reason: 'load' }]);
    expect(logged('isolation_locked')).toMatchObject([{ reason: 'health' }]);
    stt.chunks.length = 0;
    run(200, LOUD);
    expect(stt.chunks).toHaveLength(10);
  });

  it('an isolated stream that stops leaves the call on plain and gives its place back', async () => {
    const { runtime, transport, run, prove, logged, stt } = await started({ isolationMode: 'on' });
    transport.emit({ type: 'isolation_started' });
    prove();
    transport.emit({ type: 'isolation_ended', reason: 'error' });
    expect(logged('isolation_ended')).toMatchObject([{ reason: 'error' }]);
    expect(logged('isolation_locked')).toMatchObject([{ reason: 'health' }]);
    expect(transport.isolationStops).toBe(1);
    stt.chunks.length = 0;
    run(1_000, LOUD);
    expect(stt.chunks).toHaveLength(50);
    await runtime.end('hangup');
    expect(logged('call_usage')[0]).toMatchObject({ isolation_final: 'locked' });
  });

  it('a new track starts over; ending the call while something is held back is clean', async () => {
    const { runtime, transport, scheduler, run, prove, logged } = await started({
      isolationMode: 'on',
    });
    transport.emit({ type: 'isolation_started' });
    prove();
    transport.emit({ type: 'caller_audio_restarted' });
    expect(logged('isolation_tripped')).toMatchObject([{ reason: 'restart' }]);
    run(2_000, 0, 0);
    prove();
    expect(logged('isolation_promoted')).toHaveLength(2);
    run(200, LOUD, 0);
    expect(runtime.retainedState()['isolation.ring']).toBeGreaterThan(0);
    await runtime.end('hangup');
    run(200, LOUD, 0);
    expect(scheduler.pending).toBe(0);
  });
});
