import { randomBytes, randomUUID } from 'node:crypto';

import { AdapterError, type TwringAgentAdapter } from '@twring/agent-adapter';
import type { AgentEvent, ThreadMessage, ThreadSocketFrame, UserTurn } from '@twring/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RingService } from '../ring/service';
import { CredentialCipher, messageKeys } from '../store/cipher';
import type { AgentRecord } from '../store/repositories';
import { MAX_CONTROL_TURNS, ThreadService, type ThreadTurnTimeouts } from './service';
import { SqliteThreadStore } from './store';

/** Commands sent while a turn runs (ADR-065). */

const A = `agt_${'a'.repeat(20)}`;
const rec = (id: string, userId: string): AgentRecord => ({
  id,
  user_id: userId,
  name: 'Agent',
  protocol: 'cord-connector',
  endpoint_url: `cord-connector://con_${'c'.repeat(20)}/hermes`,
  voice_id: 'flux-aura-en',
  status: 'ready',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});
const ev = (type: string, fields: object = {}): AgentEvent =>
  ({ type, event_id: randomUUID(), turn_id: 'agent-turn', ...fields }) as AgentEvent;
const delta = (text: string) => ev('text.delta', { message_id: 'm', delta: text });
const done = (status = 'completed') => ev('done', { status });

/** A push-driven adapter: the test decides when each event arrives. */
class Driven implements TwringAgentAdapter {
  readonly name = 'driven';
  readonly capabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: true,
    toolEvents: true,
    approvals: true,
    conversationResume: true,
    serverInitiatedCalls: false,
  };
  readonly turns: UserTurn[] = [];
  readonly decisions: [string, string][] = [];
  readonly cancels: string[] = [];
  connectImpl: () => Promise<void> = () => Promise.resolve();
  private queue: (AgentEvent | Error)[] = [];
  private wake?: () => void;
  constructor(readonly control: boolean) {}
  push(...items: (AgentEvent | Error)[]): void {
    this.queue.push(...items);
    this.wake?.();
  }
  connect(): Promise<void> {
    return this.connectImpl();
  }
  async *sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.turns.push(turn);
    while (!signal.aborted) {
      const item = this.queue.shift();
      if (item === undefined) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        continue;
      }
      if (item instanceof Error) throw item;
      yield item;
    }
  }
  cancelTurn(_turnId: string, reason: string): Promise<void> {
    this.cancels.push(reason);
    return Promise.resolve();
  }
  decideApproval(_turnId: string, approvalId: string, decision: 'approve' | 'deny'): Promise<void> {
    this.decisions.push([approvalId, decision]);
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const stores: SqliteThreadStore[] = [];
const services: ThreadService[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of services.splice(0)) {
    s.stop();
    await s.deleteAllForUser('u1');
  }
  await new Promise((r) => setTimeout(r, 10));
  for (const st of stores.splice(0)) await st.close();
});

function setup(
  opts: {
    timeouts?: Partial<ThreadTurnTimeouts>;
    commands?: string[];
    configure?: (adapter: Driven, index: number) => void;
    ring?: RingService;
  } = {},
) {
  const store = new SqliteThreadStore(
    ':memory:',
    new CredentialCipher(
      messageKeys({ currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) }),
    ),
  );
  stores.push(store);
  const adapters: Driven[] = [];
  const frames: ThreadSocketFrame[] = [];
  const state = {
    online: true,
    call: false,
    focused: false,
    commands: new Set(opts.commands ?? ['stop', 'approve', 'deny', 'status']),
  };
  const service = new ThreadService({
    store,
    agents: { get: (u, id) => Promise.resolve(rec(id, u)) },
    agentFactory: (_u, _r, control) => () => {
      const adapter = new Driven(control === true);
      opts.configure?.(adapter, adapters.length);
      adapters.push(adapter);
      return Promise.resolve(adapter);
    },
    agentStatus: () => (state.online ? 'online' : 'offline'),
    controlCommands: () => state.commands,
    hasLiveCallToAgent: () => state.call,
    isFocused: () => state.focused,
    ...(opts.ring && { ring: opts.ring }),
    notify: (_u, frame) => frames.push(frame),
    timeouts: {
      firstEventMs: 2_000,
      idleMs: 2_000,
      connectMs: 2_000,
      totalMs: 5_000,
      controlMs: 2_000,
      ...opts.timeouts,
    },
  });
  services.push(service);
  return { store, service, adapters, frames, state };
}
type T = ReturnType<typeof setup>;
type UserText = Extract<ThreadMessage, { kind: 'user_text' }>;

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('condition not reached');
}
const settle = () => new Promise((r) => setTimeout(r, 30));
const send = async (t: T, text: string, clientId: string = randomUUID()): Promise<UserText> => {
  const { message } = await t.service.send('u1', A, { clientId, text });
  if (message.kind !== 'user_text') throw new Error('not a text');
  return message;
};
const rows = async (t: T) =>
  [...(await t.store.listMessages('u1', A, { limit: 100 })).messages].sort((a, b) => a.seq - b.seq);
