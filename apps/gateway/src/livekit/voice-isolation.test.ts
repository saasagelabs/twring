import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';

import { recordingLogger } from '../calls/testing';

import { isLiveKitCloud, loadVoiceIsolation, type CallerFilter } from './voice-isolation';

const frame = (level = 1000, samples = 960) =>
  new AudioFrame(new Int16Array(samples).fill(level), 48_000, 1, samples);

/** An enhancer whose answer and cost each test sets. */
function fakeEnhancer() {
  const fake = {
    clock: 0,
    cost: 0.5,
    created: [] as unknown[],
    closes: 0,
    processed: 0,
    updates: [] as unknown[],
    answer: (input: AudioFrame): AudioFrame => frame((input.data[0] ?? 0) / 2),
  };
  const importPackage = () =>
    Promise.resolve({
      audioEnhancement: (params: unknown) => {
        fake.created.push(params);
        return {
          onStreamInfoUpdated: (info: unknown) => fake.updates.push(info),
          onCredentialsUpdated: (credentials: unknown) => fake.updates.push(credentials),
          process: (input: AudioFrame) => {
            fake.processed += 1;
            fake.clock += fake.cost;
            return fake.answer(input);
          },
          close: () => (fake.closes += 1),
        };
      },
    });
  return { fake, importPackage };
}

async function loaded() {
  const { fake, importPackage } = fakeEnhancer();
  const provider = await loadVoiceIsolation({
    logger: recordingLogger(),
    importPackage,
    now: () => fake.clock,
  });
  const acquire = (): CallerFilter => {
    const filter = provider!.acquire();
    if ('refused' in filter) throw new Error('refused');
    return filter;
  };
  // The one made and closed to prove the library.
  fake.closes = 0;
  return { fake, provider: provider!, acquire };
}

const run = (filter: CallerFilter, frames: number, level?: number) => {
  for (let i = 0; i < frames; i += 1) filter.process(frame(level));
};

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
    ['it hands back something else', () => Promise.resolve({ audioEnhancement: () => 1 })],
  ])('is undefined, logged once, when %s', async (_name, importPackage) => {
    const logger = recordingLogger();
    expect(await loadVoiceIsolation({ logger, importPackage })).toBeUndefined();
    expect(logger.names()).toEqual(['isolation_package_unavailable']);
  });

  it('asks for Voice Focus S at full strength, refuses the fifth call and frees a place on close', async () => {
    const { fake, provider, acquire } = await loaded();
    const filters = [acquire(), acquire(), acquire(), acquire()];
    expect(fake.created.at(-1)).toEqual({
      model: 'quailVfS',
      modelParameters: { enhancementLevel: 1 },
    });
    expect(provider.acquire()).toEqual({ refused: 'cap' });
    filters[0]!.close();
    filters[0]!.close();
    expect(fake.closes).toBe(1);
    expect(provider.active()).toBe(3);
    acquire();
    expect(provider.acquire()).toEqual({ refused: 'cap' });
  });
});

