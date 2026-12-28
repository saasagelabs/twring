/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import plist from '@expo/plist';
import { withBuildProperties } from 'expo-build-properties';
import type { ExpoConfig } from 'expo/config';
import { IOSConfig } from 'expo/config-plugins.js';
import { describe, expect, it } from 'vitest';

import withReactWithoutScene, {
  addStartWithoutScene,
  START_WITHOUT_SCENE,
} from './withReactWithoutScene.ts';

const projectRoot = join(import.meta.dirname, '..');
const moduleRoot = join(projectRoot, 'modules', 'cord-call-service');
const template = gunzipSync(
  readFileSync(
    join(dirname(createRequire(import.meta.url).resolve('expo/package.json')), 'template.tgz'),
  ),
);

/** One file of the template that `expo prebuild` unpacks (a tar: 512 byte headers, padded files). */
function templateFile(path: string): string {
  for (let at = 0; at < template.length;) {
    const name = template.toString('utf8', at, at + 100).replace(/\0.*$/s, '');
    const size = parseInt(template.toString('utf8', at + 124, at + 136), 8) || 0;
    if (name === `package/${path}`) return template.toString('utf8', at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`no ${path} in the Expo template`);
}

const appDelegate = templateFile('ios/HelloWorld/AppDelegate.swift');

type Mod = (config: unknown) => Promise<{ modResults: unknown }>;
/** Runs one iOS mod of a config the way prebuild does, on the given file content. */
async function runMod(config: ExpoConfig, name: string, modResults: unknown): Promise<unknown> {
  const mod = (config as { mods?: { ios?: Record<string, Mod> } }).mods?.ios?.[name];
  if (mod === undefined) throw new Error(`no ios.${name} mod`);
  const modRequest = { projectRoot, platform: 'ios', modName: name };
  return (await mod({ ...config, modRawConfig: config, modRequest, modResults })).modResults;
}

const base = (): ExpoConfig => ({
  name: 'Twring',
  slug: 'cord',
  orientation: 'portrait',
  sdkVersion: '57.0.0',
  _internal: { projectRoot },
});
const withScenes = (config: ExpoConfig) =>
  withBuildProperties(config, { ios: { enableSceneSupport: true } });

async function delegateAfter(config: ExpoConfig, contents = appDelegate): Promise<string> {
  const file = await runMod(config, 'appDelegate', { language: 'swift', contents });
  return (file as { contents: string }).contents;
}

describe('AppDelegate with the scene life cycle and a start without a scene', () => {
  it.each([
    ['scene support first', () => withReactWithoutScene(withScenes(base()))],
    ['our plugin first', () => withScenes(withReactWithoutScene(base()))],
  ])('%s: only our start is left, and no window', async (_order, build) => {
    const swift = await delegateAfter(build());
    expect(swift).toContain('class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {');
    expect(swift.match(/startReactNative\(/g)).toHaveLength(1);
    expect(swift).toContain(
      'factory?.startReactNative(withModuleName: "main", in: nil, launchOptions: nil)',
    );
    expect(swift).not.toContain('UIWindow(');
    // Listening before the subscribers run: PushKit starts in one of them.
    const listens = swift.indexOf(`Notification.Name("${START_WITHOUT_SCENE}")`);
    expect(listens).toBeGreaterThan(swift.indexOf('reactNativeFactory = factory'));
    expect(listens).toBeLessThan(swift.indexOf('super.application(application, didFinish'));
  });

  it('changes nothing on a second run', async () => {
    const once = await delegateAfter(withReactWithoutScene(withScenes(base())));
    expect(await delegateAfter(withReactWithoutScene(withScenes(base())), once)).toBe(once);
    expect(addStartWithoutScene(once)).toBe(once);
  });

  it('stops the build when the template has no factory line', () => {
    const moved = appDelegate.replace('reactNativeFactory = factory', 'makeFactory()');
    expect(() => addStartWithoutScene(moved)).toThrow(/reactNativeFactory = factory/);
  });
});

describe('Info.plist', () => {
  it('names the stock Expo scene delegate, one scene, and stays portrait', async () => {
    const config = withScenes(IOSConfig.Orientation.withOrientation(base()));
    const info = (await runMod(
      config,
      'infoPlist',
      plist.parse(templateFile('ios/HelloWorld/Info.plist')),
    )) as Record<string, unknown>;
    expect(info.UIApplicationSceneManifest).toEqual({
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: 'Default Configuration',
            UISceneDelegateClassName: 'EXExpoAppSceneDelegate',
          },
        ],
      },
    });
    expect(JSON.stringify(info.UISupportedInterfaceOrientations)).toContain('Portrait');
    expect(JSON.stringify(info.UISupportedInterfaceOrientations)).not.toContain('Landscape');
  });
});

describe('the native side', () => {
  const swift = (name: string) => readFileSync(join(moduleRoot, 'ios', name), 'utf8');

  it('registers the root view handler, for iPhone only', () => {
    const config = JSON.parse(
      readFileSync(join(moduleRoot, 'expo-module.config.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    expect(config.apple?.reactDelegateHandlers).toEqual(['CordReactRootHandler']);
    expect(config.android).not.toHaveProperty('reactDelegateHandlers');
    expect(swift('CordReactRoot.swift')).toContain(
      'public final class CordReactRootHandler: ExpoReactDelegateHandler',
    );
  });

  it('asks with the name AppDelegate listens for', () => {
    expect(swift('CordReactRoot.swift')).toContain(`Notification.Name("${START_WITHOUT_SCENE}")`);
  });

  // Apple stops VoIP pushes to an app that does not report the call before anything else.
  it('starts React after the call is reported, and again at the answer', () => {
    const ring = swift('CordRing.swift');
    const start = 'DispatchQueue.main.async { CordReactRoot.startWithoutScene() }';
    expect(ring.split(start)).toHaveLength(3);
    const push = ring.slice(ring.indexOf('didReceiveIncomingPushWith'));
    const reported = push.indexOf('reportRing(payload.dictionaryPayload');
    expect(reported).toBeGreaterThan(-1);
    expect(push.indexOf(start)).toBeGreaterThan(reported);
    const answer = ring.slice(ring.indexOf('perform action: CXAnswerCallAction'));
    expect(answer.indexOf(start)).toBeGreaterThan(-1);
    expect(answer.indexOf(start)).toBeLessThan(answer.indexOf('perform action: CXEndCallAction'));
  });
});
