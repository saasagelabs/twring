import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { AgentEvent, UserTurn } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { ConversationController, type SpeechOutput } from './controller';

/** One sent turn: the test feeds its events by hand. */
class Run {
  private readonly events: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private seq = 0;

  constructor(
    readonly turn: UserTurn,
    readonly signal: AbortSignal,
  ) {
    signal.addEventListener('abort', () => this.wake?.());
  }

  async push(event: object): Promise<void> {
    this.seq += 1;
    this.events.push({
      event_id: `evt_${this.seq}`,
      turn_id: this.turn.turnId,
      seq: this.seq,
      ...event,
    } as AgentEvent);
    this.wake?.();
    await flushMicrotasks();
  }

  activity = () => this.push({ type: 'activity', label: 'Thinking' });
  text = (delta: string) => this.push({ type: 'text.delta', message_id: 'm', delta });
  done = () => this.push({ type: 'done', status: 'completed' });
  approval = () =>
    this.push({
      type: 'approval.required',
      approval_id: 'appr_1',
      action: 'other',
      title: 'Send the email',
    });

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      const next = this.events.shift();
      if (next !== undefined) yield next;
      else if (this.signal.aborted) throw new Error('aborted');
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/** A speech output that keeps what each generation was given, and which ones were cut. */
function setup(options: { cues?: boolean } = {}) {
  const runs: Run[] = [];
  const generations = new Map<string, { text: string; cut: boolean }>();
  let current: string | undefined;
  const adapter: TwringAgentAdapter = {
    name: 'scripted',
    capabilities: {
      streamingText: true,
      cancellation: true,
      resumableStream: false,
      activityEvents: true,
      toolEvents: true,
      approvals: true,
      conversationResume: false,
      serverInitiatedCalls: false,
    },
    connect: () => Promise.resolve(),
    sendTurn: (turn, signal) => {
      const run = new Run(turn, signal);
      runs.push(run);
      return run;
    },
    cancelTurn: () => Promise.resolve(),
    decideApproval: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const speech: SpeechOutput = {
    begin: () => {
      current = `gen_${generations.size + 1}`;
      generations.set(current, { text: '', cut: false });
      return current;
    },
    append: (id, text) => {
      generations.get(id)!.text += text;
    },
    end: () => undefined,
    cancel: () => {
      if (current !== undefined) generations.get(current)!.cut = true;
      current = undefined;
    },
    callerOnsetAt: () => undefined,
    playedMs: () => 0,
    totalAudioMs: () => undefined,
    playTone: () => undefined,
  };
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const conversation = new ConversationController({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    adapter,
    speech,
    scheduler,
    logger,
    send: () => undefined,
    agentName: 'Hermes',
    shortTurnHoldMs: 800,
    ...(options.cues === true && { presenceCues: true, acknowledge: true }),
  });
  const say = async (text: string) => {
    conversation.userSpeechStarted();
    conversation.userTurn(text);
    scheduler.advance(800);
    await flushMicrotasks();
  };
  const sent = () => runs.map((run) => run.turn.text);
  /** What was given to the voice and not cut. */
  const kept = () => [...generations.values()].filter((g) => !g.cut).map((g) => g.text.trim());
  const events = (name: string) => logger.events.filter((e) => e.fields.event === name);
  const start = async () => {
    await say('what is on my calendar today');
    return runs[0]!;
  };
  return { conversation, scheduler, runs, sent, kept, say, events, start, generations };
}

const ANSWER = 'You have two meetings today.';

describe('an answer that arrives while a short turn is held', () => {
  it('waits for the held "hello?", then plays whole', async () => {
    const { conversation, scheduler, start, sent, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('hello?'); // held 800 ms
    scheduler.advance(200);
    await run.text(ANSWER);
    conversation.speechState('gen_1', 'playing'); // had it begun, it would be playing by now
    await run.done();
    scheduler.advance(800);
    await flushMicrotasks();
    expect(sent()).toEqual(['what is on my calendar today']);
    expect(kept()).toEqual([ANSWER]);
  });

  it('is not cut by a held "okay" while the agent still streams it', async () => {
    const { conversation, scheduler, start, sent, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('okay');
    scheduler.advance(200);
    await run.text('You have two ');
    scheduler.advance(800);
    await flushMicrotasks();
    await run.text('meetings today.');
    await run.done();
    expect(run.signal.aborted).toBe(false);
    expect(sent()).toHaveLength(1);
    expect(kept()).toEqual([ANSWER]);
  });

  it('plays before the answer to a held word that asks for more', async () => {
    const { conversation, scheduler, start, runs, sent, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('tomorrow');
    await run.text(ANSWER);
    await run.done();
    scheduler.advance(800);
    await flushMicrotasks();
    expect(sent()).toEqual(['what is on my calendar today', 'tomorrow']);
    await runs[1]!.text('Tomorrow is free.');
    await runs[1]!.done();
    expect(kept().join(' ')).toContain(ANSWER);
    expect(kept().join(' ')).toContain('Tomorrow is free.');
  });

  it('still plays when only "sorry" follows the held word', async () => {
    const { conversation, scheduler, start, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('hello?');
    await run.text(ANSWER);
    await run.done();
    conversation.userSpeechStarted();
    conversation.userTurn('sorry');
    scheduler.advance(2000);
    await flushMicrotasks();
    expect(kept()).toEqual([ANSWER]);
  });

  it('is dropped by "stop"', async () => {
    const { conversation, scheduler, start, sent, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('hello?');
    await run.text(ANSWER);
    await run.done();
    conversation.userSpeechStarted();
    conversation.userTurn('stop');
    scheduler.advance(2000);
    await flushMicrotasks();
    expect(kept().join(' ')).not.toContain(ANSWER);
    expect(sent()).toHaveLength(1);
  });
});

describe('caller speech over an answer that has not made a sound yet', () => {
  it('"hello?" before the first audio keeps the answer', async () => {
    const { conversation, scheduler, start, sent, kept } = setup();
    const run = await start();
    await run.text('You have two ');
    conversation.userSpeechStarted();
    conversation.userPartial('hello');
    await run.text('meetings today.');
    conversation.userTurn('hello?');
    scheduler.advance(2000);
    await flushMicrotasks();
    await run.done();
    expect(sent()).toHaveLength(1);
    expect(kept()).toEqual([ANSWER]);
  });

  it('"hello?" over "One moment." while the answer begins keeps the answer', async () => {
    const { conversation, scheduler, start, sent, kept, events, generations } = setup({
      cues: true,
    });
    const run = await start();
    await run.activity();
    scheduler.advance(6000);
    await flushMicrotasks();
    expect(events('ack_line')).toHaveLength(1);
    conversation.speechState([...generations.keys()].at(-1)!, 'playing');
    conversation.userSpeechStarted();
    await run.text(ANSWER);
    await run.done();
    conversation.userPartial('hello');
    conversation.userTurn('hello?');
    scheduler.advance(2000);
    await flushMicrotasks();
    expect(sent()).toHaveLength(1);
    expect(kept()).toContain(ANSWER);
  });

  it('noise before the first audio plays the answer again from its start', async () => {
    const { conversation, start, kept } = setup();
    const run = await start();
    await run.text(ANSWER);
    await run.done();
    conversation.userSpeechStarted();
    conversation.userPartial('mm the');
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(kept()).toEqual([ANSWER]);
  });

  it('an answer already heard is still cut for good', async () => {
    const { conversation, scheduler, start, sent, kept } = setup();
    const run = await start();
    await run.text(ANSWER);
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('no I meant next week');
    conversation.userTurn('no I meant next week');
    scheduler.advance(2000);
    await flushMicrotasks();
    expect(kept()).toEqual([]);
    expect(sent()).toHaveLength(2);
  });
});

describe('approvals and speech that was waiting', () => {
  it('words held under noise do not cut the approval question', async () => {
    const { conversation, start, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted(); // a sound, nothing playing: the text is held
    await run.text('I will send it now.');
    await run.approval();
    const question = kept().at(-1)!;
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(kept().at(-1)).toBe(question);
  });

  it('a held word is not stranded when the approval comes while the caller talks on', async () => {
    const { conversation, scheduler, start, events } = setup();
    const run = await start();
    await run.activity();
    conversation.userSpeechStarted();
    conversation.userTurn('in Chennai');
    conversation.userSpeechStarted();
    scheduler.advance(800); // the hold runs out while they talk
    await run.approval();
    conversation.userTurn('yes');
    await flushMicrotasks();
    expect(events('short_turn_released')).toHaveLength(1);
    expect(events('turn_queued')).toHaveLength(1);
  });

  it('"stop" as the approval answer drops the held word too', async () => {
    const { conversation, scheduler, start, sent } = setup();
    const run = await start();
    await run.activity();
    conversation.userSpeechStarted();
    conversation.userTurn('in Chennai');
    conversation.userSpeechStarted();
    scheduler.advance(800);
    await run.approval();
    conversation.userTurn('stop');
    scheduler.advance(5000);
    await flushMicrotasks();
    expect(sent()).toHaveLength(1);
  });
});

describe('the awkward moments of a held answer', () => {
  it('words that must wait behind the agent let its held words play', async () => {
    const { conversation, scheduler, start, kept, events } = setup();
    const run = await start();
    await run.activity();
    conversation.userSpeechStarted();
    conversation.userTurn('tomorrow');
    await run.text('Let me look.');
    scheduler.advance(800);
    await flushMicrotasks();
    expect(events('turn_queued')).toHaveLength(1);
    await run.done();
    expect(kept()[0]).toBe('Let me look.');
  });

  it('waiting words are not sent alone while one more word is held: they go together', async () => {
    const { conversation, scheduler, start, runs, sent } = setup();
    const run = await start();
    await run.activity();
    await runsQueued(conversation, scheduler);
    conversation.userSpeechStarted();
    conversation.userTurn('at noon');
    await run.done();
    expect(sent()).toHaveLength(1);
    scheduler.advance(800);
    await flushMicrotasks();
    expect(sent().slice(1)).toEqual(['and what about the day after at noon']);
    expect(runs).toHaveLength(2);
  });

  it('noise after the held word does not strand the answer', async () => {
    const { conversation, scheduler, start, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('hello?');
    await run.text(ANSWER);
    await run.done();
    conversation.userSpeechStarted();
    scheduler.advance(800);
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(kept()).toEqual([ANSWER]);
  });

  it('an agent that failed owes nothing: the held "okay" goes to it, and the call goes on', async () => {
    const { conversation, scheduler, start, runs, sent, kept } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('okay');
    await run.text('You have two ');
    await run.push({ type: 'error', code: 'agent_error', retryable: false });
    scheduler.advance(800);
    await flushMicrotasks();
    expect(sent()).toEqual(['what is on my calendar today', 'okay']);
    await runs[1]!.text('Trying again: two meetings.');
    await runs[1]!.done();
    expect(kept().at(-1)).toBe('Trying again: two meetings.');
  });

  it('hanging up while an answer is held starts nothing', async () => {
    const { conversation, scheduler, start, kept, sent } = setup();
    const run = await start();
    conversation.userSpeechStarted();
    conversation.userTurn('hello?');
    await run.text(ANSWER);
    conversation.close();
    scheduler.advance(5000);
    await flushMicrotasks();
    expect(kept()).toEqual([]);
    expect(sent()).toHaveLength(1);
  });

  it('an answer taken back twice still plays once, whole', async () => {
    const { conversation, scheduler, start, kept, sent } = setup();
    const run = await start();
    await run.text(ANSWER);
    for (let i = 0; i < 2; i++) {
      conversation.userSpeechStarted();
      conversation.userPartial('hello');
      conversation.userTurn('hello?');
      scheduler.advance(800);
      await flushMicrotasks();
    }
    await run.done();
    expect(kept()).toEqual([ANSWER]);
    expect(sent()).toHaveLength(1);
  });
});

async function runsQueued(
  conversation: ConversationController,
  scheduler: ManualScheduler,
): Promise<void> {
  conversation.userSpeechStarted();
  conversation.userTurn('and what about the day after');
  scheduler.advance(800);
  await flushMicrotasks();
}
