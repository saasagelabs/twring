import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

import { loadGatewayEnv } from '@twring/config/gateway';
import {
  errorResponseSchema,
  identityResponseSchema,
  usernameCheckResponseSchema,
} from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app';
import { AuthError, createRequestAuth } from '../auth';
import { TEST_KEYS } from '../connectors/harness';
import { createLoggerOptions } from '../logger';
import type { PlaceRecord } from '../places/places';
import { MemoryCollection } from '../store/collection';
import { createMemoryStores } from '../store/repositories';

import type { AccountAdminDeps } from './account-admin';
import { IdentityStore } from './identity-store';

const DAY = 24 * 60 * 60_000;
const START = Date.parse('2027-01-01T00:00:00.000Z');

const closers: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()!();
});

/** Holds a deletion half way until `release`; `reached` resolves once it is there. */
function pause() {
  let release = () => {};
  let arrive = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  return {
    reached,
    release: () => release(),
    wait: () => {
      arrive();
      return released;
    },
  };
}

interface Options {
  enabled?: boolean;
  store?: IdentityStore | undefined;
  leftUnread?: boolean;
  /** Hosted, with a place per person: the bearer token is the person's name. */
  places?: MemoryCollection<PlaceRecord>;
  hold?: () => Promise<void>;
  readRatePerMinute?: number;
}

function setup(options: Options = {}) {
  const clock = { at: START };
  const store =
    'store' in options
      ? options.store
      : new IdentityStore(':memory:', {
          hashKey: 'k'.repeat(32),
          now: () => new Date(clock.at),
        });
  const env = loadGatewayEnv(
    gatewayEnvFixture({ ...(options.places && { PLACES_ENABLED: 'true' }) }),
  );
  const lines: string[] = [];
  const errors: Error[] = [];
  let admin: AccountAdminDeps | undefined;
  const app = buildApp({
    env,
    logger: {
      ...createLoggerOptions({ ...env, LOG_LEVEL: 'trace' }),
      stream: { write: (line: string) => void lines.push(line) },
    },
    onError: (error) => void errors.push(error),
    auth: createRequestAuth((request) => {
      const name = /^Bearer (\w+)$/.exec(request.headers.authorization ?? '')?.[1];
      return name === undefined
        ? Promise.reject(new AuthError(401, 'auth_required', 'Sign in.'))
        : Promise.resolve({ id: `uid-${name}`, email: `${name}@example.com` });
    }),
    agents: {
      stores: createMemoryStores(TEST_KEYS),
      policy: { env: 'development' },
      writeRatePerMinute: 100,
    },
    me: { deleteRatePerMinute: 100, accountAdmin: (deps) => void (admin = deps) },
    identity: {
      enabled: options.enabled ?? true,
      store,
      leftUnread: options.leftUnread ?? false,
      readRatePerMinute: options.readRatePerMinute ?? 100,
    },
    ...(options.places && { places: { places: options.places } }),
    ...(options.hold && {
      agentReminder: {
        seen: () => Promise.resolve(),
        deleteAllForUser: () => options.hold!().then(() => 0),
      },
    }),
  });
  closers.push(
    () => store?.close(),
    () => app.close(),
  );
  const as = (user: string) => {
    const headers = { authorization: `Bearer ${user}` };
    return {
      identity: () => app.inject({ method: 'GET', url: '/v1/me/identity', headers }),
      check: (username: unknown) =>
        app.inject({
          method: 'POST',
          url: '/v1/me/username/check',
          headers,
          payload: { username },
        }),
      put: (username: unknown) =>
        app.inject({ method: 'PUT', url: '/v1/me/username', headers, payload: { username } }),
      deleteData: (scope = '') =>
        app.inject({ method: 'DELETE', url: `/v1/me/data${scope}`, headers }),
    };
  };
  return { app, store: store!, clock, as, lines, errors, admin: () => admin! };
}

