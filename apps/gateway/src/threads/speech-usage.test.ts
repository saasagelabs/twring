import { loadGatewayEnv } from '@twring/config/gateway';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import { TEST_KEYS } from '../connectors/harness';
import { MemoryCollection } from '../store/collection';
import { createMemoryStores } from '../store/repositories';

import { SpeechUsageStore, speechUsageRecorder, type SpeechUsageRow } from './speech-usage';

function storeAt(iso: string) {
  const rows = new MemoryCollection<SpeechUsageRow>();
  let now = new Date(iso);
  const store = new SpeechUsageStore(rows, () => now);
  return { rows, store, at: (next: string) => (now = new Date(next)) };
}

describe('SpeechUsageStore', () => {
  it('adds to one row per person, day, kind, provider and source', async () => {
    const { rows, store } = storeAt('2026-11-30T10:00:00Z');
    await store.record('u1', {
      kind: 'voice_note',
      provider: 'deepgram',
      source: 'twring',
      audio_s: 12,
    });
    await store.record('u1', {
      kind: 'voice_note',
      provider: 'deepgram',
      source: 'twring',
      audio_s: 3.5,
    });
    await store.record('u1', { kind: 'listen', provider: 'cartesia', source: 'own', chars: 40 });
    expect(await rows.read()).toEqual([
      {
        user_id: 'u1',
        day: '2026-11-30',
        kind: 'voice_note',
        provider: 'deepgram',
        source: 'twring',
        count: 2,
        audio_s: 15.5,
        chars: 0,
      },
      {
        user_id: 'u1',
        day: '2026-11-30',
        kind: 'listen',
        provider: 'cartesia',
        source: 'own',
        count: 1,
        audio_s: 0,
        chars: 40,
      },
    ]);
  });

  it('prunes rows older than 90 days on write', async () => {
    const { rows, store, at } = storeAt('2026-08-01T10:00:00Z');
    await store.record('u1', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 });
    // 2026-08-01 through 2026-10-29 is exactly 90 calendar days.
    at('2026-10-29T10:00:00Z');
    await store.record('u2', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 });
    expect((await rows.read()).map((r) => r.day)).toEqual(['2026-08-01', '2026-10-29']);
    at('2026-10-30T10:00:00Z');
    await store.record('u2', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 });
    expect((await rows.read()).map((r) => r.day)).toEqual(['2026-10-29', '2026-10-30']);
  });

  it('keeps every count when many records race', async () => {
    const { rows, store } = storeAt('2026-11-30T10:00:00Z');
    await Promise.all(
      Array.from({ length: 50 }, () =>
        store.record('u1', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 2 }),
      ),
    );
    const [row] = await rows.read();
    expect(row).toMatchObject({ count: 50, chars: 100 });
  });

  it('deletes everything of one person', async () => {
    const { rows, store } = storeAt('2026-11-30T10:00:00Z');
    await store.record('u1', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 });
    await store.record('u2', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 });
    expect(await store.deleteAllForUser('u1')).toBe(1);
    expect((await rows.read()).map((r) => r.user_id)).toEqual(['u2']);
  });

  it('the recorder never throws and warns without content', async () => {
    const warn = vi.fn();
    const record = speechUsageRecorder(
      { record: () => Promise.reject(new Error('disk full')) },
      { warn },
    );
    expect(() =>
      record('u1', { kind: 'listen', provider: 'deepgram', source: 'twring', chars: 5 }),
    ).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(warn.mock.calls[0]![0]).toMatchObject({ event: 'speech_usage_failed' });
  });
});

describe('Delete my data', () => {
  it('removes the person’s speech counters and keeps everyone else’s', async () => {
    const rows = new MemoryCollection<SpeechUsageRow>();
    const speechUsage = new SpeechUsageStore(rows);
    await speechUsage.record('user-1', { kind: 'listen', provider: 'deepgram', source: 'twring' });
    await speechUsage.record('user-2', { kind: 'listen', provider: 'deepgram', source: 'twring' });
    const app = buildApp({
      env: loadGatewayEnv(gatewayEnvFixture()),
      onError: () => undefined,
      userFor: () => 'user-1',
      agents: {
        stores: createMemoryStores(TEST_KEYS),
        policy: { env: 'development' },
        writeRatePerMinute: 100,
      },
      me: { deleteRatePerMinute: 100 },
      speechUsage,
    });
    const deleted = await app.inject({ method: 'DELETE', url: '/v1/me/data' });
    expect(deleted.statusCode).toBe(200);
    expect((await rows.read()).map((r) => r.user_id)).toEqual(['user-2']);
    await app.close();
  });
});
