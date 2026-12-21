import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Our backport of expo/expo#49634 (released in SDK 58, not in any 57.x) lives in one pnpm patch
// (patches/expo-modules-core@57.0.26.patch). Without it, Android drops every launcher made with
// registerForActivityResult when the Activity it was registered on is destroyed while the app keeps
// running (a font size or display size change, or a new MainActivity resumed before the old one is
// destroyed), and nothing registers them again. From then until the app is restarted, Photos and
// Camera in the attach sheet and the agent photo picker reject with "Attempting to launch an
// unregistered ActivityResultLauncher" (Sentry TWRING-APP-R, Pixel 8 Pro, build 52). The patch
// registers the launcher again against the live Activity at launch. These tests read the Kotlin the
// app actually builds. pnpm refuses an unused patch, so an Expo upgrade must revisit this file (drop
// the patch once we are on SDK 58 or newer).
const require = createRequire(import.meta.url);
// expo-modules-core is a dependency of expo, not of the app, so resolve it from expo.
const requireFromExpo = createRequire(require.resolve('expo/package.json'));
/** The package folder (walk up from the main entry in case its exports hide package.json). */
function packageRoot(name) {
  let dir = dirname(requireFromExpo.resolve(name));
  while (!existsSync(join(dir, 'package.json')) || readPackageName(dir) !== name) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package folder for ${name}`);
    dir = parent;
  }
  return dir;
}
function readPackageName(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name;
}
const source = readFileSync(
  join(
    packageRoot('expo-modules-core'),
    'android/src/main/java/expo/modules/kotlin/activityresult/AppContextActivityResultRegistry.kt',
  ),
  'utf8',
);

/** The body of the launcher's launch(input, callback). */
function launchBody() {
  const start = source.indexOf(
    'override fun launch(input: I, callback: ActivityResultCallback<O>)',
  );
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('override val contract', start);
  return source.slice(start, end);
}

/** The body of reregister(). */
function reregisterBody() {
  const start = source.indexOf('private fun <I : Serializable, O> reregister(');
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('fun persistInstanceState(', start);
  return source.slice(start, end);
}

describe('expo-modules-core activity result launchers (patched)', () => {
  it('registers a dropped launcher again before giving up', () => {
    const body = launchBody();
    const lookup = body.indexOf('keyToRequestCode[key]');
    const retry = body.indexOf('?: reregister(key, contract, fallbackCallback)');
    const giveUp = body.indexOf(
      '?: throw IllegalStateException("Attempting to launch an unregistered',
    );
    expect(lookup).toBeGreaterThan(-1);
    expect(retry).toBeGreaterThan(lookup);
    expect(giveUp).toBeGreaterThan(retry);
  });

  it('registers against the live Activity and returns its request code', () => {
    const body = reregisterBody();
    expect(body).toContain('val liveActivity = activity');
    expect(body).toContain('register(key, liveActivity, contract, fallbackCallback)');
    expect(body).toContain('return keyToRequestCode[key]');
  });

  it('registers on the main thread and rethrows a failure to the caller', () => {
    // launch() runs on the picker's IO dispatcher, and androidx adds lifecycle observers only on
    // the main thread. A failure must reject the picker's promise, not crash the main thread.
    const body = reregisterBody();
    expect(body).toContain('Looper.myLooper() == Looper.getMainLooper()');
    expect(body).toContain('Handler(Looper.getMainLooper()).post {');
    expect(body).toContain('registered.await()');
    expect(body).toContain('failure?.let { throw it }');
    expect(source).toContain('import java.util.concurrent.CountDownLatch');
  });
});
