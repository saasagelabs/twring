import type { ConfigContext, ExpoConfig } from 'expo/config';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** app.config.ts wires the upload-key signing plugin into production builds only. */
async function configFor(variant: string): Promise<ExpoConfig> {
  vi.resetModules();
  vi.stubEnv('APP_VARIANT', variant);
  const module = await import('../app.config.ts');
  return module.default({ config: {} } as ConfigContext);
}

const signsBuildGradle = (config: ExpoConfig) =>
  typeof (config as { mods?: { android?: { appBuildGradle?: unknown } } }).mods?.android
    ?.appBuildGradle === 'function';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('app config signing', () => {
  it('production release builds get the fail-closed upload-key signing', async () => {
    expect(signsBuildGradle(await configFor('production'))).toBe(true);
  });

  it('development and staging keep debug signing (no upload key needed)', async () => {
    expect(signsBuildGradle(await configFor('development'))).toBe(false);
    expect(signsBuildGradle(await configFor('staging'))).toBe(false);
  });

  it('refuses a versionCode Play would reject', async () => {
    vi.stubEnv('CORD_VERSION_CODE', '0');
    await expect(configFor('production')).rejects.toThrow(/CORD_VERSION_CODE/);
    vi.stubEnv('CORD_VERSION_CODE', '12.5');
    await expect(configFor('production')).rejects.toThrow(/CORD_VERSION_CODE/);
    vi.stubEnv('CORD_VERSION_CODE', '42');
    expect((await configFor('production')).android?.versionCode).toBe(42);
  });
});

describe('app config microphone', () => {
  // A plugin option such as expo-image-picker's microphonePermission: false adds RECORD_AUDIO to
  // the blocked list (tools:node="remove"), which silences every call.
  it.each(['development', 'staging', 'production'])(
    '%s never blocks RECORD_AUDIO',
    async (variant) => {
      const config = await configFor(variant);
      expect(config.android?.blockedPermissions ?? []).not.toContain(
        'android.permission.RECORD_AUDIO',
      );
      const options = (config.plugins ?? []).flatMap((plugin) =>
        Array.isArray(plugin) ? [plugin[1] as Record<string, unknown> | undefined] : [],
      );
      for (const option of options) expect(option?.microphonePermission).not.toBe(false);
    },
  );
});

describe('app config permissions Play would ask about', () => {
  // Every sensitive permission is a Play Console question. Storage comes from the photo and
  // file pickers (Android 12 and older, which use the system picker and need none), biometrics
  // from secure storage's androidx dependency (Twring never asks for a fingerprint).
  it.each(['development', 'staging', 'production'])(
    '%s blocks storage, biometric and overlay permissions',
    async (variant) => {
      const blocked = (await configFor(variant)).android?.blockedPermissions ?? [];
      expect(blocked).toEqual(
        expect.arrayContaining([
          'android.permission.SYSTEM_ALERT_WINDOW',
          'android.permission.READ_EXTERNAL_STORAGE',
          'android.permission.WRITE_EXTERNAL_STORAGE',
          'android.permission.USE_BIOMETRIC',
          'android.permission.USE_FINGERPRINT',
        ]),
      );
      expect(blocked).not.toContain('android.permission.CAMERA');
    },
  );
});

describe('app config store privacy answers', () => {
  // Chat text sits in a local SQLite copy for search: no Android backup carries it off the phone,
  // so the Play Data safety answers stay true.
  it.each(['development', 'staging', 'production'])(
    '%s turns Android backup off',
    async (variant) => {
      expect((await configFor(variant)).android?.allowBackup).toBe(false);
    },
  );

  // The App Store privacy label and the app's privacy manifest must say the same thing.
  it('declares the data the iPhone app collects, none of it for tracking', async () => {
    const manifest = (await configFor('production')).ios?.privacyManifests;
    const collected = manifest?.NSPrivacyCollectedDataTypes ?? [];
    expect(collected.map((entry) => entry.NSPrivacyCollectedDataType)).toEqual(
      expect.arrayContaining([
        'NSPrivacyCollectedDataTypeEmailAddress',
        'NSPrivacyCollectedDataTypeUserID',
        'NSPrivacyCollectedDataTypeDeviceID',
        'NSPrivacyCollectedDataTypeAudioData',
        'NSPrivacyCollectedDataTypePhotosorVideos',
        'NSPrivacyCollectedDataTypeOtherUserContent',
        'NSPrivacyCollectedDataTypeCrashData',
      ]),
    );
    for (const entry of collected) {
      expect(entry.NSPrivacyCollectedDataTypeTracking).toBe(false);
      expect(entry.NSPrivacyCollectedDataTypePurposes.length).toBeGreaterThan(0);
    }
  });
});

