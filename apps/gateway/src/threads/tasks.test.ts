import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_OPEN_TASKS_PER_AGENT,
  MAX_TASKS_PER_AGENT,
  TASK_ALIVE_MS,
  TASK_DONE_TTL_MS,
  TASK_TTL_MS,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { CredentialCipher, messageKeys } from '../store/cipher';
import { SqliteThreadStore } from './store';

const newCipher = () =>
  new CredentialCipher(
    messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
  );
const cipher = newCipher();
const A = `agt_${'a'.repeat(20)}`;
const B = `agt_${'b'.repeat(20)}`;
const CALL = `call_${'c'.repeat(20)}`;
const T0 = Date.parse('2026-12-26T10:00:00.000Z');
let ms = T0;
const stores: SqliteThreadStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  ms = T0;
});
function store(path = ':memory:', withCipher = cipher) {
  const s = new SqliteThreadStore(path, withCipher, () => new Date(ms));
  stores.push(s);
  return s;
}
function file() {
  const dir = mkdtempSync(join(tmpdir(), 'twring-tasks-'));
  dirs.push(dir);
  return join(dir, 'threads.sqlite');
}
const callCard = (callId = CALL) => ({
  kind: 'call' as const,
  call_id: callId,
  duration_s: 30,
  outcome: 'completed' as const,
  end_reason: 'hangup',
});
const titles = async (s: SqliteThreadStore, agent = A) =>
  (await s.listTasks('u1', agent)).map((task) => task.title);

describe('saving a task', () => {
  it('is one row per key: the second upsert updates the first', async () => {
    const s = store();
    const first = await s.upsertTask('u1', A, { key: 'k', title: 'Send the report' });
    expect(first).toMatchObject({ kind: 'saved', state: 'working', created: true, changed: true });
    ms += 1000;
    const second = await s.upsertTask('u1', A, { key: 'k', state: 'done', note: 'In your inbox' });
    expect(second).toMatchObject({ kind: 'saved', state: 'done', created: false, changed: true });
    expect(await s.listTasks('u1', A)).toEqual([
      {
        id: expect.stringMatching(/^tsk_[a-z2-7]{20}$/) as string,
        agent_id: A,
        title: 'Send the report',
        state: 'done',
        note: 'In your inbox',
        created_at: new Date(T0).toISOString(),
        updated_at: new Date(T0 + 1000).toISOString(),
      },
    ]);
  });

  it('needs a title for a key that is not on the list, and starts no chat for one', async () => {
    const s = store();
    expect(await s.upsertTask('u1', A, { key: 'k', state: 'done' })).toEqual({ kind: 'not_found' });
    expect(await s.listThreads('u1')).toEqual([]);
  });

  it('drops the note of the old state, keeps it otherwise, and an empty note clears it', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'k', title: 'T', state: 'needs_you', note: 'Password?' });
    await s.upsertTask('u1', A, { key: 'k', title: 'T2' });
    expect(await s.listTasks('u1', A)).toMatchObject([{ title: 'T2', note: 'Password?' }]);
    await s.upsertTask('u1', A, { key: 'k', state: 'working' });
    expect((await s.listTasks('u1', A))[0]).not.toHaveProperty('note');
    await s.upsertTask('u1', A, { key: 'k', note: 'Half way' });
    await s.upsertTask('u1', A, { key: 'k', note: '' });
    expect((await s.listTasks('u1', A))[0]).not.toHaveProperty('note');
  });

  it('writes nothing for an unchanged update, until the last sign of life is old', async () => {
    const s = store();
    const task = { key: 'k', title: 'T', state: 'working' as const, note: 'n' };
    await s.upsertTask('u1', A, task);
    ms += TASK_ALIVE_MS - 1;
    expect(await s.upsertTask('u1', A, task)).toMatchObject({ created: false, changed: false });
    expect((await s.listTasks('u1', A))[0]!.updated_at).toBe(new Date(T0).toISOString());
    ms += 1;
    expect(await s.upsertTask('u1', A, { key: 'k' })).toMatchObject({ changed: true });
    expect(await s.listTasks('u1', A)).toMatchObject([
      { title: 'T', note: 'n', updated_at: new Date(ms).toISOString() },
    ]);
  });

  it('an unchanged done task stays unwritten, so it still goes after its week', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'k', title: 'T', state: 'done' });
    ms += TASK_DONE_TTL_MS;
    expect(await s.upsertTask('u1', A, { key: 'k', state: 'done' })).toMatchObject({
      changed: false,
    });
    ms += 1;
    expect(await s.sweepTasks()).toEqual([{ userId: 'u1', agentId: A, count: 1 }]);
  });

  it('keeps people and agents apart, also with the same key', async () => {
    const s = store();
    const mine = await s.upsertTask('u1', A, { key: 'k', title: 'Mine' });
    await s.upsertTask('u1', B, { key: 'k', title: 'Other agent' });
    await s.upsertTask('u2', A, { key: 'k', title: 'Other person' });
    expect(await titles(s)).toEqual(['Mine']);
    expect(await titles(s, B)).toEqual(['Other agent']);
    const id = (mine as { id: string }).id;
    expect(await s.removeTask('u2', A, id)).toBe(false);
    expect(await s.removeTask('u1', B, id)).toBe(false);
    expect(await s.removeTask('u1', A, id)).toBe(true);
    expect(await s.removeTask('u1', A, id)).toBe(false);
  });

  it('gives the agent only what is not done', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'a', title: 'A', state: 'needs_you', note: 'Which?' });
    await s.upsertTask('u1', A, { key: 'b', title: 'B', state: 'done' });
    expect(await s.openTasks('u1', A)).toEqual([
      {
        key: 'a',
        title: 'A',
        state: 'needs_you',
        note: 'Which?',
        updated_at: new Date(T0).toISOString(),
      },
    ]);
  });
});

