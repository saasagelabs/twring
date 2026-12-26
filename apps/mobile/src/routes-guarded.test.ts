import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// Expo Router includes every route file by default; Stack.Protected only removes the screens listed
// under a false guard. So a route file the root layout leaves out of every Stack.Protected group is
// reachable signed out. This reads the layout and fails when that happens.
const APP = join(__dirname, 'app');
const LAYOUT = join(APP, '_layout.tsx');
// Open to everyone on purpose: a pair link always lands, and the privacy policy is public.
const PUBLIC = new Set(['pair', 'privacy']);

const ROUTE_FILE = /\.(tsx|ts|jsx|js)$/;
const TEST_FILE = /\.test\.(tsx|ts|jsx|js)$/;

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    if (!ROUTE_FILE.test(entry.name) || TEST_FILE.test(entry.name)) return [];
    if (entry.name.startsWith('_layout.')) return [];
    return [path];
  });
}

/**
 * The name the root Stack knows a route file by: its path from src/app without the extension, or,
 * when a folder on the way has its own _layout (a nested navigator such as (tabs)), that folder.
 */
function rootScreenName(file: string): string {
  const parts = relative(APP, file).split(sep);
  for (let depth = 1; depth < parts.length; depth += 1) {
    const folder = join(APP, ...parts.slice(0, depth));
    const hasLayout = readdirSync(folder).some((name) => name.startsWith('_layout.'));
    if (hasLayout) return parts.slice(0, depth).join('/');
  }
  return parts.join('/').replace(ROUTE_FILE, '');
}

const SCREEN = /<Stack\.Screen\s[^>]*?\bname="([^"]+)"/g;
const PROTECTED = /<Stack\.Protected\b[^>]*>([\s\S]*?)<\/Stack\.Protected>/g;

function screenNames(text: string): string[] {
  return [...text.matchAll(SCREEN)].map((match) => match[1] ?? '');
}

const layout = readFileSync(LAYOUT, 'utf8');
const guarded = new Set([...layout.matchAll(PROTECTED)].flatMap((g) => screenNames(g[1] ?? '')));
const listed = new Set(screenNames(layout));
const routes = [...new Set(routeFiles(APP).map(rootScreenName))].sort();

describe('root layout route guards', () => {
  it('reads the layout and the route files', () => {
    expect(guarded.size).toBeGreaterThan(10);
    expect(routes.length).toBeGreaterThan(10);
  });

  it('puts every route file in a guarded group, except the public ones', () => {
    const unguarded = routes.filter((name) => !guarded.has(name) && !PUBLIC.has(name));
    expect(unguarded).toEqual([]);
  });

  it('keeps the public routes out of every guarded group', () => {
    for (const name of PUBLIC) {
      expect(routes).toContain(name);
      expect(listed).toContain(name);
      expect(guarded).not.toContain(name);
    }
  });

  it('names only screens that exist, so a typo cannot leave the real route unguarded', () => {
    const known = new Set(routes);
    expect([...listed].filter((name) => !known.has(name))).toEqual([]);
  });
});

// The native stack turns every screen opened after a modal into a page sheet on iPhone (and one set
// to stay a card would land hidden underneath). A chat opened during a call has to be a full screen,
// so the call and the ring stay cards too.
describe('root layout presentation', () => {
  it('no root screen is a modal', () => {
    expect(layout).not.toMatch(/\bpresentation\s*[:=]/);
  });
});
