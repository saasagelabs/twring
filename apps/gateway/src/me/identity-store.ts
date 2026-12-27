import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  TWRING_ID_ALPHABET,
  TWRING_ID_LENGTH,
  USERNAME_CHANGE_DAYS,
  USERNAME_CLOSED_DAYS,
  USERNAME_CORRECTION_HOURS,
  USERNAME_MAX_LENGTH,
  USERNAME_TAKE_BACK_DAYS,
  formatTwringId,
  isReservedUsername,
  normalizeUsername,
  usernameKey,
} from '@twring/contracts';

import { identityHash } from '../billing/identity';
import { SafeMessageError } from '../redact';

/**
 * Twring IDs and usernames (ADR-066), in `identity.db`. SQLite rather than a JSON collection,
 * because the unique indexes are what decides who gets a name.
 */

export interface Identity {
  twringId: string;
  username: string | null;
  /** When the username can change next; null when it can change now. */
  changeAt: Date | null;
  /** Until when the first choice can be corrected once; null when it cannot. */
  correctionUntil: Date | null;
}

export type ClaimResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: 'taken' }
  | { ok: false; reason: 'too_soon'; changeAt: Date };

export interface IdentityStoreOptions {
  /** BILLING_HASH_KEY: hashes the names of deleted accounts. It must never change. */
  hashKey: string;
  now?: () => Date;
  random?: (size: number) => Uint8Array;
}

type AccountRow = {
  user_id: string;
  public_id: string;
  username: string | null;
  username_key: string | null;
  username_changed_at: string | null;
  correction_until: string | null;
};
type HistoryRow = { user_id: string; old_key: string; changed_at: string };

const SCHEMA_VERSION = 1;
const DAY_MS = 24 * 60 * 60_000;
/** 40 random bits: one collision is already rare, so this many in a row means a broken source. */
const MAX_ID_ATTEMPTS = 10;
const MAX_SUGGESTIONS = 3;
const BUSY_TIMEOUT_MS = 1000;

const addDays = (date: Date | string, days: number) =>
  new Date(new Date(date).getTime() + days * DAY_MS);

export class IdentityStore {
  private readonly db: DatabaseSync;
  private readonly hashKey: string;
  private readonly now: () => Date;
  private readonly random: (size: number) => Uint8Array;

