import type { AuthState } from '../auth';
import { systemTimers, type Timers } from '../call/timers';
import { secureStore } from '../platform/secure-store';
import { FIRST_RUN_DECISION_CAP_MS, within } from '../startup/root-gate';

const SEEN_KEY = 'twring.onboarding_seen';

/** In this app process: first run was finished or left (old screens read this). */
let seen = false;

export function onboardingSeen(): boolean {
  return seen;
}

export function markOnboardingSeen(): void {
  seen = true;
}

/** Old screens: onboarding shows while there is no agent and it hasn't been seen this session. */
export function shouldShowOnboarding(agentCount: number, alreadySeen: boolean): boolean {
  return agentCount === 0 && !alreadySeen;
}

/** Whose first run this is: the signed-in account, or one local id when sign-in is off. */
export function firstRunUser(auth: AuthState): string | undefined {
  if (auth.status === 'signed_in') return auth.userId;
  if (auth.status === 'disabled') return 'local';
  return undefined;
}

/** The loaded flag for this account, or undefined while another account's value (or none) is held. */
export function seenForUser(
  loaded: { userId: string; value: boolean } | undefined,
  userId: string | undefined,
): boolean | undefined {
  return loaded !== undefined && loaded.userId === userId ? loaded.value : undefined;
}

/** At most this many accounts are remembered as done with first run on one phone. */
export const SEEN_ACCOUNTS_MAX = 8;

/** Accounts whose first run is done on this phone, as last read or written in this process. */
const seenAccounts = new Set<string>();
/** Writes run one after another, so two quick remembers never drop an account. */
let writes: Promise<void> = Promise.resolve();

/** The stored list; an older build stored one bare account id. */
export function parseSeenAccounts(stored: string | null): string[] {
  if (stored === null || stored === '') return [];
  try {
    const value: unknown = JSON.parse(stored);
    if (Array.isArray(value))
      return value
        .filter((item): item is string => typeof item === 'string' && item !== '')
        .slice(0, SEEN_ACCOUNTS_MAX);
  } catch {
    // Not JSON: the old one-id format.
  }
  return [stored];
}

export function withSeenAccount(list: readonly string[], userId: string): string[] {
  return [userId, ...list.filter((id) => id !== userId)].slice(0, SEEN_ACCOUNTS_MAX);
}

export async function loadOnboardingSeen(userId: string): Promise<boolean> {
  if (seenAccounts.has(userId)) return true;
  const stored = await secureStore.getItemAsync(SEEN_KEY).catch(() => null);
  parseSeenAccounts(stored).forEach((id) => seenAccounts.add(id));
  return seenAccounts.has(userId);
}

/** First run is done for this account: Ready reached, the demo finished, or left on purpose. */
export function rememberOnboardingSeen(userId: string): void {
  if (seenAccounts.has(userId)) return;
  seen = true;
  seenAccounts.add(userId);
  const write = async () => {
    // A failed read is not an empty list: writing then would drop the other accounts' entries.
    // This process still counts the account as done.
    let stored: string | null;
    try {
      stored = await secureStore.getItemAsync(SEEN_KEY);
    } catch {
      return;
    }
    const next = withSeenAccount(parseSeenAccounts(stored), userId);
    await secureStore.setItemAsync(SEEN_KEY, JSON.stringify(next)).catch(() => undefined);
  };
  // Each write is capped, so one hung store call never holds the writes queued after it.
  writes = writes.then(() => within(write(), SEEN_WRITE_CAP_MS, undefined, writeTimers));
}

/** One remembered-account write gives up after this long. */
export const SEEN_WRITE_CAP_MS = 5_000;
let writeTimers: Timers = systemTimers;
/** Test only: the timers the capped writes use. */
export function setSeenWriteTimersForTests(timers: Timers): void {
  writeTimers = timers;
}

/** Test only: resolves when every remembered account has been written (or failed to). */
export function onboardingWritesSettled(): Promise<void> {
  return writes;
}

/** First run is already known done for this account in this app process. */
export function seenInProcess(userId: string): boolean {
  return seenAccounts.has(userId);
}

