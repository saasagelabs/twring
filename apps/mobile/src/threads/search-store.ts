import * as SQLite from 'expo-sqlite';

import { newestFirst, type SearchRow, type SearchStore } from './search-index';

/** One database file per account and server, in the app's private storage. */
export function searchDatabaseName(scope: string): string {
  return `chat-search-${scope.replace(/[^A-Za-z0-9_-]/g, '_')}.db`;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_agent ON messages (agent_id);
CREATE TABLE IF NOT EXISTS complete (agent_id TEXT PRIMARY KEY NOT NULL);
`;

// FTS5 is built in by default (expo-sqlite's enableFTS defaults to true). The full-text table
// follows the messages table through triggers.
const FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
END;
`;

interface Row {
  id: string;
  agent_id: string;
  role: string;
  text: string;
  created_at: string;
  seq: number;
}

function toRow(row: Row): SearchRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    role: row.role === 'you' ? 'you' : 'agent',
    text: row.text,
    createdAt: row.created_at,
    seq: row.seq,
  };
}

/** A term as an FTS5 prefix query: quoted so punctuation is never read as syntax. */
const ftsTerm = (term: string) => `"${term.replace(/"/g, '""')}"*`;
const likeTerm = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function sqliteSearchStore(scope: string): SearchStore {
  const name = searchDatabaseName(scope);
  const open = () => {
    let opening = handles.get(name);
    if (!opening) {
      opening = (async () => {
        const db = await SQLite.openDatabaseAsync(name);
        await db.execAsync(SCHEMA);
        let fts = true;
        try {
          await db.execAsync(FTS);
        } catch {
          fts = false; // Plain matching still works on a build without FTS5.
        }
        return { db, fts };
      })();
      const pending = opening;
      handles.set(name, pending);
      pending.catch(() => {
        if (handles.get(name) === pending) handles.delete(name);
      });
    }
    return opening;
  };

  // Closing a copy with the full-text table connected aborts the app natively while expo-sqlite
  // finalizes its statements (TWRING-APP-9 on Android, TWRING-APP-B on iOS, still seen after JS
  // work was serialized). So an open copy is never closed: a wipe waits for running work, empties
  // the tables on the same handle and keeps it for the next account. Work asked for during a wipe
  // starts once the copy is empty.
  const running = new Set<Promise<unknown>>();
  let wiping: Promise<void> | undefined;
  const withDb = async <T>(
    work: (opened: { db: SQLite.SQLiteDatabase; fts: boolean }) => Promise<T>,
  ) => {
    while (wiping) await wiping;
    const task = open().then(work);
    running.add(task);
    try {
      return await task;
    } finally {
      running.delete(task);
    }
  };

  const wipe = async () => {
    while (wiping) await wiping;
    const done = (async () => {
      await Promise.allSettled([...running]);
      const current = handles.get(name);
      if (current) {
        const cleared = await current
          .then(async ({ db }) => {
            await db.execAsync(CLEAR);
            return true;
          })
          .catch(() => false);
        if (cleared) return;
        // Not open or not usable: nothing native is connected, so the file can go.
        if (handles.get(name) === current) handles.delete(name);
      }
      if (live.get(name) === wipe) live.delete(name);
      await removeDatabase(name);
    })();
    wiping = done;
    try {
      await done;
    } finally {
      if (wiping === done) wiping = undefined;
    }
  };
  live.set(name, wipe);

  return {
    upsert(rows) {
      return withDb(({ db }) =>
        db.withTransactionAsync(async () => {
          for (const row of rows)
            await db.runAsync(
              `INSERT INTO messages (id, agent_id, role, text, created_at, seq) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET text = excluded.text, role = excluded.role,
                 created_at = excluded.created_at, seq = excluded.seq
               WHERE messages.text IS NOT excluded.text OR messages.seq IS NOT excluded.seq`,
              [row.id, row.agentId, row.role, row.text, row.createdAt, row.seq],
            );
        }),
      );
    },
    remove(ids) {
      return withDb(({ db }) =>
        db.withTransactionAsync(async () => {
          for (const id of ids) await db.runAsync('DELETE FROM messages WHERE id = ?', [id]);
        }),
      );
    },
    removeAgent(agentId) {
      return withDb(async ({ db }) => {
        await db.runAsync('DELETE FROM messages WHERE agent_id = ?', [agentId]);
        await db.runAsync('DELETE FROM complete WHERE agent_id = ?', [agentId]);
      });
    },
    wipe,
    search(terms, limit) {
      return withDb(async ({ db, fts }) => {
        const rows = fts
          ? await db.getAllAsync<Row>(
              `SELECT m.id, m.agent_id, m.role, m.text, m.created_at, m.seq
               FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
               WHERE messages_fts MATCH ? ORDER BY m.created_at DESC, m.seq DESC LIMIT ?`,
              [terms.map(ftsTerm).join(' '), limit],
            )
          : await db.getAllAsync<Row>(
              `SELECT id, agent_id, role, text, created_at, seq FROM messages
               WHERE ${terms.map(() => "lower(text) LIKE ? ESCAPE '\\'").join(' AND ')}
               ORDER BY created_at DESC, seq DESC LIMIT ?`,
              [...terms.map(likeTerm), limit],
            );
        return rows.map(toRow).sort(newestFirst);
      });
    },
    isComplete(agentId) {
      return withDb(
        async ({ db }) =>
          (await db.getFirstAsync('SELECT agent_id FROM complete WHERE agent_id = ?', [
            agentId,
          ])) !== null,
      );
    },
    setComplete(agentId) {
      return withDb(async ({ db }) => {
        await db.runAsync('INSERT OR IGNORE INTO complete (agent_id) VALUES (?)', [agentId]);
      });
    },
  };
}

