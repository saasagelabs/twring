import { ringPlatform } from '@/platform/ring';
import { secureStore } from '@/platform/secure-store';

import { NOTHING_SEEN, parseMissedSeen, seeAgent, seeAll, type MissedSeen } from './missed-store';
import type { HistoryEntry } from './protocol';

const SEEN_KEY = 'twring.missed_seen';
const LEGACY_KEY = 'cord.missed_calls_seen_at';

let snapshot: { entries: readonly HistoryEntry[]; seen: MissedSeen } = {
  entries: [],
  seen: NOTHING_SEEN,
};
let loaded: Promise<MissedSeen> | undefined;
// Bumped on sign-out so a read still in flight cannot bring the old account's marks back.
let generation = 0;
const listeners = new Set<() => void>();

function publish(next: Partial<typeof snapshot>) {
  snapshot = { ...snapshot, ...next };
  listeners.forEach((listener) => listener());
}

function save(seen: MissedSeen) {
  void secureStore.setItemAsync(SEEN_KEY, JSON.stringify(seen)).catch(() => undefined);
}

export function missedSnapshot() {
  return snapshot;
}

export function subscribeMissed(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read once per app process; later reads use the shared copy. */
export function loadMissedSeen(): Promise<MissedSeen> {
  const mine = generation;
  loaded ??= Promise.all([
    secureStore.getItemAsync(SEEN_KEY).catch(() => null),
    secureStore.getItemAsync(LEGACY_KEY).catch(() => null),
  ]).then(([stored, legacy]) => {
    const seen = parseMissedSeen(stored, legacy);
    if (mine === generation) publish({ seen });
    return seen;
  });
  return loaded;
}

/** The latest history, from whichever screen loaded it. */
export function setMissedEntries(entries: readonly HistoryEntry[], from = generation): void {
  // `from` is the generation the caller loaded under: a sign-out since then drops the old list.
  if (from !== generation) return;
  publish({ entries });
}

/** Opening one agent sees only that agent's missed calls (spec 5.6). */
export async function markAgentMissedSeen(agentId: string, now = new Date()): Promise<void> {
  // Never write before the stored record is read: it would replace the older marks.
  const mine = generation;
  await loadMissedSeen();
  if (mine !== generation) return;
  const seen = seeAgent(snapshot.seen, agentId, now.getTime(), snapshot.entries);
  publish({ seen });
  save(seen);
}

/** Recents is in front: every missed call so far is seen, and their notifications go. */
export async function markMissedSeen(now = new Date()): Promise<void> {
  const mine = generation;
  await loadMissedSeen();
  if (mine !== generation) return;
  ringPlatform.clearMissedCalls();
  const seen = seeAll(snapshot.seen, now.getTime(), snapshot.entries);
  publish({ seen });
  save(seen);
}

/** Signing out: the next account starts with nothing seen, and nothing stored. */
export async function forgetMissedSeen(): Promise<void> {
  generation += 1;
  loaded = undefined;
  publish({ entries: [], seen: NOTHING_SEEN });
  await Promise.all([
    secureStore.deleteItemAsync(SEEN_KEY).catch(() => undefined),
    secureStore.deleteItemAsync(LEGACY_KEY).catch(() => undefined),
  ]);
}

/** The current sign-out generation, for a caller that loads something before `setMissedEntries`. */
export function missedGeneration(): number {
  return generation;
}

/** Test only. */
export function resetMissedSeenForTests(): void {
  snapshot = { entries: [], seen: NOTHING_SEEN };
  loaded = undefined;
  generation = 0;
  listeners.clear();
}