const row = async (t: T, id: string) => (await rows(t)).find((m) => m.id === id);
const statusOf = async (t: T, id: string) => {
  const found = await row(t, id);
  return found?.kind === 'user_text' ? found.status : undefined;
};
const replies = async (t: T) =>
  (await rows(t)).flatMap((m) => (m.kind === 'agent_text' ? [m.text] : []));
const sentTexts = (t: T) => t.adapters.flatMap((a) => a.turns.map((turn) => turn.text));
const progressOf = (t: T) => t.frames.filter((f) => f.type === 'turn.progress');

/** A chat with one turn running, which has said "half". */
async function working(t: T) {
  const message = await send(t, 'do the job');
  await until(() => t.adapters[0]?.turns.length === 1);
  const adapter = t.adapters[0]!;
  adapter.push(ev('run.started'), delta('half'));
  await until(() => progressOf(t).length === 1);
  return { message, adapter };
}
/** Sends `text` and waits until the agent has it as a control turn. */
async function command(t: T, text: string) {
  const before = t.adapters.length;
  const message = await send(t, text);
  expect(message.status).toBe('sent');
  await until(() => t.adapters[before]?.turns.length === 1);
  return { message, adapter: t.adapters[before]! };
}

describe('control turns: which messages', () => {
  it('sends a declared command at once, as its own turn, and answers it as its own message', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    expect(status.adapter.turns[0]).toMatchObject({
      text: '/status',
      surface: 'text',
      delivery: 'control',
      callId: status.message.id,
      sessionId: A,
    });
    expect(status.adapter.control).toBe(true);
    expect(main.adapter.control).toBe(false);
    expect(main.adapter.turns[0]).not.toHaveProperty('delivery');

    status.adapter.push(ev('run.started'), delta('Busy.'), done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    const reply = (await rows(t)).find((m) => m.kind === 'agent_text');
    const asked = await row(t, status.message.id);
    expect(reply).toMatchObject({ text: 'Busy.', partial: false });
    if (reply?.kind !== 'agent_text' || asked?.kind !== 'user_text') throw new Error('missing');
    expect(reply.turn_id).toBe(asked.turn_id);
    expect(reply.turn_id).not.toBe(main.adapter.turns[0]!.turnId);

    // The running turn goes on and keeps its own words.
    expect(await statusOf(t, main.message.id)).toBe('working');
    main.adapter.push(delta(' done'), done());
    await until(async () => (await statusOf(t, main.message.id)) === 'answered');
    expect(await replies(t)).toEqual(['Busy.', 'half done']);
  });

  it.each(['/stop', '/Stop', '/STOP now', ' /stop ', '\n/stop\nnow', '/stop@hermes'])(
    'reads %j as the command, and sends it as typed',
    async (text) => {
      const t = setup();
      await working(t);
      const { adapter } = await command(t, text);
      expect(adapter.turns[0]).toMatchObject({ text, delivery: 'control' });
    },
  );

  it.each([
    'hello',
    'stop',
    '/restart',
    '/ stop',
    '/stopnow',
    '/stop.',
    '/stop/now',
    '//stop',
    'please /stop',
    '/',
  ])('queues %j behind the running turn', async (text) => {
    const t = setup();
    const main = await working(t);
    expect((await send(t, text)).status).toBe('queued');
    await settle();
    expect(t.adapters).toHaveLength(1);
    main.adapter.push(done());
    await until(() => t.adapters[1]?.turns.length === 1);
    expect(t.adapters[1]!.turns[0]).not.toHaveProperty('delivery');
  });

  it('queues every command for a computer that declared none', async () => {
    const t = setup({ commands: [] });
    await working(t);
    expect((await send(t, '/stop')).status).toBe('queued');
  });

  it('is an ordinary turn when nothing runs', async () => {
    const t = setup();
    expect((await send(t, '/status')).status).toBe('sent');
    await until(() => t.adapters[0]?.turns.length === 1);
    expect(t.adapters[0]!.turns[0]).not.toHaveProperty('delivery');
    expect(t.adapters[0]!.control).toBe(false);
  });

  it('queues while the running turn has not reached the agent yet', async () => {
    let release!: () => void;
    const t = setup({
      configure: (adapter, index) => {
        if (index === 0) adapter.connectImpl = () => new Promise((resolve) => (release = resolve));
      },
    });
    await send(t, 'do the job');
    await until(() => t.adapters.length === 1);
    expect((await send(t, '/stop')).status).toBe('queued');
    release();
    await until(() => t.adapters[0]!.turns.length === 1);
    expect(t.adapters).toHaveLength(1);
  });

  it('queues on a live call and for an offline computer', async () => {
    const t = setup();
    await working(t);
    t.state.call = true;
    expect((await send(t, '/stop')).status).toBe('queued');
    t.state.call = false;
    t.state.online = false;
    expect((await send(t, '/stop')).status).toBe('queued');
    expect(t.adapters).toHaveLength(1);
  });

  it('queues a voice note and a reply to a message, which the agent would not read as a command', async () => {
    const t = setup();
    const main = await working(t);
    const voice = await t.service.send('u1', A, {
      clientId: randomUUID(),
      text: '/stop',
      voice: { duration_s: 2 },
    });
    const reply = await t.service.send('u1', A, {
      clientId: randomUUID(),
      text: '/stop',
      replyTo: main.message.id,
    });
    expect([voice.message, reply.message]).toMatchObject([
      { status: 'queued' },
      { status: 'queued' },
    ]);
    expect(t.adapters).toHaveLength(1);
  });

  it('refuses plain text in a private chat, and queues its server-readable voice note', async () => {
    const t = setup();
    await working(t);
    await t.store.setPrivate('u1', A);
    await expect(send(t, '/stop')).rejects.toMatchObject({ code: 'private_thread' });
    const note = await t.service.send('u1', A, {
      clientId: randomUUID(),
      text: '/stop',
      voice: { duration_s: 2 },
      serverReadable: true,
    });
    expect(note.message).toMatchObject({ status: 'queued' });
    expect(t.adapters).toHaveLength(1);
  });

  it('has room for two in one chat; the third queues, and a slot frees when one ends', async () => {
    const t = setup();
    await working(t);
    const first = await command(t, '/status');
    await command(t, '/approve');
    expect(MAX_CONTROL_TURNS).toBe(2);
    expect((await send(t, '/deny')).status).toBe('queued');
    expect(t.adapters).toHaveLength(3);
    first.adapter.push(done());
    await until(async () => (await statusOf(t, first.message.id)) === 'answered');
    await settle();
    await command(t, '/stop');
  });
});

