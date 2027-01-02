import { describe, expect, it } from 'vitest';

import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { builtInAgentFactory } from './agents';
import { CallRuntime, type EndReason } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const CALL_ID = 'call_aaaaaaaaaaaaaaaaaaaa';
const LINE = 'About one minute left.';
const bytes = (ms: number) => new Uint8Array(new Int16Array(48 * ms).fill(500).buffer);

async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await flushMicrotasks();
}

/** A call on the repeat agent whose plan minutes (counted from the answer) are `minutesMs`. */
async function started(
  opts: { minutesMs?: number; maxDurationMs?: number; limitWarning?: boolean } = {},
) {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const stt = new FakeSttProvider();
  const tts = new FakeTtsProvider();
  const ended: EndReason[] = [];
  const runtime = new CallRuntime({
    callId: CALL_ID,
    transport,
    audioMode: 'repeat',
    createAgent: builtInAgentFactory('repeat'),
    maxDurationMs: opts.maxDurationMs ?? 3_700_000,
    ...(opts.minutesMs !== undefined && {
      minutes: { ms: opts.minutesMs, reason: 'minutes_used_up' as const },
    }),
    ...(opts.limitWarning === true && { limitWarning: true }),
    scheduler,
    logger,
    voice: { stt, tts },
    onEnded: ({ reason }) => ended.push(reason),
  });
  await runtime.start();
  transport.emit({ type: 'caller_joined' });
  let turnIndex = 0;
  /** The caller says something; the repeat agent answers (the first answer starts the minutes). */
  const say = async (text: string) => {
    stt.send({ type: 'speech_started', turnIndex });
    stt.send({ type: 'turn_ended', turnIndex, text });
    turnIndex += 1;
    await settle();
  };
  /** The agent's reply audio for its latest generation arrives and plays to the end. */
  const replyPlays = async () => {
    const gen = [...tts.calls]
      .reverse()
      .find((c) => c.startsWith('speak '))
      ?.split(' ')[1];
    tts.send({ type: 'audio', generationId: gen!, bytes: bytes(200) });
    tts.send({ type: 'done', generationId: gen! });
    await settle();
    scheduler.advance(400);
    await settle();
  };
  const advance = async (ms: number) => {
    scheduler.advance(ms);
    await settle();
  };
  // Distinct generations: the pipeline's own retry of an unanswered line is the same line.
  const spoken = () =>
    new Set(
      tts.calls
        .filter((c) => c.startsWith('speak ') && c.endsWith(LINE))
        .map((c) => c.split(' ')[1]!.replace(/_retry$/, '')),
    ).size;
  return { runtime, stt, tts, logger, ended, say, replyPlays, advance, spoken };
}

describe('"About one minute left." before the plan minutes end the call (owner, 2026-12-09)', () => {
  it('is spoken once, about 60 s before the minutes cutoff, in a quiet moment', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(118_000);
    expect(call.spoken()).toBe(0);
    await call.advance(2_000);
    expect(call.spoken()).toBe(1);
    await call.advance(30_000);
    expect(call.spoken()).toBe(1);
    expect(call.logger.events.some((e) => e.fields.event === 'minute_left_line')).toBe(true);
    await call.advance(30_000);
    expect(call.ended).toEqual(['minutes_used_up']);
  });

  it('waits for the agent to finish speaking, then says it', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(118_000);
    await call.say('tell me more');
    await call.advance(5_000);
    expect(call.spoken()).toBe(0);
    await call.replyPlays();
    await call.advance(1_000);
    expect(call.spoken()).toBe(1);
  });

  it('never talks over the caller: it waits while they speak', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(118_000);
    call.stt.send({ type: 'speech_started', turnIndex: 1 });
    await call.advance(5_000);
    expect(call.spoken()).toBe(0);
  });

  it('is skipped when no quiet moment comes before shortly ahead of the cutoff', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(118_000);
    call.stt.send({ type: 'speech_started', turnIndex: 1 });
    await call.advance(62_000);
    expect(call.spoken()).toBe(0);
  });

  it('is not said when the call started with under about 70 s of minutes', async () => {
    const call = await started({ minutesMs: 65_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(64_000);
    expect(call.spoken()).toBe(0);
  });

  it('is not said when the daily or call cap ends the call first, or with no plan minutes', async () => {
    const daily = await started({ minutesMs: 600_000, maxDurationMs: 300_000 });
    await daily.say('hello');
    await daily.replyPlays();
    await daily.advance(299_000);
    expect(daily.spoken()).toBe(0);
    const none = await started();
    await none.say('hello');
    await none.replyPlays();
    await none.advance(600_000);
    expect(none.spoken()).toBe(0);
  });

  it('a hang-up before it is due cancels it', async () => {
    const call = await started({ minutesMs: 180_000 });
    await call.say('hello');
    await call.replyPlays();
    await call.runtime.end('hangup');
    await call.advance(200_000);
    expect(call.spoken()).toBe(0);
  });
});

describe('"About one minute left." before the limit of a call (2027-01-01)', () => {
  it('is spoken once, about 60 s before it, with no plan minutes', async () => {
    const call = await started({ maxDurationMs: 300_000, limitWarning: true });
    await call.say('hello');
    await call.replyPlays();
    // Counted from the start of the call, 400 ms of which the answer took.
    await call.advance(239_000);
    expect(call.spoken()).toBe(0);
    await call.advance(1_000);
    expect(call.spoken()).toBe(1);
    await call.advance(59_000);
    expect(call.spoken()).toBe(1);
    expect(call.ended).toEqual([]);
    await call.advance(1_000);
    expect(call.ended).toEqual(['max_duration']);
  });

  it.each([
    ['the limit', 600_000, 300_000, 'max_duration'],
    ['the minutes', 300_000, 600_000, 'minutes_used_up'],
  ])('is spoken once when %s comes first', async (_, minutesMs, maxDurationMs, reason) => {
    const call = await started({ minutesMs, maxDurationMs, limitWarning: true });
    await call.say('hello');
    await call.replyPlays();
    await call.advance(238_000);
    expect(call.spoken()).toBe(0);
    await call.advance(3_000);
    expect(call.spoken()).toBe(1);
    await call.advance(60_000);
    expect(call.spoken()).toBe(1);
    expect(call.ended).toEqual([reason]);
  });

  it('is not spoken when little is left as the agent first answers', async () => {
    const call = await started({ maxDurationMs: 100_000, limitWarning: true });
    await call.advance(40_000);
    await call.say('hello');
    await call.replyPlays();
    await call.advance(59_000);
    expect(call.spoken()).toBe(0);
  });
});
