import { RepeatAgentAdapter } from '@twring/agent-adapter';
import { describe, expect, it } from 'vitest';

import { createFailoverTts } from '../voice/failover-tts';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';
import type { TtsEvent, TtsProvider } from '../voice/types';

import type { AgentFactory } from './agents';
import { CallRuntime, type EndReason } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const CALL_ID = 'call_bbbbbbbbbbbbbbbbbbbb';
const LINE = 'About one minute left.';
const bytes = (ms: number) => new Uint8Array(new Int16Array(48 * ms).fill(500).buffer);

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await flushMicrotasks();
}

/** A repeat agent that records every argument the call hands it. */
function recordingRepeat(seen: string[]): AgentFactory {
  return () => {
    const inner = new RepeatAgentAdapter();
    const proxy = new Proxy(inner, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          seen.push(JSON.stringify(args, (_k, v: unknown) => (v instanceof AbortSignal ? 0 : v)));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return Promise.resolve(proxy);
  };
}

async function started(
  opts: { minutesMs?: number; tts?: TtsProvider; sends?: FakeTtsProvider[] } = {},
) {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const stt = new FakeSttProvider();
  const fake = new FakeTtsProvider();
  const tts = opts.tts ?? fake;
  const fakes = opts.sends ?? [fake];
  const agentSaw: string[] = [];
  const ended: EndReason[] = [];
  const runtime = new CallRuntime({
    callId: CALL_ID,
    transport,
    audioMode: 'repeat',
    createAgent: recordingRepeat(agentSaw),
    maxDurationMs: 3_700_000,
    ...(opts.minutesMs !== undefined && {
      minutes: { ms: opts.minutesMs, reason: 'minutes_used_up' as const },
    }),
    scheduler,
    logger,
    voice: { stt, tts },
    onEnded: ({ reason }) => ended.push(reason),
  });
  await runtime.start();
  transport.emit({ type: 'caller_joined' });
  let turnIndex = 0;
  const say = async (text: string) => {
    stt.send({ type: 'speech_started', turnIndex });
    stt.send({ type: 'turn_ended', turnIndex, text });
    turnIndex += 1;
    await settle();
  };
  const allCalls = () => fakes.flatMap((f) => f.calls);
  const latestGen = (match?: string) =>
    [...allCalls()]
      .reverse()
      .find((c) => c.startsWith('speak ') && (match === undefined || c.endsWith(match)))
      ?.split(' ')[1];
  const sendAll = (event: TtsEvent) => {
    for (const f of fakes) f.send(event);
  };
  /** Audio for the latest generation (or the one speaking `match`) plays to the end. */
  const plays = async (match?: string, ms = 200) => {
    const gen = latestGen(match);
    sendAll({ type: 'audio', generationId: gen!, bytes: bytes(ms) });
    sendAll({ type: 'done', generationId: gen! });
    await settle();
    scheduler.advance(ms + 200);
    await settle();
  };
  const advance = async (ms: number) => {
    scheduler.advance(ms);
    await settle();
  };
  const spoken = () =>
    new Set(
      allCalls()
        .filter((c) => c.startsWith('speak ') && c.endsWith(LINE))
        .map((c) => c.split(' ')[1]!.replace(/_retry$/, '')),
    ).size;
  const events = (name: string) => logger.events.filter((e) => e.fields.event === name).length;
  return {
    runtime,
    transport,
    stt,
    scheduler,
    agentSaw,
    ended,
    say,
    plays,
    advance,
    spoken,
    events,
    latestGen,
    sendAll,
  };
}

describe('"About one minute left." edge cases (verifier, 2026-12-09)', () => {
  it('is never sent to the agent and never shown as agent text', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.plays();
    await call.advance(120_000);
    expect(call.spoken()).toBe(1);
    await call.plays(LINE);
    await call.say('and now');
    await call.plays();
    expect(call.agentSaw.some((a) => a.includes('and now'))).toBe(true);
    expect(call.agentSaw.some((a) => a.includes('one minute left'))).toBe(false);
    // On the call screen as Twring's own line only (ADR-050), never as the agent's words.
    const shown = call.transport.statuses.filter((m) => JSON.stringify(m).includes(LINE));
    expect(shown.length).toBeLessThanOrEqual(1);
    for (const message of shown) expect(message).toMatchObject({ type: 'agent_line' });
    const sent = call.transport.reliableStatuses.filter((m) => JSON.stringify(m).includes(LINE));
    expect(sent).toEqual([expect.objectContaining({ type: 'agent_line', text: LINE })]);
  });

  it('a barge-in cuts it, it is not said again, and the minutes still end the call on time', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.plays();
    await call.advance(120_000);
    expect(call.spoken()).toBe(1);
    const gen = call.latestGen(LINE)!;
    call.sendAll({ type: 'audio', generationId: gen, bytes: bytes(400) });
    await call.advance(100);
    await call.say('wait what');
    expect(
      call.events('presence_cue_cut') + call.events('minute_left_line'),
    ).toBeGreaterThanOrEqual(2);
    await call.plays();
    await call.advance(30_000);
    expect(call.spoken()).toBe(1);
    expect(call.events('minute_left_line')).toBe(1);
    await call.advance(30_000);
    expect(call.ended).toEqual(['minutes_used_up']);
  });

  it('a caller reconnect or rejoin after the line does not repeat it', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.plays();
    await call.advance(120_000);
    await call.plays(LINE);
    call.transport.emit({ type: 'reconnecting' });
    await call.advance(2_000);
    call.transport.emit({ type: 'reconnected' });
    call.transport.emit({ type: 'caller_left' });
    await call.advance(1_000);
    call.transport.emit({ type: 'caller_joined' });
    await call.advance(20_000);
    expect(call.spoken()).toBe(1);
    expect(call.events('minute_left_line')).toBe(1);
  });

  it('a second agent answer (later turns) does not arm it again', async () => {
    const call = await started({ minutesMs: 300_000 });
    await call.say('one');
    await call.plays();
    for (let i = 0; i < 5; i += 1) {
      await call.advance(30_000);
      await call.say(`turn ${i}`);
      await call.plays();
    }
    await call.advance(90_000);
    await call.plays(LINE);
    await call.advance(55_000);
    expect(call.spoken()).toBe(1);
  });

  it('when the voice fails over to the backup while saying it, the backup says it', async () => {
    const primary = new FakeTtsProvider();
    const backup = new FakeTtsProvider();
    const tts = createFailoverTts(primary, backup, { onFailover: () => undefined });
    const call = await started({ minutesMs: 180_000, tts, sends: [primary, backup] });
    await call.say('hello');
    await call.plays();
    await call.advance(120_000);
    expect(primary.calls.some((c) => c.endsWith(LINE))).toBe(true);
    primary.send({ type: 'error', error: { code: 'auth_failed', recoverable: false } });
    await call.advance(1_000);
    expect(backup.calls.some((c) => c.startsWith('speak ') && c.endsWith(LINE))).toBe(true);
    expect(call.ended).toEqual([]);
  });

  it('leaves no timer behind once it is said or given up', async () => {
    const said = await started({ minutesMs: 180_000 });
    await said.say('hello');
    await said.plays();
    const before = said.scheduler.pending;
    await said.advance(120_000);
    await said.plays(LINE);
    // Only the minutes cutoff and the call's own timers remain: the line's timer is gone.
    expect(said.scheduler.pending).toBeLessThanOrEqual(before - 1);
    await said.runtime.end('hangup');
    await said.advance(1);
    expect(said.events('minute_left_skipped')).toBe(0);

    const skipped = await started({ minutesMs: 180_000 });
    await skipped.say('hello');
    await skipped.plays();
    await skipped.advance(118_000);
    skipped.stt.send({ type: 'speech_started', turnIndex: 1 });
    await skipped.advance(50_000);
    expect(skipped.spoken()).toBe(0);
    expect(skipped.events('minute_left_skipped')).toBe(1);
    await skipped.runtime.end('hangup');
    await skipped.advance(200_000);
    expect(skipped.spoken()).toBe(0);
  });

  it('a call that starts with exactly 70 s of minutes gets it; 69.999 s does not', async () => {
    const at70 = await started({ minutesMs: 70_000 });
    await at70.say('hello');
    await at70.plays();
    await at70.advance(10_500);
    expect(at70.spoken()).toBe(1);
    const under = await started({ minutesMs: 69_999 });
    await under.say('hello');
    await under.plays();
    await under.advance(69_000);
    expect(under.spoken()).toBe(0);
  });

  it('a call that never answers never says it', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.advance(400_000);
    expect(call.spoken()).toBe(0);
  });
});
