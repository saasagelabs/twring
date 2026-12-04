import { beforeEach, describe, expect, it, vi } from 'vitest';

const sqlite = vi.hoisted(() => {
  const calls: string[] = [];
  const db = {
    execAsync: vi.fn((sql: string): Promise<void> => {
      calls.push(
        `exec:${sql.includes('DROP TABLE') ? 'empty' : sql.includes('DELETE FROM') ? 'clear' : 'schema'}`,
      );
      return Promise.resolve();
    }),
    closeAsync: vi.fn((): Promise<void> => {
      calls.push('close');
      return Promise.resolve();
    }),
    getFirstAsync: vi.fn((): Promise<null> => {
      calls.push('read');
      return Promise.resolve(null);
    }),
    getAllAsync: vi.fn((): Promise<never[]> => {
      calls.push('search');
      return Promise.resolve([]);
    }),
    runAsync: vi.fn((): Promise<void> => {
      calls.push('run');
      return Promise.resolve();
    }),
    withTransactionAsync: vi.fn(async (work: () => Promise<void>): Promise<void> => {
      await work();
    }),
  };
  return {
    calls,
    db,
    deleteFails: 0,
    openDatabaseAsync: vi.fn((): Promise<typeof db> => {
      calls.push('open');
      return Promise.resolve(db);
    }),
    deleteDatabaseAsync: vi.fn((): Promise<void> => {
      calls.push('delete');
      if (sqlite.deleteFails > 0) {
        sqlite.deleteFails -= 1;
        return Promise.reject(new Error('database is open'));
      }
      return Promise.resolve();
    }),
  };
});

import type * as Store from './search-store';

vi.mock('expo-sqlite', () => ({
  openDatabaseAsync: sqlite.openDatabaseAsync,
  deleteDatabaseAsync: sqlite.deleteDatabaseAsync,
}));

let deleteSearchDatabase: typeof Store.deleteSearchDatabase;
let sqliteSearchStore: typeof Store.sqliteSearchStore;

beforeEach(async () => {
  // Open handles are kept per launch at module level: each test starts a fresh launch.
  vi.resetModules();
  ({ deleteSearchDatabase, sqliteSearchStore } = await import('./search-store'));
  sqlite.calls.length = 0;
  sqlite.deleteFails = 0;
  vi.clearAllMocks();
});

describe('removing the saved copy', () => {
  it('a store made again for the same account reuses the open handle, never a second one', async () => {
    // Signing out and back in makes a new store. A second handle would leave the first to garbage
    // collection, which on Android closes it natively (NativeDatabase.sharedObjectDidRelease).
    const first = sqliteSearchStore('acct-reuse');
    await first.isComplete('agt_1');
    await first.wipe();
    sqlite.calls.length = 0;
    const second = sqliteSearchStore('acct-reuse');
    await second.isComplete('agt_1');
    await deleteSearchDatabase('acct-reuse');
    expect(sqlite.calls).toEqual(['read', 'exec:clear']);
    expect(sqlite.db.closeAsync).not.toHaveBeenCalled();
  });

  it('wipe empties the open copy in place and never closes it (TWRING-APP-9, TWRING-APP-B)', async () => {
    const store = sqliteSearchStore('acct-1');
    await store.isComplete('agt_1');
    sqlite.calls.length = 0;
    await store.wipe();
    expect(sqlite.calls).toEqual(['exec:clear']);
  });

  it('repeated wipes keep the same handle and never close it', async () => {
    const store = sqliteSearchStore('acct-1');
    await store.isComplete('agt_1');
    sqlite.calls.length = 0;
    await Promise.all([store.wipe(), store.wipe()]);
    await store.wipe();
    await store.isComplete('agt_1');
    expect(sqlite.calls).toEqual(['exec:clear', 'exec:clear', 'exec:clear', 'read']);
    expect(sqlite.openDatabaseAsync).toHaveBeenCalledTimes(1);
  });

  it('wipe of a copy never opened this launch deletes the file', async () => {
    const store = sqliteSearchStore('acct-1');
    await store.wipe();
    expect(sqlite.calls).toEqual(['delete']);
  });

  it('wipe empties the copy when the file cannot be deleted, and never throws', async () => {
    sqlite.deleteFails = 1;
    const store = sqliteSearchStore('acct-1');
    await expect(store.wipe()).resolves.toBeUndefined();
    expect(sqlite.calls).toEqual(['delete', 'open', 'exec:empty', 'close', 'delete']);
  });

  it('wipe still resolves when emptying fails too', async () => {
    sqlite.deleteFails = 2;
    sqlite.db.execAsync.mockRejectedValueOnce(new Error('disk I/O error'));
    const store = sqliteSearchStore('acct-1');
    await expect(store.wipe()).resolves.toBeUndefined();
  });

  it('sign-out deletion empties the copy when the file cannot be deleted', async () => {
    sqlite.deleteFails = 1;
    await expect(deleteSearchDatabase('acct-gone')).resolves.toBeUndefined();
    expect(sqlite.calls).toEqual(['delete', 'open', 'exec:empty', 'close', 'delete']);
  });
});

