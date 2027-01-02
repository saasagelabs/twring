import { describe, expect, it } from 'vitest';
import { TEXT_TURN_TAG } from '@twring/contracts';

import { createAdapter, withWorkLines, type AgentWork } from './agents';
import { EventQueue, type LocalAgentAdapter, type LocalAgentEvent } from './events';
import { fakeSpawner } from './fake-child';
import { AgentPool } from './pool';
import { ChannelSession, type ChannelSessionOptions } from './session';

/** Work lines from the agent's text to the session (ADR-084). */

const TAG = 'k3x7';
const LINE = '⟪work k3x7 docs working: Update the docs⟫';
const TASK = { type: 'task', name: 'docs', state: 'working', text: 'Update the docs' };
const signal = () => new AbortController().signal;

const work = (over: Partial<AgentWork> = {}): AgentWork => ({
  tag: TAG,
  offered: () => undefined,
  takeUnsaved: () => undefined,
  ...over,
});

class ScriptedAdapter implements LocalAgentAdapter {
  queue = new EventQueue<LocalAgentEvent>();
  prompts: string[] = [];
  closed = false;
  ref: string | undefined = 'session-1';
  decisions: string[] = [];
  sendTurn(text: string, stop: AbortSignal): AsyncIterable<LocalAgentEvent> {
    this.prompts.push(text);
    const queue = this.queue;
    stop.addEventListener('abort', () => queue.end(), { once: true });
    return queue;
  }
  decide(id: string, decision: 'approve' | 'deny'): void {
    this.decisions.push(`${id}:${decision}`);
  }
  sessionRef(): string | undefined {
    return this.ref;
  }
  takeNewSession(): boolean {
    return true;
  }
  close(): void {
    this.closed = true;
  }
}