describe('app config notification service (iPhone)', () => {
  const iosMods = (config: ExpoConfig) =>
    (config as { mods?: { ios?: Record<string, unknown> } }).mods?.ios ?? {};

  it.each(['development', 'staging', 'production'])(
    '%s adds the extension target, entitlements and Info.plist key',
    async (variant) => {
      const mods = iosMods(await configFor(variant));
      for (const mod of ['xcodeproj', 'entitlements', 'infoPlist', 'dangerous']) {
        expect(typeof mods[mod]).toBe('function');
      }
    },
  );
});

describe('app config schemes', () => {
  it('production also opens twring:// links; development and staging keep one scheme', async () => {
    expect((await configFor('production')).scheme).toEqual(['cord', 'twring']);
    expect((await configFor('staging')).scheme).toBe('cord-staging');
    expect((await configFor('development')).scheme).toBe('cord-dev');
  });
});

describe('app config push environment', () => {
  // TestFlight builds (production and staging) are signed with App Store profiles, whose
  // aps-environment is production; a mismatch fails the archive.
  it.each([
    ['production', 'production'],
    ['staging', 'production'],
    ['development', 'development'],
  ])('%s uses the %s APNs environment', async (variant, environment) => {
    const config = await configFor(variant);
    expect(config.ios?.entitlements?.['aps-environment']).toBe(environment);
  });
});

describe('app config purpose strings', () => {
  /** A reason that is only a placeholder would be rejected by App Review and says nothing to people. */
  const PLACEHOLDER =
    /^(todo|tbd|fixme|lorem|placeholder|test|\.\.\.|x+)\b|allow \$\(PRODUCT_NAME\)/i;

  /** The iOS reasons: every NS*UsageDescription in infoPlist, and every *Permission text a plugin sets. */
  function purposeStrings(config: ExpoConfig): [string, unknown][] {
    const found: [string, unknown][] = [];
    const infoPlist = config.ios?.infoPlist ?? {};
    for (const [key, value] of Object.entries(infoPlist)) {
      if (/^NS.*UsageDescription$/.test(key)) found.push([key, value]);
    }
    for (const plugin of config.plugins ?? []) {
      if (!Array.isArray(plugin) || typeof plugin[1] !== 'object' || plugin[1] === null) continue;
      for (const [key, value] of Object.entries(plugin[1] as Record<string, unknown>)) {
        if (/Permission$/.test(key) && typeof value !== 'boolean') {
          found.push([`${String(plugin[0])}.${key}`, value]);
        }
      }
    }
    return found;
  }

  it('gives every permission a real, non-placeholder reason, in every build', async () => {
    for (const variant of ['development', 'staging', 'production']) {
      const strings = purposeStrings(await configFor(variant));
      // The microphone and the camera are the minimum this app asks for.
      expect(strings.map(([key]) => key)).toContain('NSMicrophoneUsageDescription');
      for (const [key, value] of strings) {
        expect(typeof value, key).toBe('string');
        const text = String(value).trim();
        expect(text.length, key).toBeGreaterThan(20);
        expect(PLACEHOLDER.test(text), key).toBe(false);
      }
    }
  });
});

describe('app config scene life cycle (iPhone)', () => {
  // The iOS 27 SDK stops an app without it at launch; a ring that wakes the closed app then needs
  // our own start (ADR-070).
  it.each(['development', 'staging', 'production'])(
    '%s turns scene support on and can start React without a scene',
    async (variant) => {
      const config = await configFor(variant);
      expect(config.plugins).toContainEqual([
        'expo-build-properties',
        { ios: { enableSceneSupport: true } },
      ]);
      type Mod = (config: unknown) => Promise<{ modResults: { contents: string } }>;
      const mod = (config as { mods?: { ios?: Record<string, Mod> } }).mods?.ios?.appDelegate;
      const contents = '    reactNativeFactory = factory\n';
      const modRequest = { projectRoot: '', platform: 'ios', modName: 'appDelegate' };
      const done = await mod?.({
        ...config,
        modRawConfig: config,
        modRequest,
        modResults: { language: 'swift', contents },
      });
      expect(done?.modResults.contents).toContain('CordStartReactWithoutScene');
    },
  );
});