describe('limits', () => {
  it.each(['done', 'stopped'] as const)('does not count %s tasks as open', async (state) => {
    const s = store();
    for (let i = 0; i <= MAX_OPEN_TASKS_PER_AGENT; i++)
      await s.upsertTask('u1', A, { key: `k${i}`, title: 'T', state });
    expect(await s.openTasks('u1', A)).toEqual([]);
    expect(await s.upsertTask('u1', A, { key: 'k0', state: 'working' })).toMatchObject({
      created: false,
      state: 'working',
    });
  });

  it('refuses the 21st open task, new, reopened or brought back, but not a done one', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'done', title: 'D', state: 'done' });
    const gone = await s.upsertTask('u1', A, { key: 'gone', title: 'G' });
    await s.removeTask('u1', A, (gone as { id: string }).id);
    for (let i = 0; i < MAX_OPEN_TASKS_PER_AGENT; i++)
      expect(await s.upsertTask('u1', A, { key: `k${i}`, title: `T${i}` })).toMatchObject({
        created: true,
      });
    const full = { kind: 'full' };
    expect(await s.upsertTask('u1', A, { key: 'x', title: 'X' })).toEqual(full);
    expect(await s.upsertTask('u1', A, { key: 'done', state: 'working' })).toEqual(full);
    expect(
      await s.upsertTask('u1', A, { key: 'gone', title: 'G', state: 'working', reopen: true }),
    ).toEqual(full);
    expect(await s.upsertTask('u1', A, { key: 'k0', state: 'needs_you' })).toMatchObject({
      changed: true,
    });
    expect(await s.upsertTask('u1', A, { key: 'x', title: 'X', state: 'done' })).toMatchObject({
      created: true,
    });
    await s.upsertTask('u1', A, { key: 'k0', state: 'done' });
    expect(await s.upsertTask('u1', A, { key: 'y', title: 'Y' })).toMatchObject({ created: true });
    // Another agent has its own list.
    expect(await s.upsertTask('u1', B, { key: 'x', title: 'X' })).toMatchObject({ created: true });
  });

  it('pushes out the oldest done task past 50, never an open one', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'open', title: 'Open' });
    for (let i = 1; i < MAX_TASKS_PER_AGENT; i++) {
      ms += 1;
      await s.upsertTask('u1', A, { key: `d${i}`, title: `D${i}`, state: 'done' });
    }
    ms += 1;
    await s.upsertTask('u1', A, { key: 'new', title: 'New' });
    const left = await titles(s);
    expect(left).toHaveLength(MAX_TASKS_PER_AGENT);
    expect(left).toContain('Open');
    expect(left).toContain('New');
    expect(left).toContain('D2');
    expect(left).not.toContain('D1');
  });
});

