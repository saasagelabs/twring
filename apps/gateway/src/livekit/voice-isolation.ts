import { registerHooks } from 'node:module';

import type { AudioFrame } from '@livekit/rtc-node';

import { rmsDbfs, SAMPLES_PER_FRAME, SILENCE_DBFS } from '../audio/pcm';
import type { CallLogger } from '../calls/runtime';
import { toSafeError } from '../redact';

/**
 * ai-coustics Voice Focus (ADR-067): removes every voice but the one near the phone, inline and on
 * this process's event loop. The package is under LiveKit's terms (not open source) and optional:
 * the self-host image leaves it out. So it is imported by a name the bundler and the image's
 * dependency check do not see, only when isolation is on; without it calls run unfiltered.
 */
const PACKAGE = ['@livekit', 'plugins-ai-coustics'].join('/');
const MODEL = 'quailVfS';
const MAX_ISOLATED_CALLS = 4;

/** Frames in a row the package may hand back unfiltered, and the window its time is judged over. */
const WINDOW_FRAMES = 50;
const MAX_WINDOW_MS = 250;
/** Sound over this level counts in the summary; removed when at least this much quieter after. */
const SOUND_DBFS = -45;
const REMOVED_DB = 10;

type EndReason = 'passthrough' | 'error' | 'slow';

/** One call's filter, holding a place under the cap until closed. Nothing here throws. */
export interface CallerFilter {
  setStream(info: { roomName: string; participantIdentity: string; publicationSid: string }): void;
  setCredentials(credentials: { url: string; token: string }): void;
  /** Samples to deliver: cleaned, or the frame's own when not filtered. */
  process(frame: AudioFrame): Int16Array;
  /** Why filtering stopped by itself, for the rest of the call. */
  ended(): EndReason | undefined;
  summary(): Record<string, number | string>;
  /** Idempotent. */
  close(): void;
}

export interface VoiceIsolationProvider {
  acquire(): CallerFilter | { refused: 'cap' };
  active(): number;
}

/** What the gateway uses of the package's enhancer. */
interface Enhancer {
  onStreamInfoUpdated(info: Parameters<CallerFilter['setStream']>[0]): void;
  onCredentialsUpdated(credentials: Parameters<CallerFilter['setCredentials']>[0]): void;
  /** The same frame object back means it was not filtered. */
  process(frame: AudioFrame): AudioFrame;
  close(): void;
}

/** Isolation is billed and allowed through LiveKit Cloud: it does nothing on any other server. */
export function isLiveKitCloud(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith('.livekit.cloud');
  } catch {
    return false;
  }
}

/** Loads the package and its native library. Undefined (logged once) when it cannot; never throws. */
export async function loadVoiceIsolation(options: {
  logger: CallLogger;
  importPackage?: () => Promise<unknown>;
  now?: () => number;
}): Promise<VoiceIsolationProvider | undefined> {
  const now = options.now ?? (() => performance.now());
  let createEnhancer: () => Enhancer;
  try {
    createEnhancer = enhancerFactory(await (options.importPackage ?? importStubbed)());
    createEnhancer().close();
  } catch (error) {
    options.logger.warn(
      { event: 'isolation_package_unavailable', err: toSafeError(error) },
      'voice isolation off: its package did not load',
    );
    return undefined;
  }

  let active = 0;
  return {
    acquire() {
      if (active >= MAX_ISOLATED_CALLS) return { refused: 'cap' };
      const enhancer = createEnhancer();
      active += 1;
      return callerFilter(enhancer, now, () => (active -= 1));
    },
    active: () => active,
  };
}

