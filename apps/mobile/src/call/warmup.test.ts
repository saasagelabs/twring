import { beforeEach, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  active: { server: 'https://a.example' },
  store: {
    getItemAsync: vi.fn(),
    setItemAsync: vi.fn(),
  },
  prepare: vi.fn(),
}));

vi.mock('./livekit-transport', () => ({ prepareLiveKit: env.prepare }));
vi.mock('@/platform/secure-store', () => ({ secureStore: env.store }));
vi.mock('@/servers/active', () => ({ activeServerUrl: () => env.active.server }));

import { createCallWarmup } from './warmup';

beforeEach(() => {
  vi.resetModules();
  env.active.server = 'https://a.example';
  env.store.getItemAsync.mockReset().mockResolvedValue(null);
  env.store.setItemAsync.mockReset().mockResolvedValue(undefined);
  env.prepare.mockReset().mockResolvedValue(undefined);
});

/** A fresh module per test, so the remembered value and the load-once flag start empty. */
async function loadWarmup() {
  return import('./warmup');
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it('prepares the LiveKit connection at most once a minute', () => {
  let now = 0;
  const prepare = vi.fn(() => Promise.resolve());
  const warm = createCallWarmup({ url: () => 'wss://lk.example', prepare, now: () => now });
  warm();
  warm();
  now = 59_999;
  warm();
  expect(prepare).toHaveBeenCalledTimes(1);
  now = 60_000;
  warm();
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledWith('wss://lk.example');
});

it('does nothing without an address', () => {
  const prepare = vi.fn(() => Promise.resolve());
  createCallWarmup({ url: () => undefined, prepare, now: () => 0 })();
  expect(prepare).not.toHaveBeenCalled();
});

it('swallows a failing prepare and tries again on the next press', async () => {
  let now = 0;
  const prepare = vi.fn(() => Promise.reject(new Error('dns')));
  const warm = createCallWarmup({ url: () => 'wss://lk.example', prepare, now: () => now });
  expect(() => warm()).not.toThrow();
  await Promise.resolve();
  await Promise.resolve();
  now = 1_000;
  warm();
  expect(prepare).toHaveBeenCalledTimes(2);
});

it('survives a prepare that throws synchronously', () => {
  const warm = createCallWarmup({
    url: () => 'wss://lk.example',
    prepare: () => {
      throw new Error('boom');
    },
    now: () => 0,
  });
  expect(() => warm()).not.toThrow();
});

it('warms the URL remembered from the last call on the same server', async () => {
  const { rememberLiveKitUrl, warmCall } = await loadWarmup();
  rememberLiveKitUrl('https://a.example', 'wss://lk.example');
  warmCall();
  expect(env.prepare).toHaveBeenCalledWith('wss://lk.example');
  await flush();
  expect(env.store.setItemAsync).toHaveBeenCalledWith(
    'twring.livekit_url',
    JSON.stringify({ server: 'https://a.example', url: 'wss://lk.example' }),
  );
});

it('gives no warm-up when the active server differs from the remembered one', async () => {
  const { rememberLiveKitUrl, warmCall } = await loadWarmup();
  rememberLiveKitUrl('https://a.example', 'wss://lk.example');
  env.active.server = 'https://b.example';
  warmCall();
  expect(env.prepare).not.toHaveBeenCalled();
});

it('ignores a URL that is not wss', async () => {
  const { rememberLiveKitUrl, warmCall } = await loadWarmup();
  rememberLiveKitUrl('https://a.example', 'ws://lk.example');
  expect(env.store.setItemAsync).not.toHaveBeenCalled();
  warmCall();
  expect(env.prepare).not.toHaveBeenCalled();
});

it('loads the stored value once and uses it', async () => {
  env.store.getItemAsync.mockResolvedValue(
    JSON.stringify({ server: 'https://a.example', url: 'wss://stored.example' }),
  );
  const { warmCall } = await loadWarmup();
  warmCall();
  warmCall();
  await flush();
  expect(env.store.getItemAsync).toHaveBeenCalledTimes(1);
  warmCall();
  expect(env.prepare).toHaveBeenCalledWith('wss://stored.example');
});

it('ignores a malformed stored value', async () => {
  env.store.getItemAsync.mockResolvedValue('{"server":1,"url":"ws://x"}');
  const { warmCall } = await loadWarmup();
  warmCall();
  await flush();
  warmCall();
  expect(env.prepare).not.toHaveBeenCalled();
});

it('does not throw when storage fails', async () => {
  env.store.getItemAsync.mockRejectedValue(new Error('locked'));
  env.store.setItemAsync.mockRejectedValue(new Error('full'));
  const { rememberLiveKitUrl, warmCall } = await loadWarmup();
  expect(() => rememberLiveKitUrl('https://a.example', 'wss://lk.example')).not.toThrow();
  expect(() => warmCall()).not.toThrow();
  await flush();
  expect(() => warmCall()).not.toThrow();
});

it('warms on the first press after a cold start, once the stored value has loaded', async () => {
  env.store.getItemAsync.mockResolvedValue(
    JSON.stringify({ server: 'https://a.example', url: 'wss://stored.example' }),
  );
  await loadWarmup();
  await flush();
  const { warmCall } = await import('./warmup');
  warmCall();
  expect(env.store.getItemAsync).toHaveBeenCalledTimes(1);
  expect(env.prepare).toHaveBeenCalledWith('wss://stored.example');
});

it('persists the second value when two are remembered in a row', async () => {
  const { rememberLiveKitUrl } = await loadWarmup();
  rememberLiveKitUrl('https://a.example', 'wss://one.example');
  rememberLiveKitUrl('https://a.example', 'wss://two.example');
  await flush();
  expect(env.store.setItemAsync).toHaveBeenCalledTimes(2);
  expect(env.store.setItemAsync).toHaveBeenNthCalledWith(
    1,
    'twring.livekit_url',
    JSON.stringify({ server: 'https://a.example', url: 'wss://one.example' }),
  );
  expect(env.store.setItemAsync).toHaveBeenLastCalledWith(
    'twring.livekit_url',
    JSON.stringify({ server: 'https://a.example', url: 'wss://two.example' }),
  );
});
