import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_MESSAGES_PER_THREAD,
  STARS_FEATURE,
  starredPageResponseSchema,
  threadListResponseSchema,
  threadMessageSchema,
  type ThreadSocketFrame,
} from '@twring/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TEST_KEYS } from '../connectors/harness';
import { CredentialCipher, messageKeys } from '../store/cipher';
import { createMemoryStores } from '../store/repositories';
import type { RingService } from '../ring/service';
import { registerThreadRoutes } from './routes';
import { ThreadService } from './service';
import { SqliteThreadStore } from './store';

const AGENT = `agt_${'a'.repeat(20)}`;
const OTHER_AGENT = `agt_${'b'.repeat(20)}`;
const BOB_AGENT = `agt_${'c'.repeat(20)}`;
const NOBODY = `msg_${'z'.repeat(20)}`;

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup(path = ':memory:') {
  const stores = createMemoryStores(TEST_KEYS);
  let clock = Date.parse('2026-12-30T00:00:00.000Z');
  const store = new SqliteThreadStore(
    path,
    new CredentialCipher(messageKeys(TEST_KEYS)),
    () => new Date((clock += 1_000)),
  );
  const at = new Date(clock).toISOString();
  for (const [id, user] of [
    [AGENT, 'alice'],
    [OTHER_AGENT, 'alice'],
    [BOB_AGENT, 'bob'],
  ] as const)
    await stores.agents.create({
      id,
      user_id: user,
      name: 'Agent',
      protocol: 'cord-rest',
      endpoint_url: 'https://example.com/agent',
      voice_id: 'flux-aura-en',
      status: 'ready',
      created_at: at,
      updated_at: at,
    });
  const frames: { userId: string; frame: ThreadSocketFrame; feature?: string }[] = [];
  // Every ring and every push goes through here; the names of what was asked are kept.
  const rung: string[] = [];
  const ring = new Proxy({} as RingService, {
    get: (_target, name) => () => {
      rung.push(String(name));
      return Promise.resolve(undefined);
    },
  });
  const service = new ThreadService({
    store,
    agents: stores.agents,
    agentFactory: () => () => Promise.reject(new Error('no turns here')),
    agentStatus: () => 'online',
    hasLiveCallToAgent: () => false,
    notify: (userId, frame, feature) => frames.push({ userId, frame, feature }),
    ring,
  });
  await service.start();
  const app = Fastify();
  registerThreadRoutes(app, {
    service,
    store,
    agents: stores.agents,
    writeRatePerMinute: 1_000,
    readRatePerMinute: 1_000,
    messagesPerDay: 1_000,
    userFor: (request) => (request.headers['x-user'] as string | undefined) ?? 'alice',
    transcribeVoiceNote: vi.fn(),
    filesEnabled: true,
  });
  await app.ready();
  closers.push(async () => {
    service.stop();
    await app.close();
    await store.close();
  });
  const call = (method: 'GET' | 'PUT' | 'DELETE', url: string, user = 'alice') =>
    app.inject({ method, url, headers: { 'x-user': user } });
  const star = (id: string, method: 'PUT' | 'DELETE' = 'PUT', user = 'alice', agent = AGENT) =>
    call(method, `/v1/agents/${agent}/messages/${id}/star`, user);
  const starred = async (query = '', user = 'alice', agent = AGENT) =>
    starredPageResponseSchema.parse(
      (await call('GET', `/v1/agents/${agent}/starred${query}`, user)).json(),
    );
  const agentSays = async (text: string, agent = AGENT, user = 'alice') =>
    (
      await store.appendMessage(user, agent, {
        kind: 'agent_text',
        text,
        partial: false,
        clientId: randomUUID(),
      })
    ).message;
  const rows = () =>
    (
      (store as unknown as { db: DatabaseSync }).db
        .prepare('SELECT count(*) AS n FROM message_stars')
        .get() as { n: number }
    ).n;
  return { store, service, frames, rung, call, star, starred, agentSays, rows };
}

