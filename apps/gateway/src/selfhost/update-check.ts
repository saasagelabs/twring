import type { GatewayEnv } from '@twring/config/gateway';
import { serviceNoticeSchema, type ServiceNotice } from '@twring/contracts';

/** The published self-host versions: the same file the installer and `twring update` read. */
export const VERSIONS_URL = 'https://twring.com/selfhost/versions.json';
const GUIDE_URL = 'https://twring.com/self-hosting/guide/#update';

/** Everything the request carries: nothing about this server, its version or its people. */
const HEADERS = { accept: 'application/json', 'user-agent': 'twring-selfhost' } as const;

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** major.minor.patch as numbers. */
type Version = readonly [number, number, number];

/** A plain x.y.z version, or undefined. At most 6 digits a part, so a notice stays one short line. */
function parseVersion(text: string): Version | undefined {
  const match = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compared as numbers: 1.0.10 is newer than 1.0.9. */
function isNewer(a: Version, b: Version): boolean {
  for (const i of [0, 1, 2] as const) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** The highest exact version in versions.json; undefined when the file is not one we know. */
function highestVersion(body: unknown): Version | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const images = (body as { images?: unknown }).images;
  if (typeof images !== 'object' || images === null || Array.isArray(images)) return undefined;
  let highest: Version | undefined;
  for (const name of Object.keys(images)) {
    const version = parseVersion(name);
    if (version !== undefined && (highest === undefined || isNewer(version, highest)))
      highest = version;
  }
  return highest;
}

/** The body as text, or undefined once it passes the limit (the rest is never read). */
async function readBounded(response: Response): Promise<string | undefined> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (reader === undefined) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
}

/** The line an admin sees. Built from the version's numbers only, never from the file's text. */
function updateNotice(version: Version): ServiceNotice {
  return serviceNoticeSchema.parse({
    id: `update-${version.join('-')}`,
    text: `Twring ${version.join('.')} is out. On your server, run: twring update`,
    url: GUIDE_URL,
  });
}

export interface UpdateCheck {
  /** The notice for the admins of this server, or undefined while it runs the newest version. */
  notice(): ServiceNotice | undefined;
  /** Ends the timer and any request under way. */
  stop(): void;
}

/**
 * Self-hosted servers only (ADR-071): once a day, looks up whether a newer Twring is published, so
 * the server's admins can be told. It never updates anything. Undefined, with no request ever made,
 * on hosted Twring, on a build that is not an x.y.z release, and with TWRING_UPDATE_CHECK=off.
 * A failed check says nothing and keeps the last answer.
 */
export function startUpdateCheck(
  env: Pick<GatewayEnv, 'TWRING_MODE' | 'TWRING_UPDATE_CHECK' | 'CORD_RELEASE'>,
  deps: { fetch?: typeof fetch; random?: () => number; url?: string } = {},
): UpdateCheck | undefined {
  const running = parseVersion(env.CORD_RELEASE);
  if (env.TWRING_MODE !== 'selfhost' || env.TWRING_UPDATE_CHECK === 'off' || running === undefined)
    return undefined;
  const fetchFn = deps.fetch ?? fetch;
  const random = deps.random ?? Math.random;
  const stopped = new AbortController();
  let notice: ServiceNotice | undefined;
  let timer: NodeJS.Timeout;

  const check = async (): Promise<void> => {
    try {
      const response = await fetchFn(deps.url ?? VERSIONS_URL, {
        headers: HEADERS,
        redirect: 'error',
        signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const text = await readBounded(response);
      const newest = text === undefined ? undefined : highestVersion(JSON.parse(text));
      if (newest === undefined) return;
      notice = isNewer(newest, running) ? updateNotice(newest) : undefined;
    } catch {
      // Offline, too slow, or not the file we expect: tomorrow's check tries again.
    }
  };
  const schedule = (delayMs: number): void => {
    timer = setTimeout(() => {
      void check().finally(() => {
        if (!stopped.signal.aborted) schedule(23 * HOUR_MS + random() * 2 * HOUR_MS);
      });
    }, delayMs);
    timer.unref();
  };
  // Spread out, so servers restarted together do not all ask at once, and start-up stays clear.
  schedule(MINUTE_MS + random() * 9 * MINUTE_MS);

  return {
    notice: () => notice,
    stop: () => {
      stopped.abort();
      clearTimeout(timer);
    },
  };
}
