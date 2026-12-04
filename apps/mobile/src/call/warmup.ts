import { secureStore } from '@/platform/secure-store';
import { activeServerUrl } from '@/servers/active';

import { prepareLiveKit } from './livekit-transport';

export interface WarmupDeps {
  url: () => string | undefined;
  prepare: (url: string) => Promise<void>;
  now: () => number;
  everyMs?: number;
}

/**
 * Press-in on Call: open the media connection's network path early. Never calls the gateway
 * (POST /v1/calls starts paid speech and agent work), so there is nothing to cancel on press-out.
 */
export function createCallWarmup({ url, prepare, now, everyMs = 60_000 }: WarmupDeps): () => void {
  let lastOk: number | undefined;
  return () => {
    const address = url();
    if (address === undefined) return;
    if (lastOk !== undefined && now() - lastOk < everyMs) return;
    lastOk = now();
    try {
      void prepare(address).catch(() => {
        lastOk = undefined;
      });
    } catch {
      lastOk = undefined;
    }
  };
}

const STORAGE_KEY = 'twring.livekit_url';

interface Remembered {
  server: string;
  url: string;
}

/** The LiveKit URL the last successful call creation (or answered ring) gave for a server. */
let remembered: Remembered | undefined;
let loadStarted = false;

/** Reads the stored value once. Best effort: any failure leaves nothing remembered. */
function ensureLoaded(): void {
  if (loadStarted) return;
  loadStarted = true;
  void Promise.resolve()
    .then(() => secureStore.getItemAsync(STORAGE_KEY))
    .then((raw) => {
      const parsed = parseRemembered(raw);
      if (parsed !== undefined && remembered === undefined) remembered = parsed;
    })
    .catch(() => undefined);
}

function parseRemembered(raw: string | null | undefined): Remembered | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const { server, url } = value as Record<string, unknown>;
    if (typeof server !== 'string' || typeof url !== 'string') return undefined;
    return url.startsWith('wss://') ? { server, url } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Called after a successful call creation: the URL belongs to `server`, so it is only warmed
 * while that server stays active. Non-wss URLs are ignored; storage failures are swallowed.
 */
export function rememberLiveKitUrl(server: string, url: string): void {
  if (!url.startsWith('wss://')) return;
  ensureLoaded();
  if (remembered?.server === server && remembered.url === url) return;
  const next: Remembered = { server, url };
  remembered = next;
  // Best effort: a failed save only costs the speed-up after a restart.
  void Promise.resolve()
    .then(() => secureStore.setItemAsync(STORAGE_KEY, JSON.stringify(next)))
    .catch(() => undefined);
}

/** The warm-up address: the remembered URL, but only for the server that is active now. */
function rememberedAddress(): string | undefined {
  ensureLoaded();
  if (remembered === undefined || remembered.server !== activeServerUrl()) return undefined;
  return remembered.url;
}

export const warmCall = createCallWarmup({
  url: rememberedAddress,
  prepare: prepareLiveKit,
  now: () => Date.now(),
});

// Load the remembered URL as soon as the app loads it, so the first press on Call can warm it.
ensureLoaded();