describe('a task the owner removed', () => {
  async function removed(state: 'working' | 'done' = 'working') {
    const s = store();
    const saved = await s.upsertTask('u1', A, { key: 'k', title: 'T', state, note: 'n' });
    await s.removeTask('u1', A, (saved as { id: string }).id);
    return { s, id: (saved as { id: string }).id };
  }

  it('comes back for nothing but reopen with a title and an open state', async () => {
    const { s } = await removed();
    for (const update of [
      { state: 'done' as const },
      { state: 'stopped' as const },
      { title: 'T', state: 'done' as const },
      { title: 'T', state: 'working' as const, note: 'Half way' },
      { title: 'T', state: 'working' as const, reopen: false },
      { title: 'T', state: 'done' as const, reopen: true },
      { title: 'T', state: 'stopped' as const, reopen: true },
      { title: 'T', reopen: true },
      { state: 'working' as const, reopen: true },
      { title: 'T' },
      { note: 'Half way' },
      { state: 'working' as const },
    ])
      expect(await s.upsertTask('u1', A, { key: 'k', ...update })).toEqual({
        kind: 'removed',
        state: 'working',
      });
    expect(await titles(s)).toEqual([]);
    expect(await s.openTasks('u1', A)).toEqual([]);
  });

  it.each(['working', 'needs_you'] as const)(
    'comes back as a new task when reopened as %s',
    async (state) => {
      const { s, id } = await removed('done');
      ms += 5000;
      expect(
        await s.upsertTask('u1', A, { key: 'k', title: 'T again', state, reopen: true }),
      ).toMatchObject({
        kind: 'saved',
        created: true,
        state,
      });
      const [task] = await s.listTasks('u1', A);
      expect(task).toMatchObject({ title: 'T again', created_at: new Date(ms).toISOString() });
      expect(task).not.toHaveProperty('note');
      expect(task!.id).not.toBe(id);
    },
  );

  it('is forgotten after 30 days, quietly, and the memory is bounded', async () => {
    const path = file();
    const s = store(path);
    for (let i = 0; i < MAX_TASKS_PER_AGENT + 5; i++) {
      ms += 1;
      const saved = await s.upsertTask('u1', A, { key: `k${i}`, title: 'T' });
      await s.removeTask('u1', A, (saved as { id: string }).id);
    }
    const raw = new DatabaseSync(path);
    const count = () => (raw.prepare('SELECT count(*) AS n FROM tasks').get() as { n: number }).n;
    expect(count()).toBe(MAX_TASKS_PER_AGENT);
    ms += TASK_TTL_MS + 1;
    expect(await s.sweepTasks()).toEqual([]);
    expect(count()).toBe(0);
    raw.close();
  });
});

describe('source', () => {
  it('names the call at once and its card once the call has ended', async () => {
    const s = store();
    await s.upsertTask('u1', A, { key: 'k', title: 'T', source: CALL });
    expect((await s.listTasks('u1', A))[0]!.source).toEqual({ kind: 'call', call_id: CALL });
    const card = await s.appendMessage('u1', A, callCard());
    expect((await s.listTasks('u1', A))[0]!.source).toEqual({
      kind: 'call',
      call_id: CALL,
      message_id: card.id,
    });
    await s.deleteMessage('u1', A, card.id);
    expect((await s.listTasks('u1', A))[0]!.source).toEqual({ kind: 'call', call_id: CALL });
  });

  it('names the message, and nothing once the message is deleted', async () => {
    const s = store();
    const { message } = await s.appendUserMessage('u1', A, {
      clientId: '123e4567-e89b-42d3-a456-426614174000',
      text: 'Send it',
      status: 'answered',
    });
    await s.upsertTask('u1', A, { key: 'k', title: 'T', source: message.id });
    expect((await s.listTasks('u1', A))[0]!.source).toEqual({
      kind: 'message',
      message_id: message.id,
    });
    await s.deleteMessage('u1', A, message.id);
    expect((await s.listTasks('u1', A))[0]).not.toHaveProperty('source');
  });

  it('is where the work last started: later updates do not move it, a new start does', async () => {
    const s = store();
    const next = `call_${'d'.repeat(20)}`;
    await s.upsertTask('u1', A, { key: 'k', title: 'T', source: CALL });
    expect(await s.upsertTask('u1', A, { key: 'k', source: next })).toMatchObject({
      changed: false,
    });
    await s.upsertTask('u1', A, { key: 'k', state: 'done', source: next });
    expect((await s.listTasks('u1', A))[0]!.source).toMatchObject({ call_id: CALL });
    await s.upsertTask('u1', A, { key: 'k', state: 'working', source: next });
    expect((await s.listTasks('u1', A))[0]!.source).toMatchObject({ call_id: next });
  });

  it('knows only calls and typed messages of this chat', async () => {
    const s = store();
    await s.appendMessage('u1', A, callCard());
    const { message } = await s.appendUserMessage('u1', A, {
      clientId: '123e4567-e89b-42d3-a456-426614174000',
      text: 'Send it',
      status: 'answered',
    });
    const reply = await s.appendMessage('u1', A, {
      kind: 'agent_text',
      text: 'ok',
      turn_id: undefined,
      partial: false,
    });
    for (const id of [CALL, message.id]) {
      expect(await s.hasTaskSource('u1', A, id)).toBe(true);
      expect(await s.hasTaskSource('u1', B, id)).toBe(false);
      expect(await s.hasTaskSource('u2', A, id)).toBe(false);
    }
    expect(await s.hasTaskSource('u1', A, reply.id)).toBe(false);
    expect(await s.hasTaskSource('u1', A, `call_${'z'.repeat(20)}`)).toBe(false);
  });
});

