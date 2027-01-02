import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { loadGatewayEnv } from '@twring/config/gateway';
import { meNoticeSchema } from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startUpdateCheck, VERSIONS_URL, type UpdateCheck } from './update-check';

const HOUR = 3_600_000;
const DIGEST = `sha256:${'a'.repeat(64)}`;
const ON = {
  TWRING_MODE: 'selfhost',
  TWRING_UPDATE_CHECK: 'on',
  CORD_RELEASE: '1.0.5',
} as const;

const checks: (UpdateCheck | undefined)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const check of checks.splice(0)) check?.stop();
  vi.useRealTimers();
});

const list = (...versions: string[]) =>
  JSON.stringify({ images: Object.fromEntries(versions.map((v) => [v, DIGEST])) });

/** A fake twring.com: each answer in turn, the last one again and again. */
function site(...answers: (string | Response | Error)[]) {
  return vi.fn<typeof fetch>(() => {
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(typeof next === 'string' ? new Response(next) : next);
  });
}

function start(fetchFn: typeof fetch, env: Parameters<typeof startUpdateCheck>[0] = ON) {
  const check = startUpdateCheck(env, { fetch: fetchFn, random: () => 0.5 });
  checks.push(check);
  return check;
}

/** The notice after the first check of a server that runs 1.0.5. */
async function after(body: string | Response | Error) {
  const check = start(site(body));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  return check?.notice();
}

