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

function registryWith(onRoomUsage: (gatewayConnectedS: number) => Promise<void>) {
  const env = loadGatewayEnv(gatewayEnvFixture({ CALL_MAX_DURATION_S: '1800' }));
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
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
    logger,
    now: () => new Date('2026-12-01T12:00:00Z'),
    onRoomUsage,
  });
  return { registry, scheduler, logger, transports };
}

describe('LiveKit room usage', () => {
  it('reports the gateway-connected seconds of every call that ends, demo calls included', async () => {
    const seen: number[] = [];
    const { registry, scheduler } = registryWith((s) => {
      seen.push(s);
      return Promise.resolve();
    });
    const created = await registry.create(demoLineCall('user_1'), 'user_1');
    await flushMicrotasks();
    scheduler.advance(90_000);
    await registry.end(created.call_id);
    await flushMicrotasks();
    expect(seen).toEqual([90]);
  });

  it('a failing count does not break the hang-up', async () => {
    const { registry, scheduler, logger } = registryWith(() =>
      Promise.reject(new Error('disk full')),
    );
    const created = await registry.create(demoLineCall('user_1'), 'user_1');
    await flushMicrotasks();
    scheduler.advance(10_000);
    await expect(registry.end(created.call_id)).resolves.not.toThrow();
    await flushMicrotasks();
    expect(registry.activeCount).toBe(0);
    expect(logger.names()).toContain('livekit_usage_failed');
  });
});
