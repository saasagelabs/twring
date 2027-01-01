import type { ConnectorTaskUpsert } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { ConnectorConfig } from './config';
import type { FetchFn } from './ring';
import { taskText, type WorkMark } from '@twring/contracts';
import { noteWork, postTask, titleKey, WorkList, workLineKey } from './tasks';

const TOKEN = `cct_${'t'.repeat(43)}`;
const agent = { kind: 'claude-code' as const, command: 'claude', args: [], cwd: '/w' };
const config: ConnectorConfig = {
  server: 'https://cord.example.com',
  connector_id: `con_${'d'.repeat(20)}`,
  token: TOKEN,
  name: 'Laptop',
  agents: [
    { ...agent, id: 'claude-code', label: 'Claude Code' },
    { ...agent, id: 'codex', label: 'Codex', kind: 'codex' },
  ],
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const saved = (state = 'working', extra = {}) =>
  json(201, { key: 'k', state, created: true, ...extra });
const refused = (status: number, code: string) =>
  json(status, { error: { code, message: 'No.', request_id: 'r' } });

/** Twring's work list, answering each request with the next of `answers` (the last one repeats). */
function twring(...answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; init: RequestInit; body: ConnectorTaskUpsert }[] = [];
  const fetch: FetchFn = (url, init) => {
    const body = JSON.parse(init.body as string) as ConnectorTaskUpsert;
    const answer = answers[Math.min(calls.length, answers.length - 1)]!;
    calls.push({ url, init, body });
    return Promise.resolve().then(answer);
  };
  return { fetch, calls };
}

const mark = (over: Partial<WorkMark> = {}): WorkMark => ({
  name: 'docs',
  state: 'working',
  text: 'Update the docs',
  ...over,
});