async function collect(events: AsyncIterable<LocalAgentEvent>): Promise<LocalAgentEvent[]> {
  const out: LocalAgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function waitFor(check: () => boolean): Promise<void> {
  const until = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('withWorkLines', () => {
  it('gives the job as an event before the tool it starts, and keeps the adapter whole', async () => {
    const inner = new ScriptedAdapter();
    const adapter = withWorkLines(inner, work());
    inner.queue.push({ type: 'text', text: `On it.\n${LINE}` });
    inner.queue.push({ type: 'tool.start', id: '1', name: 'Read' });
    inner.queue.push({ type: 'text', text: 'All done [' });
    inner.queue.end();
    expect(await collect(adapter.sendTurn('hi', signal()))).toEqual([
      { type: 'text', text: 'On it.\n' },
      TASK,
      { type: 'tool.start', id: '1', name: 'Read' },
      { type: 'text', text: 'All done ' },
      { type: 'text', text: '[' },
    ]);
    expect(adapter).toBe(inner);
    adapter.decide('a', 'deny');
    adapter.close();
    expect([adapter.sessionRef(), adapter.takeNewSession(), inner.closed]).toEqual([
      'session-1',
      true,
      true,
    ]);
    expect(inner.decisions).toEqual(['a:deny']);
  });

  it('keeps a line whole when a tool ends in the middle of it', async () => {
    const inner = new ScriptedAdapter();
    const adapter = withWorkLines(inner, work());
    inner.queue.push({ type: 'text', text: LINE.slice(0, 15) });
    inner.queue.push({ type: 'tool.end', id: '1', status: 'success' });
    inner.queue.push({ type: 'text', text: LINE.slice(15) });
    inner.queue.end();
    expect(await collect(adapter.sendTurn('hi', signal()))).toEqual([
      { type: 'tool.end', id: '1', status: 'success' },
      TASK,
    ]);
  });

  it('gives what was held, and the job, before the agent’s error', async () => {
    const inner = new ScriptedAdapter();
    const adapter = withWorkLines(inner, work());
    inner.queue.push({ type: 'text', text: LINE });
    inner.queue.end(new Error('broke'));
    const seen: LocalAgentEvent[] = [];
    await expect(
      (async () => {
        for await (const event of adapter.sendTurn('hi', signal())) seen.push(event);
      })(),
    ).rejects.toThrow('broke');
    expect(seen).toEqual([TASK]);
  });

  it('puts what was not saved in front of the turn, after the typed-message tag', async () => {
    const inner = new ScriptedAdapter();
    const asked: (string | undefined)[] = [];
    const notes = ['[note 1]', '[note 2]'];
    const adapter = withWorkLines(
      inner,
      work({
        takeUnsaved: (ref) => {
          asked.push(ref);
          const line = notes.shift();
          return line === undefined ? undefined : { line, putBack: () => notes.unshift(line) };
        },
      }),
    );
    inner.queue.push({ type: 'text', text: 'ok' });
    inner.queue.end();
    await collect(adapter.sendTurn('hi', signal()));
    await collect(adapter.sendTurn(`${TEXT_TURN_TAG}\nhi`, signal()));
    await collect(adapter.sendTurn('hi', signal()));
    expect(inner.prompts).toEqual(['[note 1]\nhi', `${TEXT_TURN_TAG}\n[note 2]\nhi`, 'hi']);
    expect(asked).toEqual(['session-1', 'session-1', 'session-1']);
  });

  it('keeps the note when the agent never got the turn', async () => {
    const inner = new ScriptedAdapter();
    let back = 0;
    const adapter = withWorkLines(
      inner,
      work({ takeUnsaved: () => ({ line: '[note]', putBack: () => (back += 1) }) }),
    );
    inner.queue.end(new Error('not started'));
    await expect(collect(adapter.sendTurn('hi', signal()))).rejects.toThrow('not started');
    expect(back).toBe(1);
  });

  it('is round every kind of agent, and a Codex message ends with itself', async () => {
    const base = { id: 'a', label: 'A', command: 'a', args: [], cwd: '/w' };
    const command = fakeSpawner();
    const plain = createAdapter({ ...base, kind: 'command' }, command.spawn, undefined, undefined, undefined, work()); // prettier-ignore
    const turn = collect(plain.sendTurn('hi', signal()));
    const child = await command.spawned[0]!;
    child.stdout.write(`Ok.\n${LINE}\n`);
    child.exit(0);
    expect(await turn).toEqual([{ type: 'text', text: 'Ok.\n' }, TASK]);

    const codex = fakeSpawner();
    const coder = createAdapter({ ...base, kind: 'codex' }, codex.spawn, undefined, undefined, undefined, work()); // prettier-ignore
    const answer = collect(coder.sendTurn('hi', signal()));
    const exec = await codex.spawned[0]!;
    exec.out({ type: 'thread.started', thread_id: 't1' });
    for (const text of ['Ok.', LINE, 'Starting.'])
      exec.out({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text } });
    exec.out({ type: 'turn.completed' });
    exec.exit(0);
    expect(await answer).toEqual([
      { type: 'text', text: 'Ok.' },
      TASK,
      { type: 'text', text: 'Starting.' },
    ]);
  });

  describe('an agent with no instructions of its own (a command)', () => {
    const config = {
      id: 'a',
      label: 'A',
      kind: 'command' as const,
      command: 'a',
      args: [],
      cwd: '/',
    };
    const offered = () => ({ tag: TAG, afterCall: true });
    const run = async (
      over: Partial<AgentWork>,
      reply: (input: string) => string,
      options?: { sealed?: boolean },
      scope?: string,
    ) => {
      const { spawn, spawned } = fakeSpawner();
      const adapter = createAdapter(config, spawn, undefined, scope, undefined, work(over));
      const turn = collect(adapter.sendTurn('hi', signal(), options));
      const child = await spawned[0]!;
      await waitFor(() => child.stdinText !== '');
      const input = child.stdinText;
      child.stdout.write(reply(input));
      child.exit(0);
      return { input, events: await turn };
    };

    it('is told after the words of every turn, with what is open, and its job counts', async () => {
      const open = [{ name: 'trip', state: 'working' as const, title: 'Book "the" [trip]' }];
      const { input, events } = await run({ offered, open: () => open }, () => `Ok.\n${LINE}\n`);
      expect(input.startsWith('hi\n\n[Note from Twring')).toBe(true);
      expect(input).toContain(`⟪work ${TAG} <name> working:`);
      expect(input).toContain('once the call ends Twring sends you a message');
      expect(input).toContain('Open now: k3x7 trip (working): "Book the trip".');
      expect(events).toEqual([{ type: 'text', text: 'Ok.\n' }, TASK]);
    });

    it('gets its words alone when the server has no list, in a private chat, and for a team member', async () => {
      for (const result of [
        await run({}, () => 'Ok.'),
        await run({ offered }, () => 'Ok.', { sealed: true }),
        await run({ offered }, () => 'Ok.', undefined, 'ab'.repeat(16)),
        await run({ offered, muted: () => true }, () => 'Ok.'),
      ])
        expect(result.input).toBe('hi');
    });

    it('one that prints what it reads never says the note, makes no job, and is told no more', async () => {
      let muted = 0;
      const { events } = await run(
        { offered, mute: () => muted++ },
        (input) => `You said: ${input}`,
      );
      expect(events).toEqual([{ type: 'text', text: 'You said: hi\n\n' }]);
      expect(muted).toBe(1);
    });
  });

  it('a team member’s line is taken out and never counts', async () => {
    const { spawn, spawned } = fakeSpawner();
    const config = {
      id: 'a',
      label: 'A',
      kind: 'command' as const,
      command: 'a',
      args: [],
      cwd: '/',
    };
    const adapter = createAdapter(config, spawn, undefined, 'ab'.repeat(16), undefined, work());
    const turn = collect(adapter.sendTurn('hi', signal()));
    const child = await spawned[0]!;
    child.stdout.write(`Ok.\n${LINE}`);
    child.exit(0);
    expect(await turn).toEqual([{ type: 'text', text: 'Ok.\n' }]);
  });
});

function call(over: Partial<ChannelSessionOptions> = {}) {
  const inner = new ScriptedAdapter();
  const sent: Record<string, unknown>[] = [];
  const tasks: unknown[][] = [];
  const results: string[] = [];
  const session = new ChannelSession({
    adapter: withWorkLines(inner, work()),
    send: (message) => sent.push(message),
    onTask: (...args) => tasks.push(args),
    onBackgroundResult: (text) => results.push(text),
    backgroundTalkMs: 0,
    ...over,
  });
  const hello = () =>
    session.handle({
      type: 'session.hello',
      protocol: 'cord-agent/1',
      session_id: 's',
      call_id: 'call_1',
      capabilities_requested: [],
    });
  const ask = (turnId = 't1') =>
    session.handle({
      type: 'user.turn',
      session_id: 's',
      turn_id: turnId,
      text: 'update the docs',
      started_at: 'x',
      committed_at: 'x',
    });
  const spoken = () =>
    sent
      .filter((message) => message.type === 'text.delta')
      .map((message) => message.delta)
      .join('');
  return { inner, session, sent, tasks, results, hello, ask, spoken };
}

const MARK = { name: 'docs', state: 'working', text: 'Update the docs' };

describe('channel session: jobs', () => {
  it('hands the job over with the call it was asked on, and never sends the line', async () => {
    const c = call();
    c.hello();
    c.ask();
    c.inner.queue.push({ type: 'text', text: `On it.\n${LINE}\nStarting.` });
    c.inner.queue.end();
    await waitFor(() => c.sent.some((message) => message.type === 'done'));
    expect(c.spoken()).toBe('On it.\nStarting.');
    expect(JSON.stringify(c.sent)).not.toContain('work k3x7');
    expect(c.tasks).toEqual([[MARK, { turnId: 't1', surface: 'call', source: 'call_1' }]]);
  });

  it('also while the agent works on after the call, and a line alone is no answer', async () => {
    const c = call();
    c.hello();
    c.ask();
    await waitFor(() => c.inner.prompts.length === 1);
    c.session.close();
    c.inner.queue.push({ type: 'text', text: LINE });
    c.inner.queue.end();
    await waitFor(() => c.tasks.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(c.results).toEqual([]);

    const again = call();
    again.ask();
    await waitFor(() => again.inner.prompts.length === 1);
    again.session.close();
    again.inner.queue.push({ type: 'text', text: `${LINE.replace('working', 'done')}\nMerged.` });
    again.inner.queue.end();
    await waitFor(() => again.results.length === 1);
    expect(again.results).toEqual(['Merged.']);
    expect(again.tasks).toHaveLength(1);
  });

  it('keeps a job that was written down when the owner talks over the rest', async () => {
    const c = call();
    c.hello();
    c.ask();
    c.inner.queue.push({ type: 'text', text: LINE });
    await waitFor(() => c.inner.prompts.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    c.session.handle({ type: 'turn.cancel', turn_id: 't1', reason: 'barge_in' });
    await waitFor(() => c.tasks.length === 1);
  });

  it('says it is busy only while a turn of an earlier channel runs', async () => {
    const earlier = new ScriptedAdapter();
    earlier.ref = undefined; // nothing for the pool to save
    const pool = new AgentPool({ createAdapter: () => earlier, dir: 'nonexistent-work-test' });
    const channel = () => {
      const adapter = pool.acquire('a');
      return call({
        adapter,
        runExclusive: (fn) => pool.runExclusive('a', fn),
        turnsInHand: () => pool.turnsInHand('a'),
      });
    };
    const ready = (c: ReturnType<typeof call>) =>
      c.sent.filter((message) => message.type === 'session.ready').at(-1);
    const first = channel();
    first.hello();
    expect(ready(first)).not.toHaveProperty('busy');
    first.ask();
    await waitFor(() => earlier.prompts.length === 1);
    // Its own turn is not an earlier one.
    first.hello();
    expect(ready(first)).not.toHaveProperty('busy');
    first.session.close();
    const second = channel();
    second.hello();
    expect(ready(second)).toMatchObject({ busy: true });
    earlier.queue.end();
    await waitFor(() => pool.turnsInHand('a') === 0);
    second.hello();
    expect(ready(second)).not.toHaveProperty('busy');
    pool.closeAll();
  });
});