/**
 * Empties the copy in place on its open handle. Deleting from messages clears the full-text index
 * through the triggers; VACUUM and the checkpoint leave no chat text in free pages or the WAL file.
 */
const CLEAR = `
DELETE FROM messages;
DELETE FROM complete;
VACUUM;
PRAGMA wal_checkpoint(TRUNCATE);
`;

/**
 * Stores whose copy may be open this launch, by file name, so deleting a signed-out account's copy
 * empties it on the live handle instead of opening a second handle to the same file.
 */
const live = new Map<string, () => Promise<void>>();

/**
 * Open handles by file name, kept for the whole launch and shared by every store for that file.
 * A store made again after signing back in reuses the handle instead of opening another and
 * leaving the first to garbage collection, which on Android closes it natively
 * (NativeDatabase.sharedObjectDidRelease), the same close that aborted the app.
 */
const handles = new Map<string, Promise<{ db: SQLite.SQLiteDatabase; fts: boolean }>>();

/** Drops every table, so no chat text is left in a file that could not be deleted. */
const EMPTY = `
DROP TABLE IF EXISTS messages_fts;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS complete;
VACUUM;
`;

/**
 * Deletes a file no handle in this app has open. When it cannot be deleted (on Android a file still open elsewhere is refused),
 * empties it instead and tries the delete once more, so the promise "removed when you sign out"
 * holds either way. Never throws: signing out must not fail because of search.
 */
async function removeDatabase(name: string): Promise<void> {
  try {
    await SQLite.deleteDatabaseAsync(name);
    return;
  } catch {
    /* Still open elsewhere, or no file: empty whatever is there. */
  }
  try {
    // This handle is ours alone and EMPTY drops the full-text table first, so no FTS5 table is
    // connected when it closes.
    const db = await SQLite.openDatabaseAsync(name);
    try {
      await db.execAsync(EMPTY);
    } finally {
      await db.closeAsync().catch(() => undefined);
    }
    await SQLite.deleteDatabaseAsync(name).catch(() => undefined);
  } catch {
    /* Nothing more to do here; the next sign-in starts from an empty copy. */
  }
}

/** Deletes the saved copy for an account that is signing out, opened this launch or not. */
export async function deleteSearchDatabase(scope: string): Promise<void> {
  const name = searchDatabaseName(scope);
  const wipe = live.get(name);
  if (wipe) await wipe();
  else await removeDatabase(name);
}
