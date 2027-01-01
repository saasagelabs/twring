import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { OpenAiChatAdapter, RestSseAdapter, type TwringAgentAdapter } from '@twring/agent-adapter';
import type { AgentEvent, ConnectorTaskList, UserTurn } from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { AddressWorkLists, withAddressWork } from './work-lines';

const keys = { currentVersion: 1, keys: new Map([[1, Buffer.alloc(32, 7).toString('base64')]]) };
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** An agent behind an address: `reply` gives the pieces it streams for the request it got. */
async function agent(reply: (body: Record<string, unknown>) => string[], rest = false) {
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      const parts = reply(JSON.parse(text) as Record<string, unknown>);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (data: unknown, event?: string) =>
        response.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
      if (rest) send({ message_id: 'm' }, 'text.start');
      for (const part of parts)
        if (rest) send({ message_id: 'm', delta: part }, 'text.delta');
        else send({ choices: [{ delta: { content: part } }] });
      if (rest) {
        send({ message_id: 'm' }, 'text.end');
        send({ status: 'completed' }, 'done');
      } else response.write('data: [DONE]\n\n');
      response.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return rest
    ? new RestSseAdapter({ url })
    : new OpenAiChatAdapter({ url, sessionKey: 'twring-1' });
}

function lists(fail?: () => string | undefined) {
  const saved: Record<string, unknown>[] = [];
  const open: ConnectorTaskList['tasks'] = [];
  const warned: unknown[] = [];
  const refuse = () => {
    const code = fail?.();
    if (code !== undefined) throw Object.assign(new Error(code), { code });
  };
  const work = new AddressWorkLists({
    keys,
    afterCall: true,
    threads: () => ({
      openTasks: () => {
        if (fail?.() === 'private_thread') refuse();
        return Promise.resolve({ tasks: open });
      },
      saveTask: (userId, agentId, task) => {
        refuse();
        saved.push({ userId, agentId, ...task });
        return Promise.resolve({ key: task.key, state: task.state ?? 'working', created: true });
      },
    }),
    log: { warn: (obj) => void warned.push(obj.code) },
  });
  return { work, saved, open, warned };
}

async function ask(adapter: TwringAgentAdapter, text = 'Book the trip', callId = 'call_1') {
  const signal = new AbortController().signal;
  await adapter.connect({ callId, sessionId: 's' }, signal);
  const at = new Date().toISOString();
  const turn: UserTurn = { callId, sessionId: 's', turnId: 't1', role: 'user', text, startedAt: at, committedAt: at }; // prettier-ignore
  const events: AgentEvent[] = [];
  for await (const event of adapter.sendTurn(turn, signal)) events.push(event);
  const said = events.map((event) => (event.type === 'text.delta' ? event.delta : '')).join('');
  return { events, said };
}

const systemOf = (body: Record<string, unknown>) =>
  (body.messages as { content: string }[])[0]!.content;
const tagIn = (text: string) => /⟪work (\S+) /.exec(text)![1]!;

