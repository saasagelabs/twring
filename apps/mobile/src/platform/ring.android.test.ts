import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  present: true,
  clear: undefined as undefined | ((id: string) => void),
  visible: undefined as undefined | ((id: string | null) => void),
  extra: {},
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: () =>
    native.present
      ? { clearMessages: native.clear, setVisibleChat: native.visible, ...native.extra }
      : null,
}));
vi.mock('react-native', () => ({ PermissionsAndroid: {}, Platform: { Version: 34 } }));

beforeEach(() => {
  native.present = true;
  native.clear = undefined;
  native.visible = undefined;
  native.extra = {};
});

describe('message notification clearing', () => {
  it('calls native when available and tolerates old or missing modules', async () => {
    const ids: string[] = [];
    native.clear = (id) => ids.push(id);
    vi.resetModules();
    (await import('./ring.android')).ringPlatform.clearMessages('agt_123');
    expect(ids).toEqual(['agt_123']);
    native.clear = undefined;
    vi.resetModules();
    const oldBuild = await import('./ring.android');
    expect(() => oldBuild.ringPlatform.clearMessages('agt_123')).not.toThrow();
    native.present = false;
    vi.resetModules();
    const missing = await import('./ring.android');
    expect(() => missing.ringPlatform.clearMessages('agt_123')).not.toThrow();
  });
});

describe('visible chat', () => {
  it('tells native which chat is on screen and tolerates old or missing modules', async () => {
    const ids: (string | null)[] = [];
    native.visible = (id) => ids.push(id);
    vi.resetModules();
    const current = (await import('./ring.android')).ringPlatform;
    current.setVisibleChat('agt_123');
    current.setVisibleChat(null);
    expect(ids).toEqual(['agt_123', null]);
    native.visible = () => {
      throw new Error('refused');
    };
    vi.resetModules();
    const throwing = await import('./ring.android');
    expect(() => throwing.ringPlatform.setVisibleChat('agt_123')).not.toThrow();
    native.visible = undefined;
    vi.resetModules();
    const oldBuild = await import('./ring.android');
    expect(() => oldBuild.ringPlatform.setVisibleChat('agt_123')).not.toThrow();
    native.present = false;
    vi.resetModules();
    const missing = await import('./ring.android');
    expect(() => missing.ringPlatform.setVisibleChat(null)).not.toThrow();
  });
});

describe('ring readiness', () => {
  it('fills battery and DND from an old native build as not done', async () => {
    native.extra = {
      ringPermissions: () => ({ notifications: true, fullScreen: true, channel: true }),
    };
    vi.resetModules();
    const { ringPlatform } = await import('./ring.android');
    expect(ringPlatform.permissions()).toEqual({
      notifications: true,
      fullScreen: true,
      channel: true,
      battery: false,
      dndBypass: false,
    });
  });

  it('passes battery and DND through from the native module', async () => {
    native.extra = {
      ringPermissions: () => ({
        notifications: true,
        fullScreen: false,
        channel: true,
        battery: true,
        dndBypass: true,
      }),
    };
    vi.resetModules();
    const { ringPlatform } = await import('./ring.android');
    expect(ringPlatform.permissions()).toMatchObject({ battery: true, dndBypass: true });
  });

  it('opens the app and ring channel settings, and survives a refused intent or old build', async () => {
    const openApp = vi.fn();
    native.extra = {
      openAppSettings: openApp,
      openRingChannelSettings: vi.fn(() => {
        throw new Error('no activity');
      }),
    };
    vi.resetModules();
    const { ringPlatform } = await import('./ring.android');
    ringPlatform.openAppSettings();
    expect(openApp).toHaveBeenCalledOnce();
    expect(() => ringPlatform.openRingChannelSettings()).not.toThrow();
    native.extra = {};
    vi.resetModules();
    const old = (await import('./ring.android')).ringPlatform;
    expect(() => old.openAppSettings()).not.toThrow();
    expect(() => old.openRingChannelSettings()).not.toThrow();
  });
});
