import type { DatabaseSync } from 'node:sqlite';

import {
  callIdSchema,
  isOpenTask,
  MAX_OPEN_TASKS_PER_AGENT,
  MAX_TASKS_PER_AGENT,
  TASK_ALIVE_MS,
  TASK_DONE_TTL_MS,
  TASK_TTL_MS,
  taskSchema,
  taskStateSchema,
  type ConnectorTaskList,
  type Task,
  type TaskSource,
  type TaskState,
} from '@twring/contracts';
import { z } from 'zod';

import { sealedSecretSchema, taskAad, type CredentialCipher } from '../store/cipher';

export interface TaskInput {
  key: string;
  title?: string;
  state?: TaskState;
  note?: string;
  /** A call or message already known to be this person's with this agent. */
  source?: string;
  /** Bring it back if the owner removed it (with a title and an open state). */
  reopen?: boolean;
}
export type TaskSaved =
  /** `changed`: the phones have something new to show. */
  | { kind: 'saved'; id: string; state: TaskState; created: boolean; changed: boolean }
  /** The owner took it off the list, and this update does not bring it back. */
  | { kind: 'removed'; state: TaskState }
  | { kind: 'not_found' }
  | { kind: 'full' };

/** What the server must not leave readable on disk; the key may be made from the title. */
const bodySchema = z.object({ key: z.string(), title: z.string(), note: z.string().optional() });
type Body = z.infer<typeof bodySchema>;
type Row = {
  id: string;
  thread_id: string;
  user_id: string;
  key_hash: string;
  state: string;
  body: string | null;
  source: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = 'id,thread_id,user_id,key_hash,state,body,source,created_at,updated_at';

/** `isOpenTask`, in SQL. A state this version does not know is not open. */
const OPEN = "state IN ('working','needs_you')";

/**
 * The `tasks` table of the thread database (ADR-064). Rows belong to a thread and go with it by the
 * foreign key, so an older gateway that does not know the table still deletes them with the agent
 * and with the person's data. A row without a body is a task the owner removed: only its key's
 * hash, state and times are left. Callers open the transactions.
 */
export class TaskTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly cipher: CredentialCipher,
    private readonly now: () => Date,
    private readonly newId: () => string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL, key_hash TEXT NOT NULL, state TEXT NOT NULL, body TEXT, source TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(thread_id, key_hash));
      CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at);
    `);
    // A chat made private by an older gateway, after a rollback, may still have tasks.
    db.exec('DELETE FROM tasks WHERE thread_id IN (SELECT id FROM threads WHERE private=1)');
  }

  /** Finds a task by its key without the key on disk; the first is the one to store. */
  private keyHashes(threadId: string, key: string) {
    return this.cipher.lookupHashes('cord-task-keys-v1', `${threadId}\0${key}`);
  }

  private read(row: Row): (Body & { state: TaskState }) | undefined {
    const body = this.unseal(row);
    const state = taskStateSchema.safeParse(row.state);
    return body && state.success ? { ...body, state: state.data } : undefined;
  }

  private unseal(row: Row): Body | undefined {
    if (row.body === null) return undefined;
    try {
      const text = this.cipher.open(
        sealedSecretSchema.parse(JSON.parse(row.body)),
        taskAad(row.user_id, row.thread_id, row.id),
      );
      return bodySchema.parse(JSON.parse(text));
    } catch {
      // Sealed with a key that is gone: as if it was never written down.
      return undefined;
    }
  }

  private count(threadId: string, where: string): number {
    return (
      this.db
        .prepare(`SELECT count(*) AS n FROM tasks WHERE thread_id=? AND ${where}`)
        .get(threadId) as { n: number }
    ).n;
  }

  upsert(userId: string, threadId: string, input: TaskInput): TaskSaved {
    const at = this.now().toISOString();
    const hashes = this.keyHashes(threadId, input.key);
    const [hash] = hashes;
    const find = this.db.prepare(
      `SELECT ${COLUMNS} FROM tasks WHERE thread_id=? AND user_id=? AND key_hash=?`,
    );
    let row: Row | undefined;
    for (const candidate of hashes)
      row ??= find.get(threadId, userId, candidate) as Row | undefined;
    // Removed by the owner: a routine update must never undo that, so the agent has to say that it
    // means to. The title is needed because the removed one is gone from the disk.
    const reopen =
      input.reopen === true &&
      input.title !== undefined &&
      input.state !== undefined &&
      isOpenTask(input.state);
    // Its hash moves to the current key as well, or it would be forgotten when an old key goes.
    if (row?.body === null && row.key_hash !== hash)
      this.db.prepare('UPDATE tasks SET key_hash=? WHERE id=?').run(hash, row.id);
    if (row?.body === null && !reopen)
      return { kind: 'removed', state: taskStateSchema.catch('stopped').parse(row.state) };
    const old = row && this.read(row);
    if (!row || !old) {
      if (input.title === undefined) return { kind: 'not_found' };
      const state = input.state ?? 'working';
      this.dropUnreadable(userId, threadId);
      if (isOpenTask(state) && this.openFull(threadId)) return { kind: 'full' };
      if (row) this.db.prepare('DELETE FROM tasks WHERE id=?').run(row.id);
      this.makeRoom(threadId);
      const id = this.newId();
      this.db
        .prepare(
          `INSERT INTO tasks(id,thread_id,user_id,key_hash,state,body,source,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          threadId,
          userId,
          hash,
          state,
          this.seal(userId, threadId, id, {
            key: input.key,
            title: input.title,
            ...(input.note && { note: input.note }),
          }),
          input.source ?? null,
          at,
          at,
        );
      return { kind: 'saved', id, state, created: true, changed: true };
    }
    const state = input.state ?? old.state;
    const reopened = !isOpenTask(old.state) && isOpenTask(state);
    if (reopened) {
      this.dropUnreadable(userId, threadId);
      if (this.openFull(threadId)) return { kind: 'full' };
    }
    const title = input.title ?? old.title;
    const note = input.note ?? (state === old.state ? old.note : undefined);
    const source = reopened ? (input.source ?? row.source) : row.source;
    const same =
      state === old.state &&
      title === old.title &&
      (note || undefined) === old.note &&
      source === row.source;
    // Still being worked on, and the last sign of it is old enough to be worth a write.
    const alive =
      isOpenTask(state) && this.now().getTime() - Date.parse(row.updated_at) >= TASK_ALIVE_MS;
    const saved = { kind: 'saved' as const, id: row.id, state, created: false };
    if (same && !alive) return { ...saved, changed: false };
    this.db
      .prepare('UPDATE tasks SET key_hash=?,state=?,body=?,source=?,updated_at=? WHERE id=?')
      .run(
        // Hash and text move to the current key together, so an old key can be retired.
        hash,
        state,
        same && row.key_hash === hash
          ? row.body
          : this.seal(userId, threadId, row.id, { key: input.key, title, ...(note && { note }) }),
        source,
        at,
        row.id,
      );
    return { ...saved, changed: true };
  }

  private seal(userId: string, threadId: string, id: string, body: Body): string {
    return JSON.stringify(this.cipher.seal(JSON.stringify(body), taskAad(userId, threadId, id)));
  }

  private openFull(threadId: string): boolean {
    return this.count(threadId, `body IS NOT NULL AND ${OPEN}`) >= MAX_OPEN_TASKS_PER_AGENT;
  }

  /**
   * Tasks sealed with a key that is gone would fill the limits unseen. They go when a task is added
   * or opened again, never on a read, so a key missing by mistake costs nothing until then.
   */
  private dropUnreadable(userId: string, threadId: string): void {
    for (const row of this.rows(userId, threadId))
      if (!this.unseal(row)) this.db.prepare('DELETE FROM tasks WHERE id=?').run(row.id);
  }

  /** Room for one more: the oldest finished tasks go. Open ones never do; they have their own limit. */
  private makeRoom(threadId: string): void {
    const over = this.count(threadId, 'body IS NOT NULL') + 1 - MAX_TASKS_PER_AGENT;
    if (over > 0)
      this.db
        .prepare(
          `DELETE FROM tasks WHERE id IN (SELECT id FROM tasks WHERE thread_id=? AND body IS NOT NULL AND NOT ${OPEN} ORDER BY updated_at, rowid LIMIT ?)`,
        )
        .run(threadId, over);
  }

  private rows(userId: string, threadId: string): Row[] {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM tasks WHERE thread_id=? AND user_id=? AND body IS NOT NULL ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(threadId, userId) as Row[];
  }

  /** The open tasks, as the agent sees them. */
  openTasks(userId: string, threadId: string): ConnectorTaskList['tasks'] {
    return this.rows(userId, threadId).flatMap((row) => {
      const task = this.read(row);
      return task && isOpenTask(task.state) ? [{ ...task, updated_at: row.updated_at }] : [];
    });
  }

  /** Titles of the tasks still in hand that were asked for on one of `calls`, oldest first. */
  workingFrom(userId: string, threadId: string, calls: readonly string[]): string[] {
    const rows = this.db
      .prepare(
        `SELECT ${COLUMNS} FROM tasks WHERE thread_id=? AND user_id=? AND body IS NOT NULL AND state='working'
          AND source IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`,
      )
      .all(threadId, userId, JSON.stringify(calls)) as Row[];
    return rows.flatMap((row) => this.unseal(row)?.title ?? []);
  }

  /** Every task, as the phone sees them. */
  list(userId: string, agentId: string, threadId: string): Task[] {
    const rows = this.rows(userId, threadId);
    // A call's card is written after the call ends, so it is looked up here, not when saving.
    const cards = new Map<string, string>();
    const calls = rows.flatMap(({ source }) =>
      callIdSchema.safeParse(source).success ? [source] : [],
    );
    if (calls.length > 0)
      for (const card of this.db
        .prepare(
          `SELECT id, json_extract(meta,'$.call_id') AS call_id FROM messages WHERE thread_id=? AND kind='call'
            AND json_extract(meta,'$.call_id') IN (SELECT value FROM json_each(?)) ORDER BY seq`,
        )
        .all(threadId, JSON.stringify(calls)) as { id: string; call_id: string }[])
        cards.set(card.call_id, card.id);
    const message = this.db.prepare('SELECT 1 FROM messages WHERE id=? AND thread_id=?');
    const sourceOf = (source: string | null): TaskSource | undefined => {
      if (source === null) return undefined;
      if (callIdSchema.safeParse(source).success) {
        const card = cards.get(source);
        return { kind: 'call', call_id: source, ...(card !== undefined && { message_id: card }) };
      }
      return message.get(source, threadId) ? { kind: 'message', message_id: source } : undefined;
    };
    return rows.flatMap((row) => {
      const task = this.read(row);
      if (!task) return [];
      const source = sourceOf(row.source);
      return [
        taskSchema.parse({
          id: row.id,
          agent_id: agentId,
          title: task.title,
          state: task.state,
          ...(task.note !== undefined && { note: task.note }),
          ...(source && { source }),
          created_at: row.created_at,
          updated_at: row.updated_at,
        }),
      ];
    });
  }

  hasSource(threadId: string, source: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM messages WHERE thread_id=? AND ((kind='user_text' AND id=?)
            OR (kind='call' AND json_extract(meta,'$.call_id')=?)) LIMIT 1`,
        )
        .get(threadId, source, source) !== undefined
    );
  }

  /** The owner takes a task off the list. Its text goes at once; see the class comment. */
  remove(userId: string, threadId: string, taskId: string): boolean {
    const removed =
      this.db
        .prepare(
          'UPDATE tasks SET body=NULL,source=NULL,updated_at=? WHERE id=? AND thread_id=? AND user_id=? AND body IS NOT NULL',
        )
        .run(this.now().toISOString(), taskId, threadId, userId).changes > 0;
    // The memory of removed tasks is bounded like the list itself.
    if (removed)
      this.db
        .prepare(
          'DELETE FROM tasks WHERE id IN (SELECT id FROM tasks WHERE thread_id=? AND body IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?)',
        )
        .run(threadId, MAX_TASKS_PER_AGENT);
    return removed;
  }

  /** Every task of a thread, and the memory of removed ones. True when any was on the list. */
  clear(threadId: string): boolean {
    const shown = this.count(threadId, 'body IS NOT NULL') > 0;
    this.db.prepare('DELETE FROM tasks WHERE thread_id=?').run(threadId);
    return shown;
  }

  /** Retention: the agents whose list got shorter, with how many tasks went. */
  sweep(): { userId: string; agentId: string; count: number }[] {
    const now = this.now().getTime();
    const where =
      "updated_at<? AND (updated_at<? OR (state IN ('done','stopped') AND body IS NOT NULL))";
    const cutoffs = [
      new Date(now - TASK_DONE_TTL_MS).toISOString(),
      new Date(now - TASK_TTL_MS).toISOString(),
    ];
    const lists = this.db
      .prepare(
        `SELECT t.user_id AS userId, t.agent_id AS agentId, count(*) AS count FROM threads t JOIN
          (SELECT thread_id FROM tasks WHERE body IS NOT NULL AND ${where}) old ON old.thread_id=t.id GROUP BY t.id`,
      )
      .all(...cutoffs) as { userId: string; agentId: string; count: number }[];
    this.db.prepare(`DELETE FROM tasks WHERE ${where}`).run(...cutoffs);
    return lists;
  }
}
