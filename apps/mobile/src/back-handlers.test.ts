import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { expect, it } from 'vitest';

// A screen has one back action, given to Screen or useBackAction, which also swipe. A screen with
// its own hardware Back listener steps back on Android only, and leaves by the iPhone's swipe.
const OWN_LISTENER = [
  'app/call.tsx',
  'app/incoming/[inviteId].tsx',
  'components/BackSwipe.tsx',
  'components/menu-surface.ts',
  'hooks/useLeaveGuard.ts',
];
// The tabs have nothing to go back to; the others leave only by their own buttons.
const NO_SWIPE = /^(\(tabs\)\/|call\.|incoming\/|consent\.|full\.|sign-in\.|shortcut\.)/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}
const named = (root: string) =>
  sources(root).map((path) => ({
    name: relative(root, path).split(sep).join('/'),
    text: readFileSync(path, 'utf8'),
  }));

it('only the shared back action, the guard, menus and calls listen for hardware Back', () => {
  const listening = named(__dirname).filter(({ text }) => text.includes('hardwareBackPress'));
  expect(listening.map(({ name }) => name).sort()).toEqual(OWN_LISTENER);
});

// These routes only draw a page that lives elsewhere.
const DRAWN_BY: Record<string, string> = { 'onboarding.tsx': 'onboarding/FirstRun.tsx' };

it('every other route goes back by the shared action', () => {
  const routes = named(join(__dirname, 'app')).filter(
    ({ name }) => !NO_SWIPE.test(name) && !name.endsWith('_layout.tsx'),
  );
  expect(routes.length).toBeGreaterThan(20);
  const missing = routes.filter(
    ({ name, text }) =>
      !/<BackSwipe\b|useBackAction\(|<Screen[^>]*?\sback\b/.test(
        DRAWN_BY[name] === undefined ? text : readFileSync(join(__dirname, DRAWN_BY[name]), 'utf8'),
      ),
  );
  expect(missing.map(({ name }) => name)).toEqual([]);
});
