import { spawn } from 'node:child_process';
import { lstat, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';

import { runAdminCli } from '../admin-cli';
import { createPlaceService, type PlaceRecord } from '../places/places';
import { MemoryCollection } from '../store/collection';
import { createMemoryStores } from '../store/repositories';

import { buildAccountAdminServer, startAccountAdminSocket } from './account-admin';
import { IdentityStore } from './identity-store';
import { createUserDataDeleter } from './routes';
import { UserDeletions } from './user-deletions';

const keys = { currentVersion: 1, keys: new Map([[1, Buffer.alloc(32, 3).toString('base64')]]) };
interface Reply {
  error: { code: string };
  deleted: Record<string, number>;
  remaining: Record<string, number>;
  live_calls_ended: number;
  accounts: unknown[];
}
const log = pino({ level: 'silent' });
const windows = process.platform === 'win32';
let seq = 0;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function socketPath(): Promise<string> {
  seq += 1;
  if (windows) return `\\\\.\\pipe\\twring-acct-test-${process.pid}-${seq}`;
  const dir = await mkdtemp(join(tmpdir(), 'acct-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'a.sock');
}

async function setup(options: { live?: number; identity?: IdentityStore } = {}) {
  const stores = createMemoryStores(keys);
  const places = new MemoryCollection<PlaceRecord>();
  await places.update(() => ({
    items: [
      {
        user_id: 'u1',
        email: 'ann@example.com',
        joined_at: '2026-12-01T00:00:00.000Z',
        via: 'app',
      },
      {
        user_id: 'u2',
        email: 'bob@example.com',
        joined_at: '2026-12-02T00:00:00.000Z',
        via: 'app',
      },
    ],
    result: undefined,
  }));
  const now = new Date().toISOString();
  await stores.agents.create({
    id: 'agt_aaaaaaaaaaaaaaaaaaaa',
    user_id: 'u1',
    name: 'Agent',
    protocol: 'cord-rest',
    endpoint_url: 'https://example.com/agent',
    voice_id: 'flux-haley-en',
    status: 'ready',
    created_at: now,
    updated_at: now,
  });
  let live = options.live ?? 0;
  const ended: string[] = [];
  const deletions = new UserDeletions();
  const deleter = createUserDataDeleter({
    stores,
    deletions,
    deleteRatePerMinute: 10,
    ...(options.identity && { identity: options.identity }),
    places: createPlaceService({ places, limit: { read: () => Promise.resolve(null) } }),
    liveCalls: {
      endCallsForUser: (userId) => {
        ended.push(userId);
        const n = live;
        live = 0;
        return Promise.resolve(n);
      },
    },
  });
  const app = buildAccountAdminServer(
    {
      places,
      deleter,
      deletions,
      liveCalls: { liveCallCount: () => live },
      ...(options.identity && { identity: options.identity }),
      counts: async (userId) => ({ agents: (await stores.agents.list(userId)).length }),
    },
    log,
  );
  cleanup.push(() => app.close());
  const post = (url: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url, payload });
  return { app, stores, places, post, ended, deletions };
}

describe('account admin routes', () => {
  it('find lists matching accounts with counts, case-insensitive, without names or emails', async () => {
    const { post } = await setup();
    const res = await post('/accounts/find', { email: '  ANN@example.com ' });
    expect(res.statusCode).toBe(200);
    expect(res.json<Reply>()).toEqual({
      accounts: [
        {
          user_id: 'u1',
          joined_at: '2026-12-01T00:00:00.000Z',
          live_calls: 0,
          counts: { agents: 1 },
        },
      ],
    });
    expect(res.body).not.toContain('Agent');
  });

  it('rejects unknown fields and bad emails with invalid_request', async () => {
    const { post } = await setup();
    expect((await post('/accounts/find', { email: 'x' })).json<Reply>().error.code).toBe(
      'invalid_request',
    );
    const extra = await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com', x: 1 });
    expect(extra.json<Reply>().error.code).toBe('invalid_request');
  });

  it('a delete that fails part way answers internal, logs no email, and can be repeated', async () => {
    const { places, deletions } = await setup();
    const lines: string[] = [];
    let calls = 0;
    const app = buildAccountAdminServer(
      {
        places,
        deletions,
        deleter: () => {
          calls += 1;
          return Promise.reject(new Error('disk full'));
        },
        counts: () => Promise.resolve({}),
      },
      pino({ level: 'info' }, { write: (line: string) => void lines.push(line) }),
    );
    cleanup.push(() => app.close());
    const payload = { user_id: 'u1', email: 'ann@example.com' };
    for (let i = 0; i < 2; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/accounts/delete', payload });
      expect(res.statusCode).toBe(500);
      expect(res.json<Reply>().error.code).toBe('internal');
      expect(res.body).not.toContain('disk full');
    }
    expect(calls).toBe(2);
    expect(deletions.recentlyDeleted('u1')).toBe(false);
    expect(lines.join('')).toContain('account_admin_failed');
    expect(lines.join('')).not.toContain('ann@example.com');
  });

  it('deletes the person with the app sequence and reports what is left', async () => {
    const { post, stores, places, deletions } = await setup();
    const res = await post('/accounts/delete', { user_id: 'u1', email: 'Ann@Example.com' });
    expect(res.statusCode).toBe(200);
    // A still-valid access token must not bring the account back (ADR-058).
    expect(deletions.recentlyDeleted('u1')).toBe(true);
    expect(deletions.recentlyDeleted('u2')).toBe(false);
    const body = res.json<Reply>();
    expect(body.deleted.agents).toBe(1);
    expect(body.remaining).toEqual({ agents: 0, places: 0 });
    expect(await stores.agents.list('u1')).toEqual([]);
    expect((await places.read()).map((r) => r.user_id)).toEqual(['u2']);
  });

  it('refuses when user id and email do not belong to one place', async () => {
    const { post, stores } = await setup();
    const res = await post('/accounts/delete', { user_id: 'u1', email: 'bob@example.com' });
    expect(res.statusCode).toBe(404);
    expect(res.json<Reply>().error.code).toBe('place_not_found');
    expect(await stores.agents.list('u1')).toHaveLength(1);
  });

  it('refuses a person on a live call unless end_live_calls is set', async () => {
    const { post, ended } = await setup({ live: 1 });
    const refused = await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com' });
    expect(refused.json<Reply>().error.code).toBe('live_call');
    expect(ended).toEqual([]);
    const ok = await post('/accounts/delete', {
      user_id: 'u1',
      email: 'ann@example.com',
      end_live_calls: true,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<Reply>().live_calls_ended).toBe(1);
  });

  it('a repeat after the place is gone needs allow_missing_place and is safe', async () => {
    const { post } = await setup();
    await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com' });
    const again = await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com' });
    expect(again.json<Reply>().error.code).toBe('place_not_found');
    const retry = await post('/accounts/delete', {
      user_id: 'u1',
      email: 'ann@example.com',
      allow_missing_place: true,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json<Reply>().deleted.agents).toBe(0);
  });

  it('allow_missing_place never deletes another person whose place still exists', async () => {
    const { post, stores, places } = await setup();
    // u1 still has a place (ann); the operator mistypes bob's email and forces the retry flag.
    const res = await post('/accounts/delete', {
      user_id: 'u1',
      email: 'bob@example.com',
      allow_missing_place: true,
    });
    expect(res.json<Reply>().error?.code).toBe('place_not_found');
    expect(await stores.agents.list('u1')).toHaveLength(1);
    expect((await places.read()).map((r) => r.user_id)).toEqual(['u1', 'u2']);
  });

  it('refuses while a delete of the same person is running', async () => {
    const { post, deletions } = await setup();
    deletions.begin('u1');
    const res = await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com' });
    expect(res.json<Reply>().error.code).toBe('delete_in_progress');
    deletions.end('u1');
  });
});

describe('finding an account by Twring ID or username (ADR-066)', () => {
  const START = Date.parse('2027-01-01T00:00:00.000Z');
  const DAY = 24 * 60 * 60_000;
  function identities() {
    const clock = { at: START };
    const store = new IdentityStore(':memory:', {
      hashKey: 'k'.repeat(32),
      now: () => new Date(clock.at),
    });
    cleanup.push(() => Promise.resolve(store.close()));
    return { store, clock };
  }
  const ANN = { user_id: 'u1', joined_at: '2026-12-01T00:00:00.000Z', live_calls: 0 };

  it('finds the same account by email, code or name, with both fields', async () => {
    const { store } = identities();
    store.claim('u1', 'john.doe');
    const { twringId } = store.get('u1')!;
    const { post } = await setup({ identity: store });
    const expected = {
      accounts: [{ ...ANN, twring_id: twringId, username: 'john.doe', counts: { agents: 1 } }],
    };
    for (const by of [
      { email: 'ann@example.com' },
      { twring_id: twringId },
      { twring_id: twringId.toLowerCase().replaceAll('-', '').replaceAll('0', 'o') },
      { username: ' @John_Doe ' },
    ])
      expect((await post('/accounts/find', by)).json(), JSON.stringify(by)).toEqual(expected);
  });

  it('looking up never gives anyone a Twring ID', async () => {
    const { store } = identities();
    const { post } = await setup({ identity: store });
    const res = await post('/accounts/find', { email: 'ann@example.com' });
    expect(res.json<Reply>().accounts).toEqual([
      { ...ANN, twring_id: null, username: null, counts: { agents: 1 } },
    ]);
    expect(store.get('u1')).toBeUndefined();
  });

  it('an old name finds the person and says it is old', async () => {
    const { store, clock } = identities();
    store.claim('u1', 'john.doe');
    clock.at += 30 * DAY;
    store.claim('u1', 'ann');
    const { post } = await setup({ identity: store });
    const find = async (username: string) =>
      (await post('/accounts/find', { username })).json<Reply>().accounts;
    expect(await find('johndoe')).toMatchObject([
      { user_id: 'u1', username: 'ann', matched_old_username: true },
    ]);
    expect((await find('ann'))[0]).not.toHaveProperty('matched_old_username');
    expect(await find('nobody')).toEqual([]);
  });

  it('an account with no place left is still found, and nothing is after its deletion', async () => {
    const { store } = identities();
    store.claim('u9', 'niner');
    const { post } = await setup({ identity: store });
    expect(
      (await post('/accounts/find', { username: 'niner' })).json<Reply>().accounts,
    ).toMatchObject([{ user_id: 'u9', joined_at: null, username: 'niner' }]);

    store.claim('u1', 'ann');
    const { twringId } = store.get('u1')!;
    const deleted = await post('/accounts/delete', { user_id: 'u1', email: 'ann@example.com' });
    expect(deleted.statusCode).toBe(200);
    expect(store.get('u1')).toBeUndefined();
    expect(store.claim('u2', 'ann')).toEqual({ ok: false, reason: 'taken' });
    for (const by of [{ username: 'ann' }, { twring_id: twringId }])
      expect((await post('/accounts/find', by)).json()).toEqual({ accounts: [] });
  });

  it('refuses a bad code or name, or two ways at once', async () => {
    const { post } = await setup({ identity: identities().store });
    for (const by of [
      { twring_id: 'TW-1' },
      { username: 'a' },
      { username: 'ann', email: 'ann@example.com' },
      {},
    ])
      expect((await post('/accounts/find', by)).json<Reply>().error.code).toBe('invalid_request');
  });

  it("while they are off, says so, and the email still works with today's answer", async () => {
    const { post } = await setup();
    const res = await post('/accounts/find', { username: 'ann' });
    expect(res.statusCode).toBe(503);
    expect(res.json<Reply>().error.code).toBe('identity_unavailable');
    const byEmail = await post('/accounts/find', { email: 'ann@example.com' });
    expect(byEmail.json<Reply>().accounts).toEqual([{ ...ANN, counts: { agents: 1 } }]);
  });

  it('the CLI finds by code and by name, and shows how when a value is missing', async () => {
    const { store } = identities();
    store.claim('u1', 'ann');
    const { app } = await setup({ identity: store });
    const path = await socketPath();
    expect(await startAccountAdminSocket(app, path, log)).toBe(true);
    const run = async (...argv: string[]) => {
      const lines: string[] = [];
      const code = await runAdminCli(argv, {
        token: undefined,
        env: { ACCOUNT_ADMIN_SOCKET: path },
        out: (text) => void lines.push(text),
      });
      return { code, text: lines.join('\n') };
    };
    for (const argv of [
      ['--twring-id', store.get('u1')!.twringId],
      ['--username', 'ann'],
    ]) {
      const found = await run('account:find', ...argv);
      expect(found.code).toBe(0);
      expect(JSON.parse(found.text)).toMatchObject({ accounts: [{ user_id: 'u1' }] });
    }
    expect((await run('account:find', '--username', 'a')).code).toBe(1);
    for (const argv of [
      ['account:find', '--username'],
      ['account:find', '--twring-id', 'a', 'b'],
      ['account:delete', '--username', 'ann', '--yes'],
    ]) {
      const refused = await run(...argv);
      expect(refused.code).toBe(2);
      expect(refused.text).toContain('Usage:');
    }
  });
});

describe('account admin socket', () => {
  it('listens, sets mode 0600, and the CLI finds and deletes through it', async () => {
    const { app, stores } = await setup();
    const path = await socketPath();
    expect(await startAccountAdminSocket(app, path, log)).toBe(true);
    if (!windows) expect((await stat(path)).mode & 0o777).toBe(0o600);
    const lines: string[] = [];
    const env = { ACCOUNT_ADMIN_SOCKET: path };
    const deps = { token: undefined, env, out: (t: string) => lines.push(t) };
    expect(await runAdminCli(['account:find', 'ann@example.com'], deps)).toBe(0);
    expect(lines[0]).toContain('"user_id":"u1"');

    // Without --yes nothing is deleted and the exit is non-zero.
    expect(await runAdminCli(['account:delete', 'ann@example.com', '--user', 'u1'], deps)).toBe(1);
    expect(await stores.agents.list('u1')).toHaveLength(1);

    lines.length = 0;
    const code = await runAdminCli(
      ['account:delete', 'ann@example.com', '--user', 'u1', '--yes'],
      deps,
    );
    expect(code).toBe(0);
    expect(await stores.agents.list('u1')).toEqual([]);
    expect(lines.join('\n')).toContain('Supabase auth user');
  });

  it('the CLI explains a missing socket and an unset variable', async () => {
    const lines: string[] = [];
    const out = (t: string) => lines.push(t);
    expect(
      await runAdminCli(['account:find', 'a@example.com'], { token: undefined, env: {}, out }),
    ).toBe(2);
    const path = await socketPath();
    const env = { ACCOUNT_ADMIN_SOCKET: path };
    expect(
      await runAdminCli(['account:find', 'a@example.com'], { token: undefined, env, out }),
    ).toBe(3);
    expect(lines.join('\n')).toContain('No account socket');
  });

  it('a failure to listen resolves false instead of throwing', async () => {
    const { app } = await setup();
    const path = windows ? '\\\\.\\pipe\\' : '/nonexistent-dir-twring/a.sock';
    expect(await startAccountAdminSocket(app, path, log)).toBe(false);
  });

  it.skipIf(windows)('removes a stale socket file nobody answers on', async () => {
    const path = await socketPath();
    // A clean close unlinks the file, so leave one behind the way a crash does: SIGKILL.
    const child = spawn(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`,
    ]);
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect((await lstat(path)).isSocket()).toBe(true);
    const { app } = await setup();
    expect(await startAccountAdminSocket(app, path, log)).toBe(true);
  });

  it.skipIf(windows)('refuses a path that answers, and leaves a regular file alone', async () => {
    const busy = await socketPath();
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(busy, resolve));
    cleanup.push(() => new Promise((resolve) => other.close(resolve)));
    const first = await setup();
    expect(await startAccountAdminSocket(first.app, busy, log)).toBe(false);

    const file = await socketPath();
    await writeFile(file, 'keep me');
    const second = await setup();
    expect(await startAccountAdminSocket(second.app, file, log)).toBe(false);
    expect((await stat(file)).isFile()).toBe(true);
  });
});

it('one email under two account ids: find lists both, and each can be deleted', async () => {
  const { post, places } = await setup();
  await places.update((items) => ({
    items: [...items, { ...items[0]!, user_id: 'u9' }],
    result: undefined,
  }));
  const found = await post('/accounts/find', { email: 'ann@example.com' });
  expect(found.json<{ accounts: { user_id: string }[] }>().accounts.map((a) => a.user_id)).toEqual([
    'u1',
    'u9',
  ]);
  const second = await post('/accounts/delete', { user_id: 'u9', email: 'ann@example.com' });
  expect(second.statusCode).toBe(200);
  const first = await post('/accounts/delete', {
    user_id: 'u1',
    email: 'ann@example.com',
    allow_missing_place: true,
  });
  expect(first.statusCode).toBe(200);
  expect((await places.read()).map((p) => p.user_id)).toEqual(['u2']);
});
