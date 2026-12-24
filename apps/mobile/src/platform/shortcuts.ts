import type { Agent } from '@twring/contracts';
import * as QuickActions from 'expo-quick-actions';

import { addBeforeSignOut } from '@/auth';
import { secureStore } from '@/platform/secure-store';
import type { HistoryEntry } from '@/ring/protocol';
import { recentCallTargets, shortcutsKey, type ShortcutTarget } from '@/shortcuts/recent-targets';

/** Long-press shortcuts on the app icon: Android dynamic shortcuts, iOS Home Screen Quick Actions. */
export interface ShortcutsPlatform {
  /** `from` is `shortcutsGeneration()` read before the data was fetched; a clear since then drops it. */
  setRecent(targets: readonly ShortcutTarget[], from?: number): void;
  /** Removes every shortcut (sign-out, account switch). */
  clear(): void;
}

const OWNER_KEY = 'twring.shortcuts_owner';

let lastKey: string | undefined;
// Bumped by clear(): a publish that started under an older generation is dropped.
let generation = 0;
// Icon updates run one after another, so a clear can never be overtaken by an older publish.
let queue: Promise<void> = Promise.resolve();

function enqueue(job: () => Promise<void>): void {
  queue = queue.then(job, job).catch(() => undefined);
}

/** The generation to carry across an await and hand to `publishRecentShortcuts`. */
export function shortcutsGeneration(): number {
  return generation;
}

export const shortcuts: ShortcutsPlatform = {
  setRecent(targets, from = generation) {
    const key = shortcutsKey(targets);
    if (from !== generation || key === lastKey) return;
    lastKey = key;
    enqueue(async () => {
      // A clear that ran since this publish was queued wins.
      if (from !== generation) return;
      await QuickActions.setItems(
        targets.map((target) => ({
          id: target.agentId,
          title: target.name,
          subtitle: 'Call',
          params: { href: `/shortcut?agentId=${target.agentId}` },
        })),
      ).catch(() => {
        if (from === generation) lastKey = undefined;
      });
    });
  },
  clear() {
    generation += 1;
    lastKey = undefined;
    enqueue(() => QuickActions.setItems([]).catch(() => undefined));
  },
};

// The next account on a shared phone must not see this one's agent names on the icon.
addBeforeSignOut(() => {
  shortcuts.clear();
  return Promise.resolve();
});

/** Clears the shortcuts when the signed-in account changes (not on the first sign-in). */
export function clearShortcutsOnAccountChange(
  previous: string | undefined,
  next: string | undefined,
): void {
  if (previous !== undefined && previous !== next) shortcuts.clear();
}

/**
 * On sign-in: the shortcuts on the icon belong to the account that published them. If the stored
 * owner is another account (or unknown), clear them first: a session can end without the sign-out
 * hooks running, and a restart loses the in-process account change.
 */
export function claimShortcutsOwner(userId: string): void {
  const mine = generation;
  enqueue(async () => {
    const owner = await secureStore.getItemAsync(OWNER_KEY).catch(() => null);
    if (owner === userId) return;
    // A sign-out since this was queued already cleared; the next sign-in claims again.
    if (mine !== generation) return;
    shortcuts.clear();
    await secureStore.setItemAsync(OWNER_KEY, userId).catch(() => undefined);
  });
}

export function publishRecentShortcuts(
  entries: readonly HistoryEntry[],
  agents: readonly Agent[],
  from?: number,
): void {
  shortcuts.setRecent(recentCallTargets(entries, agents), from);
}

/** What a shortcut tap opens: only our own `/shortcut` route, never an arbitrary href. */
export function shortcutHref(action: {
  params?: Record<string, unknown> | null;
}): string | undefined {
  const href = action.params?.href;
  return typeof href === 'string' && href.startsWith('/shortcut?agentId=') ? href : undefined;
}

// A cold start's `initial` action is routed once per process, however often routing restarts.
let initialRouted = false;

/**
 * Routes shortcut taps to `navigate`. Call it only once the navigator is mounted (expo-quick-actions'
 * own hook navigates from a timer and must not run in the root layout). The cold-start action is
 * handled once; a warm tap arrives as a listener event and routes once.
 */
/** This run of the app was opened from a home screen shortcut that leads somewhere. */
export function openedFromShortcut(): boolean {
  const initial = QuickActions.initial;
  return initial !== null && initial !== undefined && shortcutHref(initial) !== undefined;
}

export function startShortcutRouting(navigate: (href: string) => void): () => void {
  let active = true;
  const route = (action: QuickActions.Action) => {
    const href = shortcutHref(action);
    if (href === undefined) return;
    setTimeout(() => {
      if (active) navigate(href);
    });
  };
  const initial = QuickActions.initial;
  if (initial && !initialRouted) {
    initialRouted = true;
    route(initial);
  }
  const subscription = QuickActions.addListener(route);
  return () => {
    active = false;
    subscription?.remove();
  };
}

/** Test only: module state leaks between tests. */
export function resetShortcutsForTests(): void {
  lastKey = undefined;
  generation = 0;
  queue = Promise.resolve();
  initialRouted = false;
}
