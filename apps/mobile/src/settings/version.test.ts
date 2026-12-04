import { describe, expect, it } from 'vitest';

import { buildNumber, versionAndBuild } from './version';

describe('versionAndBuild', () => {
  it('shows the version and the build number', () => {
    expect(versionAndBuild('0.1.0', '61')).toBe('0.1.0 (61)');
    expect(versionAndBuild('0.1.0', 61)).toBe('0.1.0 (61)');
  });

  it('shows the version alone when the platform reports no build', () => {
    expect(versionAndBuild('0.1.0', undefined)).toBe('0.1.0');
    expect(versionAndBuild('0.1.0', '')).toBe('0.1.0');
  });

  it('says unknown when there is no version', () => {
    expect(versionAndBuild(undefined, undefined)).toBe('unknown');
  });
});

describe('buildNumber', () => {
  it('reads the baked app config, which release builds carry', () => {
    const expoConfig = { ios: { buildNumber: '46' }, android: { versionCode: 63 } };
    expect(buildNumber('android', { expoConfig, platform: {} })).toBe(63);
    expect(buildNumber('ios', { expoConfig, platform: {} })).toBe('46');
  });

  it('falls back to the run-time manifest', () => {
    expect(buildNumber('android', { platform: { android: { versionCode: 7 } } })).toBe(7);
    expect(buildNumber('ios', { platform: { ios: { buildNumber: '8' } } })).toBe('8');
  });

  it('reports nothing when neither has it', () => {
    expect(buildNumber('android', { expoConfig: null, platform: {} })).toBeUndefined();
    expect(buildNumber('web', { expoConfig: { android: { versionCode: 1 } } })).toBeUndefined();
  });
});