const error = (response: { json: () => unknown }) =>
  errorResponseSchema.parse(response.json()).error;

describe('Twring ID and username routes', () => {
  it('the first read makes a Twring ID, and later reads give the same one', async () => {
    const { as } = setup();
    const first = await as('ann').identity();
    expect(first.statusCode).toBe(200);
    const body = identityResponseSchema.parse(first.json());
    expect(body).toMatchObject({ username: null, username_change_at: null });
    expect(Object.keys(first.json<object>()).sort()).toEqual([
      'twring_id',
      'username',
      'username_change_at',
      'username_correction_until',
    ]);
    expect((await as('ann').identity()).json()).toEqual(body);
    expect((await as('bob').identity()).json<{ twring_id: string }>().twring_id).not.toBe(
      body.twring_id,
    );
  });

  it('saves a name as it is stored, and again without restarting the 30 days', async () => {
    const { as, clock } = setup();
    const saved = await as('ann').put('  John.Doe ');
    expect(saved.statusCode).toBe(200);
    expect(identityResponseSchema.parse(saved.json())).toMatchObject({
      username: 'john.doe',
      username_change_at: null,
      username_correction_until: '2027-01-02T00:00:00.000Z',
    });
    clock.at += DAY;
    const again = await as('ann').put('john.doe');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      username: 'john.doe',
      username_change_at: '2027-01-31T00:00:00.000Z',
      username_correction_until: null,
    });
  });

  it('a mistyped first name can be put right once within a day', async () => {
    const { as } = setup();
    await as('ann').put('jonh');
    expect((await as('ann').put('john')).json()).toMatchObject({
      username: 'john',
      username_change_at: '2027-01-31T00:00:00.000Z',
      username_correction_until: null,
    });
    expect((await as('ann').put('johnny')).statusCode).toBe(429);
    expect((await as('bob').check('jonh')).json()).toEqual({ status: 'available' });
  });

  it('a second change within 30 days says when, and works then', async () => {
    const { as, clock } = setup();
    await as('ann').put('ann');
    clock.at += DAY;
    const soon = await as('ann').put('anna');
    expect(soon.statusCode).toBe(429);
    expect(error(soon)).toMatchObject({
      code: 'username_change_too_soon',
      resets_at: '2027-01-31T00:00:00.000Z',
    });
    clock.at += 29 * DAY;
    expect((await as('ann').put('anna')).statusCode).toBe(200);
  });

  it('answers the same for a name in use, reserved, left or from a deleted account', async () => {
    const { as, store, clock } = setup();
    store.claim('uid-ann', 'left');
    store.claim('uid-carol', 'gone');
    store.forget('uid-carol');
    clock.at += 30 * DAY;
    store.claim('uid-ann', 'used');
    for (const name of ['used', 'u.sed', 'admin', 'left', 'gone']) {
      const checked = usernameCheckResponseSchema.parse((await as('bob').check(name)).json());
      expect(checked.status, name).toBe('taken');
      // A reserved name gets none: a number after it is reserved too.
      expect(checked.suggestions, name).toHaveLength(name === 'admin' ? 0 : 3);
    }
    for (const name of ['used', 'admin', 'left', 'gone']) {
      const refused = await as('bob').put(name);
      expect(refused.statusCode, name).toBe(409);
      expect(error(refused)).toMatchObject({
        code: 'username_taken',
        message: 'Someone already has that name.',
      });
    }
  });

  it('checks: free, not valid, and the name that is already mine', async () => {
    const { as } = setup();
    await as('ann').put('ann');
    expect((await as('ann').check('ann')).json()).toEqual({ status: 'available' });
    expect((await as('bob').check('bobby')).json()).toEqual({ status: 'available' });
    for (const name of ['a', 'a.b', 'john doe', 'j\u043ehn', ''])
      expect((await as('bob').check(name)).json()).toEqual({ status: 'invalid' });
  });

  it('suggestions come from the typed name, never the email', async () => {
    const { as } = setup();
    await as('ann').put('sunny');
    const { suggestions } = usernameCheckResponseSchema.parse(
      (await as('secretmail').check('sunny')).json(),
    );
    for (const name of suggestions!) {
      expect(name).toMatch(/^sunny\d+$/);
      expect((await as('bob').check(name)).json()).toEqual({ status: 'available' });
    }
  });

  it('a free check promises nothing: the name can go to someone else before the save', async () => {
    const { as } = setup();
    expect((await as('bob').check('ann')).json()).toEqual({ status: 'available' });
    const saves = await Promise.all([as('ann').put('ann'), as('bob').put('a_nn')]);
    expect(saves.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('refuses a bad name and a bad body', async () => {
    const { app, as, store } = setup();
    const bad = await as('ann').put('a b');
    expect(bad.statusCode).toBe(400);
    expect(error(bad).code).toBe('username_invalid');
    const headers = { authorization: 'Bearer bob' };
    for (const payload of [{}, { username: 7 }, { username: 'bob', user_id: 'uid-ann' }]) {
      for (const [method, url] of [
        ['PUT', '/v1/me/username'],
        ['POST', '/v1/me/username/check'],
      ] as const) {
        const response = await app.inject({ method, url, headers, payload });
        expect(response.statusCode).toBe(400);
        expect(error(response).code).toBe('invalid_request');
      }
    }
    const big = await as('carol').put('a'.repeat(2000));
    expect(big.statusCode).toBe(413);
    expect(store.get('uid-ann')).toBeUndefined();
    expect(store.get('uid-bob')).toBeUndefined();
  });

  it('needs sign-in', async () => {
    const { app } = setup();
    for (const [method, url] of [
      ['GET', '/v1/me/identity'],
      ['POST', '/v1/me/username/check'],
      ['PUT', '/v1/me/username'],
    ] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode).toBe(401);
      expect(error(response).code).toBe('auth_required');
    }
  });

  it('limits each person: reads, 20 checks a minute, 200 a day, 5 saves an hour', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const { as } = setup({ readRatePerMinute: 2 });
    const codes = async (times: number, run: () => Promise<{ statusCode: number }>) => {
      const seen: number[] = [];
      for (let i = 0; i < times; i += 1) seen.push((await run()).statusCode);
      return seen;
    };
    expect(await codes(3, as('ann').identity)).toEqual([200, 200, 429]);
    const saves = await codes(6, () => as('ann').put('ann'));
    expect(saves).toEqual([200, 200, 200, 200, 200, 429]);
    expect(error(await as('ann').put('ann')).code).toBe('rate_limited');
    let allowed = 0;
    for (let minute = 0; minute < 11; minute += 1) {
      const seen = await codes(21, () => as('ann').check('bob'));
      expect(seen[20]).toBe(429);
      allowed += seen.filter((code) => code === 200).length;
      vi.advanceTimersByTime(60_000);
    }
    expect(allowed).toBe(200);
    expect((await as('bob').check('bob')).statusCode).toBe(200);
  });

  it('switched off: 404, and nothing is stored', async () => {
    const { as, store } = setup({ enabled: false });
    for (const response of [
      await as('ann').identity(),
      await as('ann').check('ann'),
      await as('ann').put('ann'),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(error(response).code).toBe('not_found');
    }
    expect(store.get('uid-ann')).toBeUndefined();
  });

  it('a file that could not be opened: 503, and the rest of the gateway works', async () => {
    const { app, as } = setup({ store: undefined });
    for (const response of [
      await as('ann').identity(),
      await as('ann').check('ann'),
      await as('ann').put('ann'),
    ]) {
      expect(response.statusCode).toBe(503);
      expect(error(response).code).toBe('service_unavailable');
    }
    expect((await app.inject('/health/live')).statusCode).toBe(200);
  });

  it('a file that breaks later: 503, logged without what was asked', async () => {
    const { as, store, lines } = setup();
    vi.spyOn(store, 'claim').mockImplementation(() => {
      throw new Error('disk I/O error near findable-name');
    });
    expect((await as('ann').put('findable-name'.replace('-', '_'))).statusCode).toBe(503);
    expect(lines.join('')).toContain('identity_store_failed');
    expect(lines.join('')).not.toContain('findable');
  });

  it('logs no username, Twring ID or account id', async () => {
    const { as, store, lines } = setup();
    await as('ann').identity();
    await as('ann').put('findable.name');
    await as('ann').put('findable.other');
    await as('bob').check('findable_name');
    await as('bob').put('findable_name');
    const { twringId } = store.get('uid-ann')!;
    await as('ann').deleteData('?scope=account');
    const text = lines.join('');
    expect(text).toContain('username_saved');
    expect(text).toContain('/v1/me/username/check');
    for (const secret of ['findable', twringId, 'uid-', '@example.com'])
      expect(text).not.toContain(secret);
  });
});

