import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ native: undefined as object | undefined }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => mocks.native }));

type Loaded = { setSecureScreen: (on: boolean) => void };

async function load(platform: 'android' | 'ios'): Promise<Loaded> {
  vi.resetModules();
  return platform === 'android' ? import('./secure-screen.android') : import('./secure-screen.ios');
}

describe.each(['android', 'ios'] as const)('secure screen on %s', (platform) => {
  beforeEach(() => {
    mocks.native = undefined;
  });

  it('does nothing when the native module is missing', async () => {
    const { setSecureScreen } = await load(platform);
    expect(() => setSecureScreen(true)).not.toThrow();
  });

  it('does nothing on a build without the function', async () => {
    mocks.native = {};
    const { setSecureScreen } = await load(platform);
    expect(() => setSecureScreen(true)).not.toThrow();
  });

  it('forwards the flag', async () => {
    const setter = vi.fn();
    mocks.native = { setSecureScreen: setter };
    const { setSecureScreen } = await load(platform);
    setSecureScreen(true);
    setSecureScreen(false);
    expect(setter.mock.calls).toEqual([[true], [false]]);
  });

  it('swallows a throw', async () => {
    mocks.native = {
      setSecureScreen: () => {
        throw new Error('no activity');
      },
    };
    const { setSecureScreen } = await load(platform);
    expect(() => setSecureScreen(true)).not.toThrow();
  });
});