describe('control turns: beside the running turn', () => {
  it('leaves waiting messages alone, in order, when /stop ends the running turn', async () => {
    const t = setup();
    const main = await working(t);
    const two = await send(t, 'two');
    const three = await send(t, 'three');
    const stop = await command(t, '/stop');
    stop.adapter.push(delta('Stopped.'), done());
    main.adapter.push(done('cancelled'));
    await until(async () => (await statusOf(t, main.message.id)) === 'stopped');
    await until(() => t.adapters[2]?.turns.length === 1);
    expect(t.adapters[2]!.turns[0]!.text).toBe('two');
    expect(await statusOf(t, three.id)).toBe('queued');
    t.adapters[2]!.push(done());
    await until(() => t.adapters[3]?.turns.length === 1);
    expect(await statusOf(t, two.id)).toBe('answered');
    expect(sentTexts(t)).toEqual(['do the job', '/stop', 'two', 'three']);
  });

  it('does not hold up the next turn while it is still in flight', async () => {
    const t = setup();
    const main = await working(t);
    await send(t, 'next');
    await command(t, '/status');
    main.adapter.push(done());
    await until(() => t.adapters[2]?.turns.length === 1);
    expect(t.adapters[2]!.turns[0]!.text).toBe('next');
  });

  it('sends no progress of its own and repeats the running turn’s when it ends', async () => {
    const t = setup();
    const main = await working(t);
    main.adapter.push(ev('activity', { label: 'Reading files' }));
    await until(() => progressOf(t).some((f) => 'activity' in f));
    const status = await command(t, '/status');
    status.adapter.push(ev('activity', { label: 'Looking' }), delta('Busy.'));
    await settle();
    const before = t.frames.length;
    status.adapter.push(done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    await until(() => progressOf(t).at(-1) === t.frames.at(-1) && t.frames.length > before);
    expect(new Set(progressOf(t).map((f) => 'message_id' in f && f.message_id))).toEqual(
      new Set([main.message.id]),
    );
    expect(t.frames.at(-1)).toEqual({
      type: 'turn.progress',
      agent_id: A,
      message_id: main.message.id,
      text: 'half',
      activity: 'Reading files',
    });
  });

  it('still shows the latest progress when its timer fires just before the clock says so', async () => {
    const t = setup();
    const main = await working(t);
    main.adapter.push(ev('activity', { label: 'Reading files' }));
    await settle(); // the frame now waits for its timer
    const clock = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => clock() - 60);
    await until(() => progressOf(t).some((f) => 'activity' in f));
    // While it still works: a turn that ends sends what is left anyway.
    expect(await statusOf(t, main.message.id)).toBe('working');
  });

  it('repeats nothing once the running turn is over', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    main.adapter.push(done());
    await until(async () => (await statusOf(t, main.message.id)) === 'answered');
    const before = progressOf(t).length;
    status.adapter.push(done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    expect(progressOf(t)).toHaveLength(before);
  });

  it('stores no new-session notice of its own', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    status.adapter.push(ev('run.started', { new_session: true }), done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    expect((await rows(t)).some((m) => m.kind === 'notice')).toBe(false);
    main.adapter.push(ev('run.started', { new_session: true }));
    await until(async () => (await rows(t)).some((m) => m.kind === 'notice'));
  });

  it('gives a phone that opens the chat the running turn, only once a command came after it', async () => {
    const t = setup();
    expect(t.service.focusProgress('u1', A)).toBeUndefined();
    const main = await working(t);
    expect(t.service.focusProgress('u1', A)).toBeUndefined();
    const status = await command(t, '/status');
    const now = {
      type: 'turn.progress',
      agent_id: A,
      message_id: main.message.id,
      text: 'half',
    };
    expect(t.service.focusProgress('u1', A)).toEqual(now);
    status.adapter.push(done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    expect(t.service.focusProgress('u1', A)).toEqual(now);
    expect(t.service.focusProgress('u2', A)).toBeUndefined();
    expect(t.service.focusProgress('u1', `agt_${'b'.repeat(20)}`)).toBeUndefined();
    main.adapter.push(done());
    await until(async () => (await statusOf(t, main.message.id)) === 'answered');
    expect(t.service.focusProgress('u1', A)).toBeUndefined();
  });

  it('may answer with nothing: no message, no notification', async () => {
    const pushMessage = vi.fn(() => Promise.resolve(1));
    const t = setup({ ring: fakeRing(pushMessage) });
    await working(t);
    const approve = await command(t, '/approve');
    approve.adapter.push(done());
    await until(async () => (await statusOf(t, approve.message.id)) === 'answered');
    await settle();
    expect(await replies(t)).toEqual([]);
    expect(pushMessage).not.toHaveBeenCalled();
  });

  it('notifies about its reply like any other, unless the chat is on screen', async () => {
    const pushMessage = vi.fn(() => Promise.resolve(1));
    const t = setup({ ring: fakeRing(pushMessage) });
    await working(t);
    const away = await command(t, '/status');
    away.adapter.push(delta('Busy.'), done());
    await until(() => pushMessage.mock.calls.length === 1);
    expect(pushMessage).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ type: 'cord.message', preview: 'Busy.' }),
    );
    t.state.focused = true;
    const here = await command(t, '/status');
    here.adapter.push(delta('Still busy.'), done());
    await until(async () => (await replies(t)).includes('Still busy.'));
    await settle();
    expect(pushMessage).toHaveBeenCalledTimes(1);
  });

  it('denies an approval asked on it, and the running turn can still have its own', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    const asks = (id: string) =>
      ev('approval.required', { approval_id: id, action: 'other', title: 'Run a command' });
    status.adapter.push(asks('apr-control'));
    await until(() => status.adapter.decisions.length === 1);
    expect(status.adapter.decisions).toEqual([['apr-control', 'deny']]);
    expect((await rows(t)).some((m) => m.kind === 'approval')).toBe(false);
    main.adapter.push(asks('apr-main'));
    await until(async () => (await rows(t)).some((m) => m.kind === 'approval'));
    const card = (await rows(t)).find((m) => m.kind === 'approval')!;
    // `/approve` settles it on the computer, which says so on the running turn.
    status.adapter.push(done());
    main.adapter.push(
      ev('approval.resolved', { approval_id: 'apr-main', decision: 'approve', by: 'owner' }),
    );
    await until(async () => {
      const now = await row(t, card.id);
      return now?.kind === 'approval' && now.status === 'allowed';
    });
  });

  it('keeps the running turn’s card when the command ends', async () => {
    const t = setup();
    const main = await working(t);
    main.adapter.push(
      ev('approval.required', { approval_id: 'apr-1', action: 'other', title: 'Run a command' }),
    );
    await until(async () => (await rows(t)).some((m) => m.kind === 'approval'));
    const card = (await rows(t)).find((m) => m.kind === 'approval')!;
    const status = await command(t, '/status');
    status.adapter.push(done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    expect(await row(t, card.id)).toMatchObject({ status: 'pending' });
    expect(await t.service.decideApproval('u1', A, card.id, 'approve')).toMatchObject({
      status: 'allowed',
    });
    expect(main.adapter.decisions).toEqual([['apr-1', 'approve']]);
  });
});