describe('postTask', () => {
  it('posts the task with the computer’s key', async () => {
    const server = twring(() => saved());
    expect(await postTask(config, 'codex', { key: 'k', title: 'T' }, server)).toEqual({
      saved: true,
      state: 'working',
    });
    const [call] = server.calls;
    expect(call!.url).toBe('https://cord.example.com/v1/connectors/tasks');
    expect(call!.init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(call!.body).toEqual({ local_agent: 'codex', key: 'k', title: 'T' });
  });

  it('tries once more after no answer or a 5xx, with the same key, and not after a refusal', async () => {
    const down = () => Promise.reject(new TypeError('fetch failed'));
    const back = twring(down, () => saved());
    expect(await postTask(config, 'codex', { key: 'k' }, back)).toMatchObject({ saved: true });
    expect(back.calls.map((call) => call.body.key)).toEqual(['k', 'k']);
    const broken = twring(() => json(503, {}));
    expect(await postTask(config, 'codex', { key: 'k' }, broken)).toEqual({
      saved: false,
      code: 'unsure',
    });
    expect(broken.calls).toHaveLength(2);
    for (const [status, code] of [
      [404, 'task_not_found'],
      [409, 'tasks_full'],
      [409, 'private_chat'],
    ] as const) {
      const server = twring(() => refused(status, code));
      expect(await postTask(config, 'codex', { key: 'k' }, server)).toEqual({ saved: false, code });
      expect(server.calls).toHaveLength(1);
    }
  });

  it('gives each try 3.5 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
    try {
      const fetch: FetchFn = (_url, init) => {
        init.signal!.throwIfAborted();
        return Promise.resolve(saved());
      };
      expect(await postTask(config, 'codex', { key: 'k' }, { fetch })).toEqual({
        saved: false,
        code: 'unsure',
      });
      expect(timeout.mock.calls).toEqual([[3_500], [3_500]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it('a stopped connector does not try again, and an answer it cannot read is not "saved"', async () => {
    const stop = new AbortController();
    const server = twring(() => {
      stop.abort();
      throw new TypeError('aborted');
    });
    await postTask(config, 'codex', { key: 'k' }, { ...server, signal: stop.signal });
    expect(server.calls).toHaveLength(1);
    const odd = twring(() => json(200, { ok: true }));
    expect(await postTask(config, 'codex', { key: 'k' }, odd)).toMatchObject({ code: 'unsure' });
    const gone = twring(() => saved('done', { removed: true }));
    expect(await postTask(config, 'codex', { key: 'k' }, gone)).toMatchObject({ code: 'removed' });
  });
});

describe('text and keys', () => {
  it('cuts long text at a word, and never through an emoji', () => {
    expect(taskText('short  one\n', 140)).toBe('short one');
    const cut = taskText('word '.repeat(60), 140);
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut.endsWith('word…')).toBe(true);
    for (const pad of ['', 'x']) {
      const emoji = taskText(pad + '🚀'.repeat(100), 140);
      expect(emoji.length).toBeLessThanOrEqual(140);
      expect(() => encodeURIComponent(emoji)).not.toThrow();
    }
    expect(taskText('half \ud83d', 140)).toBe('half');
  });

  it('makes the keys the Hermes plugin makes', () => {
    // From `key_for` in integrations/hermes/twring_tasks.py.
    const fromHermes: [string, string][] = [
      ['Update the docs', 't-520c1cb4da0aa2a9d576cca0'],
      ['  update THE docs. ', 't-520c1cb4da0aa2a9d576cca0'],
      ['Fix it \u2014 today, please!', 't-b4ce013975aa59abfeb9c2bc'],
      ['Run `a\u2014b` \u2014 now', 't-253d8a8e4e2a6db8a8839ee5'],
      ['Straße İstanbul ışık ΣΣ', 't-5cecbd9c31ee2a591a6350fe'],
      ['ஒரு வேலை 🚀 ﬁx\u200b it', 't-974feb629afe2c815e155433'],
      ['?!', 't-545f940d19fadff4ad456f91'],
      ['½ … café cafe\u0301', 't-6894fd09c99b0ceb511aab41'],
    ];
    for (const [title, key] of fromHermes) expect(titleKey(title), title).toBe(key);
  });

  it('a job in a reply has one key per session and name', () => {
    expect(workLineKey('s1', 'docs')).toMatch(/^w-[0-9a-f]{24}$/);
    expect(workLineKey('s1', 'docs')).not.toBe(workLineKey('s2', 'docs'));
  });
});

describe('the work list', () => {
  it('sends a new job with its title and an update with its note, and where it was asked', async () => {
    const server = twring(() => saved());
    const list = new WorkList({ config, ...server });
    await list.add('codex', 's1', mark(), 'call_1');
    await list.add('codex', 's1', mark({ state: 'done', text: 'Merged.' }), 'call_1');
    await list.add('codex', 's1', mark({ state: 'stopped', text: '' }));
    const key = workLineKey('s1', 'docs');
    expect(server.calls.map((call) => call.body)).toEqual([
      {
        local_agent: 'codex',
        key,
        state: 'working',
        title: 'Update the docs',
        source: 'call_1',
      },
      { local_agent: 'codex', key, state: 'done', note: 'Merged.', source: 'call_1' },
      { local_agent: 'codex', key, state: 'stopped' },
    ]);
    expect(list.takeUnsaved('codex', 's1')).toBeUndefined();
  });

  it('sends one after the other for an agent, and never holds up another agent', async () => {
    const order: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const fetch: FetchFn = async (_url, init) => {
      const body = JSON.parse(init.body as string) as ConnectorTaskUpsert;
      order.push(`${body.local_agent} ${body.state}`);
      if (order.length === 1) await slow;
      return saved();
    };
    const list = new WorkList({ config, fetch });
    const first = list.add('codex', 's', mark());
    const second = list.add('codex', 's', mark({ state: 'done' }));
    await list.add('claude-code', 's', mark());
    expect(order).toEqual(['codex working', 'claude-code working']);
    release();
    await Promise.all([first, second]);
    expect(order[2]).toBe('codex done');
  });

  it('remembers what was not saved for that session only, tells it once, and logs no words', async () => {
    const lines: string[] = [];
    const server = twring(
      () => refused(409, 'tasks_full'),
      () => refused(404, 'task_not_found'),
    );
    const list = new WorkList({ config, ...server, log: (line) => lines.push(line) });
    await list.add('codex', 's1', mark());
    expect(list.takeUnsaved('codex', 's2')).toBeUndefined();
    expect(list.takeUnsaved('claude-code', 's1')).toBeUndefined();
    const told = list.takeUnsaved('codex', 's1');
    expect(told?.line).toBe(
      '[Twring could not put "Update the docs" on the work list. Write it in twring-requests.md instead.]',
    );
    expect(list.takeUnsaved('codex', 's1')).toBeUndefined();
    told!.putBack();
    await list.add('codex', 's1', mark({ state: 'done', text: 'x' }));
    expect(list.takeUnsaved('codex', 's1')?.line).toBe(
      '[Twring could not put "Update the docs", "docs" on the work list. Write them in twring-requests.md instead.]',
    );
    expect(lines).toEqual([
      'work list: a job was not saved (tasks_full)',
      'work list: a job was not saved (task_not_found)',
    ]);
  });

  it('asks nothing of a server that takes no work lines, and says nothing about a removed job', async () => {
    const server = twring(() => saved('working', { removed: true }));
    const off = new WorkList({ config, ...server, offered: () => false });
    await off.add('codex', 's1', mark());
    expect(server.calls).toHaveLength(0);
    expect(off.takeUnsaved('codex', 's1')).toBeDefined();
    const on = new WorkList({ config, ...server });
    await on.add('codex', 's1', mark());
    expect(server.calls).toHaveLength(1);
    expect(on.takeUnsaved('codex', 's1')).toBeUndefined();
  });
});

describe('the list of an agent told with every turn', () => {
  const named = () => true;

  it('keeps jobs by the agent’s own names and knows what is open', async () => {
    const server = twring(
      () => saved('working'),
      () => saved('needs_you'),
      () => saved('done'),
    );
    const list = new WorkList({ config, ...server, named });
    await list.add('codex', 's1', mark({ name: 'Docs' }));
    expect(list.open('codex')).toEqual([
      { name: 'docs', state: 'working', title: 'Update the docs' },
    ]);
    await list.add('codex', 's2', mark({ state: 'needs_you', text: 'Which ones?' }));
    expect(list.open('codex')).toEqual([
      { name: 'docs', state: 'needs_you', title: 'Update the docs' },
    ]);
    await list.add('codex', undefined, mark({ state: 'done', text: '' }));
    expect(list.open('codex')).toEqual([]);
    expect(server.calls.map((call) => call.body.key)).toEqual(['a.docs', 'a.docs', 'a.docs']);
  });

  it('reads the open jobs after a restart, but a job written down meanwhile wins', async () => {
    const task = { key: 'a.trip', title: 'Book it', state: 'working', updated_at: '2027-01-01T00:00:00.000Z' }; // prettier-ignore
    const answer = () => json(200, { tasks: [task, { ...task, key: 't-123' }] });
    const list = new WorkList({ config, fetch: () => Promise.resolve(answer()), named });
    await list.refresh('codex');
    expect(list.open('codex')).toEqual([{ name: 'trip', state: 'working', title: 'Book it' }]);

    let release!: () => void;
    const late = new Promise<void>((resolve) => (release = resolve));
    const fetch: FetchFn = (_url, init) =>
      init.method === 'POST' ? Promise.resolve(saved()) : late.then(answer);
    const busy = new WorkList({ config, fetch, named });
    const reading = busy.refresh('codex');
    await busy.add('codex', undefined, mark());
    release();
    await reading;
    expect(busy.open('codex').map((job) => job.name)).toEqual(['docs']);

    const broken = new WorkList({ config, fetch: () => Promise.reject(new Error('x')), named });
    await broken.refresh('codex');
    expect(broken.open('codex')).toEqual([]);
  });
});

describe('note_work and the work command', () => {
  const owner = { scope: undefined };

  it('saves a job under its title’s key and gives that name back', async () => {
    const server = twring(() => saved());
    const result = await noteWork(config, { ...owner, title: 'Update the docs' }, server);
    const key = titleKey('Update the docs');
    expect(result.saved).toBe(true);
    expect(result.line).toContain(`Saved on the work list as ${key} (working)`);
    expect(server.calls[0]!.body).toEqual({
      local_agent: 'claude-code',
      key,
      title: 'Update the docs',
    });
    await noteWork(config, { ...owner, name: key, state: 'done', note: 'Merged.' }, server);
    expect(server.calls[1]!.body).toEqual({
      local_agent: 'claude-code',
      key,
      state: 'done',
      note: 'Merged.',
    });
    await noteWork(config, { ...owner, name: 'update the docs!', agent: 'codex' }, server);
    expect(server.calls[2]!.body).toEqual({ local_agent: 'codex', key });
  });

  it('opens a finished job again when it is asked for again, not when it is only named', async () => {
    const again = twring(
      () => saved('done'),
      () => saved('working'),
    );
    const result = await noteWork(config, { ...owner, title: 'Docs' }, again);
    expect(again.calls.map((call) => call.body.state)).toEqual([undefined, 'working']);
    expect(result.line).toContain('(working)');
    const named = twring(() => saved('done'));
    const closed = await noteWork(config, { ...owner, name: 'Docs', note: 'x' }, named);
    expect(named.calls).toHaveLength(1);
    expect(closed.line).toContain('It is closed.');
  });

  it.each([
    [() => refused(404, 'not_found'), 'no work list yet'],
    [() => refused(404, 'task_not_found'), 'with its title'],
    [() => refused(409, 'tasks_full'), '20 jobs are open'],
    [() => refused(409, 'private_chat'), 'private'],
    [() => refused(403, 'session_scoped'), 'shared computer'],
    [() => saved('done', { removed: true }), 'took this off the list'],
    [() => json(500, {}), 'did not answer'],
  ])('says why it was not saved (%#)', async (answer, why) => {
    const result = await noteWork(config, { ...owner, title: 'Docs' }, twring(answer));
    expect(result.saved).toBe(false);
    expect(result.line).toContain(why);
    expect(result.line).not.toContain('Saved on');
  });

  it('sends nothing without a title or name, for a wrong state, an unknown agent or a team member', async () => {
    const server = twring(() => saved());
    for (const work of [
      { ...owner, title: '  ' },
      { ...owner, title: 'Docs', state: 'finished' },
      { ...owner, title: 'Docs', agent: 'nobody' },
      { title: 'Docs', scope: 'ab'.repeat(16) },
    ])
      expect((await noteWork(config, work, server)).saved).toBe(false);
    expect(server.calls).toHaveLength(0);
  });
});
