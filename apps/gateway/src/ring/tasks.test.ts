import {
  connectorTaskListSchema,
  errorResponseSchema,
  TASK_DONE_TTL_MS,
  taskListResponseSchema,
  type ThreadSocketFrame,
} from '@twring/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ManualScheduler } from '../calls/testing';
import { startConnectorGateway, type ConnectorGateway } from '../connectors/harness';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { ThreadService } from '../threads/service';
import { TASK_FRAME_GAP_MS } from '../threads/task-frames';
import type { AgentRecord } from '../store/repositories';
import { SqliteThreadStore } from '../threads/store';

const gateways: ConnectorGateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((g) => g.close()));
});
async function gateway(options: Parameters<typeof startConnectorGateway>[0] = {}) {
  const g = await startConnectorGateway({ ring: { push: () => 'sent' }, threads: {}, ...options });
  gateways.push(g);
  return g;
}
async function setupAgent(g: ConnectorGateway, user = 'alice') {
  const paired = await g.pair(user);
  const agentId = await g.createAgent(user, paired.connectorId);
  return { ...paired, agentId };
}
const cp = (value: number) => String.fromCodePoint(value);
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const code = (res: { json(): unknown }) => errorResponseSchema.parse(res.json()).error.code;
const save = (g: ConnectorGateway, token: string, task: Record<string, unknown> = {}) =>
  g.send('POST', '/v1/connectors/tasks', {
    headers: bearer(token),
    body: { local_agent: 'claude-code', key: 'report', ...task },
  });
const list = async (g: ConnectorGateway, agentId: string, user = 'alice') => {
  const res = await g.send('GET', `/v1/agents/${agentId}/tasks`, { user });
  expect(res.statusCode).toBe(200);
  return taskListResponseSchema.parse(res.json()).tasks;
};
const changed = (g: ConnectorGateway) =>
  g.threadFrames.filter(({ frame }) => frame.type === 'tasks.changed');

