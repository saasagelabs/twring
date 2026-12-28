import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Our change to expo-quick-actions lives in one pnpm patch (patches/expo-quick-actions@6.0.2.patch).
// It reads the shortcut that opened the closed iPhone app from the launch options only. With the
// UIKit scene life cycle (ADR-070) UIKit leaves it out of those, and Expo hands it to
// performActionFor instead, before JS listens: the tap would open the app and call nobody. The patch
// keeps it as the initial action. pnpm refuses an unused patch, so an upgrade must revisit this file.
const require = createRequire(import.meta.url);
/** The package folder (walk up from the main entry in case its exports hide package.json). */
function packageRoot(name) {
  let dir = dirname(require.resolve(name));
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
const root = packageRoot('expo-quick-actions');
const read = (path) => readFileSync(join(root, path), 'utf8');

describe('expo-quick-actions on iPhone (patched)', () => {
  it('keeps the shortcut as the initial action, before it sends the event', () => {
    const swift = read('ios/AppDelegate.swift');
    const perform = swift.slice(swift.indexOf('performActionFor shortcutItem'));
    const kept = perform.indexOf('initialAction = shortcutItem');
    expect(kept).toBeGreaterThan(-1);
    expect(kept).toBeLessThan(perform.indexOf('NotificationCenter.default.post('));
  });

  // Why a later tap in the running app is not replayed as the one that opened it: the native value
  // is read when JS first loads the package, and the package keeps that one reading.
  it('gives JS the initial action once, as the package loads', () => {
    expect(read('ios/ExpoQuickActionsModule.swift')).toMatch(
      /Constants\(\[[^\]]*"initial": toActionObject\(item: initialAction\)/,
    );
    expect(read('build/index.js')).toMatch(
      /^export const initial = ExpoQuickActions\?\.initial;$/m,
    );
  });
});