describe('a caller filter', () => {
  it('delivers cleaned samples, and passes stream and credentials on', async () => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    const stream = { roomName: 'r', participantIdentity: 'p', publicationSid: 'TR_1' };
    filter.setStream(stream);
    filter.setCredentials({ url: 'wss://x', token: 't' });
    expect(fake.updates).toEqual([stream, { url: 'wss://x', token: 't' }]);
    expect(filter.process(frame(1000))[0]).toBe(500);
  });

  it.each([
    ['hands frames back', 'passthrough', (input: AudioFrame) => input],
    [
      'throws',
      'error',
      () => {
        throw new Error('native');
      },
    ],
  ])('ends after 50 frames in a row when the package %s', async (_name, reason, answer) => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    const cleaning = fake.answer;
    fake.answer = answer;
    run(filter, 49);
    fake.answer = cleaning;
    run(filter, 1);
    fake.answer = answer;
    run(filter, 49);
    expect(filter.ended()).toBeUndefined();
    const input = frame();
    expect(filter.process(input)).toBe(input.data);
    expect(filter.ended()).toBe(reason);
    expect(fake.closes).toBe(1);

    fake.answer = cleaning;
    expect(filter.process(input)).toBe(input.data);
    expect(fake.processed).toBe(100);
    filter.close();
    expect(fake.closes).toBe(1);
    expect(filter.summary()).toMatchObject({
      isolation_end: reason,
      isolation_s: 0,
      isolation_unfiltered_s: 2,
    });
  });

  it('ends when 50 frames cost over 250 ms, not at that', async () => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    fake.cost = 5;
    run(filter, 100);
    expect(filter.ended()).toBeUndefined();
    fake.cost = 126;
    run(filter, 2);
    expect(filter.ended()).toBe('slow');
    expect(filter.summary()).toMatchObject({ isolation_process_ms_max: 126 });
  });

  it('a native failure while updating the stream ends it, never throws', async () => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    fake.updates.push = () => {
      throw new Error('native');
    };
    filter.setCredentials({ url: 'wss://x', token: 't' });
    expect(filter.ended()).toBe('error');
  });

  it('leaves a frame of another size alone', async () => {
    const { fake, acquire } = await loaded();
    const input = frame(1000, 480);
    expect(acquire().process(input)).toBe(input.data);
    expect(fake.processed).toBe(0);
  });

  it('counts what was removed and kept, one to two frames late', async () => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    // About -24 dBFS, answered two frames late as the model does.
    const late: number[] = [0, 0];
    fake.answer = (input) => {
      late.push(input.data[0]!);
      return frame(late.shift());
    };
    run(filter, 100, 2000);
    fake.answer = () => frame(20);
    run(filter, 50, 2000);
    // Quiet: neither.
    run(filter, 50, 20);
    const summary = filter.summary();
    expect(summary).toMatchObject({ isolation_model: 'quailVfS', isolation_s: 4 });
    expect(summary.isolation_kept_s).toBeCloseTo(2, 0);
    expect(summary.isolation_removed_s).toBeCloseTo(1, 0);
    expect(summary.isolation_plain_dbfs).toBeCloseTo(-24.3, 0);
    expect(summary).not.toHaveProperty('isolation_end');
  });

  it('does nothing after close, and still has its summary', async () => {
    const { fake, acquire } = await loaded();
    const filter = acquire();
    run(filter, 50);
    filter.close();
    const input = frame();
    expect(filter.process(input)).toBe(input.data);
    filter.setCredentials({ url: 'wss://x', token: 't' });
    expect(fake.processed).toBe(50);
    expect(fake.updates).toEqual([]);
    expect(filter.ended()).toBeUndefined();
    expect(filter.summary()).toMatchObject({ isolation_s: 1, isolation_unfiltered_s: 0 });
  });
});

const installed = (() => {
  try {
    createRequire(import.meta.url).resolve('@livekit/plugins-ai-coustics');
    return true;
  } catch {
    return false;
  }
})();

describe('the real package', () => {
  it.skipIf(!installed)('loads without LiveKit Agents, and cleans frames', async () => {
    const logger = recordingLogger();
    const provider = await loadVoiceIsolation({ logger });
    expect(logger.events).toEqual([]);
    const filter = provider!.acquire();
    if ('refused' in filter) throw new Error('refused');
    const input = frame();
    // Without credentials it hands the frame back.
    expect(filter.process(input)).toBe(input.data);
    filter.setStream({ roomName: 'r', participantIdentity: 'p', publicationSid: 'TR_1' });
    // No server there: the model runs anyway.
    filter.setCredentials({ url: 'wss://127.0.0.1:9', token: 'x.y.z' });
    const cleaned = filter.process(input);
    expect(cleaned).not.toBe(input.data);
    expect(cleaned).toHaveLength(960);
    filter.close();
  });
});

describe('packaging', () => {
  it('the bundler and the image dependency check never see the package as an import', () => {
    const source = readFileSync(new URL('./voice-isolation.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/(?:from|import\()\s*['"]@livekit\/plugins-ai-coustics/);
  });

  it('it is optional, pinned, and stripped from the self-host image', () => {
    const root = new URL('../../', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
      dependencies: Record<string, string>;
      optionalDependencies: Record<string, string>;
    };
    expect(manifest.optionalDependencies['@livekit/plugins-ai-coustics']).toBe('0.3.6');
    expect(manifest.dependencies).not.toHaveProperty('@livekit/plugins-ai-coustics');
    const [, deps = '', runtime = ''] = readFileSync(new URL('Dockerfile', root), 'utf8').split(
      /^FROM .* AS (?:deps|runtime)$/m,
    );
    expect(deps).toMatch(/find \/deploy\/node_modules .*'\*plugins-ai-coustics\*' -exec rm -rf/);
    expect(runtime).toMatch(
      /test -z "\$\(find \/app\/node_modules -name '\*plugins-ai-coustics\*'/,
    );
  });

  it('brings neither LiveKit Agents nor a second rtc-node', () => {
    const lock = readFileSync(new URL('../../../../pnpm-lock.yaml', import.meta.url), 'utf8');
    expect(lock).not.toMatch(/^ {2}'@livekit\/agents@/m);
    expect(new Set(lock.match(/^ {2}'@livekit\/rtc-node@[^'(]+/gm)).size).toBe(1);
  });
});