describe('the work list', () => {
  it('is written by the computer, read by the phone, and announced to the phones', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    const first = await save(g, token, { title: 'Send the report' });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ key: 'report', state: 'working', created: true });
    const second = await save(g, token, { state: 'needs_you', note: 'Which month?' });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ key: 'report', state: 'needs_you', created: false });
    const tasks = await list(g, agentId);
    expect(tasks).toMatchObject([
      { agent_id: agentId, title: 'Send the report', state: 'needs_you', note: 'Which month?' },
    ]);
    expect(tasks[0]).not.toHaveProperty('source');
    const open = await g.send('GET', '/v1/connectors/tasks?local_agent=claude-code', {
      headers: bearer(token),
    });
    expect(connectorTaskListSchema.parse(open.json()).tasks).toMatchObject([
      { key: 'report', title: 'Send the report', state: 'needs_you', note: 'Which month?' },
    ]);
    // The second change is within the gap after the first frame; its own comes at the end of it.
    expect(changed(g)).toEqual([
      { userId: 'alice', frame: { type: 'tasks.changed', agent_id: agentId } },
    ]);
  });

  it('sends no frame for an unchanged update, and never a message, ring or push', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    await save(g, token, { title: 'T' });
    const again = await save(g, token, { title: 'T', state: 'working' });
    expect([again.statusCode, again.json()]).toEqual([
      200,
      { key: 'report', state: 'working', created: false },
    ]);
    await save(g, token, { state: 'needs_you' });
    expect(g.threadFrames).toEqual(changed(g));
    expect(g.ring!.pushes).toEqual([]);
    const page = await g.send('GET', `/v1/agents/${agentId}/messages`, { user: 'alice' });
    expect(page.json()).toEqual({ messages: [], has_more: false });
  });

  it('the owner removes a task; only an explicit reopen brings it back', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    await save(g, token, { title: 'T' });
    const [task] = await list(g, agentId);
    const path = `/v1/agents/${agentId}/tasks/${task!.id}`;
    expect((await g.send('DELETE', path, { user: 'alice' })).statusCode).toBe(204);
    expect(await list(g, agentId)).toEqual([]);
    expect((await g.send('DELETE', path, { user: 'alice' })).statusCode).toBe(204);
    for (const state of ['done', 'working']) {
      const late = await save(g, token, { title: 'T', state });
      expect([late.statusCode, late.json()]).toEqual([
        200,
        { key: 'report', state: 'working', created: false, removed: true },
      ]);
    }
    const back = await save(g, token, { title: 'T', state: 'working', reopen: true });
    expect([back.statusCode, back.json()]).toEqual([
      201,
      { key: 'report', state: 'working', created: true },
    ]);
    expect(await list(g, agentId)).toHaveLength(1);
  });

  it("never reaches or tells of another person's or agent's task", async () => {
    const g = await gateway();
    const { token, agentId, connectorId } = await setupAgent(g);
    const bob = await setupAgent(g, 'bob');
    const gemini = await g.createAgent('alice', connectorId, 'gemini');
    await save(g, token, { title: 'T' });
    const [task] = await list(g, agentId);
    const unknown = `tsk_${'z'.repeat(20)}`;
    for (const [user, agent, id, status] of [
      ['bob', agentId, task!.id, 404],
      // In one's own list, an id from elsewhere answers like one that never was.
      ['bob', bob.agentId, task!.id, 204],
      ['bob', bob.agentId, unknown, 204],
      ['alice', gemini, task!.id, 204],
    ] as const) {
      const res = await g.send('DELETE', `/v1/agents/${agent}/tasks/${id}`, { user });
      expect(res.statusCode).toBe(status);
    }
    expect((await g.send('GET', `/v1/agents/${agentId}/tasks`, { user: 'bob' })).statusCode).toBe(
      404,
    );
    const theirs = await save(g, bob.token, { state: 'done' });
    expect([theirs.statusCode, code(theirs)]).toEqual([404, 'task_not_found']);
    expect(await list(g, agentId)).toMatchObject([{ state: 'working' }]);
    expect(
      (await g.send('DELETE', `/v1/agents/${agentId}/tasks/nope`, { user: 'alice' })).statusCode,
    ).toBe(404);
  });

  it('refuses a private chat, and empties the list of one that becomes private', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    await save(g, token, { title: 'T' });
    await g.threads!.store.setPrivate('alice', agentId);
    expect(await list(g, agentId)).toEqual([]);
    const saved = await save(g, token, { title: 'T' });
    expect([saved.statusCode, code(saved)]).toEqual([409, 'private_chat']);
    const read = await g.send('GET', '/v1/connectors/tasks?local_agent=claude-code', {
      headers: bearer(token),
    });
    expect([read.statusCode, code(read)]).toEqual([409, 'private_chat']);
  });

  it('refuses a shared computer and a scoped session', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    expect((await save(g, token, { title: 'T', session_scope: 'someone' })).statusCode).toBe(400);
    const find = g.stores.connectors.findByTokenHash.bind(g.stores.connectors);
    vi.spyOn(g.stores.connectors, 'findByTokenHash').mockImplementation(async (hash) => {
      const record = await find(hash);
      return record && { ...record, shared: true };
    });
    for (const res of [
      await save(g, token, { title: 'T' }),
      await g.send('GET', '/v1/connectors/tasks?local_agent=claude-code', {
        headers: bearer(token),
      }),
    ])
      expect([res.statusCode, code(res)]).toEqual([403, 'session_scoped']);
    expect(await list(g, agentId)).toEqual([]);
  });

  it('refuses the 21st open task, an unsaved agent, a bad token and too many requests', async () => {
    const g = await gateway();
    const { token } = await setupAgent(g);
    for (let i = 0; i < 20; i++)
      expect((await save(g, token, { key: `k${i}`, title: 'T' })).statusCode).toBe(201);
    const full = await save(g, token, { title: 'T' });
    expect([full.statusCode, code(full)]).toEqual([409, 'tasks_full']);
    const unsaved = await save(g, token, { local_agent: 'gemini', title: 'T' });
    expect([unsaved.statusCode, code(unsaved)]).toEqual([404, 'agent_not_saved']);
    const bad = `cct_${'z'.repeat(43)}`;
    for (const res of [
      await save(g, bad, { title: 'T' }),
      await g.send('GET', '/v1/connectors/tasks?local_agent=claude-code', { headers: bearer(bad) }),
    ])
      expect([res.statusCode, code(res)]).toEqual([401, 'connector_invalid']);
    let last = 0;
    for (let i = 0; i < 10; i++) last = (await save(g, token, { key: 'k0' })).statusCode;
    expect(last).toBe(429);
  });

  it('names the field it refuses, never what was in it', async () => {
    const g = await gateway();
    const { token } = await setupAgent(g);
    for (const [task, field] of [
      [{ title: 'hush '.repeat(40) }, 'title'],
      [{ title: 'T', state: 'hush' }, 'state'],
      [{ title: 'T', note: 'hush '.repeat(80) }, 'note'],
      [{ title: 'T', hush: 'hush' }, 'unknown field'],
    ] as const) {
      const res = await save(g, token, task);
      expect(res.statusCode).toBe(400);
      const { message } = errorResponseSchema.parse(res.json()).error;
      expect(message).toContain(`(${field}`);
      expect(message).not.toContain('hush');
    }
  });

  it('has a read limit of its own, so it never uses up the one for chats', async () => {
    const g = await gateway({ threads: { readRatePerMinute: 2 } });
    const { agentId } = await setupAgent(g);
    const get = async (path: string) =>
      (await g.send('GET', `/v1/agents/${agentId}/${path}`, { user: 'alice' })).statusCode;
    expect([await get('tasks'), await get('tasks'), await get('tasks')]).toEqual([200, 200, 429]);
    expect(await get('messages')).toBe(200);
  });

  it('leaves nothing behind when the agent is deleted while a task is saved', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    const { store } = g.threads!;
    const upsert = store.upsertTask.bind(store);
    vi.spyOn(store, 'upsertTask').mockImplementationOnce(async (...args) => {
      await g.send('DELETE', `/v1/agents/${agentId}`, { user: 'alice' });
      return upsert(...args);
    });
    const res = await save(g, token, { title: 'T' });
    expect([res.statusCode, code(res)]).toEqual([404, 'agent_not_saved']);
    expect(await store.listThreads('alice')).toEqual([]);
    expect(changed(g)).toEqual([]);
  });

  it('cleans hostile text and refuses what is too long', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    await save(g, token, {
      title: `Pay\r\n${cp(0x202e)}<b>[now](https://x.example)</b>${cp(0)}`,
      note: `line one\nline two${cp(0x2066)}`,
    });
    expect(await list(g, agentId)).toMatchObject([
      { title: 'Pay <b>[now](https://x.example)</b>', note: 'line one line two' },
    ]);
    expect((await save(g, token, { title: 'x'.repeat(141) })).statusCode).toBe(400);
    const huge = await save(g, token, { title: 'x'.repeat(1024 * 1024) });
    expect(huge.statusCode).toBeGreaterThanOrEqual(400);
    expect(huge.statusCode).toBeLessThan(500);
    expect((await save(g, token, { title: '\n' })).statusCode).toBe(400);
  });

  it("keeps a typed message as the source, and drops anyone else's", async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    const bob = await setupAgent(g, 'bob');
    const typed = (user: string, agent: string) =>
      g.threads!.store.appendUserMessage(user, agent, {
        clientId: '123e4567-e89b-42d3-a456-426614174000',
        text: 'Send it',
        status: 'answered',
      });
    const mine = await typed('alice', agentId);
    const theirs = await typed('bob', bob.agentId);
    const dropped = [theirs.message.id, `call_${'z'.repeat(20)}`, 'not-an-id', ''];
    for (const [index, source] of dropped.entries())
      expect((await save(g, token, { key: `x${index}`, title: 'X', source })).statusCode).toBe(201);
    for (const task of await list(g, agentId)) expect(task).not.toHaveProperty('source');
    await save(g, token, { title: 'T', source: mine.message.id });
    expect((await list(g, agentId)).find((task) => task.title === 'T')?.source).toEqual({
      kind: 'message',
      message_id: mine.message.id,
    });
  });

  it('keeps a live call as the source, and shows its card after the call', async () => {
    const g = await gateway({ calls: {} });
    const alice = await g.connect('alice');
    const agentId = await g.createAgent('alice', alice.connectorId);
    const bob = await g.connect('bob');
    const bobAgent = await g.createAgent('bob', bob.connectorId);
    const started = await g.send('POST', '/v1/calls', {
      user: 'alice',
      body: { agent_id: agentId },
    });
    expect(started.statusCode).toBe(201);
    const callId = started.json<{ call_id: string }>().call_id;
    await save(g, alice.token, { title: 'T', source: callId });
    expect((await list(g, agentId))[0]!.source).toEqual({ kind: 'call', call_id: callId });
    await save(g, bob.token, { title: 'T', source: callId });
    expect((await list(g, bobAgent, 'bob'))[0]).not.toHaveProperty('source');

    await g.threads!.service.recordCall('alice', {
      kind: 'call',
      call_id: callId,
      agent_id: agentId,
      agent_name: 'Laptop Claude',
      started_at: '2026-12-26T10:00:00.000Z',
      duration_s: 30,
      outcome: 'completed',
      end_reason: 'hangup',
    });
    const card = await g.threads!.store.findCall('alice', callId);
    expect((await list(g, agentId))[0]!.source).toEqual({
      kind: 'call',
      call_id: callId,
      message_id: card!.message.id,
    });
  });

  it('goes with clear chat, delete agent and delete my data, over the routes', async () => {
    const g = await gateway();
    const { token, agentId } = await setupAgent(g);
    await save(g, token, { title: 'T' });
    await g.send('DELETE', `/v1/agents/${agentId}/messages`, { user: 'alice' });
    expect(await list(g, agentId)).toEqual([]);
    await save(g, token, { title: 'T' });
    await g.send('DELETE', `/v1/agents/${agentId}`, { user: 'alice' });
    expect(await g.threads!.store.listTasks('alice', agentId)).toEqual([]);
    const next = await setupAgent(g);
    await save(g, next.token, { title: 'T' });
    expect((await g.send('DELETE', '/v1/me/data', { user: 'alice' })).statusCode).toBe(200);
    expect(await g.threads!.store.listTasks('alice', next.agentId)).toEqual([]);
  });

  it('delete my data also takes what a computer was still saving when the chats went', async () => {
    const g = await gateway();
    const { agentId } = await setupAgent(g);
    const store = g.threads!.store;
    const remove = g.stores.agents.deleteAllForUser.bind(g.stores.agents);
    vi.spyOn(g.stores.agents, 'deleteAllForUser').mockImplementation(async (userId) => {
      // The chats are gone already; a request that had passed its checks writes now.
      await store.upsertTask('alice', agentId, { key: 'late', title: 'Late' });
      expect(await store.listTasks('alice', agentId)).toHaveLength(1);
      return remove(userId);
    });
    expect((await g.send('DELETE', '/v1/me/data', { user: 'alice' })).statusCode).toBe(200);
    expect(await store.listTasks('alice', agentId)).toEqual([]);
    expect(await store.listThreads('alice')).toEqual([]);
  });
});

