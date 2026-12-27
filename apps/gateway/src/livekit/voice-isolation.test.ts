import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { recordingLogger } from '../calls/testing';

import { isLiveKitCloud, loadVoiceIsolation } from './voice-isolation';

const filter = { moduleId: 'fake', options: { modelPath: 'x' } };
const working = () => Promise.resolve({ BackgroundVoiceCancellation: () => filter });

async function provider(options: Partial<Parameters<typeof loadVoiceIsolation>[0]> = {}) {
  const logger = recordingLogger();
  const loaded = await loadVoiceIsolation({
    maxCalls: 2,
    logger,
    loadPerCore: () => 0,
    importPackage: working,
    ...options,
  });
  return { logger, loaded };
}

describe('isLiveKitCloud', () => {
  it('knows LiveKit Cloud by its host only', () => {
    expect(isLiveKitCloud('wss://twring-abc123.livekit.cloud')).toBe(true);
    expect(isLiveKitCloud('wss://livekit.example.com')).toBe(false);
    expect(isLiveKitCloud('wss://livekit.cloud.example.com')).toBe(false);
    expect(isLiveKitCloud('wss://example.com/x.livekit.cloud')).toBe(false);
    expect(isLiveKitCloud('not a url')).toBe(false);
  });
});

describe('loadVoiceIsolation', () => {
  it.each([
    ['the package is missing', () => Promise.reject(new Error('ERR_MODULE_NOT_FOUND'))],
    ['it is another package', () => Promise.resolve({})],
    [
      'there is no library for this platform',
      () =>
        Promise.resolve({
          BackgroundVoiceCancellation: () => {
            throw new Error('Library not found');
          },
        }),
    ],
    [
      'it hands back something else',
      () => Promise.resolve({ BackgroundVoiceCancellation: () => 1 }),
    ],
  ])('is undefined, logged once, when %s', async (_name, importPackage) => {
    const { loaded, logger } = await provider({ importPackage });
    expect(loaded).toBeUndefined();
    expect(logger.names()).toEqual(['isolation_package_unavailable']);
  });

  it('refuses calls over the cap, and frees a place once per lease', async () => {
    const { loaded } = await provider();
    const first = loaded!.acquire();
    expect(first).toMatchObject({ filter });
    expect(loaded!.acquire()).toMatchObject({ filter });
    expect(loaded!.acquire()).toEqual({ refused: 'cap' });
    if ('refused' in first) throw new Error('refused');
    first.release();
    first.release();
    expect(loaded!.active()).toBe(1);
    expect(loaded!.acquire()).toMatchObject({ filter });
    expect(loaded!.acquire()).toEqual({ refused: 'cap' });
  });

  it('refuses new calls on a loaded server', async () => {
    let load = 0.71;
    const { loaded } = await provider({ loadPerCore: () => load });
    expect(loaded!.acquire()).toEqual({ refused: 'load' });
    load = 0.7;
    expect(loaded!.acquire()).toMatchObject({ filter });
  });

  it('turns itself off after three failed streams in ten minutes, not over a longer time', async () => {
    let now = 0;
    const { loaded, logger } = await provider({ now: () => now });
    loaded!.streamFailed();
    loaded!.streamFailed();
    now = 10 * 60_000;
    loaded!.streamFailed();
    expect(loaded!.acquire()).toMatchObject({ filter });
    loaded!.streamFailed();
    loaded!.streamFailed();
    loaded!.streamFailed();
    expect(loaded!.acquire()).toEqual({ refused: 'disabled' });
    expect(logger.names()).toEqual(['isolation_disabled']);
  });
});

describe('packaging', () => {
  it('the bundler and the image dependency check never see the package as an import', () => {
    const source = readFileSync(new URL('./voice-isolation.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/(?:from|import\()\s*['"]@livekit\/noise-cancellation/);
  });

  it('it is optional, pinned, and stripped from the self-host image', () => {
    const root = new URL('../../', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
      dependencies: Record<string, string>;
      optionalDependencies: Record<string, string>;
    };
    expect(manifest.optionalDependencies['@livekit/noise-cancellation-node']).toBe('0.3.1');
    expect(manifest.dependencies).not.toHaveProperty('@livekit/noise-cancellation-node');
    const [, deps = '', runtime = ''] = readFileSync(new URL('Dockerfile', root), 'utf8').split(
      /^FROM .* AS (?:deps|runtime)$/m,
    );
    expect(deps).toMatch(/find \/deploy\/node_modules .*'\*noise-cancellation\*' -exec rm -rf/);
    expect(runtime).toMatch(/test -z "\$\(find \/app\/node_modules -name '\*noise-cancellation\*'/);
  });
});