describe('stars', () => {
  it('stars and unstars: the message says so, a new rev, and nothing else moves', async () => {
    const t = await setup();
    const first = await t.agentSays('keep this');
    await t.agentSays('later');
    const [before] = await t.store.listThreads('alice');
    const on = await t.star(first.id);
    expect(on.statusCode).toBe(200);
    const message = threadMessageSchema.parse(on.json<{ message: unknown }>().message);
    expect(message).toEqual({ ...first, starred: true, rev: 3 });
    // The person's other phones: one frame, and what a phone that was away reads after its rev.
    // Only for apps with stars: an older one would show the message above a gap.
    expect(t.frames).toEqual([
      { userId: 'alice', frame: { type: 'message.upserted', message }, feature: STARS_FEATURE },
    ]);
    const away = await t.call('GET', `/v1/agents/${AGENT}/messages?after_rev=2`);
    expect(away.json<{ messages: unknown }>().messages).toEqual([message]);
    // Same place in the list, same count of unread, no push and no ring.
    expect((await t.store.listThreads('alice'))[0]).toEqual(before);
    expect(t.rung).toEqual([]);

    const off = threadMessageSchema.parse(
      (await t.star(first.id, 'DELETE')).json<{ message: unknown }>().message,
    );
    expect(off).toEqual({ ...first, rev: 4 });
    expect(t.frames).toHaveLength(2);
    expect((await t.starred()).items).toEqual([]);
  });

  it('a repeat is a success that writes and sends nothing', async () => {
    const t = await setup();
    const { id } = await t.agentSays('keep this');
    expect((await t.star(id, 'DELETE')).statusCode).toBe(200);
    expect(t.frames).toEqual([]);
    const first = (await t.star(id)).json<unknown>();
    const again = await t.star(id);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first);
    expect(t.frames).toHaveLength(1);
  });

  it("refuses unknown messages, another person's, another agent's, and other kinds", async () => {
    const t = await setup();
    const bobs = await t.agentSays('bob', BOB_AGENT, 'bob');
    const others = await t.agentSays('other', OTHER_AGENT);
    const mine = await t.agentSays('mine');
    for (const id of [NOBODY, bobs.id, others.id, 'nonsense'])
      expect((await t.star(id)).statusCode).toBe(404);
    expect((await t.star(mine.id, 'PUT', 'bob')).statusCode).toBe(404);
    expect((await t.star(bobs.id, 'PUT', 'alice', BOB_AGENT)).statusCode).toBe(404);
    const notice = await t.store.appendMessage('alice', AGENT, {
      kind: 'notice',
      code: 'new_session',
    });
    // Kept in the table as text for an older server, but still a question.
    const choice = await t.store.appendMessage('alice', AGENT, {
      kind: 'choice',
      choice_id: 'c1',
      question: 'Which?',
      options: [
        { id: 'one', label: 'One' },
        { id: 'two', label: 'Two' },
      ],
      status: 'pending',
      expires_at: '2026-12-31T00:00:00.000Z',
    });
    for (const id of [notice.id, choice.id]) {
      const refused = await t.star(id);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe('not_starrable');
    }
    expect(t.rows()).toBe(0);
    expect(t.frames).toEqual([]);
  });

  it('a private chat has no stars, and loses those from before', async () => {
    const t = await setup();
    const { id } = await t.agentSays('from before');
    await t.star(id);
    await t.store.setPrivate('alice', AGENT);
    expect(t.rows()).toBe(0);
    expect((await t.starred()).items).toEqual([]);
    for (const method of ['PUT', 'DELETE'] as const) {
      const refused = await t.star(id, method);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<{ error: { code: string } }>().error.code).toBe('not_starrable');
    }
    const page = await t.store.listMessages('alice', AGENT, { limit: 10 });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).not.toHaveProperty('starred');
  });

  it('lists the newest star first, in pages, with only this chat in it', async () => {
    const t = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await t.agentSays(`m${i}`)).id);
    const other = await t.agentSays('other', OTHER_AGENT);
    await t.star(other.id, 'PUT', 'alice', OTHER_AGENT);
    const order = [ids[3]!, ids[0]!, ids[4]!, ids[1]!, ids[2]!];
    for (const id of order) await t.star(id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await t.starred(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(page.items.every((item) => 'starred' in item.message)).toBe(true);
      seen.push(...page.items.map((item) => item.message.id));
      cursor = page.next_cursor;
    } while (cursor && ++pages < 10);
    expect(seen).toEqual([...order].reverse());
    const bad = (query: string) => t.call('GET', `/v1/agents/${AGENT}/starred${query}`);
    expect((await bad('?limit=51')).statusCode).toBe(400);
    expect((await bad('?cursor=bm9wZQ')).statusCode).toBe(400);
    expect((await t.call('GET', `/v1/agents/${AGENT}/starred`, 'bob')).statusCode).toBe(404);
  });

  it('goes with the message, the chat, the agent and the person', async () => {
    const t = await setup();
    const starOne = async (agent = AGENT, user = 'alice') => {
      const { id } = await t.agentSays('keep', agent, user);
      expect((await t.star(id, 'PUT', user, agent)).statusCode).toBe(200);
      return id;
    };
    await starOne(BOB_AGENT, 'bob');
    const one = await starOne();
    await t.service.deleteMessage('alice', AGENT, one);
    expect(t.rows()).toBe(1);
    await starOne();
    await t.service.clear('alice', AGENT);
    expect(t.rows()).toBe(1);
    await starOne();
    await t.service.deleteAgent('alice', AGENT);
    expect(t.rows()).toBe(1);
    await starOne();
    await starOne(OTHER_AGENT);
    await t.service.deleteAllForUser('alice');
    expect(t.rows()).toBe(1);
  });

  it('a starred message outlives the message limit; an unstarred one does not', async () => {
    const t = await setup();
    const kept = await t.agentSays('keep');
    const lost = await t.agentSays('let go');
    await t.star(kept.id);
    for (let i = 0; i < MAX_MESSAGES_PER_THREAD; i++) await t.agentSays('later');
    expect((await t.starred()).items.map((item) => item.message.id)).toEqual([kept.id]);
    expect(await t.store.findMessageById('alice', AGENT, lost.id)).toBeUndefined();
    await t.star(kept.id, 'DELETE');
    await t.agentSays('one more');
    expect(await t.store.findMessageById('alice', AGENT, kept.id)).toBeUndefined();
  }, 30_000);

  it('the thread list says this server keeps stars', async () => {
    const t = await setup();
    const list = threadListResponseSchema.parse((await t.call('GET', '/v1/threads')).json());
    expect(list.stars).toBe(true);
  });

  it('an older server that does not know the table still deletes the message and its star', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cord-stars-'));
    const path = join(dir, 'threads.db');
    const t = await setup(path);
    // After the database has closed.
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const { id } = await t.agentSays('keep');
    await t.star(id);
    const older = new DatabaseSync(path);
    older.exec('PRAGMA foreign_keys=ON');
    // What it reads of the message is as before: the star is not in the message's own row.
    const row = older.prepare('SELECT kind, meta FROM messages WHERE id=?').get(id) as {
      meta: string;
    };
    expect(row.meta).not.toContain('star');
    older.prepare('DELETE FROM messages WHERE id=?').run(id);
    older.close();
    expect(t.rows()).toBe(0);
  });
});