it('logs ids, state, counts and lengths, never the words or the key; the sweep tells phones', async () => {
  let ms = Date.parse('2026-12-26T10:00:00.000Z');
  const keys = { currentVersion: 1, keys: new Map([[1, Buffer.alloc(32, 7).toString('base64')]]) };
  const store = new SqliteThreadStore(
    ':memory:',
    new CredentialCipher(messageKeys(keys)),
    () => new Date(ms),
  );
  const logs: Record<string, unknown>[] = [];
  const frames: ThreadSocketFrame[] = [];
  const scheduler = new ManualScheduler();
  const service = new ThreadService({
    store,
    scheduler,
    now: () => ms,
    agents: { get: () => Promise.resolve({} as AgentRecord) },
    agentFactory: () => () => Promise.reject(new Error('unused')),
    agentStatus: () => 'offline',
    hasLiveCallToAgent: () => false,
    notify: (_user, frame) => frames.push(frame),
    log: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj) },
  });
  const agent = `agt_${'a'.repeat(20)}`;
  await service.saveTask('u1', agent, { key: 'hush-key', title: 'Hush title', note: 'Hush note' });
  await service.saveTask('u1', agent, { key: 'hush-key' });
  await service.saveTask('u1', agent, { key: 'other', title: 'Hush two', state: 'done' });
  const [first] = (await store.listTasks('u1', agent)).filter((task) => task.state === 'working');
  await service.removeTask('u1', agent, first!.id);
  await service.removeTask('u1', agent, first!.id);
  // First at once; the two after it as one.
  expect(frames).toHaveLength(1);
  scheduler.advance(TASK_FRAME_GAP_MS);
  expect(frames).toHaveLength(2);
  scheduler.advance(TASK_FRAME_GAP_MS);
  const sweeps = vi.spyOn(store, 'sweepTasks');
  await service.sweep();
  ms += 59_999;
  await service.sweep();
  expect(sweeps).toHaveBeenCalledTimes(1);
  ms += TASK_DONE_TTL_MS;
  await service.sweep();
  expect(logs.map((entry) => entry.event)).toEqual([
    'task_saved',
    'task_saved',
    'task_removed',
    'tasks_expired',
  ]);
  expect(logs[0]).toEqual({
    event: 'task_saved',
    agent_id: agent,
    task_id: first!.id,
    state: 'working',
    created: true,
    title_length: 10,
    note_length: 9,
  });
  expect(JSON.stringify(logs)).not.toMatch(/hush/i);
  expect(frames).toEqual(Array(3).fill({ type: 'tasks.changed', agent_id: agent }));
  await service.saveTask('u1', agent, { key: 'again', title: 'Hush' });
  expect(scheduler.pending).toBe(1);
  service.stop();
  expect(scheduler.pending).toBe(0);
  await store.close();
});
