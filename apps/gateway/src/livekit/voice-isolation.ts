import { availableParallelism, loadavg } from 'node:os';

import type { NoiseCancellationOptions } from '@livekit/rtc-node';

import type { CallLogger } from '../calls/runtime';
import { toSafeError } from '../redact';

/**
 * LiveKit's background voice cancellation (ADR-067) for the caller's audio, shared by every call of
 * this process. The package is LiveKit's own (not open source) and optional: the self-host image
 * leaves it out. So it is imported by a name the bundler and the image's dependency check do not
 * see, only when isolation is on, and anything missing means calls run without it.
 */
const PACKAGE = ['@livekit', 'noise-cancellation-node'].join('/');

/** Refused above this load per core: isolation starved of CPU garbles the caller. */
const MAX_LOAD_PER_CORE = 0.7;
/** This many failed streams within the window turn isolation off until the next restart. */
const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 10 * 60_000;

/** One call's place under the cap. */
export interface IsolationLease {
  filter: NoiseCancellationOptions;
  /** Idempotent. */
  release(): void;
}

export interface VoiceIsolationProvider {
  acquire(): IsolationLease | { refused: 'cap' | 'load' | 'disabled' };
  /** Whether the server has room for the work of a fresh stream under a lease it gave. */
  canReopen(): boolean;
  /** A stream would not start, or stopped by itself. */
  streamFailed(): void;
  /** Leases out now. */
  active(): number;
}

/** Isolation is a LiveKit Cloud feature: it does nothing on any other LiveKit server. */
export function isLiveKitCloud(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith('.livekit.cloud');
  } catch {
    return false;
  }
}

/** Loads the package and its native library. Undefined (logged once) when it cannot; never throws. */
export async function loadVoiceIsolation(options: {
  maxCalls: number;
  logger: CallLogger;
  loadPerCore?: () => number;
  importPackage?: () => Promise<unknown>;
  now?: () => number;
}): Promise<VoiceIsolationProvider | undefined> {
  const { maxCalls, logger } = options;
  const loadPerCore =
    options.loadPerCore ?? (() => (loadavg()[0] ?? 0) / Math.max(1, availableParallelism()));
  const now = options.now ?? (() => performance.now());
  let createFilter: () => NoiseCancellationOptions;
  try {
    const module: unknown = await (options.importPackage ?? (() => import(PACKAGE)))();
    createFilter = filterFactory(module);
    // Resolves the native library for this platform, so a missing one shows now, not in a call.
    createFilter();
  } catch (error) {
    logger.warn(
      { event: 'isolation_package_unavailable', err: toSafeError(error) },
      'voice isolation off: its package did not load',
    );
    return undefined;
  }

  let active = 0;
  let failures: number[] = [];
  let disabled = false;
  return {
    acquire() {
      if (disabled) return { refused: 'disabled' };
      if (active >= maxCalls) return { refused: 'cap' };
      if (loadPerCore() > MAX_LOAD_PER_CORE) return { refused: 'load' };
      const filter = createFilter();
      active += 1;
      let released = false;
      return {
        filter,
        release() {
          if (released) return;
          released = true;
          active -= 1;
        },
      };
    },
    canReopen: () => !disabled && loadPerCore() <= MAX_LOAD_PER_CORE,
    streamFailed() {
      if (disabled) return;
      const at = now();
      failures = [...failures.filter((failure) => at - failure < FAILURE_WINDOW_MS), at];
      if (failures.length < MAX_FAILURES) return;
      disabled = true;
      logger.warn(
        { event: 'isolation_disabled', failures: failures.length },
        'voice isolation off until the next restart: its streams keep failing',
      );
    },
    active: () => active,
  };
}

function filterFactory(module: unknown): () => NoiseCancellationOptions {
  const create =
    typeof module === 'object' && module !== null && 'BackgroundVoiceCancellation' in module
      ? module.BackgroundVoiceCancellation
      : undefined;
  if (!isFactory(create)) throw new Error('BackgroundVoiceCancellation missing');
  return () => {
    const filter = create();
    if (!isFilter(filter)) throw new Error('unexpected noise cancellation options');
    return filter;
  };
}

function isFactory(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

function isFilter(value: unknown): value is NoiseCancellationOptions {
  return (
    typeof value === 'object' &&
    value !== null &&
    'moduleId' in value &&
    typeof value.moduleId === 'string' &&
    'options' in value &&
    typeof value.options === 'object'
  );
}