  constructor(path: string, options: IdentityStoreOptions) {
    this.hashKey = options.hashKey;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? randomBytes;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      if (path !== ':memory:') this.db.exec('PRAGMA journal_mode=WAL');
      this.db.exec('PRAGMA secure_delete=ON');
      this.transaction(() => this.migrate());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrate(): void {
    const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version > SCHEMA_VERSION)
      throw new SafeMessageError('identity_schema', 'identity.db was written by a newer Twring.');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts(user_id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE,
        username TEXT UNIQUE, username_key TEXT UNIQUE, username_changed_at TEXT,
        correction_until TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS username_history(user_id TEXT NOT NULL, old_username TEXT NOT NULL,
        old_key TEXT NOT NULL, changed_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS username_history_key ON username_history(old_key, changed_at);
      CREATE INDEX IF NOT EXISTS username_history_user ON username_history(user_id);
      CREATE TABLE IF NOT EXISTS username_tombstones(key_hash TEXT PRIMARY KEY, until TEXT NOT NULL);
      PRAGMA user_version=${SCHEMA_VERSION};
    `);
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private row(userId: string): AccountRow | undefined {
    return this.db.prepare('SELECT * FROM accounts WHERE user_id=?').get(userId) as
      AccountRow | undefined;
  }

  private identity(row: AccountRow): Identity {
    const next =
      row.username_changed_at === null
        ? null
        : addDays(row.username_changed_at, USERNAME_CHANGE_DAYS);
    const now = this.now();
    const correction = row.correction_until === null ? null : new Date(row.correction_until);
    const correctionUntil = correction !== null && correction > now ? correction : null;
    return {
      twringId: row.public_id,
      username: row.username,
      changeAt: correctionUntil === null && next !== null && next > now ? next : null,
      correctionUntil,
    };
  }

  /** What is stored for this person; never creates anything. */
  get(userId: string): Identity | undefined {
    const row = this.row(userId);
    return row && this.identity(row);
  }

  /** The person's identity, with a new Twring ID the first time. */
  ensure(userId: string): Identity {
    const row =
      this.row(userId) ??
      this.transaction(() => {
        this.purge();
        return this.ensureRow(userId);
      });
    return this.identity(row);
  }

  /** Inside a transaction. */
  private ensureRow(userId: string): AccountRow {
    const existing = this.row(userId);
    if (existing) return existing;
    const insert = this.db.prepare(
      'INSERT INTO accounts(user_id,public_id,created_at) VALUES(?,?,?) ON CONFLICT(public_id) DO NOTHING',
    );
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
      const { changes } = insert.run(userId, this.newTwringId(), this.now().toISOString());
      if (Number(changes) > 0) return this.row(userId)!;
    }
    throw new SafeMessageError('identity_id_exhausted', 'No free Twring ID was found.');
  }

  /** 32 characters, so 5 bits of each byte pick one with no bias. */
  private newTwringId(): string {
    const bytes = this.random(TWRING_ID_LENGTH);
    return formatTwringId([...bytes].map((byte) => TWRING_ID_ALPHABET[byte & 31]).join(''));
  }

  /** Whether this person could have the (normalized) username now, the 30 day limit aside. */
  isAvailable(userId: string, username: string): boolean {
    if (isReservedUsername(username)) return false;
    const key = usernameKey(username);
    const holder = this.db.prepare('SELECT user_id FROM accounts WHERE username_key=?').get(key) as
      { user_id: string } | undefined;
    if (holder !== undefined) return holder.user_id === userId;
    return !this.isClosed(userId, key);
  }

  /**
   * A name someone left is closed for a year, except to the person who left it for the first 90
   * days. A deleted account's names are closed to everyone.
   */
  private isClosed(userId: string, key: string): boolean {
    const now = this.now();
    const left = this.lastLeft(key, now);
    if (
      left !== undefined &&
      (left.user_id !== userId || addDays(left.changed_at, USERNAME_TAKE_BACK_DAYS) < now)
    )
      return true;
    return (
      this.db
        .prepare('SELECT 1 FROM username_tombstones WHERE key_hash=? AND until>?')
        .get(this.hash(key), now.toISOString()) !== undefined
    );
  }

  /** Who left this name last, within the year. */
  private lastLeft(key: string, now: Date): HistoryRow | undefined {
    return this.db
      .prepare(
        'SELECT user_id, old_key, changed_at FROM username_history WHERE old_key=? AND changed_at>? ORDER BY changed_at DESC LIMIT 1',
      )
      .get(key, addDays(now, -USERNAME_CLOSED_DAYS).toISOString()) as HistoryRow | undefined;
  }

  /** Up to three free names made from the typed one with numbers added, and from nothing else. */
  suggest(userId: string, username: string): string[] {
    const found = new Set<string>();
    if (isReservedUsername(username)) return [];
    for (const digits of [2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4]) {
      if (found.size >= MAX_SUGGESTIONS) break;
      const [high = 0, low = 0] = this.random(2);
      const smallest = 10 ** (digits - 1);
      const number = smallest + ((high * 256 + low) % (9 * smallest));
      const stem = username.slice(0, USERNAME_MAX_LENGTH - digits).replace(/[._]+$/, '');
      const name = normalizeUsername(`${stem}${number}`);
      if (name !== undefined && this.isAvailable(userId, name)) found.add(name);
    }
    return [...found];
  }

  /** Gives the person this (normalized) username. The unique index decides, not `isAvailable`. */
  claim(userId: string, username: string): ClaimResult {
    return this.transaction((): ClaimResult => {
      this.purge();
      const row = this.ensureRow(userId);
      const identity = this.identity(row);
      if (row.username === username) return { ok: true, identity };
      if (identity.changeAt !== null)
        return { ok: false, reason: 'too_soon', changeAt: identity.changeAt };
      const key = usernameKey(username);
      // Only the separators change: the name is already theirs, whoever left it before.
      if (isReservedUsername(username) || (key !== row.username_key && this.isClosed(userId, key)))
        return { ok: false, reason: 'taken' };
      const now = this.now().toISOString();
      // One correction, and only of the first choice: whatever is saved next ends it.
      const correctionUntil =
        row.username === null
          ? new Date(this.now().getTime() + USERNAME_CORRECTION_HOURS * 60 * 60_000).toISOString()
          : null;
      const { changes } = this.db
        .prepare(
          'UPDATE OR IGNORE accounts SET username=?, username_key=?, username_changed_at=?, correction_until=? WHERE user_id=?',
        )
        .run(username, key, now, correctionUntil, userId);
      if (Number(changes) === 0) return { ok: false, reason: 'taken' };
      // A corrected first choice was never really used: it is not kept, so anyone can have it.
      if (row.username !== null && identity.correctionUntil === null)
        this.db
          .prepare(
            'INSERT INTO username_history(user_id,old_username,old_key,changed_at) VALUES(?,?,?,?)',
          )
          .run(userId, row.username, row.username_key, now);
      return { ok: true, identity: this.identity(this.row(userId)!) };
    });
  }

  /**
   * Delete account: removes the person's rows and keeps only a keyed hash of each name still
   * closed, for the time it has left. The current name counts as left now. Returns how many
   * accounts were removed (0 or 1).
   */
  forget(userId: string): number {
    const removed = this.transaction(() => {
      this.purge();
      const row = this.row(userId);
      const left = this.db
        .prepare('SELECT user_id, old_key, changed_at FROM username_history WHERE user_id=?')
        .all(userId) as HistoryRow[];
      const close = this.db.prepare(
        'INSERT INTO username_tombstones(key_hash,until) VALUES(?,?) ON CONFLICT(key_hash) DO UPDATE SET until=max(until, excluded.until)',
      );
      const closeKey = (key: string, from: Date | string) =>
        close.run(this.hash(key), addDays(from, USERNAME_CLOSED_DAYS).toISOString());
      if (row?.username_key != null) closeKey(row.username_key, this.now());
      for (const old of left) closeKey(old.old_key, old.changed_at);
      this.db.prepare('DELETE FROM username_history WHERE user_id=?').run(userId);
      return Number(this.db.prepare('DELETE FROM accounts WHERE user_id=?').run(userId).changes);
    });
    // The write-ahead log would otherwise keep the names until its next checkpoint. Without waiting:
    // this call blocks the gateway, and another reader of the file (a backup) may hold it a while.
    this.db.exec('PRAGMA busy_timeout=0');
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    }
    return removed;
  }

  /** The operator's lookup by code (from `parseTwringId`). */
  findByTwringId(twringId: string): string | undefined {
    const row = this.db.prepare('SELECT user_id FROM accounts WHERE public_id=?').get(twringId) as
      { user_id: string } | undefined;
    return row?.user_id;
  }

  /** The one place a (normalized) username becomes an account; `old` when they have since left it. */
  resolveUsername(username: string): { userId: string; old: boolean } | undefined {
    const key = usernameKey(username);
    const holder = this.db.prepare('SELECT user_id FROM accounts WHERE username_key=?').get(key) as
      { user_id: string } | undefined;
    if (holder !== undefined) return { userId: holder.user_id, old: false };
    const left = this.lastLeft(key, this.now());
    return left && { userId: left.user_id, old: true };
  }

  /** Names left, and hashes kept, for more than their year. Inside a transaction. */
  private purge(): void {
    const now = this.now();
    this.db
      .prepare('DELETE FROM username_history WHERE changed_at<=?')
      .run(addDays(now, -USERNAME_CLOSED_DAYS).toISOString());
    this.db.prepare('DELETE FROM username_tombstones WHERE until<=?').run(now.toISOString());
  }

  private hash(key: string): string {
    return identityHash(this.hashKey, 'username', key);
  }

  close(): void {
    this.db.close();
  }
}

/** Opens the store, or reports why it could not: the gateway runs without it and answers 503. */
export function openIdentityStore(
  path: string,
  options: IdentityStoreOptions,
  onError: (error: unknown) => void,
): IdentityStore | undefined {
  try {
    return new IdentityStore(path, options);
  } catch (error) {
    onError(error);
    return undefined;
  }
}