function callerFilter(enhancer: Enhancer, now: () => number, release: () => void): CallerFilter {
  let end: EndReason | undefined;
  let closed = false;
  let unfilteredInARow = 0;
  let window = { frames: 0, ms: 0 };
  const time = { frames: 0, ms: 0, maxMs: 0 };
  const seconds = { cleaned: 0, unfiltered: 0, removed: 0, kept: 0 };
  /** Plain power of the last two cleaned frames: the model answers about a frame and a half late. */
  let earlier: [number, number] = [0, 0];
  const sound = { plain: 0, clean: 0, frames: 0 };

  const closeEnhancer = () => {
    try {
      enhancer.close();
    } catch {
      // Nothing left to release.
    }
  };
  const stop = (reason: EndReason) => {
    if (closed || end !== undefined) return;
    end = reason;
    closeEnhancer();
  };
  const update = (apply: () => void) => {
    if (closed || end !== undefined) return;
    try {
      apply();
    } catch {
      stop('error');
    }
  };
  const measure = (plain: Int16Array, clean: Int16Array, duration: number) => {
    const plainPower = (earlier[0] + earlier[1]) / 2;
    earlier = [earlier[1], power(rmsDbfs(plain))];
    if (dbfs(plainPower) <= SOUND_DBFS) return;
    const cleanPower = power(rmsDbfs(clean));
    if (dbfs(plainPower) - dbfs(cleanPower) >= REMOVED_DB) seconds.removed += duration;
    else seconds.kept += duration;
    sound.plain += plainPower;
    sound.clean += cleanPower;
    sound.frames += 1;
  };

  return {
    setStream: (info) => update(() => enhancer.onStreamInfoUpdated(info)),
    setCredentials: (credentials) => update(() => enhancer.onCredentialsUpdated(credentials)),
    process(frame) {
      if (closed) return frame.data;
      const duration = frame.samplesPerChannel / frame.sampleRate;
      if (end !== undefined || frame.samplesPerChannel !== SAMPLES_PER_FRAME) {
        seconds.unfiltered += duration;
        return frame.data;
      }
      const startedAt = now();
      let cleaned: AudioFrame | undefined;
      try {
        cleaned = enhancer.process(frame);
      } catch {
        // Counted below, like a frame handed back.
      }
      const ms = now() - startedAt;
      time.frames += 1;
      time.ms += ms;
      time.maxMs = Math.max(time.maxMs, ms);
      window.frames += 1;
      window.ms += ms;

      const filtered = cleaned !== undefined && cleaned !== frame;
      unfilteredInARow = filtered ? 0 : unfilteredInARow + 1;
      if (unfilteredInARow >= WINDOW_FRAMES) stop(cleaned === undefined ? 'error' : 'passthrough');
      if (window.ms > MAX_WINDOW_MS) stop('slow');
      if (window.frames >= WINDOW_FRAMES) window = { frames: 0, ms: 0 };

      if (cleaned === undefined || !filtered) {
        seconds.unfiltered += duration;
        return frame.data;
      }
      seconds.cleaned += duration;
      measure(frame.data, cleaned.data, duration);
      return cleaned.data;
    },
    ended: () => end,
    summary: () => ({
      isolation_model: MODEL,
      isolation_s: tenth(seconds.cleaned),
      isolation_removed_s: tenth(seconds.removed),
      isolation_kept_s: tenth(seconds.kept),
      isolation_plain_dbfs: tenth(dbfs(sound.plain / Math.max(1, sound.frames))),
      isolation_clean_dbfs: tenth(dbfs(sound.clean / Math.max(1, sound.frames))),
      isolation_unfiltered_s: tenth(seconds.unfiltered),
      isolation_process_ms_avg: hundredth(time.ms / Math.max(1, time.frames)),
      isolation_process_ms_max: hundredth(time.maxMs),
      ...(end !== undefined && { isolation_end: end }),
    }),
    close() {
      if (closed) return;
      closed = true;
      if (end === undefined) closeEnhancer();
      release();
    },
  };
}

const power = (level: number) => (level <= SILENCE_DBFS ? 0 : 10 ** (level / 10));
const dbfs = (value: number) => (value === 0 ? SILENCE_DBFS : 10 * Math.log10(value));
const tenth = (value: number) => Math.round(value * 10) / 10;
const hundredth = (value: number) => Math.round(value * 100) / 100;

/**
 * The package's entry also defines a voice detector on top of `@livekit/agents` (96 MB, with its own
 * rtc-node), which the gateway neither uses nor installs: that one import gets empty classes.
 */
async function importStubbed(): Promise<unknown> {
  const stub = `data:text/javascript,${encodeURIComponent(
    'export const VADEventType = {}; export class VAD {} export class VADStream {}' +
      ' export class Plugin { static registerPlugin() {} }',
  )}`;
  const hooks = registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === '@livekit/agents' && context.parentURL?.includes(`/${PACKAGE}/`)
        ? { url: stub, format: 'module', shortCircuit: true }
        : nextResolve(specifier, context),
  });
  try {
    return await import(PACKAGE);
  } finally {
    hooks.deregister();
  }
}

function enhancerFactory(module: unknown): () => Enhancer {
  const create =
    typeof module === 'object' && module !== null && 'audioEnhancement' in module
      ? module.audioEnhancement
      : undefined;
  if (!isFactory(create)) throw new Error('audioEnhancement missing');
  return () => {
    const enhancer = create({ model: MODEL, modelParameters: { enhancementLevel: 0.8 } });
    if (!isEnhancer(enhancer)) throw new Error('unexpected ai-coustics enhancer');
    return enhancer;
  };
}

function isFactory(value: unknown): value is (params: object) => unknown {
  return typeof value === 'function';
}

function isEnhancer(value: unknown): value is Enhancer {
  if (typeof value !== 'object' || value === null) return false;
  return ['onStreamInfoUpdated', 'onCredentialsUpdated', 'process', 'close'].every(
    (name) => typeof Reflect.get(value, name) === 'function',
  );
}