describe('control turns: failures and races', () => {
  it.each([
    ['a lost link', new AdapterError('connection_lost'), 'connection_lost'],
    ['an agent error', ev('error', { code: 'nope' }), 'nope'],
    ['a failed end', done('failed'), 'agent_failed'],
  ])('%s fails the command only', async (_name, item, code) => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    status.adapter.push(item);
    if (!(item instanceof Error) && item.type === 'error') status.adapter.push(done('failed'));
    await until(async () => (await statusOf(t, status.message.id)) === 'failed');
    expect(await row(t, status.message.id)).toMatchObject({ error_code: code });
    expect(await statusOf(t, main.message.id)).toBe('working');
    main.adapter.push(done());
    await until(async () => (await statusOf(t, main.message.id)) === 'answered');
  });

  it('ends at its own cap, however much it says, and is never sent again', async () => {
    const t = setup({ timeouts: { controlMs: 60 } });
    const main = await working(t);
    const status = await command(t, '/status');
    const chatter = setInterval(() => status.adapter.push(ev('activity', { label: 'x' })), 10);
    await until(async () => (await statusOf(t, status.message.id)) === 'failed');
    clearInterval(chatter);
    expect(await row(t, status.message.id)).toMatchObject({ error_code: 'agent_timeout' });
    expect(status.adapter.cancels).toEqual(['timeout']);
    expect(await statusOf(t, main.message.id)).toBe('working');
    expect(main.adapter.cancels).toEqual([]);
    await t.service.sweep();
    expect(sentTexts(t)).toEqual(['do the job', '/status']);
  });

  it('sends a repeated client_id once, in flight, after it ended and at the same moment', async () => {
    const t = setup();
    await working(t);
    const id = randomUUID();
    const [first, second] = await Promise.all([send(t, '/stop', id), send(t, '/stop', id)]);
    expect(second.id).toBe(first.id);
    await until(() => t.adapters[1]?.turns.length === 1);
    await send(t, '/stop', id);
    t.adapters[1]!.push(done('failed'));
    await until(async () => (await statusOf(t, first.id)) === 'failed');
    expect((await send(t, '/stop', id)).status).toBe('failed');
    await settle();
    expect(sentTexts(t)).toEqual(['do the job', '/stop']);
  });

  it('becomes an ordinary message when the turn ends while it is being stored', async () => {
    const t = setup();
    const main = await working(t);
    const append = t.store.appendUserMessage.bind(t.store);
    vi.spyOn(t.store, 'appendUserMessage').mockImplementationOnce(async (...args) => {
      const saved = await append(...args);
      main.adapter.push(done());
      await until(async () => (await statusOf(t, main.message.id)) === 'answered');
      return saved;
    });
    expect((await send(t, '/status')).status).toBe('queued');
    await until(() => t.adapters[1]?.turns.length === 1);
    await settle();
    expect(sentTexts(t)).toEqual(['do the job', '/status']);
    expect(t.adapters[1]!.turns[0]).not.toHaveProperty('delivery');
  });

  it('becomes an ordinary message when the turn ends while it is connecting', async () => {
    let release!: () => void;
    const t = setup({
      configure: (adapter, index) => {
        if (index === 1) adapter.connectImpl = () => new Promise((resolve) => (release = resolve));
      },
    });
    const main = await working(t);
    const status = await send(t, '/status');
    expect(status.status).toBe('sent');
    await until(() => t.adapters.length === 2);
    main.adapter.push(done());
    await until(async () => (await statusOf(t, main.message.id)) === 'answered');
    release();
    await until(() => t.adapters[2]?.turns.length === 1);
    expect(sentTexts(t)).toEqual(['do the job', '/status']);
    expect(t.adapters[2]!.control).toBe(false);
    t.adapters[2]!.push(delta('Idle.'), done());
    await until(async () => (await statusOf(t, status.id)) === 'answered');
  });

  it.each(['/stop', '/approve'])(
    '%s typed for one turn never reaches the next one',
    async (text) => {
      let release!: () => void;
      const t = setup({
        configure: (adapter, index) => {
          if (index === 1)
            adapter.connectImpl = () => new Promise((resolve) => (release = resolve));
        },
      });
      const main = await working(t);
      const next = await send(t, 'next job');
      const typed = await send(t, text);
      expect(typed.status).toBe('sent');
      await until(() => t.adapters.length === 2);
      main.adapter.push(done());
      await until(() => t.adapters[2]?.turns.length === 1);
      const second = t.adapters[2]!;
      second.push(
        ev('run.started'),
        ev('approval.required', { approval_id: 'apr-b', action: 'other', title: 'Run a command' }),
      );
      await until(async () => (await rows(t)).some((m) => m.kind === 'approval'));
      const card = (await rows(t)).find((m) => m.kind === 'approval')!;
      release();
      await until(async () => (await statusOf(t, typed.id)) === 'queued');
      await settle();
      expect(sentTexts(t)).toEqual(['do the job', 'next job']);
      expect(await row(t, card.id)).toMatchObject({ status: 'pending' });
      expect(second.cancels).toEqual([]);
      // Its card is gone by the time the command goes out, as an ordinary turn.
      second.push(done());
      await until(() => t.adapters[3]?.turns.length === 1);
      expect(await statusOf(t, next.id)).toBe('answered');
      expect(await row(t, card.id)).toMatchObject({ status: 'expired' });
      expect(t.adapters[3]!.turns[0]).toMatchObject({ text });
      expect(t.adapters[3]!.turns[0]).not.toHaveProperty('delivery');
    },
  );

  it('does not join the next turn when the first ends while it is being stored', async () => {
    const t = setup();
    const main = await working(t);
    await send(t, 'next job');
    const append = t.store.appendUserMessage.bind(t.store);
    vi.spyOn(t.store, 'appendUserMessage').mockImplementationOnce(async (...args) => {
      const saved = await append(...args);
      main.adapter.push(done());
      await until(() => t.adapters[1]?.turns.length === 1);
      return saved;
    });
    expect((await send(t, '/stop')).status).toBe('queued');
    await settle();
    expect(sentTexts(t)).toEqual(['do the job', 'next job']);
  });

  it('waits as an ordinary message when the link has no room for it', async () => {
    const t = setup({
      configure: (adapter, index) => {
        if (index === 1)
          adapter.connectImpl = () => Promise.reject(new AdapterError('agent_offline'));
      },
    });
    const main = await working(t);
    const status = await send(t, '/status');
    await until(async () => (await statusOf(t, status.id)) === 'queued');
    main.adapter.push(done());
    await until(() => t.adapters[2]?.turns.length === 1);
    expect(sentTexts(t)).toEqual(['do the job', '/status']);
  });

  it('is sent exactly once whenever the running turn ends', async () => {
    const ways = new Set<string>();
    for (let microtasks = 0; microtasks < 40; microtasks += 1) {
      const t = setup();
      const main = await working(t);
      const sending = send(t, '/status');
      for (let i = 0; i < microtasks; i++) await Promise.resolve();
      main.adapter.push(done());
      const message = await sending;
      await until(() => {
        if (sentTexts(t).length < 2) void t.service.sweep();
        return sentTexts(t).length === 2;
      });
      t.adapters.at(-1)!.push(done());
      await until(async () => (await statusOf(t, message.id)) === 'answered');
      expect(sentTexts(t)).toEqual(['do the job', '/status']);
      ways.add(t.adapters.at(-1)!.turns[0]!.delivery ?? 'ordinary');
    }
    expect(ways).toEqual(new Set(['control', 'ordinary']));
  });
});