it('retention: done and stopped after 7 days, open after 30 days without an update', async () => {
  const s = store();
  await s.upsertTask('u1', A, { key: 'done', title: 'Done', state: 'done' });
  await s.upsertTask('u1', A, { key: 'stopped', title: 'Stopped', state: 'stopped' });
  await s.upsertTask('u1', A, { key: 'open', title: 'Open' });
  await s.upsertTask('u1', A, { key: 'busy', title: 'Busy' });
  ms = T0 + TASK_DONE_TTL_MS;
  expect(await s.sweepTasks()).toEqual([]);
  ms += 1;
  expect(await s.sweepTasks()).toEqual([{ userId: 'u1', agentId: A, count: 2 }]);
  expect((await titles(s)).sort()).toEqual(['Busy', 'Open']);
  await s.upsertTask('u1', A, { key: 'busy' });
  ms = T0 + TASK_TTL_MS + 1;
  expect(await s.sweepTasks()).toEqual([{ userId: 'u1', agentId: A, count: 1 }]);
  expect(await titles(s)).toEqual(['Busy']);
});

describe('deletion', () => {
  async function filled(path?: string) {
    const s = store(path);
    await s.upsertTask('u1', A, { key: 'k', title: 'T' });
    await s.upsertTask('u1', B, { key: 'k', title: 'T' });
    await s.upsertTask('u2', A, { key: 'k', title: 'T' });
    return s;
  }
  const left = async (s: SqliteThreadStore) => [
    (await s.listTasks('u1', A)).length,
    (await s.listTasks('u1', B)).length,
    (await s.listTasks('u2', A)).length,
  ];

  it('goes with clear chat, the agent, the person and a chat turned private', async () => {
    let s = await filled();
    expect(await s.clearThread('u1', A)).toEqual({ messages: 0, fileIds: [], tasksGone: true });
    expect(await left(s)).toEqual([0, 1, 1]);
    s = await filled();
    await s.deleteThread('u1', A);
    expect(await left(s)).toEqual([0, 1, 1]);
    s = await filled();
    await s.deleteAllForUser('u1');
    expect(await left(s)).toEqual([0, 0, 1]);
    s = await filled();
    expect(await s.setPrivate('u1', A)).toEqual({ tasksGone: true });
    expect(await left(s)).toEqual([0, 1, 1]);
    expect(await s.upsertTask('u1', A, { key: 'k', title: 'T' })).toEqual({ kind: 'private' });
  });

  it('leaves no row behind, not even the memory of a removed task', async () => {
    const path = file();
    const s = await filled(path);
    const [task] = await s.listTasks('u1', A);
    await s.removeTask('u1', A, task!.id);
    await s.clearThread('u1', A);
    await s.deleteAllForUser('u1');
    await s.deleteAllForUser('u2');
    const raw = new DatabaseSync(path);
    expect(raw.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
    raw.close();
  });
});

describe('on disk', () => {
  it('survives a restart, with title, note and key sealed', async () => {
    const path = file();
    const s = store(path);
    await s.upsertTask('u1', A, {
      key: 'secret-key-name',
      title: 'Secret title words',
      note: 'Secret note words',
      state: 'needs_you',
    });
    const before = await s.listTasks('u1', A);
    await s.close();
    const bytes = readFileSync(path).toString('latin1');
    for (const secret of ['secret-key-name', 'Secret title', 'Secret note'])
      expect(bytes).not.toContain(secret);
    const again = store(path);
    expect(await again.listTasks('u1', A)).toEqual(before);
    expect(await again.upsertTask('u1', A, { key: 'secret-key-name' })).toMatchObject({
      created: false,
    });
  });

  it('adds the table to a database from before it, and drops the tasks of a private chat', async () => {
    const path = file();
    const s = store(path);
    await s.upsertTask('u1', A, { key: 'k', title: 'T' });
    await s.close();
    const raw = new DatabaseSync(path);
    raw.exec('UPDATE threads SET private=1');
    raw.close();
    await store(path).close();
    const after = new DatabaseSync(path);
    expect(after.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 0 });
    after.exec('DROP TABLE tasks; UPDATE threads SET private=0');
    after.close();
    const upgraded = store(path);
    expect(await upgraded.upsertTask('u1', A, { key: 'k', title: 'T' })).toMatchObject({
      created: true,
    });
  });

  it('finds a task by a hash that needs the key, also after the server key changes', async () => {
    const path = file();
    const [one, two] = [1, 2].map((byte) => Buffer.alloc(32, byte).toString('base64'));
    const old = new CredentialCipher(
      messageKeys({ currentVersion: 1, keys: new Map([[1, one!]]) }),
    );
    const next = new CredentialCipher(
      messageKeys({
        currentVersion: 2,
        keys: new Map([
          [1, one!],
          [2, two!],
        ]),
      }),
    );
    const s = store(path, old);
    await s.upsertTask('u1', A, { key: 'k', title: 'T' });
    const gone = await s.upsertTask('u1', A, { key: 'gone', title: 'G' });
    await s.removeTask('u1', A, (gone as { id: string }).id);
    await s.close();
    const raw = new DatabaseSync(path);
    const row = () =>
      raw
        .prepare(
          "SELECT thread_id, key_hash, body FROM tasks WHERE state='working' AND body IS NOT NULL",
        )
        .get() as {
        thread_id: string;
        key_hash: string;
        body: string;
      };
    const before = row();
    for (const guess of ['k', `${before.thread_id}\0k`, `twring-task\0${before.thread_id}\0k`])
      expect(before.key_hash).not.toBe(createHash('sha256').update(guess).digest('hex'));

    const again = store(path, next);
    expect(await again.upsertTask('u1', A, { key: 'gone', title: 'G' })).toMatchObject({
      kind: 'removed',
    });
    expect(await again.upsertTask('u1', A, { key: 'k', note: 'n' })).toMatchObject({
      created: false,
    });
    expect(await again.listTasks('u1', A)).toMatchObject([{ title: 'T', note: 'n' }]);
    expect(row().key_hash).not.toBe(before.key_hash);
    expect(JSON.parse(row().body)).toMatchObject({ key_version: 2 });
    await again.close();

    // The old key is retired: neither the task nor the owner's removal is forgotten.
    const retired = new CredentialCipher(
      messageKeys({ currentVersion: 2, keys: new Map([[2, two!]]) }),
    );
    const last = store(path, retired);
    expect(await last.upsertTask('u1', A, { key: 'gone', title: 'G' })).toMatchObject({
      kind: 'removed',
    });
    expect(await last.listTasks('u1', A)).toMatchObject([{ title: 'T', note: 'n' }]);
    raw.close();
  });

  it('a state from a newer version is not shown, and not open, but stays', async () => {
    const path = file();
    const s = store(path);
    await s.upsertTask('u1', A, { key: 'k', title: 'T' });
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE tasks SET state='paused'");
    expect(await s.listTasks('u1', A)).toEqual([]);
    expect(await s.openTasks('u1', A)).toEqual([]);
    await s.upsertTask('u1', A, { key: 'other', title: 'O' });
    expect(raw.prepare("SELECT count(*) AS n FROM tasks WHERE state='paused'").get()).toEqual({
      n: 1,
    });
    raw.close();
  });

  it('tasks sealed with a lost key do not fill the list', async () => {
    const path = file();
    const s = store(path);
    for (let i = 0; i < MAX_OPEN_TASKS_PER_AGENT; i++)
      await s.upsertTask('u1', A, { key: `k${i}`, title: 'T' });
    await s.close();
    const other = store(path, newCipher());
    expect(await other.listTasks('u1', A)).toEqual([]);
    expect(await other.upsertTask('u1', A, { key: 'new', title: 'New' })).toMatchObject({
      created: true,
    });
    const raw = new DatabaseSync(path);
    expect(raw.prepare('SELECT count(*) AS n FROM tasks').get()).toEqual({ n: 1 });
    raw.close();
  });

  it('skips a task it can no longer read, and the agent can write it again', async () => {
    const path = file();
    const s = store(path);
    await s.upsertTask('u1', A, { key: 'k', title: 'T' });
    await s.close();
    const other = store(path, newCipher());
    expect(await other.listTasks('u1', A)).toEqual([]);
    expect(await other.openTasks('u1', A)).toEqual([]);
    expect(await other.upsertTask('u1', A, { key: 'k', state: 'done' })).toEqual({
      kind: 'not_found',
    });
    expect(await other.upsertTask('u1', A, { key: 'k', title: 'T' })).toMatchObject({
      created: true,
    });
  });
});
