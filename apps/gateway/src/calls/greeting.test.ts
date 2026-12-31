import type { TwringAgentAdapter } from '@twring/agent-adapter';
import { loadGatewayEnv } from '@twring/config/gateway';
import type { AgentEvent, UserTurn } from '@twring/contracts';
import { gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it, vi } from 'vitest';

import { ConversationController, MERGED_TURN_NOTE } from '../conversation/controller';
import { GREETING_NOTE } from '../conversation/greeting';
import type { RoomService } from '../livekit/rooms';
import { FakeSttProvider, FakeTtsProvider } from '../voice/testing';

import { demoLineCall } from './demo-line';
import { CallRegistry, type SavedAgentCall } from './registry';
import {
  CallRuntime,
  GREETING_RETRY_MS,
  GREETING_TRIES,
  OPENING_AUDIO_WAIT_MS,
  OPENING_LEAD_IN_MS,
} from './runtime';
import type { CallRuntimeOptions } from './runtime';
import { FakeTransport, ManualScheduler, flushMicrotasks, recordingLogger } from './testing';

const CALL_ID = 'call_aaaaaaaaaaaaaaaaaaaa';
const LINE = "Hey Gowri, it's Hermes. What's up?";
const NOTE = GREETING_NOTE;
const quiet = () => new Int16Array(960);
const audio = (ms: number) => new Uint8Array(new Int16Array(48 * ms).fill(500).buffer);

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await flushMicrotasks();
}

type Reply = 'silent' | 'answer' | 'fail';

