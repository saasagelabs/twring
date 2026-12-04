import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  const state: { present: boolean; module: Record<string, unknown> } = {
    present: true,
    module: {},
  };
  return state;
});
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => (native.present ? native.module : null),
}));

beforeEach(() => {
  native.present = true;
  native.module = {};
  vi.resetModules();
});

describe('iOS ring platform', () => {
  it('asks only for alert permission: CallKit needs no full-screen or channel setting', async () => {
    native.module = { alertsAllowed: () => true };
    const { ringPlatform } = await import('./ring.ios');
    expect(ringPlatform.supported).toBe(true);
    expect(ringPlatform.permissions()).toEqual({
      notifications: true,
      fullScreen: true,
      channel: true,
      battery: true,
      dndBypass: true,
    });
  });

  it('has no battery or DND rows to fix on iPhone, and opens app settings', async () => {
    const opened: string[] = [];
    native.module = { alertsAllowed: () => false, openSettings: () => opened.push('s') };
    const { ringPlatform } = await import('./ring.ios');
    expect(ringPlatform.permissions()).toMatchObject({ battery: true, dndBypass: true });
    ringPlatform.openAppSettings();
    ringPlatform.openRingChannelSettings();
    expect(opened).toEqual(['s', 's']);
  });

  it('passes the answered ring and system call controls through to native', async () => {
    const ended: string[] = [];
    native.module = {
      takeAnsweredRing: () => ({ invite_id: 'inv_1' }),
      endCall: () => ended.push('end'),
      setMuted: (muted: boolean) => ended.push(`muted ${String(muted)}`),
      notify: (title: string, body: string) => ended.push(`notify ${title}: ${body}`),
    };
    const { ringPlatform } = await import('./ring.ios');
    expect(ringPlatform.takeAnsweredRing?.()).toEqual({ invite_id: 'inv_1' });
    ringPlatform.endSystemCall?.();
    ringPlatform.setSystemCallMuted?.(true);
    ringPlatform.notify?.('Title', 'Why');
    expect(ended).toEqual(['end', 'muted true', 'notify Title: Why']);
  });

  it('never throws when the native module is missing or fails', async () => {
    native.present = false;
    const missing = (await import('./ring.ios')).ringPlatform;
    expect(missing.supported).toBe(false);
    expect(missing.permissions().notifications).toBe(false);
    expect(await missing.getPushToken()).toBeNull();
    expect(missing.takeAnsweredRing?.()).toBeNull();
    expect(() => missing.endSystemCall?.()).not.toThrow();
    expect(() => missing.notify?.('Title', 'Why')).not.toThrow();
    vi.resetModules();
    native.present = true;
    native.module = {
      alertsAllowed: () => {
        throw new Error('native');
      },
    };
    const failing = (await import('./ring.ios')).ringPlatform;
    expect(failing.permissions().notifications).toBe(false);
  });

  it('never opens its own incoming screen for a push: CallKit shows the ring', async () => {
    const { ringPlatform } = await import('./ring.ios');
    const listener = vi.fn();
    const off = ringPlatform.onRing(listener);
    off();
    expect(listener).not.toHaveBeenCalled();
  });

  it('hands the signed-in account and ring checks to native, and survives an old module', async () => {
    const seen: unknown[] = [];
    native.module = {
      setRingAccount: (ref: string | null) => seen.push(['account', ref]),
      ringingInvites: () => Promise.resolve(['inv_1']),
      ringOver: (id: string, status: string) => seen.push(['over', id, status]),
    };
    const { ringPlatform } = await import('./ring.ios');
    ringPlatform.setRingAccount('ref_1');
    ringPlatform.setRingAccount(null);
    ringPlatform.ringOver?.('inv_1', 'answered');
    expect(await ringPlatform.ringingInvites?.()).toEqual(['inv_1']);
    expect(seen).toEqual([
      ['account', 'ref_1'],
      ['account', null],
      ['over', 'inv_1', 'answered'],
    ]);

    native.module = {};
    vi.resetModules();
    const old = (await import('./ring.ios')).ringPlatform;
    expect(() => old.setRingAccount('ref_1')).not.toThrow();
    expect(await old.ringingInvites?.()).toEqual([]);
  });
});

describe('iOS visible chat', () => {
  it('tells native which chat is on screen and tolerates old or missing modules', async () => {
    const ids: (string | null)[] = [];
    native.module = { setVisibleChat: (id: string | null) => ids.push(id) };
    (await import('./ring.ios')).ringPlatform.setVisibleChat('agt_123');
    expect(ids).toEqual(['agt_123']);
    native.module = {};
    vi.resetModules();
    const oldBuild = await import('./ring.ios');
    expect(() => oldBuild.ringPlatform.setVisibleChat(null)).not.toThrow();
    native.present = false;
    vi.resetModules();
    const missing = await import('./ring.ios');
    expect(() => missing.ringPlatform.setVisibleChat(null)).not.toThrow();
  });
});