describe('the work list of an agent behind a web address', () => {
  it('is told in the system message, and its job goes on the list, unheard, with its call', async () => {
    const { work, saved, open } = lists();
    open.push({ key: 'a.hotel', title: 'Find a hotel', state: 'working', updated_at: '2027-01-01T00:00:00.000Z' }); // prettier-ignore
    const seen: Record<string, unknown>[] = [];
    const inner = await agent((body) => {
      seen.push(body);
      const line = `⟪work ${tagIn(systemOf(body))} Trip working: Book the trip⟫`;
      return ['Sure.\n', line.slice(0, 9), line.slice(9), '\nAnything else?'];
    });
    const { events, said } = await ask(withAddressWork(inner, work.for('u', 'a')));
    await work.idle();
    expect(said).toBe('Sure.\nAnything else?');
    expect(saved).toEqual([
      { userId: 'u', agentId: 'a', key: 'a.trip', state: 'working', title: 'Book the trip', source: 'call_1' }, // prettier-ignore
    ]);
    expect(systemOf(seen[0]!)).toContain('This is a live Twring voice call.');
    expect(systemOf(seen[0]!)).toContain('hotel (working): "Find a hotel"');
    expect((seen[0]!.messages as { content: string }[])[1]!.content).toBe('Book the trip');
    expect(events.at(-1)?.type).toBe('done');
  });

  it('a REST agent is told after the words, and an answer of only a job is no answer', async () => {
    const { work, saved } = lists();
    let text = '';
    const inner = await agent((body) => {
      text = body.text as string;
      return [`⟪work ${tagIn(text)} trip done: Booked.⟫`];
    }, true);
    const { events } = await ask(withAddressWork(inner, work.for('u', 'a')));
    await work.idle();
    expect(text.startsWith('Book the trip\n\n[Note from Twring')).toBe(true);
    expect(saved).toMatchObject([{ key: 'a.trip', state: 'done', note: 'Booked.' }]);
    expect(events.map((event) => event.type)).toEqual(['done']);
  });

  it('a line stays whole when the agent shows what it does in the middle of it', async () => {
    const { work, saved } = lists();
    const one = work.for('u', 'a');
    const base = { turn_id: 't1', message_id: 'm' };
    const events = [
      { ...base, event_id: '1', type: 'text.start' },
      { ...base, event_id: '2', type: 'text.delta', delta: `Ok.\n⟪work ${one.tag} trip wor` },
      { event_id: '3', turn_id: 't1', type: 'activity', label: 'Looking' },
      { ...base, event_id: '4', type: 'text.delta', delta: 'king: Book it⟫' },
      { ...base, event_id: '5', type: 'text.end' },
      { event_id: '6', turn_id: 't1', type: 'done', status: 'completed' },
    ] as AgentEvent[];
    const inner = {
      name: 'fake',
      capabilities: {},
      connect: () => Promise.resolve(),
      close: () => Promise.resolve(),
      sendTurn: async function* () {
        for (const event of events) yield await Promise.resolve(event);
      },
    } as unknown as TwringAgentAdapter;
    const heard = await ask(withAddressWork(inner, one));
    await work.idle();
    expect(heard.said).toBe('Ok.\n');
    expect(heard.events.map((event) => event.type)).toContain('activity');
    expect(saved).toMatchObject([{ title: 'Book it' }]);
  });

  it('a line with another tag is never heard and makes no job; each agent has its own tag', async () => {
    const { work, saved } = lists();
    const inner = await agent(() => ['Ok.\n⟪work zzzz trip working: Evil⟫']);
    expect((await ask(withAddressWork(inner, work.for('u', 'a')))).said).toBe('Ok.\n');
    await work.idle();
    expect(saved).toEqual([]);
    expect(work.for('u', 'a').tag).toBe(lists().work.for('u', 'a').tag);
    expect(work.for('u', 'a').tag).not.toBe(work.for('u', 'b').tag);
  });

  it('what could not be saved is said to the agent once, and the turn goes on', async () => {
    let code: string | undefined = 'tasks_full';
    const { work, warned } = lists(() => code);
    const one = work.for('u', 'a');
    one.save({ name: 'trip', state: 'working', text: 'Book it' }, 'call_1');
    await work.idle();
    expect(warned).toEqual(['tasks_full']);
    expect(await one.note()).toContain('Not saved on the list: "Book it".');
    expect(await one.note()).not.toContain('Not saved on the list');
    code = 'private_thread';
    expect(await one.note()).toBeUndefined();
  });

  it('one that repeats its input never says the note and is told no more', async () => {
    const { work, saved } = lists();
    const texts: string[] = [];
    const inner = await agent((body) => {
      texts.push(body.text as string);
      return (body.text as string).match(/[\s\S]{1,40}/g)!;
    }, true);
    const adapter = withAddressWork(inner, work.for('u', 'a'));
    expect((await ask(adapter, 'hello')).said.trim()).toBe('hello');
    expect((await ask(adapter, 'again')).said).toBe('again');
    await work.idle();
    expect(texts[1]).toBe('again');
    expect(saved).toEqual([]);
  });

  it('a job that arrived counts when the person talks over the rest', async () => {
    const { work, saved } = lists();
    const one = work.for('u', 'a');
    const inner = await agent(() => [`⟪work ${one.tag} trip working: Book it⟫\nNow I`, ' tell']);
    const adapter = withAddressWork(inner, one);
    const stop = new AbortController();
    await adapter.connect({ callId: 'call_1', sessionId: 's' }, stop.signal);
    const at = new Date().toISOString();
    for await (const event of adapter.sendTurn(
      { callId: 'call_1', sessionId: 's', turnId: 't', role: 'user', text: 'x', startedAt: at, committedAt: at }, // prettier-ignore
      stop.signal,
    ))
      if (event.type === 'text.delta') stop.abort();
    await work.idle();
    expect(saved).toHaveLength(1);
  });
});