describe('deletion', () => {
  it('Delete my data keeps the Twring ID and username', async () => {
    const { as } = setup();
    const before = (await as('ann').put('ann')).json<object>();
    expect((await as('ann').deleteData()).statusCode).toBe(200);
    expect((await as('ann').identity()).json()).toEqual(before);
  });

  it('Delete account removes them; signing up again gives a new code and not the name', async () => {
    const { as, clock, lines } = setup();
    await as('ann').put('first');
    clock.at += 30 * DAY;
    const before = (await as('ann').put('second')).json<{ twring_id: string }>();
    clock.at += 10 * DAY;
    expect((await as('ann').deleteData('?scope=account')).statusCode).toBe(200);
    expect(lines.join('')).toContain('"identities":1');
    const after = (await as('ann').identity()).json<{ twring_id: string; username: null }>();
    expect(after.twring_id).not.toBe(before.twring_id);
    expect(after.username).toBeNull();
    for (const name of ['first', 'second'])
      for (const user of ['ann', 'bob'])
        expect((await as(user).check(name)).json()).toMatchObject({ status: 'taken' });
    clock.at += 355 * DAY;
    expect((await as('bob').check('first')).json()).toEqual({ status: 'available' });
    expect((await as('bob').check('second')).json()).toMatchObject({ status: 'taken' });
    clock.at += 10 * DAY;
    expect((await as('bob').check('second')).json()).toEqual({ status: 'available' });
  });

  it('with the flag off, Delete account still removes the person from the file', async () => {
    const { as, store } = setup({ enabled: false });
    store.claim('uid-ann', 'ann');
    expect((await as('ann').deleteData('?scope=account')).statusCode).toBe(200);
    expect(store.get('uid-ann')).toBeUndefined();
    expect(store.isAvailable('uid-bob', 'ann')).toBe(false);
  });

  it('Delete account fails, to be repeated, when the names cannot be removed', async () => {
    const places = new MemoryCollection<PlaceRecord>();
    await join(places, 'ann');
    const { as, errors } = setup({ store: undefined, places });
    expect((await as('ann').deleteData('?scope=account')).statusCode).toBe(500);
    expect(errors).toHaveLength(1);
    expect(await places.read()).toHaveLength(1);
    // Delete my data does not touch them.
    expect((await as('ann').deleteData()).statusCode).toBe(200);
    // With the flag off it still fails while a file with names in it cannot be read.
    const unread = setup({ store: undefined, enabled: false, leftUnread: true });
    expect((await unread.as('ann').deleteData('?scope=account')).statusCode).toBe(500);
    const never = setup({ store: undefined, enabled: false });
    expect((await never.as('ann').deleteData('?scope=account')).statusCode).toBe(200);
  });

  it('a Delete account that cannot remove the names removes nothing else first', async () => {
    let swept = false;
    const { as } = setup({
      store: undefined,
      hold: () => {
        swept = true;
        return Promise.resolve();
      },
    });
    expect((await as('ann').deleteData('?scope=account')).statusCode).toBe(500);
    expect(swept).toBe(false);
  });

  it.each(['', '?scope=account'])(
    'a read or save while a deletion (%j) runs is refused and leaves no row',
    async (scope) => {
      const gate = pause();
      const { as, store } = setup({ hold: gate.wait });
      const deleting = as('ann').deleteData(scope);
      await gate.reached;
      expect((await as('ann').identity()).statusCode).toBe(503);
      expect((await as('ann').put('ann')).statusCode).toBe(503);
      expect((await as('bob').put('bob')).statusCode).toBe(200);
      gate.release();
      expect((await deleting).statusCode).toBe(200);
      expect(store.get('uid-ann')).toBeUndefined();
      expect((await as('ann').identity()).statusCode).toBe(200);
    },
  );

  it.each(['before', 'during'])(
    'a save that started %s a Delete account and arrives after it leaves no row',
    async (when) => {
      const places = new MemoryCollection<PlaceRecord>();
      await join(places, 'ann');
      const gate = pause();
      const { app, as, store } = setup({ places, hold: gate.wait });
      await app.listen({ host: '127.0.0.1', port: 0 });

      const startDelete = async () => {
        const response = as('ann').deleteData('?scope=account');
        await gate.reached;
        return { response };
      };
      const early = when === 'during' ? await startDelete() : undefined;
      // The headers and half the body go first: past sign-in and the gate, waiting for the rest.
      const body = JSON.stringify({ username: 'ann' });
      let gatePassed = () => {};
      const passed = new Promise<void>((resolve) => (gatePassed = resolve));
      const read = places.read.bind(places);
      vi.spyOn(places, 'read').mockImplementation(async () => {
        const rows = await read();
        gatePassed();
        return rows;
      });
      const answer = new Promise<number>((resolve, reject) => {
        const slow = httpRequest(
          {
            port: (app.server.address() as AddressInfo).port,
            host: '127.0.0.1',
            method: 'PUT',
            path: '/v1/me/username',
            headers: {
              authorization: 'Bearer ann',
              'content-type': 'application/json',
              'content-length': body.length,
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        slow.on('error', reject);
        slow.write(body.slice(0, 5));
        void passed
          .then(async () => {
            const { response } = early ?? (await startDelete());
            gate.release();
            expect((await response).statusCode).toBe(200);
            slow.end(body.slice(5));
          })
          .catch(reject);
      });
      expect(await answer).toBe(503);
      expect(store.get('uid-ann')).toBeUndefined();
      // Later requests have no place, so the gate refuses them.
      expect((await as('ann').identity()).statusCode).toBe(403);
      expect(store.get('uid-ann')).toBeUndefined();
    },
  );

  it('after an operator deletion a token still valid cannot make a new row', async () => {
    const places = new MemoryCollection<PlaceRecord>();
    await join(places, 'ann');
    const { as, admin, store } = setup({ places });
    await as('ann').put('ann');
    const { deleter, deletions, identity } = admin();
    expect(identity?.resolveUsername('ann')).toEqual({ userId: 'uid-ann', old: false });
    await deleter('uid-ann', pino({ level: 'silent' }), { account: true, email: undefined });
    deletions.markDeleted('uid-ann');
    // Even with a place again, as a store reviewer always has.
    await join(places, 'ann');
    expect((await as('ann').identity()).statusCode).toBe(503);
    expect(store.get('uid-ann')).toBeUndefined();
  });
});

function join(places: MemoryCollection<PlaceRecord>, name: string): Promise<void> {
  return places.update((items) => ({
    items: [
      ...items,
      {
        user_id: `uid-${name}`,
        email: `${name}@example.com`,
        joined_at: '2026-12-01T00:00:00.000Z',
        via: 'app' as const,
      },
    ],
    result: undefined,
  }));
}