describe('startUpdateCheck', () => {
  it('names the newest version, in a notice every released app accepts', async () => {
    const notice = await after(list('1', '1.0.5', '1.0.6', 'latest'));
    expect(notice).toEqual({
      id: 'update-1-0-6',
      text: 'Twring 1.0.6 is out. On your server, run: twring update',
      url: 'https://twring.com/self-hosting/guide/#update',
    });
    expect(meNoticeSchema.parse({ notice }).notice).toEqual(notice);
  });

  it('compares versions as numbers', async () => {
    expect((await after(list('1.0.9', '1.0.10', '1.0.6')))?.id).toBe('update-1-0-10');
    const check = start(site(list('1.0.9')), { ...ON, CORD_RELEASE: '1.0.10' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(check?.notice()).toBeUndefined();
  });

  it('says nothing when only this version or older ones are listed', async () => {
    expect(await after(list('1.0.5', '1.0.4'))).toBeUndefined();
    expect(await after(list('1.0.4', '0.9.99'))).toBeUndefined();
  });

  it('asks the fixed address with exactly two fixed headers, and refuses redirects', async () => {
    const fetchFn = site(list('1.0.6'));
    start(fetchFn);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://twring.com/selfhost/versions.json');
    expect(url).toBe(VERSIONS_URL);
    expect(init).toEqual({
      headers: { accept: 'application/json', 'user-agent': 'twring-selfhost' },
      redirect: 'error',
      signal: expect.any(AbortSignal) as AbortSignal,
    });
  });

  it('first asks 1 to 10 minutes after the start, then about once a day', async () => {
    for (const [random, first] of [
      [0, 60_000],
      [1, 10 * 60_000],
    ] as const) {
      const fetchFn = site(list('1.0.6'));
      checks.push(startUpdateCheck(ON, { fetch: fetchFn, random: () => random }));
      await vi.advanceTimersByTimeAsync(first - 1);
      expect(fetchFn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(22 * HOUR);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    }
  });

  it.each([
    ['markup in a version', list('9.9.9<script>', '<b>9.9.9</b>', '9.9.9\n', ' 9.9.9')],
    ['not exact versions', list('2', 'latest', '9.9', 'v9.9.9', '9.9.9-rc1', '-9.9.9')],
    ['an endless number', list(`9.9.${'9'.repeat(400)}`)],
    ['a list', '[]'],
    ['null', 'null'],
    ['a word', '"9.9.9"'],
    ['no images', '{"kit":"9.9.9"}'],
    ['images as a list', '{"images":["9.9.9"]}'],
    ['images as text', '{"images":"9.9.9"}'],
    ['a web page', '<html>9.9.9</html>'],
    ['nothing', ''],
  ])('shows nothing for %s', async (_, body) => {
    expect(await after(body)).toBeUndefined();
  });

  it('takes nothing but the version from the file', async () => {
    const body = JSON.stringify({ images: { '1.0.6': 'visit evil.example' }, text: 'evil' });
    expect(JSON.stringify(await after(body))).not.toContain('evil');
  });

  it('stops reading at 64 KB', async () => {
    let sent = 0;
    const cancel = vi.fn();
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(32));
      },
      cancel,
    });
    expect(await after(new Response(endless))).toBeUndefined();
    expect(cancel).toHaveBeenCalled();
    expect(sent).toBeLessThan(80 * 1024);
    expect(await after(list('1.0.6') + ' '.repeat(64 * 1024))).toBeUndefined();
  });

  it('twring.com down: no notice and no error, and the last answer stays until the next good one', async () => {
    const check = start(
      site(
        new Error('offline'),
        new Response(list('1.0.6'), { status: 503 }),
        list('1.0.6'),
        new Error('offline'),
        list('1.0.5'),
      ),
    );
    const ids: (string | undefined)[] = [];
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    for (let day = 0; day < 5; day += 1) {
      ids.push(check?.notice()?.id);
      await vi.advanceTimersByTimeAsync(24 * HOUR);
    }
    // The fifth answer lists nothing newer: a release that was taken back is not offered.
    expect(ids).toEqual([undefined, undefined, 'update-1-0-6', 'update-1-0-6', undefined]);
  });

  it.each([
    ['switched off', { ...ON, TWRING_UPDATE_CHECK: 'off' as const }],
    ['a development build', { ...ON, CORD_RELEASE: 'dev' }],
    ['a commit build', { ...ON, CORD_RELEASE: '9702aa8e' }],
    ['a release candidate', { ...ON, CORD_RELEASE: '1.0.5-rc1' }],
  ])('%s: never asks', async (_, env) => {
    const fetchFn = site(list('1.0.6'));
    expect(start(fetchFn, env)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['staging', 'production'])("Twring's own %s server never asks", async (name) => {
    const example = readFileSync(new URL(`../../.env.${name}.example`, import.meta.url), 'utf8');
    expect(example).toMatch(new RegExp(`^CORD_ENV=${name}$`, 'm'));
    expect(example).not.toMatch(/^\s*TWRING_MODE=/m);
    const env = loadGatewayEnv(
      gatewayEnvFixture({ CORD_RELEASE: '1.0.5', TWRING_UPDATE_CHECK: 'on' }),
    );
    expect(env.TWRING_MODE).toBe('hosted');
    const fetchFn = site(list('1.0.6'));
    expect(start(fetchFn, env)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('stop ends the timer and the request under way', async () => {
    const waiting = start(site(list('1.0.6')));
    waiting?.stop();
    expect(vi.getTimerCount()).toBe(0);

    let signal: AbortSignal | null | undefined;
    const fetchFn = vi.fn<typeof fetch>((_, init) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const asking = start(fetchFn);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(signal?.aborted).toBe(false);
    asking?.stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('its timer does not hold the process open', () => {
    vi.useRealTimers();
    const set = vi.spyOn(globalThis, 'setTimeout');
    start(site(list('1.0.6')));
    expect((set.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    set.mockRestore();
  });
});

describe('over a real connection', () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  async function serve(handler: RequestListener): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/versions.json`;
  }

  /** Runs the first check with the real fetch, and waits for it to end. */
  async function ask(url: string) {
    let finish = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const spied: typeof fetch = async (input, init) => {
      try {
        return await fetch(input, init);
      } finally {
        finish();
      }
    };
    const check = startUpdateCheck(ON, { fetch: spied, random: () => 0, url });
    checks.push(check);
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
    await done;
    return check;
  }

  it('sends nothing that names the server; Node adds only its own fixed headers', async () => {
    let seen: Record<string, unknown> = {};
    let path = '';
    const url = await serve((request, response) => {
      seen = request.headers;
      path = request.url ?? '';
      response.end(list('1.0.6'));
    });
    const check = await ask(url);
    await vi.waitFor(() => expect(check?.notice()?.id).toBe('update-1-0-6'));
    expect(path).toBe('/versions.json');
    expect(seen).toEqual({
      host: new URL(url).host,
      connection: 'keep-alive',
      accept: 'application/json',
      'user-agent': 'twring-selfhost',
      'accept-language': '*',
      'sec-fetch-mode': 'cors',
      'accept-encoding': 'gzip, deflate',
    });
  });

  it('does not follow a redirect', async () => {
    let followed = false;
    const url = await serve((request, response) => {
      if (request.url === '/elsewhere') {
        followed = true;
        response.end(list('1.0.6'));
        return;
      }
      response.writeHead(302, { location: '/elsewhere' }).end();
    });
    const check = await ask(url);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(followed).toBe(false);
    expect(check?.notice()).toBeUndefined();
  });
});