describe('control turns: ending them', () => {
  it('Stop on the command stops it alone', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    expect(await t.service.stop('u1', status.message.id)).toMatchObject({ status: 'stopped' });
    expect(status.adapter.cancels).toEqual(['superseded']);
    expect(main.adapter.cancels).toEqual([]);
    await settle();
    expect(await statusOf(t, status.message.id)).toBe('stopped');
    expect(await statusOf(t, main.message.id)).toBe('working');
  });

  it('Stop on the running turn leaves the command to answer', async () => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    await t.service.stop('u1', main.message.id);
    status.adapter.push(delta('Stopping.'), done());
    await until(async () => (await statusOf(t, status.message.id)) === 'answered');
    expect(await statusOf(t, main.message.id)).toBe('stopped');
  });

  it.each([
    ['clear', (t: T) => t.service.clear('u1', A)],
    ['deleteAgent', (t: T) => t.service.deleteAgent('u1', A)],
    ['deleteAllForUser', (t: T) => t.service.deleteAllForUser('u1')],
  ])('%s cancels it and nothing it says afterwards is kept', async (_name, end) => {
    const t = setup();
    const main = await working(t);
    const status = await command(t, '/status');
    await end(t);
    expect(main.adapter.cancels).toEqual(['superseded']);
    expect(status.adapter.cancels).toEqual(['superseded']);
    const before = t.frames.length;
    status.adapter.push(delta('late'), done());
    await settle();
    expect(await rows(t)).toEqual([]);
    expect(t.frames.slice(before)).toEqual([]);
  });

  it('clearing one chat leaves another chat’s command alone', async () => {
    const t = setup();
    await working(t);
    const status = await command(t, '/status');
    await t.service.clear('u1', `agt_${'b'.repeat(20)}`);
    expect(status.adapter.cancels).toEqual([]);
  });

  it('is interrupted, never sent again, after a restart', async () => {
    const t = setup();
    await working(t);
    const status = await command(t, '/status');
    // What the next process does first with whatever was in flight.
    await t.store.interruptInFlight();
    expect(await statusOf(t, status.message.id)).toBe('interrupted');
    expect(await t.store.queuedMessages('u1', A)).toEqual([]);
  });
});

function fakeRing(pushMessage: () => Promise<number>): RingService {
  return {
    settings: () => Promise.resolve({ dnd: false, quiet_hours: null }),
    nowDate: () => new Date('2026-10-01T09:00:00.000Z'),
    pushMessage,
  } as unknown as RingService;
}
