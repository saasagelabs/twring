import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { twringApi } from '../api';
import { ApiError, setNotInvitedHandler } from '../api/client';
import type { AuthState } from '../auth';
import { profileStore } from '../servers/profiles';

import { rememberMember, rememberedMember } from './memory';

export type AccessState =
  | { status: 'unknown' }
  | { status: 'checking' }
  | { status: 'member' }
  | { status: 'full'; email?: string; opensAt?: string }
  | { status: 'error' };

let state: AccessState = { status: 'unknown' };
/** The full screen's re-check in flight (recheckAccess); dropped when the account changes. */
let recheck: Promise<void> | undefined;
let auth: AuthState = { status: 'loading' };
let identity: string | undefined;
let generation = 0;
const listeners = new Set<() => void>();

function setState(next: AccessState): void {
  state = next;
  listeners.forEach((listener) => listener());
}

export const getAccessState = (): AccessState => state;
export const accessIdentity = (): string | undefined => identity;
export const subscribeAccess = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** A place can open at most a day away; anything later is not scheduled. */
const MAX_OPEN_WAIT_MS = 26 * 60 * 60_000;
let opensTimer: ReturnType<typeof setTimeout> | undefined;

/** Stops the timer that re-asks when today's places reopen. */
export function clearOpenTimer(): void {
  if (opensTimer) clearTimeout(opensTimer);
  opensTimer = undefined;
}

/** Never ask again sooner than this, even if the server keeps giving a past opening time. */
const MIN_OPEN_WAIT_MS = 30_000;
/** After a failed timed re-ask: one minute, then every five while it keeps failing. */
const RETRY_WAIT_MS = 60_000;
const RETRY_BACKOFF_MS = 300_000;
let failedRechecks = 0;

function scheduleOpen(opensAt: string | undefined): void {
  clearOpenTimer();
  if (opensAt === undefined) return;
  const wait = Math.max(Date.parse(opensAt) - Date.now() + 2_000, MIN_OPEN_WAIT_MS);
  if (!Number.isFinite(wait) || wait > MAX_OPEN_WAIT_MS) return;
  opensTimer = setTimeout(() => void recheckAccess(), wait);
}

function setFull(email: string | undefined, opensAt: string | undefined): void {
  setState({
    status: 'full',
    ...(email !== undefined && { email }),
    ...(opensAt !== undefined && { opensAt }),
  });
  scheduleOpen(opensAt);
}

/** Local time of day, like "5:30 AM", for when new places open. */
export function formatOpensAt(iso: string, locale?: string, timeZone?: string): string {
  if (Number.isNaN(Date.parse(iso))) return '';
  return new Date(iso).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', timeZone });
}

export function useAccess(): AccessState {
  return useSyncExternalStore(subscribeAccess, getAccessState);
}

/** The user the access state belongs to. A hook, not a render-time read: React Compiler caches those. */
export function useAccessIdentity(): string | undefined {
  return useSyncExternalStore(subscribeAccess, accessIdentity);
}

export function resetAccess(nextAuth: AuthState): void {
  auth = nextAuth;
  const nextIdentity = nextAuth.status === 'signed_in' ? nextAuth.userId : undefined;
  if (nextIdentity !== identity || nextAuth.status === 'signed_out') {
    identity = nextIdentity;
    generation += 1;
    recheck = undefined;
    failedRechecks = 0;
    clearOpenTimer();
    setState({ status: 'unknown' });
    if (nextAuth.status === 'signed_out') void rememberMember(undefined);
  }
  if (nextAuth.status === 'disabled' && state.status !== 'member') {
    generation += 1;
    setState({ status: 'member' });
  }
}

export async function checkAccess(nextAuth?: AuthState): Promise<void> {
  if (nextAuth) resetAccess(nextAuth);
  if (auth.status !== 'signed_in') return;
  // A self-hosted server has no access list: a paired person is a member.
  if (profileStore.active().kind === 'selfhost') {
    if (state.status !== 'member') {
      generation += 1;
      setState({ status: 'member' });
    }
    return;
  }
  if (state.status === 'checking' || state.status === 'member' || state.status === 'full') return;
  const userId = auth.userId;
  const requestGeneration = ++generation;
  setState({ status: 'checking' });
  // A member this phone already confirmed goes straight in, and the check runs behind it.
  const known = (await rememberedMember()) === userId;
  if (generation !== requestGeneration) return;
  if (known) setState({ status: 'member' });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const api = twringApi();
    if (!api?.getAccess) throw new ApiError('network');
    const result = await Promise.race([
      api.getAccess(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ApiError('timeout'));
        }, 8_000);
      }),
    ]);
    if (generation !== requestGeneration) return;
    void rememberMember(result.member ? userId : undefined);
    if (result.member) setState({ status: 'member' });
    else setFull(result.email, result.opensAt);
  } catch {
    // A known member stays in when the check fails: the server's gate still answers not_invited.
    if (generation === requestGeneration && !known) setState({ status: 'error' });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * From the full screen: asks again without leaving it (no loading flash), so someone let in
 * later (a free place the next day) goes straight in. One request at a time.
 */
export function recheckAccess(): Promise<void> {
  if (auth.status !== 'signed_in' || state.status !== 'full') return Promise.resolve();
  recheck ??= (async () => {
    const userId = auth.status === 'signed_in' ? auth.userId : undefined;
    const requestGeneration = generation;
    try {
      const api = twringApi();
      if (!api?.getAccess) return;
      const result = await api.getAccess(new AbortController().signal);
      if (generation !== requestGeneration || userId === undefined) return;
      failedRechecks = 0;
      if (!result.member) {
        // Still full: keep the screen, and move the timer to the latest opening time.
        const known = state.status === 'full' ? state : undefined;
        if (known?.opensAt !== result.opensAt || known?.email !== (result.email ?? known?.email)) {
          setFull(result.email ?? known?.email, result.opensAt);
        } else scheduleOpen(result.opensAt);
        return;
      }
      generation += 1;
      clearOpenTimer();
      void rememberMember(userId);
      setState({ status: 'member' });
    } catch {
      // The re-ask failed: the screen stays, a retry is armed, and a return to the app asks again.
      if (generation === requestGeneration && state.status === 'full') {
        clearOpenTimer();
        const wait = failedRechecks === 0 ? RETRY_WAIT_MS : RETRY_BACKOFF_MS;
        failedRechecks += 1;
        opensTimer = setTimeout(() => void recheckAccess(), wait);
      }
    }
  })();
  const mine = recheck;
  void mine.finally(() => {
    if (recheck === mine) recheck = undefined;
  });
  return mine;
}

/**
 * Checks again each time the app comes back to the front while the full screen shows. The
 * reopening timer is paused in the background (the return check restarts it) and on unmount.
 */
export function useRecheckOnReturn(): void {
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void recheckAccess();
      else clearOpenTimer();
    });
    return () => {
      subscription.remove();
      clearOpenTimer();
    };
  }, []);
}

export function markNotInvited(): void {
  // Before or during the place check, that check decides: right after sign-in another request can
  // reach the server a moment before the check gives this person a place.
  if (state.status === 'unknown' || state.status === 'checking') return;
  if (auth.status === 'signed_in') {
    void rememberMember(undefined);
    generation += 1;
    setFull(auth.email, undefined);
  }
}

setNotInvitedHandler(markNotInvited);
