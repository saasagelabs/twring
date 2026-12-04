import { loadGatewayEnv } from '@twring/config/gateway';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it } from 'vitest';

import type { RoomService } from '../livekit/rooms';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { demoLineCall } from './demo-line';
import { CallRegistry } from './registry';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

async function startCall(maxDurationS: number | undefined, dailySecondsLeft?: number) {
  const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
  const scheduler = new ManualScheduler();
  const transports: FakeTransport[] = [];
  const registry = new CallRegistry({
    env,
    liveKitUrl: 'wss://cord-test.livekit.invalid',
    rooms,
    tokens: {
      caller: () => Promise.resolve('caller-token'),
      gateway: () => Promise.resolve('gateway-token'),
    },
    transports: () => {
      const transport = new FakeTransport();
      queueMicrotask(() => transport.emit({ type: 'caller_joined' }));
      transports.push(transport);
      return transport;
    },
    voice: { stt: new FakeSttProvider(), tts: new FakeTtsProvider() },
    sttForKeyterms: () => new FakeSttProvider(),
    ttsForVoice: () => new FakeTtsProvider(),
    scheduler,
    logger: recordingLogger(),
    now: () => new Date('2026-12-01T12:00:00Z'),
  });
  const agent = { ...demoLineCall('user_1'), maxDurationS };
  if (maxDurationS === undefined) delete (agent as { maxDurationS?: number }).maxDurationS;
  await registry.create(agent, 'user_1', {
    ...(dailySecondsLeft !== undefined && { dailySecondsLeft }),
  });
  await flushMicrotasks();
  return { scheduler, transports };
}

async function endsAt(seconds: number, ctx: Awaited<ReturnType<typeof startCall>>) {
  ctx.scheduler.advance((seconds - 1) * 1000);
  await flushMicrotasks();
  const before = [...(ctx.transports[0]?.endReasons ?? [])];
  ctx.scheduler.advance(1000);
  await flushMicrotasks();
  return { before, after: ctx.transports[0]?.endReasons ?? [] };
}

describe('the per-line call cap', () => {
  it('caps a call by the agent line maxDurationS', async () => {
    const result = await endsAt(120, await startCall(120));
    expect(result).toEqual({ before: [], after: ['max_duration'] });
  });

  it('the daily allowance still wins when it is shorter', async () => {
    const result = await endsAt(30, await startCall(120, 30));
    expect(result).toEqual({ before: [], after: ['daily_limit'] });
  });

  it('never lengthens a call beyond CALL_MAX_DURATION_S', async () => {
    const result = await endsAt(1800, await startCall(99_999));
    expect(result).toEqual({ before: [], after: ['max_duration'] });
  });
});
