import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

import { twringIdSchema, usernameKey } from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { identityHash } from '../billing/identity';

import { IdentityStore, openIdentityStore } from './identity-store';

const KEY = 'k'.repeat(32);
const DAY = 24 * 60 * 60_000;
const START = Date.parse('2027-01-01T00:00:00.000Z');

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function file(): string {
  const dir = mkdtempSync(join(tmpdir(), 'identity-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'identity.db');
}

function setup(options: { path?: string; random?: (size: number) => Uint8Array } = {}) {
  const clock = { at: START };
  const store = new IdentityStore(options.path ?? ':memory:', {
    hashKey: KEY,
    now: () => new Date(clock.at),
    ...(options.random && { random: options.random }),
  });
  cleanup.push(() => store.close());
  /** Sets the clock to this many days (and ms) after the start. */
  const day = (days: number, ms = 0) => (clock.at = START + days * DAY + ms);
  const claim = (user: string, name: string) => {
    const result = store.claim(user, name);
    return result.ok ? 'ok' : result.reason;
  };
  return { store, clock, day, claim };
}

describe('Twring ID', () => {
  it('is made once, looks like a code, and does not come from the user id', () => {
    const { store } = setup();
    const first = store.ensure('alice');
    expect(twringIdSchema.safeParse(first.twringId).success).toBe(true);
    expect(first).toEqual({
      twringId: first.twringId,
      username: null,
      changeAt: null,
      correctionUntil: null,
    });
    expect(store.ensure('alice')).toEqual(first);
    expect(store.findByTwringId(first.twringId)).toBe('alice');
    expect(setup().store.ensure('alice').twringId).not.toBe(first.twringId);
  });

  it('reading never creates a row', () => {
    const { store } = setup();
    expect(store.get('alice')).toBeUndefined();
    expect(store.get('alice')).toBeUndefined();
  });

  it('a code already in use is drawn again', () => {
    const draws = [1, 1, 1, 2];
    const { store } = setup({ random: (size) => new Uint8Array(size).fill(draws.shift() ?? 9) });
    expect(store.ensure('alice').twringId).toBe('TW-1111-1111');
    expect(store.ensure('bob').twringId).toBe('TW-2222-2222');
  });

  it('a broken random source fails instead of looping, and leaves no row or open transaction', () => {
    let fill = 1;
    const { store } = setup({ random: (size) => new Uint8Array(size).fill(fill) });
    store.ensure('alice');
    expect(() => store.ensure('bob')).toThrow('No free Twring ID');
    expect(store.get('bob')).toBeUndefined();
    fill = 2;
    expect(store.ensure('bob').twringId).toBe('TW-2222-2222');
  });

  it('every byte maps to a character with no bias', () => {
    const counts = new Map<string, number>();
    for (let byte = 0; byte < 256; byte += 1) {
      const { store } = setup({ random: (size) => new Uint8Array(size).fill(byte) });
      const c = store.ensure('u').twringId[3]!;
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    expect(counts.size).toBe(32);
    expect(new Set(counts.values())).toEqual(new Set([8]));
  });
});

describe('claiming a username', () => {
  it('works for someone who has never opened Settings', () => {
    const { store, day, claim } = setup();
    expect(claim('alice', 'ann')).toBe('ok');
    day(1);
    expect(store.get('alice')).toMatchObject({
      username: 'ann',
      changeAt: new Date(START + 30 * DAY),
    });
  });

  it.each([
    ['john.doe', 'john_doe'],
    ['john_doe', 'johndoe'],
    ['johndoe', 'j.ohn.doe'],
  ])('%s and %s are the same name', (first, second) => {
    const { store, claim } = setup();
    expect(claim('alice', first)).toBe('ok');
    expect(store.isAvailable('bob', second)).toBe(false);
    expect(claim('bob', second)).toBe('taken');
    expect(store.get('bob')?.username).toBeNull();
  });

  it('reserved names are taken', () => {
    const { store, claim } = setup();
    for (const name of ['admin', 'sup_port', 'twring', 'twring.team']) {
      expect(store.isAvailable('alice', name)).toBe(false);
      expect(claim('alice', name)).toBe('taken');
    }
  });

  it('one change per 30 days, to the millisecond', () => {
    const { store, day, claim } = setup();
    claim('alice', 'ann');
    day(30, -1);
    expect(store.claim('alice', 'anna')).toEqual({
      ok: false,
      reason: 'too_soon',
      changeAt: new Date(START + 30 * DAY),
    });
    expect(store.get('alice')?.username).toBe('ann');
    day(30);
    expect(store.get('alice')?.changeAt).toBeNull();
    expect(claim('alice', 'anna')).toBe('ok');
    expect(store.get('alice')?.changeAt).toEqual(new Date(START + 60 * DAY));
  });

  it('saving the same name does nothing and does not restart the 30 days', () => {
    const { store, day, claim } = setup();
    claim('alice', 'ann');
    day(10);
    expect(store.claim('alice', 'ann')).toEqual({
      ok: true,
      identity: {
        twringId: store.get('alice')!.twringId,
        username: 'ann',
        changeAt: new Date(START + 30 * DAY),
        correctionUntil: null,
      },
    });
    day(30);
    expect(claim('alice', 'anna')).toBe('ok');
  });

  it('changing only the separators counts as a change', () => {
    const { store, day, claim } = setup();
    claim('alice', 'john.doe');
    expect(store.isAvailable('alice', 'john_doe')).toBe(true);
    day(1);
    expect(claim('alice', 'john_doe')).toBe('too_soon');
    day(30);
    expect(claim('alice', 'john_doe')).toBe('ok');
    expect(claim('alice', 'johndoe')).toBe('too_soon');
    // More than 90 days after the first spelling was left: the name never was.
    day(200);
    expect(claim('alice', 'john.doe')).toBe('ok');
  });

  it('a refused claim keeps the current name and its date', () => {
    const { store, day, claim } = setup();
    claim('alice', 'ann');
    claim('bob', 'bob');
    day(31);
    expect(claim('alice', 'bob')).toBe('taken');
    expect(store.get('alice')).toMatchObject({ username: 'ann', changeAt: null });
    expect(store.isAvailable('carol', 'ann')).toBe(false);
  });
});

describe('correcting the first choice', () => {
  it('is free once within 24 hours, then the 30 days run from the correction', () => {
    const { store, day, claim } = setup();
    claim('alice', 'jonh');
    expect(store.get('alice')).toMatchObject({
      changeAt: null,
      correctionUntil: new Date(START + DAY),
    });
    day(1, -1);
    expect(claim('alice', 'john')).toBe('ok');
    expect(store.get('alice')).toMatchObject({
      username: 'john',
      changeAt: new Date(START + 31 * DAY - 1),
      correctionUntil: null,
    });
    expect(claim('alice', 'johnny')).toBe('too_soon');
  });

  it('is over at 24 hours exactly', () => {
    const { store, day, claim } = setup();
    claim('alice', 'jonh');
    day(1);
    expect(store.claim('alice', 'john')).toEqual({
      ok: false,
      reason: 'too_soon',
      changeAt: new Date(START + 30 * DAY),
    });
  });

  it('frees the mistyped name at once, for anyone, and never resolves to them again', () => {
    const { store, claim } = setup();
    claim('alice', 'jonh');
    claim('alice', 'john');
    expect(store.resolveUsername('jonh')).toBeUndefined();
    store.forget('alice');
    expect(claim('bob', 'jonh')).toBe('ok');
    expect(claim('carol', 'john')).toBe('taken');
  });

  it('is not used up by a refused name or by saving the same one', () => {
    const { store, claim } = setup();
    claim('bob', 'bob');
    claim('alice', 'jonh');
    expect(claim('alice', 'bob')).toBe('taken');
    expect(claim('alice', 'jonh')).toBe('ok');
    expect(store.get('alice')?.correctionUntil).toEqual(new Date(START + DAY));
    expect(claim('alice', 'john')).toBe('ok');
  });

  it('belongs to the first choice only: a later change has none', () => {
    const { store, day, claim } = setup();
    claim('alice', 'ann');
    day(30);
    expect(claim('alice', 'anna')).toBe('ok');
    expect(store.get('alice')?.correctionUntil).toBeNull();
    expect(claim('alice', 'annie')).toBe('too_soon');
    expect(claim('bob', 'ann')).toBe('taken');
  });
});

describe('a name someone left', () => {
  function left() {
    const all = setup();
    all.claim('alice', 'john.doe');
    all.day(30);
    all.claim('alice', 'ann');
    return all;
  }

  it('is closed to others for 365 days, then free', () => {
    const { store, day, claim } = left();
    day(30 + 365, -1);
    expect(store.isAvailable('bob', 'johndoe')).toBe(false);
    expect(claim('bob', 'johndoe')).toBe('taken');
    day(30 + 365);
    expect(store.isAvailable('bob', 'johndoe')).toBe(true);
    expect(claim('bob', 'johndoe')).toBe('ok');
  });

  it('its former owner may take it back for 90 days, the 30 day limit aside', () => {
    const { store, day, claim } = left();
    expect(store.isAvailable('alice', 'john.doe')).toBe(true);
    expect(claim('alice', 'john.doe')).toBe('too_soon');
    day(30 + 90);
    expect(store.isAvailable('alice', 'john_doe')).toBe(true);
    expect(claim('alice', 'john_doe')).toBe('ok');
    expect(claim('bob', 'johndoe')).toBe('taken');
    // The name they left to take it back is now the one held.
    expect(claim('bob', 'ann')).toBe('taken');
  });

  it('after 90 days it is closed to its former owner too, until 365', () => {
    const { store, day, claim } = left();
    day(30 + 90, 1);
    expect(store.isAvailable('alice', 'john.doe')).toBe(false);
    expect(claim('alice', 'john.doe')).toBe('taken');
    day(30 + 365, -1);
    expect(claim('alice', 'john.doe')).toBe('taken');
    day(30 + 365);
    expect(claim('alice', 'john.doe')).toBe('ok');
  });

  it('the last time it was left counts, not the first', () => {
    const { day, claim } = left();
    day(60);
    claim('alice', 'john.doe');
    day(100);
    claim('alice', 'anna');
    day(130);
    expect(claim('alice', 'johndoe')).toBe('ok');
    day(160);
    claim('alice', 'annie');
    day(30 + 365);
    expect(claim('bob', 'johndoe')).toBe('taken');
    day(160 + 365);
    expect(claim('bob', 'johndoe')).toBe('ok');
  });

  it('resolves to the person who left it, said to be old, until someone else can have it', () => {
    const { store, day, claim } = left();
    expect(store.resolveUsername('ann')).toEqual({ userId: 'alice', old: false });
    expect(store.resolveUsername('john_doe')).toEqual({ userId: 'alice', old: true });
    expect(store.resolveUsername('nobody')).toBeUndefined();
    day(30 + 365);
    expect(store.resolveUsername('johndoe')).toBeUndefined();
    claim('bob', 'johndoe');
    expect(store.resolveUsername('johndoe')).toEqual({ userId: 'bob', old: false });
  });

  it('old rows are deleted by the next write', () => {
    const path = file();
    const { store, day, claim } = setup({ path });
    claim('alice', 'ann');
    day(30);
    claim('alice', 'anna');
    claim('carol', 'carol');
    store.forget('carol');
    const count = (table: string) => {
      const db = new DatabaseSync(path);
      const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
      db.close();
      return row.n;
    };
    expect([count('username_history'), count('username_tombstones')]).toEqual([1, 1]);
    day(30 + 365);
    store.ensure('bob');
    expect([count('username_history'), count('username_tombstones')]).toEqual([0, 0]);
  });
});

describe('two connections to one file', () => {
  it('the index decides, whatever an earlier check said', () => {
    const path = file();
    const one = setup({ path });
    const two = setup({ path });
    expect(one.store.isAvailable('alice', 'ann')).toBe(true);
    expect(two.store.isAvailable('bob', 'a_n.n')).toBe(true);
    expect(one.claim('alice', 'ann')).toBe('ok');
    expect(two.claim('bob', 'a_n.n')).toBe('taken');
    expect(two.store.get('bob')?.username).toBeNull();
  });

  it('a claim waits for another writer that is half way, and then loses', async () => {
    const path = file();
    const { claim } = setup({ path });
    // The other writer holds its transaction open for 200 ms after inserting the same name.
    const worker = new Worker(
      `const { DatabaseSync } = require('node:sqlite');
       const { parentPort, workerData } = require('node:worker_threads');
       const db = new DatabaseSync(workerData);
       db.exec('BEGIN IMMEDIATE');
       db.exec("INSERT INTO accounts VALUES('bob','TW-0000-0000','ann','ann','2027-01-01T00:00:00.000Z',NULL,'2027-01-01T00:00:00.000Z')");
       parentPort.postMessage('holding');
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
       db.exec('COMMIT');
       db.close();`,
      { eval: true, workerData: path },
    );
    const exited = new Promise((resolve) => worker.once('exit', resolve));
    await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    expect(claim('alice', 'ann')).toBe('taken');
    await exited;
  });
});

describe('forget (Delete account)', () => {
  it('closes the current name for a year from now, and each old one for the time it had left', () => {
    const { store, day, claim } = setup();
    const before = store.ensure('alice').twringId;
    claim('alice', 'john.doe');
    day(30);
    claim('alice', 'ann');
    day(100);
    expect(store.forget('alice')).toBe(1);
    expect(store.get('alice')).toBeUndefined();
    expect(store.findByTwringId(before)).toBeUndefined();
    expect(store.resolveUsername('ann')).toBeUndefined();
    expect(store.resolveUsername('johndoe')).toBeUndefined();

    day(30 + 365, -1);
    expect(claim('bob', 'john_doe')).toBe('taken');
    day(30 + 365);
    expect(claim('bob', 'john_doe')).toBe('ok');
    day(100 + 365, -1);
    expect(store.isAvailable('carol', 'ann')).toBe(false);
    expect(claim('carol', 'ann')).toBe('taken');
    day(100 + 365);
    expect(claim('carol', 'ann')).toBe('ok');
  });

  it('is final: the same account id gets a new Twring ID and not its old name', () => {
    const { store, claim } = setup();
    claim('alice', 'ann');
    const before = store.get('alice')!.twringId;
    store.forget('alice');
    const again = store.ensure('alice');
    expect(again.twringId).not.toBe(before);
    expect(again.username).toBeNull();
    expect(claim('alice', 'ann')).toBe('taken');
  });

  it('does not wait for another reader of the file', () => {
    const path = file();
    const { store, claim } = setup({ path });
    claim('alice', 'ann');
    const reader = new DatabaseSync(path);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM accounts').get();
    const started = performance.now();
    expect(store.forget('alice')).toBe(1);
    expect(performance.now() - started).toBeLessThan(500);
    reader.exec('COMMIT');
    reader.close();
    expect(store.get('alice')).toBeUndefined();
  });

  it('is safe to repeat, and does nothing for someone with no row', () => {
    const { store, claim } = setup();
    claim('alice', 'ann');
    expect(store.forget('alice')).toBe(1);
    expect(store.forget('alice')).toBe(0);
    expect(store.forget('nobody')).toBe(0);
    expect(claim('bob', 'ann')).toBe('taken');
  });

  it('a name kept twice under one key stays closed for the longer time', () => {
    const { store, day, claim } = setup();
    claim('alice', 'john.doe');
    day(30);
    claim('alice', 'johndoe');
    day(40);
    store.forget('alice');
    day(40 + 365, -1);
    expect(claim('bob', 'johndoe')).toBe('taken');
    day(40 + 365);
    expect(claim('bob', 'johndoe')).toBe('ok');
  });

  it('leaves no user id or name in the file, only the keyed hash', () => {
    const path = file();
    const { store, day, claim } = setup({ path });
    claim('user-id-alice', 'findable.one');
    day(30);
    claim('user-id-alice', 'findable.two');
    store.forget('user-id-alice');
    const text = ['', '-wal']
      .map((suffix) => readFileSync(`${path}${suffix}`).toString('latin1'))
      .join('');
    expect(text).not.toContain('findable');
    expect(text).not.toContain('user-id-alice');
    expect(text).toContain(identityHash(KEY, 'username', usernameKey('findable.two')));
  });

  it('the hash of a name is not the hash of the same text as an email or phone id', () => {
    const hashes = (['username', 'email', 'device'] as const).map((k) => identityHash(KEY, k, 'x'));
    expect(new Set(hashes).size).toBe(3);
  });
});

describe('suggestions', () => {
  it('are at most three, start with the typed name, and can all be claimed', () => {
    const { store, claim } = setup();
    claim('alice', 'john_doe');
    const names = store.suggest('bob', 'john_doe');
    expect(names).toHaveLength(3);
    names.forEach((name, i) => {
      expect(name).toMatch(/^john_doe\d{2,4}$/);
      expect(claim(`user-${i}`, name)).toBe('ok');
    });
  });

  it('fit in 30 characters, with no separator left before the numbers', () => {
    const { store } = setup();
    for (const name of store.suggest('bob', `${'a'.repeat(27)}.bc`)) {
      expect(name.length).toBeLessThanOrEqual(30);
      expect(name).toMatch(/^a+(\.b)?\d+$/);
    }
  });

  it('leave out taken names, and end when none is free', () => {
    const { store, claim } = setup({ random: (size) => new Uint8Array(size) });
    // A source stuck at zero offers 10, 100 and 1000 only.
    expect(store.suggest('bob', 'ann')).toEqual(['ann10', 'ann100', 'ann1000']);
    expect(claim('alice', 'ann.10')).toBe('ok');
    expect(store.suggest('bob', 'ann')).toEqual(['ann100', 'ann1000']);
    expect(store.suggest('bob', 'twring.x')).toEqual([]);
    expect(store.suggest('bob', 'admin')).toEqual([]);
  });
});

describe('a file that cannot be opened', () => {
  const options = { hashKey: KEY };

  it.each([
    ['not a database', (path: string) => writeFileSync(path, 'x'.repeat(4096))],
    [
      'written by a newer Twring',
      (path: string) => {
        const db = new DatabaseSync(path);
        db.exec('PRAGMA user_version=2');
        db.close();
      },
    ],
  ])('%s: reported, nothing thrown, and the file is let go', (_name, prepare) => {
    const path = file();
    prepare(path);
    const errors: unknown[] = [];
    expect(openIdentityStore(path, options, (error) => errors.push(error))).toBeUndefined();
    expect(errors).toHaveLength(1);
    rmSync(path);
  });

  it('a folder that is not there: reported', () => {
    const errors: unknown[] = [];
    const path = join(file(), 'missing', 'identity.db');
    expect(openIdentityStore(path, options, (error) => errors.push(error))).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it('opens again with what it had', () => {
    const path = file();
    const first = new IdentityStore(path, options);
    first.claim('alice', 'ann');
    const saved = first.get('alice');
    first.close();
    const second = openIdentityStore(path, options, () => undefined)!;
    expect(second.get('alice')).toEqual(saved);
    second.close();
  });
});