/** Records every turn it is sent; answers, stays silent, or fails, as the test says. */
class Agent implements TwringAgentAdapter {
  readonly name = 'scripted';
  readonly capabilities = {
    streamingText: true,
    cancellation: true,
    resumableStream: false,
    activityEvents: true,
    toolEvents: true,
    approvals: false,
    conversationResume: false,
    serverInitiatedCalls: false,
  };
  readonly turns: string[] = [];
  constructor(public reply: Reply = 'answer') {}
  connect(): Promise<void> {
    return Promise.resolve();
  }
  async *sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.turns.push(turn.text);
    const base = (seq: number) => ({ event_id: `e${seq}`, turn_id: turn.turnId, seq });
    if (this.reply === 'silent') {
      await new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    }
    if (this.reply === 'fail') throw new Error('broke');
    yield { ...base(1), type: 'text.delta', message_id: 'm', delta: 'Sure thing.' };
    yield { ...base(2), type: 'done', status: 'completed' };
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function call(extra: Partial<CallRuntimeOptions> = {}, reply: Reply = 'answer') {
  const transport = new FakeTransport();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const stt = new FakeSttProvider();
  const tts = new FakeTtsProvider();
  const agent = new Agent(reply);
  const answered: number[] = [];
  const ended: Parameters<NonNullable<CallRuntimeOptions['onEnded']>>[0][] = [];
  const runtime = new CallRuntime({
    callId: CALL_ID,
    transport,
    audioMode: 'native',
    createAgent: () => Promise.resolve(agent),
    maxDurationMs: 3_600_000,
    scheduler,
    logger,
    voice: { stt, tts },
    greeting: { callerName: 'Gowri Shankar' },
    agentName: 'Hermes',
    presenceCues: true,
    onAgentAnswered: (at) => answered.push(at),
    onEnded: (outcome) => ended.push(outcome),
    ...extra,
  });
  await runtime.start();
  const advance = async (ms: number) => {
    scheduler.advance(ms);
    await settle();
  };
  /** What was given to the voice, each line once. */
  const said = () =>
    tts.calls.filter((c) => c.startsWith('speak ')).map((c) => c.split(' ').slice(2).join(' '));
  const lastId = () =>
    tts.calls
      .filter((c) => c.startsWith('speak '))
      .at(-1)!
      .split(' ')[1]!;
  /** Audio of the latest line arrives; `done`: all of it, and it plays out. */
  const plays = async (ms = 200, done = true) => {
    const generationId = lastId();
    tts.send({ type: 'audio', generationId, bytes: audio(ms) });
    if (done) tts.send({ type: 'done', generationId });
    await settle(ms);
  };
  let turnIndex = 0;
  const starts = async () => {
    stt.send({ type: 'speech_started', turnIndex });
    await settle();
  };
  const partial = async (text: string) => {
    stt.send({ type: 'partial', turnIndex, text });
    await settle();
  };
  const commits = async (text: string) => {
    stt.send({ type: 'turn_ended', turnIndex, text });
    turnIndex += 1;
    await settle();
  };
  const says = async (text: string) => {
    await starts();
    await commits(text);
  };
  /** The phone joins and its audio flows. */
  const joins = async () => {
    transport.emit({ type: 'caller_joined' });
    transport.frame(quiet());
    await settle();
  };
  const greeted = async () => {
    await joins();
    await advance(OPENING_LEAD_IN_MS);
  };
  const logs = (event: string) =>
    logger.events.map((e) => e.fields).filter((f) => f.event === event);
  return {
    runtime,
    transport,
    scheduler,
    logger,
    stt,
    agent,
    answered,
    ended,
    advance,
    said,
    plays,
    starts,
    partial,
    commits,
    says,
    joins,
    greeted,
    logs,
  };
}

describe('Twring greets the caller itself (ADR-077)', () => {
  it('says it once the caller hears, asks nothing of the agent, and shows it on the screen', async () => {
    const c = await call();
    await c.advance(5_000);
    expect(c.said()).toEqual([]); // nobody there yet
    await c.joins();
    await c.advance(OPENING_LEAD_IN_MS - 1);
    expect(c.said()).toEqual([]);
    await c.advance(1);
    expect(c.said()).toEqual([LINE]);
    await c.plays();
    expect(c.transport.reliableStatuses.filter((m) => m.type === 'agent_line')).toEqual([
      expect.objectContaining({ text: LINE }),
    ]);
    expect(c.agent.turns).toEqual([]);
    expect(c.answered).toEqual([]);
    expect(c.logs('greeting_line')).toEqual([expect.objectContaining({ caller_named: true })]);
    await c.advance(60_000);
    expect(c.said()).toEqual([LINE]);
    await c.runtime.end('hangup');
    expect(c.ended[0]?.usage).toMatchObject({ agent_turns: 0, agent_turns_completed: 0 });
    expect(c.ended[0]?.transcript).toBeUndefined();
    expect(JSON.stringify(c.logger.events)).not.toMatch(/Gowri|Hermes/);
  });

  it('is said without the phone sending audio, after the fallback wait', async () => {
    const c = await call();
    c.transport.emit({ type: 'caller_joined' });
    await c.advance(OPENING_AUDIO_WAIT_MS - 1);
    expect(c.said()).toEqual([]);
    await c.advance(1);
    expect(c.said()).toEqual([LINE]);
  });

  it.each<[{ callerName?: string }, string, string]>([
    [{ callerName: 'gowri@example.com' }, 'Hermes', "Hey, it's Hermes. What's up?"],
    [{}, 'Hermes', "Hey, it's Hermes. What's up?"],
    [{ callerName: 'Gowri' }, '🚀', "Hey Gowri. What's up?"],
  ])('leaves out a name it cannot say (%j, %s)', async (greeting, agentName, line) => {
    const c = await call({ greeting, agentName });
    await c.greeted();
    expect(c.said()).toEqual([line]);
    expect(c.logs('greeting_line')).toEqual([
      expect.objectContaining({ caller_named: greeting.callerName === 'Gowri' }),
    ]);
  });

  it('speaks the language of the call', async () => {
    const c = await call({ language: 'es' });
    await c.greeted();
    expect(c.said()).toEqual(['Hola Gowri, soy Hermes. ¿Qué tal?']);
  });

  it('never without the greeting option', async () => {
    const c = await call({ greeting: undefined });
    await c.greeted();
    await c.advance(30_000);
    expect(c.said()).toEqual([]);
  });

  it('never over an answered ring, whose opening turn speaks first', async () => {
    const c = await call({
      openingTurn: '[The owner answered.]',
      openingLine: 'The build failed.',
    });
    await c.greeted();
    expect(c.said().join(' ')).not.toContain('Hey Gowri');
    expect(c.agent.turns).toEqual(['[The owner answered.]']);
  });

  it('waits while a voice is heard, and is said once that was only noise', async () => {
    const c = await call();
    await c.joins();
    await c.starts();
    await c.advance(OPENING_LEAD_IN_MS);
    await c.advance(GREETING_RETRY_MS);
    expect(c.said()).toEqual([]);
    c.stt.send({ type: 'speech_discarded', turnIndex: 0 });
    await c.advance(GREETING_RETRY_MS);
    expect(c.said()).toEqual([LINE]);
    await c.plays();
    await c.advance(30_000);
    expect(c.said()).toEqual([LINE]);
    expect(c.logs('greeting_skipped')).toEqual([]);
  });

  it('is never said once the words it waited for were sent', async () => {
    const c = await call();
    await c.joins();
    await c.starts();
    await c.advance(OPENING_LEAD_IN_MS + GREETING_RETRY_MS);
    await c.commits('check my mail');
    await c.advance(30_000);
    expect(c.said().join(' ')).not.toContain('Gowri');
    expect(c.logs('greeting_skipped')).toEqual([expect.objectContaining({ reason: 'turn' })]);
    expect(c.agent.turns).toEqual(['check my mail']);
  });

  it('is given up when the voice does not end, and waits no more after the call', async () => {
    const c = await call();
    await c.joins();
    await c.starts();
    await c.advance(OPENING_LEAD_IN_MS);
    for (let i = 1; i < GREETING_TRIES; i += 1) await c.advance(GREETING_RETRY_MS);
    expect(c.logs('greeting_skipped')).toEqual([
      expect.objectContaining({ reason: 'caller_speaking' }),
    ]);
    c.stt.send({ type: 'speech_discarded', turnIndex: 0 });
    await c.advance(30_000);
    expect(c.said()).toEqual([]);

    const ended = await call();
    await ended.joins();
    await ended.starts();
    await ended.advance(OPENING_LEAD_IN_MS);
    await ended.runtime.end('hangup');
    expect(ended.scheduler.pending).toBe(0);
  });

  it('is held when the voice is heard before speech recognition reports it', async () => {
    const detector = { push: () => undefined, probability: () => 0.95, close: () => undefined };
    const c = await call({ speechDetector: () => detector });
    await c.joins();
    await c.advance(OPENING_LEAD_IN_MS - 100);
    for (let i = 0; i < 3; i += 1) c.transport.frame(new Int16Array(960).fill(8_000));
    await c.advance(100);
    expect(c.said()).toEqual([]);
    await c.says('Hello?');
    await c.advance(GREETING_RETRY_MS);
    expect(c.logs('greeting_skipped')).toEqual([expect.objectContaining({ reason: 'turn' })]);
    expect(c.said().join(' ')).not.toContain('Gowri');
  });

  it('is skipped after "Hello?" was sent, or while that short word is held', async () => {
    const sent = await call();
    await sent.joins();
    await sent.says('Hello?');
    await sent.advance(OPENING_LEAD_IN_MS);
    expect(sent.logs('greeting_skipped')).toEqual([expect.objectContaining({ reason: 'turn' })]);
    expect(sent.agent.turns).toEqual(['Hello?']); // no note either: nothing was said

    const held = await call({ shortTurnHoldMs: 5_000 });
    await held.joins();
    await held.says('Hello?');
    await held.advance(OPENING_LEAD_IN_MS);
    expect(held.said()).toEqual([]);
    await held.advance(5_000);
    expect(held.agent.turns).toEqual(['Hello?']);
    expect(held.said().join(' ')).not.toContain('Gowri');
  });

  it('noise that was over in time does not take the greeting away', async () => {
    const c = await call();
    await c.joins();
    await c.starts();
    c.stt.send({ type: 'speech_discarded', turnIndex: 0 });
    await c.advance(OPENING_LEAD_IN_MS);
    expect(c.said()).toEqual([LINE]);
  });

  it('is not said when the call ends during the wait', async () => {
    const c = await call();
    await c.joins();
    await c.advance(OPENING_LEAD_IN_MS / 2);
    await c.runtime.end('hangup');
    await c.advance(60_000);
    expect(c.said()).toEqual([]);
    expect(c.logs('greeting_skipped')).toEqual([expect.objectContaining({ reason: 'call_ended' })]);
    expect(c.scheduler.pending).toBe(0);
  });

  it('is not repeated when the phone rejoins or the gateway reconnects', async () => {
    const c = await call();
    await c.greeted();
    await c.plays();
    c.transport.emit({ type: 'caller_left' });
    await c.advance(2_000);
    await c.joins();
    c.transport.emit({ type: 'reconnecting' });
    c.transport.emit({ type: 'reconnected' });
    await c.advance(10_000);
    expect(c.said()).toEqual([LINE]);
  });

  it('a caller who is back is spoken to once their phone plays our audio, or after 2 s', async () => {
    const hears = vi.spyOn(ConversationController.prototype, 'callerHears');
    const c = await call();
    await c.greeted();
    c.transport.emit({ type: 'caller_listening' });
    expect(hears).toHaveBeenCalledTimes(0);
    for (const [event, times] of [
      ['caller_listening', 1],
      [undefined, 2],
    ] as const) {
      c.transport.emit({ type: 'caller_left' });
      await c.advance(1_000);
      c.transport.emit({ type: 'caller_joined' });
      expect(hears).toHaveBeenCalledTimes(times - 1);
      if (event !== undefined) c.transport.emit({ type: event });
      await c.advance(5_000);
      expect(hears).toHaveBeenCalledTimes(times);
    }
    c.transport.emit({ type: 'caller_left' });
    c.transport.emit({ type: 'caller_joined' });
    c.transport.emit({ type: 'caller_left' });
    await c.advance(5_000);
    expect(hears).toHaveBeenCalledTimes(2);
    hears.mockRestore();
  });

  it('waits for a phone that dropped before it was said', async () => {
    const c = await call();
    await c.joins();
    await c.advance(500);
    c.transport.emit({ type: 'caller_left' });
    await c.advance(3_000);
    expect(c.said()).toEqual([]);
    await c.joins();
    await c.advance(OPENING_LEAD_IN_MS - 1);
    expect(c.said()).toEqual([]);
    await c.advance(1);
    expect(c.said()).toEqual([LINE]);
  });
});

describe('talking over the greeting (ADR-077)', () => {
  it('stops it at the first word and sends what was said', async () => {
    const c = await call();
    await c.greeted();
    await c.plays(400, false);
    await c.starts();
    await c.partial('what is');
    expect(c.logs('presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'greeting', reason: 'barge_in' }),
    ]);
    await c.commits('what is on my calendar');
    expect(c.agent.turns).toEqual([`${NOTE} what is on my calendar`]);
  });

  it.each([
    'Hey Hermes, call the bank',
    "Hey, what's up with the build?",
    'Hermes stop the server please',
  ])('keeps words that only share some of its own: %s', async (text) => {
    const c = await call();
    await c.greeted();
    await c.plays(2_400, false);
    await c.says(text);
    expect(c.agent.turns).toEqual([`${NOTE} ${text}`]);
  });

  it('drops its echo, and only its echo', async () => {
    const c = await call();
    await c.greeted();
    await c.plays(2_400, false);
    await c.says("it's Hermes what's up");
    expect(c.agent.turns).toEqual([]);
    expect(c.logs('echo_rejected').length).toBeGreaterThan(0);
  });

  it('takes the same words said back just after it ended', async () => {
    const c = await call();
    await c.greeted();
    await c.plays();
    await c.advance(600); // past the echo of a finished answer, inside that of a Twring line
    await c.says("What's up?");
    expect(c.agent.turns).toEqual([`${NOTE} What's up?`]);
  });
});

describe('the agent is told once what the call opened with (ADR-077)', () => {
  it('on the first turn only, and only the agent sees the note', async () => {
    const c = await call();
    await c.greeted();
    await c.plays();
    await c.advance(1_000);
    await c.says('check my mail');
    await c.plays();
    await c.advance(1_000);
    await c.says('and my calendar');
    await c.plays();
    expect(c.agent.turns).toEqual([`${NOTE} check my mail`, 'and my calendar']);
    expect(JSON.stringify(c.transport.statuses)).not.toContain('Do not greet');
    expect(c.answered).toHaveLength(1);
    await c.runtime.end('hangup');
    expect(c.ended[0]?.transcript?.lines).toEqual([
      { who: 'agent', text: LINE },
      { who: 'you', text: 'check my mail' },
      { who: 'agent', text: 'Sure thing.' },
      { who: 'you', text: 'and my calendar' },
      { who: 'agent', text: 'Sure thing.' },
    ]);
  });

  it('stays with the words when the caller keeps talking and the turn is merged', async () => {
    const c = await call({}, 'silent');
    await c.greeted();
    await c.plays();
    await c.advance(1_000);
    await c.says('check my mail');
    c.agent.reply = 'answer';
    await c.says('from yesterday please');
    expect(c.agent.turns).toEqual([
      `${NOTE} check my mail`,
      `${NOTE} ${MERGED_TURN_NOTE} check my mail from yesterday please`,
    ]);
    await c.plays();
    await c.runtime.end('hangup');
    expect(c.ended[0]?.transcript?.lines.slice(0, 2)).toEqual([
      { who: 'agent', text: LINE },
      { who: 'you', text: 'check my mail from yesterday please' },
    ]);
  });

  it('comes again when the first turn failed without an answer', async () => {
    const c = await call({}, 'fail');
    await c.greeted();
    await c.plays();
    await c.advance(1_000);
    await c.says('check my mail');
    await c.plays();
    await c.advance(2_000);
    c.agent.reply = 'answer';
    await c.says('try that once more');
    await c.plays();
    await c.advance(1_000);
    await c.says('thanks a lot then');
    expect(c.agent.turns).toEqual([
      `${NOTE} check my mail`,
      `${NOTE} try that once more`,
      'thanks a lot then',
    ]);
  });

  it('says nothing of a greeting that never played', async () => {
    const c = await call();
    await c.greeted();
    await c.says('check my mail');
    expect(c.agent.turns).toEqual(['check my mail']);
  });

  it('says nothing of a greeting cut before one word was heard', async () => {
    const c = await call();
    await c.greeted();
    await c.plays(20, false);
    await c.says('hello can you hear me');
    expect(c.agent.turns).toEqual(['hello can you hear me']);
  });

  it('marks it cut in the transcript when the caller talked over it', async () => {
    const c = await call();
    await c.greeted();
    await c.plays(700, false);
    await c.says('check my mail now');
    await c.plays();
    await c.runtime.end('hangup');
    const first = c.ended[0]?.transcript?.lines[0];
    expect(first).toMatchObject({ who: 'agent', cut: true });
    expect(LINE.startsWith(first!.text)).toBe(true);
    expect(first!.text.length).toBeLessThan(LINE.length);
  });

  it('a stop said over it reaches nobody', async () => {
    const c = await call();
    await c.greeted();
    await c.plays(400, false);
    await c.says('stop');
    expect(c.logs('presence_cue_cut')).toHaveLength(1);
    expect(c.agent.turns).toEqual([]);
  });
});

const rooms: RoomService = {
  deleteRoom: () => Promise.resolve(),
  removeParticipant: () => Promise.resolve(),
  ping: () => Promise.resolve(),
};

describe('which calls are greeted (ADR-077)', () => {
  async function registryCall(
    agent: SavedAgentCall | undefined,
    env: Record<string, string> = {},
  ): Promise<{ said: string[]; debits: number[] }> {
    const scheduler = new ManualScheduler();
    const tts = new FakeTtsProvider();
    const debits: number[] = [];
    const registry = new CallRegistry({
      env: loadGatewayEnv(gatewayEnvFixture(env)),
      liveKitUrl: 'wss://cord-test.livekit.invalid',
      rooms,
      tokens: {
        caller: () => Promise.resolve('caller-token'),
        gateway: () => Promise.resolve('gateway-token'),
      },
      transports: () => {
        const transport = new FakeTransport();
        queueMicrotask(() => transport.emit({ type: 'caller_joined' }));
        return transport;
      },
      voice: { stt: new FakeSttProvider(), tts },
      ttsForVoice: () => tts,
      scheduler,
      logger: recordingLogger(),
      now: () => new Date(Date.parse('2026-12-30T12:00:00Z') + scheduler.now()),
    });
    const created = await registry.create(agent, 'user_1', {
      minutesLeft: 600,
      billingDebit: (seconds) => {
        debits.push(seconds);
        return Promise.resolve();
      },
    });
    await settle();
    scheduler.advance(20_000);
    await settle();
    await registry.end(created.call_id);
    await settle();
    const said = tts.calls.filter((c) => c.startsWith('speak '));
    return { said: said.map((c) => c.split(' ').slice(2).join(' ')), debits };
  }

  const saved = (patch: Partial<SavedAgentCall> = {}): SavedAgentCall => {
    const agent = demoLineCall('user_1');
    delete agent.openingTurn;
    return {
      ...agent,
      agentId: 'agent_1',
      agentName: 'Hermes',
      callerName: 'Gowri Shankar',
      createAgent: () => Promise.resolve(new Agent()),
      ...patch,
    };
  };

  it('a saved agent, without starting the plan minutes', async () => {
    const { said, debits } = await registryCall(saved());
    expect(said).toContain(LINE);
    expect(debits).toEqual([0]);
  });

  it.each<Record<string, string>>([{ PRESENCE_GREETING: 'off' }, { PRESENCE_CUES: 'off' }])(
    'not with %j',
    async (env) => {
      expect((await registryCall(saved(), env)).said).toEqual([]);
    },
  );

  it('not an answered ring, the demo line, or a line without a saved agent', async () => {
    const lines = [
      await registryCall(saved({ openingTurn: '[The owner answered.]' })),
      await registryCall(demoLineCall('user_1')),
      await registryCall(undefined, { GATEWAY_AUDIO_TEST_MODE: 'echo' }),
    ];
    for (const { said } of lines) expect(said.join(' ')).not.toMatch(/What's up/);
  });
});