describe('wiping while search is still saving (sign-out crash, TWRING-APP-9)', () => {
  function deferred() {
    let resolve!: (value: null) => void;
    const promise = new Promise<null>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const flush = () => new Promise((done) => setTimeout(done, 0));

  it('waits for a running statement, then empties the copy without closing it', async () => {
    const store = sqliteSearchStore('acct-1');
    const running = deferred();
    sqlite.db.getFirstAsync.mockReturnValueOnce(running.promise);
    const reading = store.isComplete('agt_1');
    await flush();
    sqlite.calls.length = 0;

    const wiping = store.wipe();
    await flush();
    expect(sqlite.calls).toEqual([]);

    running.resolve(null);
    await reading;
    await wiping;
    expect(sqlite.calls).toEqual(['exec:clear']);
  });

  it('wipe racing an upsert and a search: work runs on either side, never a close', async () => {
    const store = sqliteSearchStore('acct-1');
    await store.isComplete('agt_1');
    sqlite.calls.length = 0;
    const upsert = store.upsert([
      { id: 'm1', agentId: 'agt_1', role: 'you', text: 'hi', createdAt: 't', seq: 1 },
    ]);
    const wiping = store.wipe();
    const search = store.search(['hi'], 10);
    await Promise.all([upsert, wiping, search]);
    expect(sqlite.calls).toEqual(['run', 'exec:clear', 'search']);
    expect(sqlite.db.closeAsync).not.toHaveBeenCalled();
  });

  it('starts work asked for during a wipe only after the copy is empty', async () => {
    const store = sqliteSearchStore('acct-1');
    const running = deferred();
    sqlite.db.getFirstAsync.mockReturnValueOnce(running.promise);
    const reading = store.isComplete('agt_1');
    await flush();
    sqlite.calls.length = 0;

    const wiping = store.wipe();
    const later = store.isComplete('agt_2');
    await flush();
    running.resolve(null);
    await Promise.all([reading, wiping, later]);
    expect(sqlite.calls).toEqual(['exec:clear', 'read']);
  });

  it('deleting the account of an open copy while a fill runs empties it on the live handle', async () => {
    const store = sqliteSearchStore('acct-live');
    const running = deferred();
    sqlite.db.getFirstAsync.mockReturnValueOnce(running.promise);
    const reading = store.isComplete('agt_1');
    await flush();
    sqlite.calls.length = 0;
    sqlite.openDatabaseAsync.mockClear();

    const removing = deleteSearchDatabase('acct-live');
    await flush();
    expect(sqlite.calls).toEqual([]);
    running.resolve(null);
    await Promise.all([reading, removing]);
    expect(sqlite.calls).toEqual(['exec:clear']);
    expect(sqlite.openDatabaseAsync).not.toHaveBeenCalled();
    expect(sqlite.db.closeAsync).not.toHaveBeenCalled();
  });
});