/** Test only: module state leaks between tests. */
export function resetOnboardingStateForTests(): void {
  seen = false;
  seenAccounts.clear();
  writes = Promise.resolve();
  writeTimers = systemTimers;
  opening = undefined;
}

export type FirstRunDecision = 'wait' | 'show' | 'skip' | 'skip-and-remember';

/**
 * Whether Agents opens first run (spec 5.3). Only a fresh list and a read flag decide; a person
 * with agents is marked seen silently.
 */
export function firstRunDecision(input: {
  agentCount: number | undefined;
  stale: boolean;
  seen: boolean | undefined;
}): FirstRunDecision {
  if (input.seen === true) return 'skip';
  if (input.agentCount === undefined || input.stale || input.seen === undefined) return 'wait';
  if (input.agentCount > 0) return 'skip-and-remember';
  return 'show';
}

/** The first run decision waits this long for the agent list before it opens Agents. */
export const FIRST_RUN_LIST_TIMEOUT_MS = 1_500;

/**
 * Where a signed-in member lands, decided at the root before the app is drawn (spec 5.3), so a new
 * person goes straight to first run and never sees Agents first. A saved list with agents decides
 * at once; no server, a failed list or a slow one opens Agents, which shows its own empty state or
 * error. The whole decision is capped, so a stuck read can never hold the app. The root decides
 * once per account entry, so first run is not limited per app run here.
 */
export function decideFirstRunRoute(input: {
  userId: string;
  loadSaved: () => Promise<readonly unknown[] | undefined>;
  listAgents: ((signal: AbortSignal) => Promise<readonly unknown[]>) | undefined;
  signal: AbortSignal;
  timeoutMs?: number;
  capMs?: number;
  timers?: Timers;
}): Promise<'onboarding' | 'agents'> {
  const timers = input.timers ?? systemTimers;
  return within(decide(input, timers), input.capMs ?? FIRST_RUN_DECISION_CAP_MS, 'agents', timers);
}

async function decide(
  input: Parameters<typeof decideFirstRunRoute>[0],
  timers: Timers,
): Promise<'onboarding' | 'agents'> {
  const seenAlready = seenInProcess(input.userId) || (await loadOnboardingSeen(input.userId));
  if (seenAlready || input.signal.aborted) return 'agents';
  const saved = await input.loadSaved().catch(() => undefined);
  if (saved !== undefined && saved.length > 0) {
    rememberOnboardingSeen(input.userId);
    return 'agents';
  }
  const listAgents = input.listAgents;
  if (listAgents === undefined) return 'agents';
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal.addEventListener('abort', abort);
  const cancel = timers.setTimeout(abort, input.timeoutMs ?? FIRST_RUN_LIST_TIMEOUT_MS);
  let agentCount: number;
  try {
    agentCount = (await listAgents(controller.signal)).length;
  } catch {
    return 'agents';
  } finally {
    cancel();
    input.signal.removeEventListener('abort', abort);
  }
  if (controller.signal.aborted) return 'agents';
  const decision = firstRunDecision({ agentCount, stale: false, seen: false });
  if (decision === 'skip-and-remember') rememberOnboardingSeen(input.userId);
  return decision === 'show' ? 'onboarding' : 'agents';
}

/** If onboarding has not laid out by then, the cover over the app lifts anyway. */
export const FIRST_RUN_OPENING_CAP_MS = 3_000;

/** The account the app is opening straight into first run for, until onboarding has laid out. */
let opening: string | undefined;
const openingListeners = new Set<() => void>();

export function openFirstRun(userId: string, timers: Timers = systemTimers): void {
  opening = userId;
  openingListeners.forEach((listener) => listener());
  timers.setTimeout(() => {
    if (opening === userId) firstRunOpened();
  }, FIRST_RUN_OPENING_CAP_MS);
}

/** Onboarding has laid out: the redirect and any cover over it are done. */
export function firstRunOpened(): void {
  if (opening === undefined) return;
  opening = undefined;
  openingListeners.forEach((listener) => listener());
}

export function firstRunOpening(): string | undefined {
  return opening;
}

export function subscribeFirstRunOpening(listener: () => void): () => void {
  openingListeners.add(listener);
  return () => openingListeners.delete(listener);
}
