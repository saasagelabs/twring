import { AdapterError, type TwringAgentAdapter } from '@twring/agent-adapter';
import { DUCK_HOLD_MAX_MS, DUCK_RECHECK_MS } from '../voice/duck';
import {
  AGENT_HANGUP_LINGER_MS,
  MAX_STATUS_MESSAGE_BYTES,
  statusMessageSchema,
  type AgentEvent,
  type StatusMessage,
  type UserTurn,
  agentFailureReasonSchema,
} from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import {
  AGENT_TIMEOUTS,
  ConversationController,
  FLOOR_CONTROL_WORDS,
  MAX_MERGED_TURN_CHARS,
  MAX_STOP_REQUEST_WORDS,
  MAX_USER_TURN_CHARS,
  SHORT_BARGE_IN_GRACE_MS,
  STOP_REQUEST_WORDS,
  isFloorControl,
  isStopRequest,
  type ConversationOptions,
  type SpeechOutput,
} from './controller';
import { ECHO_FINISHED_TAIL_MS, ECHO_TAIL_MS, echoWords } from './echo';
import { LINES } from './lines';
import {
  APPROVAL_DENIED_LINE,
  APPROVAL_TIMEOUT_LINE,
  APPROVAL_TIMEOUT_MS,
  approvalPhonePrompt,
  approvalVoiceDecision,
} from './approvals';
import {
  ACK_LINES,
  ACK_EXPECTED_WAIT_MS,
  ACK_LINE_AFTER_MS,
  ACK_LINE_FIRST_AFTER_MS,
  CUE_FINISH_GRACE_MS,
  GENERIC_PROGRESS_LINE,
  GENERIC_PROGRESS_LINE_AFTER_MS,
  MAX_PROGRESS_LINES,
  MAX_SPOKEN_LABEL_CHARS,
  OPENING_TURN_QUIET_MS,
  PRESENCE_TONE_AFTER_MS,
  PROGRESS_LINE_AFTER_MS,
  PROGRESS_LINE_REPEAT_MS,
  STOPPED_LINE,
  expectedWaitMs,
  ackLine,
  progressLine,
  spokenActivityLabel,
} from './presence';

const CALL_ID = 'call_aaaaaaaaaaaaaaaaaaaa';

/** One turn's event stream that a test feeds by hand. */
class Channel implements AsyncIterable<AgentEvent> {
  private readonly queue: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private finished = false;
  private error: Error | undefined;
  seq = 0;

  constructor(
    readonly turn: UserTurn,
    readonly signal: AbortSignal,
  ) {
    signal.addEventListener('abort', () => this.fail(signal.reason));
  }

  push(event: Omit<AgentEvent, 'event_id' | 'turn_id' | 'seq'> & Partial<AgentEvent>): void {
    this.seq += 1;
    this.queue.push({
      event_id: `evt_${this.seq}`,
      turn_id: this.turn.turnId,
      seq: this.seq,
      ...event,
    } as AgentEvent);
    this.wake?.();
  }

  text(delta: string): void {
    this.push({ type: 'text.delta', message_id: 'm', delta });
  }

  done(): void {
    this.push({ type: 'done', status: 'completed' });
  }

  end(): void {
    this.finished = true;
    this.wake?.();
  }

  fail(error: unknown): void {
    this.error = error instanceof Error ? error : new Error('failed');
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.error !== undefined) throw this.error;
      if (this.finished) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

class ScriptedAdapter implements TwringAgentAdapter {
  name = 'scripted';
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
  readonly channels: Channel[] = [];
  readonly cancelled: string[] = [];
  readonly approvalDecisions: { id: string; decision: 'approve' | 'deny' }[] = [];
  closed = 0;

  connect(): Promise<void> {
    return Promise.resolve();
  }

  sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const channel = new Channel(turn, signal);
    this.channels.push(channel);
    return channel;
  }

  cancelTurn(turnId: string): Promise<void> {
    this.cancelled.push(turnId);
    return Promise.resolve();
  }

  decideApproval(_turnId: string, id: string, decision: 'approve' | 'deny'): Promise<void> {
    this.approvalDecisions.push({ id, decision });
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closed += 1;
    return Promise.resolve();
  }
}

class RecordingSpeech implements SpeechOutput {
  readonly calls: string[] = [];
  private n = 0;
  begin(): string {
    this.n += 1;
    this.calls.push(`begin gen_${this.n}`);
    return `gen_${this.n}`;
  }
  append(id: string, text: string): void {
    this.calls.push(`append ${id} ${text}`);
  }
  end(id: string): void {
    this.calls.push(`end ${id}`);
  }
  cancel(reason: string): void {
    this.calls.push(`cancel ${reason}`);
  }
  /** What the pipeline would report as the caller's voice onset. */
  onsetAt: number | undefined;
  callerOnsetAt(): number | undefined {
    return this.onsetAt;
  }
  duck(): void {
    this.calls.push('duck');
  }
  unduck(falseOnset: boolean): void {
    this.calls.push(falseOnset ? 'unduck learn' : 'unduck');
  }
  pause(): void {
    this.calls.push('pause');
  }
  resume(): void {
    this.calls.push('resume');
  }
  /** Whether the duck detector would say the caller is still loud. */
  active = false;
  callerActive(): boolean {
    return this.active;
  }
  /** Playout the pipeline would report, per generation (ms). */
  readonly played = new Map<string, number>();
  readonly totals = new Map<string, number>();
  playedMs(id: string): number {
    return this.played.get(id) ?? 0;
  }
  totalAudioMs(id: string): number | undefined {
    return this.totals.get(id);
  }
}

function setup(
  adapter: ScriptedAdapter = new ScriptedAdapter(),
  onAgentUnusable?: (code: string) => void,
  timeouts?: ConversationOptions['timeouts'],
  extra: Partial<
    Pick<
      ConversationOptions,
      | 'agentName'
      | 'onHoldDisabled'
      | 'presenceCues'
      | 'sharedAgent'
      | 'shortTurnHoldMs'
      | 'wallClock'
    >
  > = {},
) {
  const speech = new RecordingSpeech();
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const sent: StatusMessage[] = [];
  const conversation = new ConversationController({
    callId: CALL_ID,
    adapter,
    speech,
    scheduler,
    logger,
    send: (message) => sent.push(message),
    wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0) + scheduler.now(),
    ...(onAgentUnusable === undefined ? {} : { onAgentUnusable }),
    ...(timeouts === undefined ? {} : { timeouts }),
    ...extra,
  });
  const floors = () =>
    sent.flatMap((m) =>
      m.type === 'floor' ? [m.floor + (m.activity !== undefined ? `(${m.activity})` : '')] : [],
    );
  const of = <T extends StatusMessage['type']>(type: T) =>
    sent.filter((m): m is Extract<StatusMessage, { type: T }> => m.type === type);
  return { adapter, speech, scheduler, logger, sent, conversation, floors, of };
}

/** The approval question (the last line begun) plays out, and 1.5 s pass. */
function hearQuestion(t: Pick<ReturnType<typeof setup>, 'conversation' | 'scheduler' | 'speech'>) {
  const id = t.speech.calls
    .filter((call) => call.startsWith('begin '))
    .at(-1)!
    .slice(6);
  t.conversation.speechState(id, 'playing');
  t.conversation.speechState(id, 'finished');
  t.scheduler.advance(1_500);
}

/** How often the question was asked. */
const asks = (speech: RecordingSpeech, question: string) =>
  speech.calls.filter((line) => line.includes(question)).length;

describe('live approvals', () => {
  it.each([
    ['yes', 'approve'],
    ['Hermes, go ahead', 'approve'],
    ['no', 'deny'],
    ['Hermes, not now', 'deny'],
  ] as const)('classifies %s as %s', (text, decision) => {
    expect(approvalVoiceDecision(text, 'Hermes')).toBe(decision);
  });

  it('publishes and speaks a fixed prompt, accepts voice yes once, and resumes progress', async () => {
    const { adapter, conversation, speech, sent, scheduler } = setup(
      undefined,
      undefined,
      undefined,
      { agentName: 'Hermes', presenceCues: true },
    );
    conversation.userTurn('do it');
    await flushMicrotasks();
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete secret files',
    });
    await flushMicrotasks();
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'approval',
        approval_id: 'apr_1',
        action: 'delete_files',
        title: 'Delete secret files',
      }),
    );
    expect(speech.calls.join(' ')).toContain(
      'Hermes wants to delete files. Say yes or no, or tap on your phone.',
    );
    expect(speech.calls.join(' ')).not.toContain('secret files');
    hearQuestion({ conversation, scheduler, speech });
    scheduler.advance(5_000);
    expect(speech.calls.join(' ')).not.toContain('Still working');
    conversation.userSpeechStarted();
    conversation.userTurn('Hermes, go ahead');
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_1', decision: 'approve' }]);
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'approval_resolved',
        approval_id: 'apr_1',
        decision: 'approve',
        by: 'voice',
      }),
    );
    expect(conversation.resolveApproval('apr_1', 'deny', 'tap')).toBe(false);
    expect(speech.calls.join(' ')).not.toContain(APPROVAL_DENIED_LINE);
    scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS);
    expect(speech.calls.join(' ')).toContain('Still working');
    conversation.close();
  });

  it('denies a request too long for its card at once: a caller could not read it', async () => {
    const { adapter, conversation, speech, sent } = setup();
    conversation.userTurn('go');
    await flushMicrotasks();
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_long',
      action: 'run_command',
      title: 'Run a command',
      detail: 'a very long command',
    });
    await flushMicrotasks();
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_long', decision: 'deny' }]);
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'approval' }));
    expect(speech.calls.join(' ')).not.toContain('Say yes or no');
    conversation.close();
  });

  it('re-asks once, never forwards unclear speech, and speaks after a voice denial', async () => {
    const { adapter, conversation, speech } = setup();
    conversation.userTurn('go');
    await flushMicrotasks();
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_2',
      action: 'run_command',
      title: 'Untrusted command',
    });
    await flushMicrotasks();
    conversation.userTurn('maybe later');
    conversation.userTurn('what is that');
    expect(asks(speech, 'wants to run a command. Say yes or no')).toBe(2);
    expect(adapter.channels).toHaveLength(1);
    conversation.userTurn('no');
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_2', decision: 'deny' }]);
    expect(speech.calls.join(' ')).toContain(APPROVAL_DENIED_LINE);
    conversation.close();
  });

  it('denies on timeout, stop, and call end', async () => {
    for (const outcome of ['timeout', 'stop', 'call_end'] as const) {
      const { adapter, conversation, scheduler, speech, sent } = setup();
      conversation.userTurn('go');
      await flushMicrotasks();
      adapter.channels[0]!.push({
        type: 'approval.required',
        approval_id: 'apr_3',
        action: 'read_files',
        title: 'Read',
      });
      await flushMicrotasks();
      if (outcome === 'timeout') scheduler.advance(APPROVAL_TIMEOUT_MS);
      else if (outcome === 'stop') conversation.userTurn('stop');
      else conversation.close();
      expect(adapter.approvalDecisions).toEqual([{ id: 'apr_3', decision: 'deny' }]);
      expect(sent).toContainEqual(
        expect.objectContaining({ type: 'approval_resolved', by: outcome }),
      );
      if (outcome === 'timeout') expect(speech.calls.join(' ')).toContain(APPROVAL_TIMEOUT_LINE);
      conversation.close();
    }
  });
});

describe('ConversationController', () => {
  it('runs one natural turn: working, activity, speaking, back to listening', async () => {
    const { adapter, speech, conversation, floors, of } = setup();
    conversation.userSpeechStarted();
    conversation.userTurn('check my calendar');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    expect(agent.turn).toMatchObject({
      callId: CALL_ID,
      turnId: 'turn_1',
      role: 'user',
      text: 'check my calendar',
      committedAt: '2026-09-26T12:00:00.000Z',
    });

    agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'cal.get',
      display_label: 'Checking calendar…',
    });
    await flushMicrotasks();
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('You have ');
    agent.text('two meetings.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([
      'begin gen_1',
      'append gen_1 You have ',
      'append gen_1 two ',
      'append gen_1 meetings.',
      'end gen_1',
    ]);

    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(floors()).toEqual([
      'user_speaking',
      'agent_working',
      'agent_working(Checking calendar…)',
      'agent_working',
      'agent_speaking',
      'listening',
    ]);
    expect(of('agent_text').at(-1)).toMatchObject({ text: 'You have two meetings.', final: true });
    expect(of('floor').map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('stays working until the answer has played out, not just until the agent is done', async () => {
    const { adapter, conversation, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('a reply with nothing speakable completes without starting speech', async () => {
    const { adapter, speech, conversation, floors } = setup();
    conversation.userTurn('markup please');
    await flushMicrotasks();
    adapter.channels[0]!.text('<br>\n**\n');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(floors().at(-1)).toBe('listening');
  });

  it('a reply of only code says the code is on screen instead of going silent', async () => {
    const { adapter, speech, conversation } = setup();
    conversation.userTurn('code please');
    await flushMicrotasks();
    adapter.channels[0]!.text('```\nls -la\n```\n');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(speech.calls.join('|')).toContain("I've left the code on screen.");
  });

  it('a new committed turn supersedes the old one: speech stops, agent cancelled', async () => {
    const { adapter, speech, conversation, floors } = setup();
    conversation.userTurn('tell me a story');
    await flushMicrotasks();
    adapter.channels[0]!.text('Once upon ');
    await flushMicrotasks();
    conversation.userTurn('stop, what time is it');
    await flushMicrotasks();
    expect(speech.calls).toContain('cancel superseded');
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(adapter.channels[0]!.signal.aborted).toBe(true);
    expect(adapter.channels).toHaveLength(2);
    expect(floors().at(-1)).toBe('agent_working');

    // Late events from the old turn never reach speech.
    const before = speech.calls.length;
    adapter.channels[0]!.text('a time');
    await flushMicrotasks();
    expect(speech.calls).toHaveLength(before);
  });

  it('noise that never becomes words hands the floor back', () => {
    const { conversation, floors } = setup();
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    expect(floors()).toEqual(['user_speaking', 'listening']);
  });

  it('times out an agent that never answers, tells the caller, and listens again', async () => {
    const { adapter, conversation, scheduler, floors, of } = setup();
    conversation.userTurn('simulate silence');
    await flushMicrotasks();
    scheduler.advance(AGENT_TIMEOUTS.firstEventMs);
    await flushMicrotasks();
    expect(of('notice')).toEqual([
      { v: 1, type: 'notice', call_id: CALL_ID, code: 'agent_timeout' },
    ]);
    expect(adapter.channels[0]!.signal.aborted).toBe(true);
    expect(floors().at(-1)).toBe('listening');
  });

  it('times out an agent that stalls mid-answer, keeping what it already said', async () => {
    const { adapter, speech, conversation, scheduler, of } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Half an ');
    await flushMicrotasks();
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_timeout');
    expect(speech.calls.at(-1)).toBe('end gen_1');
  });

  it('an agent error ends the turn with a notice', async () => {
    const { adapter, conversation, floors, of } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.push({ type: 'error', code: 'upstream_down' });
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_failed');
    expect(floors().at(-1)).toBe('listening');
  });

  it('a stream that ends without done, or that throws, fails the turn', async () => {
    for (const finish of ['end', 'throw'] as const) {
      const { adapter, conversation, of, floors } = setup();
      conversation.userTurn('hi');
      await flushMicrotasks();
      if (finish === 'end') adapter.channels[0]!.end();
      else adapter.channels[0]!.fail(new Error('socket reset'));
      await flushMicrotasks();
      expect(of('notice')[0]?.code).toBe('agent_failed');
      expect(floors().at(-1)).toBe('listening');
    }
  });

  it('drops duplicate events and fails the turn when seq goes backwards', async () => {
    const { adapter, speech, conversation, of } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    agent.push({
      type: 'text.delta',
      message_id: 'm',
      delta: 'One ',
      event_id: 'a',
      seq: 5,
    });
    agent.push({
      type: 'text.delta',
      message_id: 'm',
      delta: 'One ',
      event_id: 'a',
      seq: 5,
    });
    await flushMicrotasks();
    expect(speech.calls.filter((c) => c.startsWith('append'))).toEqual(['append gen_1 One ']);
    agent.push({
      type: 'text.delta',
      message_id: 'm',
      delta: 'two ',
      event_id: 'b',
      seq: 4,
    });
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_failed');
  });

  it('throttles visible text updates while the reply streams', async () => {
    const { adapter, conversation, scheduler, of, speech: recording } = setup();
    const played = recording.played;
    conversation.userTurn('hi');
    await flushMicrotasks();
    for (let i = 0; i < 10; i += 1) adapter.channels[0]!.text(`w${i} `);
    await flushMicrotasks();
    // Nothing is shown before the reply's first audio plays (ADR-050).
    expect(of('agent_text')).toHaveLength(0);
    conversation.speechState('gen_1', 'playing');
    played.set('gen_1', 60_000);
    for (let i = 10; i < 20; i += 1) adapter.channels[0]!.text(`w${i} `);
    await flushMicrotasks();
    expect(of('agent_text')).toHaveLength(1);
    scheduler.advance(149);
    expect(of('agent_text')).toHaveLength(1);
    scheduler.advance(1);
    expect(of('agent_text')).toHaveLength(2);
    expect(of('agent_text')[1]?.text).toBe(Array.from({ length: 20 }, (_, i) => `w${i} `).join(''));
  });

  it('closing mid-turn aborts the agent run and closes the adapter', async () => {
    const { adapter, conversation, sent } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    const count = sent.length;
    conversation.close();
    expect(adapter.channels[0]!.signal.aborted).toBe(true);
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(adapter.closed).toBe(1);
    conversation.userTurn('ignored');
    expect(sent).toHaveLength(count);
  });

  it('never logs what was said', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('my secret plan');
    await flushMicrotasks();
    adapter.channels[0]!.text('Your secret is safe.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(JSON.stringify(logger.events)).not.toMatch(/secret/);
  });
});

/** A turn stream that ignores its abort signal, like a misbehaving remote agent. */
class StubbornChannel extends Channel {
  override fail(_error: unknown): void {
    // Keeps streaming after Twring gave up on the turn.
  }
}

class StubbornAdapter extends ScriptedAdapter {
  override sendTurn(turn: UserTurn, signal: AbortSignal): AsyncIterable<AgentEvent> {
    const channel = new StubbornChannel(turn, signal);
    this.channels.push(channel);
    return channel;
  }
}

describe('ConversationController: agents that work quietly', () => {
  it('keep-alive activity holds a long quiet tool run open without speech', async () => {
    const { adapter, speech, conversation, scheduler, floors, of } = setup();
    conversation.userTurn('run the test suite');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'Bash',
      display_label: 'Running a command',
    });
    await flushMicrotasks();
    // A tool that prints nothing for two minutes; the connector says "still working" every 10 s.
    for (let s = 0; s < 12; s++) {
      scheduler.advance(10_000);
      agent.push({ type: 'activity', label: 'Running a command' });
      await flushMicrotasks();
    }
    expect(of('notice')).toEqual([]);
    expect(speech.calls).toEqual([]);
    expect(floors().at(-1)).toBe('agent_working(Running a command)');
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('All tests pass. ');
    agent.done();
    await flushMicrotasks();
    expect(of('notice')).toEqual([]);
  });

  it('without keep-alives, a quiet agent still times out after the idle budget', async () => {
    const { adapter, conversation, scheduler, of } = setup();
    conversation.userTurn('run the test suite');
    await flushMicrotasks();
    adapter.channels[0]!.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'Bash' });
    await flushMicrotasks();
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_timeout');
  });

  it('a hung agent that only sends keep-alives still ends at the hard turn cap', async () => {
    const { adapter, conversation, scheduler, of } = setup(undefined, undefined, {
      totalMs: 600_000,
    });
    conversation.userTurn('do the thing');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    for (let s = 0; s < 59; s++) {
      scheduler.advance(10_000);
      agent.push({ type: 'activity', label: 'Working…' });
      await flushMicrotasks();
    }
    expect(of('notice')).toEqual([]);
    scheduler.advance(10_000);
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_timeout');
  });
});

describe('ConversationController edge cases (verifier)', () => {
  it('an agent that ignores abort after a timeout cannot speak, show text, or change the floor', async () => {
    const { adapter, speech, conversation, scheduler, floors, of } = setup(new StubbornAdapter());
    conversation.userTurn('hi');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    agent.text('Half an ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice')[0]?.code).toBe('agent_timeout');
    expect(speech.calls.at(-1)).toBe('end gen_1');
    expect(of('agent_text').at(-1)?.final).toBe(true);
    const floorsBefore = floors();

    // The agent keeps going although Twring gave up on the turn (its audio is still playing out).
    agent.text('hour late. ');
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x', display_label: 'Late…' });
    await flushMicrotasks();
    scheduler.advance(200);
    await flushMicrotasks();

    expect(speech.calls.at(-1)).toBe('end gen_1');
    expect(of('agent_text').at(-1)?.final).toBe(true);
    expect(floors()).toEqual(floorsBefore);
  });

  it('once the agent is done and has spoken, no agent timer is left to fire', async () => {
    const { adapter, conversation, scheduler, of, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello there. ');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(scheduler.pending).toBe(0);
    scheduler.advance(AGENT_TIMEOUTS.totalMs * 2);
    await flushMicrotasks();
    expect(of('notice')).toEqual([]);
    expect(floors().at(-1)).toBe('listening');
  });

  it('closing with a throttled text update pending sends nothing more and leaves no timers', async () => {
    const { adapter, conversation, scheduler, sent } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('one ');
    adapter.channels[0]!.text('two ');
    await flushMicrotasks();
    const count = sent.length;
    conversation.close();
    conversation.close();
    expect(scheduler.pending).toBe(0);
    scheduler.advance(AGENT_TIMEOUTS.totalMs);
    conversation.speechState('gen_1', 'finished');
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    conversation.callerBack();
    await flushMicrotasks();
    expect(sent).toHaveLength(count);
  });

  it("a superseded turn's late speech callbacks never move the new turn's floor", async () => {
    const { adapter, conversation, floors } = setup();
    conversation.userTurn('first');
    await flushMicrotasks();
    adapter.channels[0]!.text('Answer one. ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userTurn('second');
    await flushMicrotasks();
    expect(floors().at(-1)).toBe('agent_working');
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    conversation.speechState('gen_1', 'failed');
    expect(floors().at(-1)).toBe('agent_working');
    adapter.channels[1]!.text('Answer two. ');
    adapter.channels[1]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'listening']);
  });

  it('when speech fails while the agent is still answering, the floor stops claiming it speaks', async () => {
    const { adapter, conversation, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Part one ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_1', 'failed');
    // Nothing is audible any more and the agent is still working on its answer.
    expect(floors().at(-1)).toBe('agent_working');
  });

  it('when the agent finishes while the caller is already talking, the floor goes to the caller', async () => {
    const { adapter, conversation, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello. ');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted(); // caller starts talking over the tail of the answer
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('user_speaking');
  });

  it('every status message it sends is one the phone accepts (schema)', async () => {
    const { adapter, conversation, sent } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    // A typed adapter can still produce values outside the wire contract's bounds.
    adapter.channels[0]!.push({ type: 'activity', label: `Searching ${'the web '.repeat(12)}` });
    await flushMicrotasks();
    const rejected = sent.filter((m) => !statusMessageSchema.safeParse(m).success);
    expect(rejected).toEqual([]);
  });

  it('a full-length reply always fits in one status packet, whatever characters it has', async () => {
    const cases = {
      cjk: '天'.repeat(2000),
      quotesAndNewlines: '"\\\n'.repeat(700),
      controlChars: '\u0001'.repeat(2000),
    };
    const fits: Record<string, boolean> = {};
    for (const [name, reply] of Object.entries(cases)) {
      const { adapter, conversation, of } = setup();
      conversation.userTurn('hi');
      await flushMicrotasks();
      for (let i = 0; i < reply.length; i += 1000) {
        adapter.channels[0]!.text(reply.slice(i, i + 1000));
      }
      adapter.channels[0]!.done();
      await flushMicrotasks();
      const last = of('agent_text').at(-1)!;
      fits[name] =
        new TextEncoder().encode(JSON.stringify(last)).byteLength <= MAX_STATUS_MESSAGE_BYTES;
    }
    expect(fits).toEqual({ cjk: true, quotesAndNewlines: true, controlChars: true });
  });

  it('clipping a long reply never leaves half of a surrogate pair', async () => {
    const { adapter, conversation, of } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('😀'.repeat(800)); // 1600 UTF-16 units
    adapter.channels[0]!.done();
    await flushMicrotasks();
    const text = of('agent_text').at(-1)!.text;
    expect(text).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});

/** A turn whose answer is playing out: `Part one ` spoken so far, the agent still answering. */
async function speaking(
  extra: Partial<
    Pick<ConversationOptions, 'onHoldDisabled' | 'holdSecond' | 'holdLoud' | 'holdLine'>
  > = {},
) {
  const ctx = setup(undefined, undefined, undefined, extra);
  ctx.conversation.userTurn('tell me a story');
  await flushMicrotasks();
  const agent = ctx.adapter.channels[0]!;
  agent.text('Part one ');
  await flushMicrotasks();
  ctx.conversation.speechState('gen_1', 'playing');
  expect(ctx.floors().at(-1)).toBe('agent_speaking');
  return { ...ctx, agent };
}

describe('ConversationController barge-in (ADR-015)', () => {
  it('caller speech over the answer stops it at once and gives the caller the floor', async () => {
    const { adapter, speech, conversation, floors, agent, logger, scheduler } = await speaking();
    speech.onsetAt = scheduler.now();
    scheduler.advance(240);
    conversation.userSpeechStarted();
    scheduler.advance(60);
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'user_speaking']);
    // Only a committed turn cancels the agent: the caller may just be saying "uh-huh".
    expect(agent.signal.aborted).toBe(false);
    expect(adapter.cancelled).toEqual([]);
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toEqual({
      event: 'barge_in',
      call_id: CALL_ID,
      turn_id: 'turn_1',
      generation_id: 'gen_1',
      source: 'stt',
      detect_ms: 240,
      confirm_ms: 60,
    });
  });

  it('omits detect_ms when no voice onset was seen', async () => {
    const { conversation, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    const fields = logger.events.find((e) => e.fields.event === 'barge_in')?.fields;
    expect(fields).toBeDefined();
    expect(fields).not.toHaveProperty('detect_ms');
  });

  it('the interrupted answer never resumes, though its text still reaches the phone', async () => {
    const { speech, conversation, floors, agent, of } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    const callsAtBargeIn = speech.calls.length;
    agent.text('and part two.');
    await flushMicrotasks();
    conversation.userSpeechDiscarded(); // it was only noise
    expect(floors().at(-1)).toBe('agent_working');
    agent.text(' And the end.');
    agent.done();
    await flushMicrotasks();
    // Late playback callbacks from the cut generation change nothing.
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(callsAtBargeIn)).toEqual([]);
    expect(floors().slice(-3)).toEqual(['user_speaking', 'agent_working', 'listening']);
    expect(floors().filter((f) => f === 'agent_speaking')).toHaveLength(1);
    expect(of('agent_text').at(-1)).toMatchObject({
      text: 'Part one and part two. And the end.',
      final: true,
    });
  });

  it('a turn committed after the barge-in supersedes the old one: agent aborted and cancelled', async () => {
    const { adapter, speech, conversation, floors, agent } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    conversation.userTurn('wait, what about tomorrow');
    await flushMicrotasks();
    expect(agent.signal.aborted).toBe(true);
    expect(adapter.cancelled).toEqual(['turn_1']);
    // Speech was already cancelled at the barge-in; nothing is left to cancel.
    expect(speech.calls.filter((c) => c.startsWith('cancel'))).toEqual(['cancel barge_in']);
    expect(floors().slice(-2)).toEqual(['user_speaking', 'agent_working']);
  });

  it('barging in on an answer the agent already finished ends the turn with the caller talking', async () => {
    const { conversation, floors, agent } = await speaking();
    agent.done();
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'user_speaking']);
    conversation.speechState('gen_1', 'finished');
    conversation.userSpeechDiscarded();
    expect(floors().at(-1)).toBe('listening');
  });

  it('speech not yet audible is cut the same way', async () => {
    const { adapter, speech, conversation, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello there ');
    await flushMicrotasks();
    conversation.userSpeechStarted(); // TTS has the text but nothing has played yet
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    conversation.speechState('gen_1', 'playing');
    expect(floors().at(-1)).toBe('user_speaking');
    expect(floors()).not.toContain('agent_speaking');
  });
});

describe('ConversationController caller talking over a working agent (ADR-015)', () => {
  async function working() {
    const ctx = setup();
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    expect(ctx.floors().slice(-2)).toEqual(['agent_working', 'user_speaking']);
    return { ...ctx, agent: ctx.adapter.channels[0]! };
  }

  it('holds the answer while the caller talks, and plays it if that was noise', async () => {
    const { speech, conversation, agent, floors, of } = await working();
    agent.text('It is sunny ');
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    // Held, so not heard yet: nothing on screen until it plays (ADR-050).
    expect(of('agent_text')).toEqual([]);
    conversation.userSpeechDiscarded();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 It is sunny ']);
    expect(floors().at(-1)).toBe('agent_working');
    agent.text('today.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(2)).toEqual(['append gen_1 today.', 'end gen_1']);
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'listening']);
  });

  it('an answer the agent finished while held waits for the caller, then plays in full', async () => {
    const { speech, conversation, agent, floors } = await working();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(floors().at(-1)).toBe('user_speaking'); // not complete: the held answer is still owed
    conversation.userSpeechDiscarded();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 It is sunny.', 'end gen_1']);
    expect(floors().at(-1)).toBe('agent_working');
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'listening']);
  });

  it('a committed turn drops the held answer and supersedes the agent', async () => {
    const { adapter, speech, conversation, agent, floors } = await working();
    agent.text('It is sunny ');
    await flushMicrotasks();
    conversation.userTurn('actually, never mind');
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(agent.signal.aborted).toBe(true);
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(floors().at(-1)).toBe('agent_working');
    adapter.channels[1]!.text('Okay.');
    adapter.channels[1]!.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 Okay.', 'end gen_1']);
  });

  it('an agent with nothing speakable finishes while the caller talks and leaves them the floor', async () => {
    const { conversation, agent, floors } = await working();
    agent.done();
    await flushMicrotasks();
    expect(floors().at(-1)).toBe('user_speaking');
    conversation.userSpeechDiscarded();
    expect(floors().at(-1)).toBe('listening');
  });
});

describe('ConversationController barge-in edge cases (verifier)', () => {
  it('a second speech-start while the caller already has the floor cancels nothing more', async () => {
    const { speech, conversation, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    conversation.userSpeechStarted();
    expect(speech.calls.filter((c) => c.startsWith('cancel'))).toEqual(['cancel barge_in']);
    expect(logger.names().filter((n) => n === 'barge_in')).toHaveLength(1);
  });

  it('speech-start with no turn in progress is not a barge-in', () => {
    const { speech, conversation, logger, floors } = setup();
    conversation.userSpeechStarted();
    expect(speech.calls).toEqual([]);
    expect(logger.names()).not.toContain('barge_in');
    expect(floors()).toEqual(['user_speaking']);
  });

  it('barge-in, then noise, then the agent finishes: nothing more spoken, no notice, no timers', async () => {
    const { speech, conversation, agent, floors, of, scheduler } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    const callsAtBargeIn = speech.calls.length;
    conversation.userSpeechDiscarded();
    expect(floors().at(-1)).toBe('agent_working');
    agent.text('More words.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(callsAtBargeIn)).toEqual([]);
    expect(floors().at(-1)).toBe('listening');
    expect(of('notice')).toEqual([]);
    expect(scheduler.pending).toBe(0);
  });

  it('barge-in, the agent finishes while the caller talks, then their turn commits: no supersede', async () => {
    const { adapter, conversation, agent, logger, floors } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    agent.done();
    await flushMicrotasks();
    // The muted turn is over as soon as the agent is: nothing is owed to the caller.
    expect(floors().at(-1)).toBe('user_speaking');
    conversation.userTurn('what about next week');
    await flushMicrotasks();
    expect(logger.names()).not.toContain('agent_turn_superseded');
    expect(adapter.cancelled).toEqual([]);
    expect(floors().at(-1)).toBe('agent_working');
  });

  it('late failed/playing/finished callbacks for the cut generation never move the floor', async () => {
    const { conversation, floors, agent } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    const before = floors();
    conversation.speechState('gen_1', 'failed');
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    expect(floors()).toEqual(before);
    expect(agent.signal.aborted).toBe(false);
  });

  it('an agent that times out after the barge-in still ends the turn and clears its timers', async () => {
    const { conversation, scheduler, floors, of } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    conversation.userSpeechDiscarded();
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice').map((n) => n.code)).toEqual(['agent_timeout']);
    expect(floors().at(-1)).toBe('listening');
    expect(scheduler.pending).toBe(0);
  });

  it('when speech failed (TTS reconnecting) the caller talking holds, rather than cuts, the answer', async () => {
    const { speech, conversation, agent, logger, floors } = await speaking();
    conversation.speechState('gen_1', 'failed');
    conversation.userSpeechStarted();
    expect(logger.names()).not.toContain('barge_in');
    agent.text('Later words.');
    await flushMicrotasks();
    expect(speech.calls.filter((c) => c.includes('Later'))).toEqual([]);
    conversation.userSpeechDiscarded();
    expect(speech.calls.slice(-2)).toEqual(['begin gen_2', 'append gen_2 Later ']);
    expect(floors().at(-1)).toBe('agent_working');
  });

  it('never logs what was said on the barge-in and held-speech paths', async () => {
    const { conversation, agent, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    agent.text('secret words ');
    conversation.userSpeechDiscarded();
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('my secret plan');
    await flushMicrotasks();
    conversation.userSpeechStarted();
    await flushMicrotasks();
    expect(JSON.stringify(logger.events)).not.toMatch(/secret|Part one/);
  });

  // ADR-015: a spoken preamble's generation is closed at the tool boundary, so once it has played
  // out, a cough during the silent tool call only holds speech; it cuts nothing and mutes nothing.
  it('noise during a tool call after a spoken preamble does not mute the rest of the answer', async () => {
    const { speech, conversation, agent, floors, logger } = await speaking();
    agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'x',
      display_label: 'Looking…',
    });
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1');
    expect(floors().at(-1)).toBe('agent_speaking'); // the preamble is still playing out
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('agent_working(Looking…)');
    conversation.userSpeechStarted(); // a cough in the silence
    conversation.userSpeechDiscarded();
    expect(logger.names()).not.toContain('barge_in');
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('Here is the answer.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(-4)).toEqual([
      'begin gen_2',
      'append gen_2 Here is the ',
      'append gen_2 answer.',
      'end gen_2',
    ]);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().slice(-2)).toEqual(['agent_speaking', 'listening']);
  });

  it("a preamble's unfinished last word goes out with it at the tool boundary", async () => {
    const { speech, conversation, agent } = await speaking();
    agent.text('Let me check that.');
    agent.push({ type: 'activity', label: 'Searching…' });
    await flushMicrotasks();
    expect(speech.calls.slice(-3)).toEqual([
      'append gen_1 Let me check ',
      'append gen_1 that.',
      'end gen_1',
    ]);
    conversation.speechState('gen_1', 'finished');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1'); // nothing new to say
  });

  it('text arriving while the preamble still plays out waits for it, then starts the next generation', async () => {
    const { speech, conversation, agent, floors } = await speaking();
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('The answer is ');
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1'); // held: gen_1 takes no more text
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(-2)).toEqual(['begin gen_2', 'append gen_2 The answer is ']);
    expect(floors().at(-1)).toBe('agent_working');
    agent.text('four.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(-2)).toEqual(['append gen_2 four.', 'end gen_2']);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('the agent finishing while the ended preamble plays out speaks the held rest afterwards', async () => {
    const { speech, conversation, agent, floors } = await speaking();
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    agent.text('Done.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1');
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(-3)).toEqual(['begin gen_2', 'append gen_2 Done.', 'end gen_2']);
    expect(floors().at(-1)).not.toBe('listening');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('caller speech while the ended preamble is still playing is a barge-in', async () => {
    const { speech, conversation, agent, logger } = await speaking();
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.names()).toContain('barge_in');
    conversation.userSpeechDiscarded();
    agent.text('More.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });
});

describe('ConversationController held speech edge cases (verifier)', () => {
  async function held() {
    const ctx = setup();
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    const agent = ctx.adapter.channels[0]!;
    agent.text('It is sunny ');
    await flushMicrotasks();
    expect(ctx.speech.calls).toEqual([]);
    return { ...ctx, agent };
  }

  it('an agent error while text is held: notice now, the held part plays after the noise', async () => {
    const { speech, conversation, agent, floors, of } = await held();
    agent.push({ type: 'error', code: 'boom', retryable: false });
    await flushMicrotasks();
    expect(of('notice').map((n) => n.code)).toEqual(['agent_failed']);
    expect(agent.signal.aborted).toBe(true);
    expect(floors().at(-1)).toBe('user_speaking');
    conversation.userSpeechDiscarded();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 It is sunny ', 'end gen_1']);
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('an agent timeout while text is held, then a committed turn: held text dropped, no cancel', async () => {
    const { speech, conversation, scheduler, of, adapter } = await held();
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice').map((n) => n.code)).toEqual(['agent_timeout']);
    conversation.userTurn('hello?');
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    // Already given up on by the timeout: not cancelled a second time.
    expect(adapter.cancelled).toEqual([]);
    adapter.channels[1]!.text('Hi.');
    adapter.channels[1]!.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 Hi.', 'end gen_1']);
  });

  it('closing the call with text held speaks nothing and leaves no timers', async () => {
    const { speech, conversation, agent, scheduler } = await held();
    conversation.close();
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(agent.signal.aborted).toBe(true);
    expect(scheduler.pending).toBe(0);
  });

  /** The agent is working on turn_1 and the caller is talking again. */
  async function caller() {
    const ctx = setup();
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    return { ...ctx, agent: ctx.adapter.channels[0]! };
  }

  // Keep talking (2026-11-12, owner's Hermes calls): the agent answered the first half of a request
  // while the caller paused, the caller went on, and that answer was dropped unheard. It now plays
  // first, then the answer to the rest; nothing is sent to the agent twice.
  it('an answer the agent finished while the caller kept talking plays before the next answer', async () => {
    const { speech, conversation, agent, adapter, logger } = await caller();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 It is sunny. ']);
    expect(
      logger.events.find((e) => e.fields.event === 'unheard_answer_carried')?.fields,
    ).toMatchObject({ from_turn_id: 'turn_1', turn_id: 'turn_2', text_chars: 12 });
    expect(logger.names()).not.toContain('turn_merged');
    expect(adapter.channels[1]?.turn.text).toBe('and tomorrow?');
    const next = adapter.channels[1]!;
    next.text('Rain tomorrow.');
    next.done();
    await flushMicrotasks();
    expect(speech.calls.slice(2)).toEqual([
      'append gen_1 Rain ',
      'append gen_1 tomorrow.',
      'end gen_1',
    ]);
  });

  it('a carried answer still unheard is carried again when the caller goes on before the next answer', async () => {
    const { speech, conversation, agent, logger } = await caller();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    // Neither played nor answered yet: the caller adds more.
    conversation.userTurn('and on Friday?');
    await flushMicrotasks();
    const carried = logger.events.filter((e) => e.fields.event === 'unheard_answer_carried');
    expect(carried.map((e) => e.fields)).toMatchObject([
      { from_turn_id: 'turn_1', turn_id: 'turn_2', text_chars: 12 },
      { from_turn_id: 'turn_2', turn_id: 'turn_3', text_chars: 12 },
    ]);
    expect(speech.calls.at(-1)).toMatch(/^append gen_\d+ It is sunny\. $/);
  });

  it('a carried answer is not carried again once it has been heard', async () => {
    const { speech, conversation, agent, logger } = await caller();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('wait'); // a barge-in on the carried answer
    conversation.userTurn('never mind');
    await flushMicrotasks();
    expect(logger.names().filter((n) => n === 'unheard_answer_carried')).toHaveLength(1);
    expect(speech.calls.filter((c) => c.includes('sunny'))).toHaveLength(1);
  });

  it('a long unheard answer stays in the chat and is not read out', async () => {
    const { speech, conversation, agent, logger } = await caller();
    agent.text(`${'word '.repeat(200)}end.`);
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(logger.names()).not.toContain('unheard_answer_carried');
  });

  it('a carried answer is the speech-filtered text, not raw markdown', async () => {
    const { speech, conversation, agent } = await caller();
    agent.text('**Sunny** and `warm`.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    const said = speech.calls.filter((c) => c.startsWith('append')).join('|');
    expect(said).toContain('Sunny');
    expect(said).not.toContain('**');
    expect(said).not.toContain('`');
  });

  it('no heard-you tone or progress line plays over a carried answer', async () => {
    const ctx = setup(undefined, undefined, undefined, { presenceCues: true });
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    const agent = ctx.adapter.channels[0]!;
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    ctx.conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    ctx.conversation.speechState('gen_1', 'playing');
    ctx.scheduler.advance(30_000);
    expect(ctx.logger.names()).not.toContain('presence_tone');
    expect(ctx.logger.names()).not.toContain('ack_line');
    expect(ctx.speech.calls.filter((c) => c.startsWith('begin'))).toEqual(['begin gen_1']);
    ctx.conversation.close();
  });

  it('the carried answer is echo-protected: hearing it back is not a barge-in', async () => {
    const { speech, conversation, agent, logger, floors } = await caller();
    agent.text('It is sunny today in the city.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('it is');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(logger.names()).toContain('echo_rejected');
    expect(floors().at(-1)).toBe('agent_speaking');
  });

  it('the next turn failing while the carried answer plays ends speech and gives the floor back', async () => {
    const { speech, conversation, agent, adapter, floors, scheduler } = await caller();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    adapter.channels[1]!.fail(new Error('socket reset'));
    await flushMicrotasks();
    expect(speech.calls).toContain('end gen_1');
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    expect(floors().at(-1)).toBe('listening');
    conversation.close();
    expect(scheduler.pending).toBe(0);
  });

  // Probe: once the carried answer has finished playing and the agent is still silent on the new
  // turn, the generation stays open, so progressDue sees it as busy for as long as the agent thinks.
  it('a progress line can still play after the carried answer finished and the agent is silent', async () => {
    const ctx = setup(undefined, undefined, undefined, { presenceCues: true });
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    const agent = ctx.adapter.channels[0]!;
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    ctx.conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    ctx.conversation.speechState('gen_1', 'playing');
    ctx.conversation.speechState('gen_1', 'finished');
    ctx.scheduler.advance(25_000);
    expect(ctx.logger.names()).toContain('progress_line');
    ctx.conversation.close();
  });

  it('closing the call right after a carry cancels it and leaves no timers', async () => {
    const { speech, conversation, agent, scheduler } = await caller();
    agent.text('It is sunny.');
    agent.done();
    await flushMicrotasks();
    conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    conversation.close();
    expect(speech.calls.at(-1)).toBe('cancel call_ended');
    expect(scheduler.pending).toBe(0);
  });

  it("a superseded turn's held text never leaks into the next turn's speech", async () => {
    const { speech, conversation, adapter } = await held();
    conversation.userTurn('never mind that one');
    await flushMicrotasks();
    conversation.userSpeechDiscarded(); // a stray discard after the commit
    const next = adapter.channels[1]!;
    next.text('Okay.');
    next.done();
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    expect(speech.calls.join('|')).not.toContain('sunny');
  });

  it('held text is released in order, before text that arrives after the noise', async () => {
    const { speech, conversation, agent } = await held();
    agent.text('and warm ');
    await flushMicrotasks();
    conversation.userSpeechDiscarded();
    agent.text('today.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([
      'begin gen_1',
      'append gen_1 It is sunny and warm ',
      'append gen_1 today.',
      'end gen_1',
    ]);
  });

  it('caller talks again after a release: that is a barge-in on the released answer', async () => {
    const { speech, conversation, agent, logger } = await held();
    conversation.userSpeechDiscarded();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.names()).toContain('barge_in');
    agent.text('more.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.some((c) => c.includes('more'))).toBe(false);
  });

  it('whitespace-only held text does not keep a finished turn open', async () => {
    const ctx = setup();
    ctx.conversation.userTurn('x');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    ctx.adapter.channels[0]!.text('  \n');
    ctx.adapter.channels[0]!.done();
    await flushMicrotasks();
    ctx.conversation.userSpeechDiscarded();
    expect(ctx.speech.calls).toEqual([]);
    expect(ctx.floors().at(-1)).toBe('listening');
  });
});

/** Deterministic PRNG so a failing fuzz seed can be replayed. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Speech output that behaves like the pipeline: one live generation, dead once cancelled. */
class StrictSpeech implements SpeechOutput {
  current: string | undefined;
  readonly ended = new Set<string>();
  readonly dead = new Set<string>();
  readonly violations: string[] = [];
  private n = 0;

  constructor(private readonly timeline: string[]) {}

  begin(): string {
    if (this.current !== undefined) this.dead.add(this.current);
    this.n += 1;
    this.current = `gen_${this.n}`;
    this.timeline.push(`begin ${this.current}`);
    return this.current;
  }
  append(id: string, text: string): void {
    if (this.dead.has(id) || id !== this.current) this.violations.push(`append ${id}`);
    if (text === '') this.violations.push('empty append');
  }
  end(id: string): void {
    if (this.dead.has(id) || id !== this.current) this.violations.push(`end ${id}`);
    this.ended.add(id);
  }
  cancel(reason: string): void {
    this.timeline.push(`cancel ${reason}`);
    if (this.current !== undefined) this.dead.add(this.current);
    this.current = undefined;
  }
  callerOnsetAt(): number | undefined {
    return undefined;
  }
  playedMs(): number {
    return 0;
  }
  totalAudioMs(): number | undefined {
    return undefined;
  }
}

describe('ConversationController barge-in fuzz (verifier)', () => {
  for (let seed = 1; seed <= 600; seed += 1) {
    it(`seed ${seed}: no speech from a cut turn, never stuck, no timers left`, async () => {
      const random = mulberry32(seed);
      const timeline: string[] = [];
      const speech = new StrictSpeech(timeline);
      const scheduler = new ManualScheduler();
      const adapter = new ScriptedAdapter();
      const sent: StatusMessage[] = [];
      const logger = {
        info: (fields: Record<string, unknown>) => {
          timeline.push(`log ${String(fields.event)} ${String(fields.turn_id)}`);
        },
        warn: () => undefined,
      };
      const conversation = new ConversationController({
        callId: CALL_ID,
        adapter,
        speech,
        scheduler,
        logger,
        send: (message) => sent.push(message),
      });
      const floors = () => sent.flatMap((m) => (m.type === 'floor' ? [m.floor] : []));
      const agent = () => adapter.channels.at(-1);
      const actions: (() => void)[] = [
        () => conversation.userSpeechStarted(),
        () => conversation.userSpeechDiscarded(),
        () => conversation.userTurn('question'),
        () => conversation.userPartial(random() < 0.5 ? 'word' : 'hold on'),
        () => agent()?.text('word '),
        () => agent()?.text('end. '),
        () =>
          agent()?.push({
            type: 'tool.start',
            tool_call_id: 't',
            tool_name: 'x',
            display_label: 'L',
          }),
        () => agent()?.push({ type: 'tool.end', tool_call_id: 't', status: 'success' }),
        () => agent()?.done(),
        () => agent()?.push({ type: 'error', code: 'e', retryable: false }),
        () => {
          if (speech.current !== undefined) conversation.speechState(speech.current, 'playing');
        },
        () => {
          const id = speech.current;
          if (id !== undefined && speech.ended.has(id)) {
            speech.current = undefined;
            conversation.speechState(id, 'finished');
          }
        },
        () => {
          const id = speech.current;
          if (id !== undefined) {
            speech.dead.add(id);
            speech.current = undefined;
            conversation.speechState(id, 'failed');
          }
        },
        () => scheduler.advance(Math.floor(random() * 40_000)),
      ];
      const steps = 5 + Math.floor(random() * 40);
      for (let i = 0; i < steps; i += 1) {
        actions[Math.floor(random() * actions.length)]!();
        await flushMicrotasks();
      }
      // Quiesce: the caller goes quiet, the agent finishes, whatever is playing plays out.
      for (let i = 0; i < 4; i += 1) {
        conversation.userSpeechDiscarded();
        agent()?.done();
        await flushMicrotasks();
        const id = speech.current;
        if (id !== undefined && speech.ended.has(id)) {
          speech.current = undefined;
          conversation.speechState(id, 'finished');
        }
        scheduler.advance(1000);
        await flushMicrotasks();
      }

      expect(speech.violations).toEqual([]);
      // After a barge-in on a turn, nothing new is spoken until another turn starts.
      let cutTurn: string | undefined;
      for (const entry of timeline) {
        if (entry.startsWith('log barge_in ')) cutTurn = entry.split(' ')[2];
        if (entry.startsWith('log agent_request_started ')) cutTurn = undefined;
        if (entry.startsWith('begin ')) expect(cutTurn, timeline.join('\n')).toBeUndefined();
      }
      if (adapter.channels.length > 0) expect(floors().at(-1)).toBe('listening');
      expect(scheduler.pending).toBe(0);
      // An agent run is only ever aborted by a supersede, a timeout/failure, or close.
      const aborted = adapter.channels.filter((c) => c.signal.aborted).length;
      const superseded = timeline.filter((e) => e.startsWith('log agent_turn_superseded')).length;
      const gaveUp = timeline.filter((e) => e.startsWith('log agent_turn_done')).length;
      expect(aborted).toBeLessThanOrEqual(superseded + gaveUp);
    });
  }
});

describe('ConversationController tool boundaries, second pass (verifier)', () => {
  const tool = (id: string, label?: string) =>
    ({
      type: 'tool.start',
      tool_call_id: id,
      tool_name: 'x',
      ...(label !== undefined && { display_label: label }),
    }) as const;

  // Text held behind a playing preamble crosses a second tool boundary. Released on 'finished', it
  // must go out as a closed generation: the agent is silent in tool b, so an open one is never
  // flushed, keeps the floor on agent_speaking, and a cough in that silence cuts the rest.
  it('text held across a second tool boundary is released as an ended generation', async () => {
    const { speech, conversation, agent, floors, logger } = await speaking();
    agent.push(tool('a', 'Looking…'));
    agent.push({ type: 'tool.end', tool_call_id: 'a', status: 'success' });
    agent.text('Found it, now booking.');
    agent.push(tool('b', 'Booking…'));
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1'); // all held behind the preamble
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(-3)).toEqual([
      'begin gen_2',
      'append gen_2 Found it, now booking.',
      'end gen_2',
    ]);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('agent_working(Booking…)');
    conversation.userSpeechStarted(); // a cough during tool b
    conversation.userSpeechDiscarded();
    expect(logger.names()).not.toContain('barge_in');
  });

  it('text held for caller noise across a tool boundary is released as an ended generation', async () => {
    const { speech, conversation, agent, logger } = await speaking();
    agent.push(tool('a'));
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    conversation.userSpeechStarted(); // noise in tool a's silence: only holds
    agent.push({ type: 'tool.end', tool_call_id: 'a', status: 'success' });
    agent.text('Found it, now booking.');
    agent.push(tool('b'));
    await flushMicrotasks();
    conversation.userSpeechDiscarded();
    expect(speech.calls.slice(-3)).toEqual([
      'begin gen_2',
      'append gen_2 Found it, now booking.',
      'end gen_2',
    ]);
    conversation.speechState('gen_2', 'finished');
    conversation.userSpeechStarted(); // another cough, still inside tool b
    expect(logger.names()).not.toContain('barge_in');
  });

  it('repeated tool.start/activity in a row end the generation once and speak nothing extra', async () => {
    const { speech, conversation, agent, floors } = await speaking();
    agent.push(tool('a', 'One…'));
    agent.push({ type: 'activity', label: 'Two…' });
    agent.push(tool('b', 'Three…'));
    await flushMicrotasks();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 Part one ', 'end gen_1']);
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('agent_working(Three…)');
    expect(speech.calls).toHaveLength(3);
  });

  it('activity before any text begins nothing', async () => {
    const { speech, conversation, adapter, floors } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    agent.push({ type: 'activity', label: 'Thinking…' });
    agent.push(tool('a'));
    await flushMicrotasks();
    expect(speech.calls).toEqual([]);
    expect(floors().at(-1)).toBe('agent_working(Working…)');
    agent.text('Hi.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 Hi.', 'end gen_1']);
  });

  it('the filter flush at a boundary neither splits nor repeats a word across generations', async () => {
    const { speech, conversation, agent } = await speaking();
    agent.text('Let me look that');
    agent.text(' up.');
    agent.push(tool('a'));
    agent.text('It is ');
    agent.text('here.');
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    const spoken = (id: string) =>
      speech.calls
        .filter((c) => c.startsWith(`append ${id} `))
        .map((c) => c.slice(`append ${id} `.length))
        .join('');
    expect(spoken('gen_1')).toBe('Part one Let me look that up.');
    expect(spoken('gen_2')).toBe('It is here.');
  });

  it('preamble fails (TTS drop) with text held behind it: the held text is not lost', async () => {
    const { speech, conversation, agent } = await speaking();
    agent.push(tool('a'));
    agent.push({ type: 'tool.end', tool_call_id: 'a', status: 'success' });
    agent.text('The answer ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    agent.text('is four.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(-4)).toEqual([
      'begin gen_2',
      'append gen_2 The answer is ',
      'append gen_2 four.',
      'end gen_2',
    ]);
  });

  it('preamble fails after the agent finished with text held: held text plays, turn completes once', async () => {
    const { speech, conversation, agent, floors } = await speaking();
    agent.push(tool('a'));
    agent.text('Done.');
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    expect(speech.calls.slice(-3)).toEqual(['begin gen_2', 'append gen_2 Done.', 'end gen_2']);
    conversation.speechState('gen_2', 'finished');
    conversation.speechState('gen_2', 'finished'); // duplicate
    expect(floors().filter((f) => f === 'listening')).toHaveLength(1);
  });

  it('a turn queued while text is held behind a playing preamble: muted, nothing leaks (ADR-026)', async () => {
    const { speech, conversation, agent, adapter } = await speaking();
    agent.push(tool('a'));
    agent.text('Stale answer.');
    await flushMicrotasks();
    conversation.userSpeechStarted(); // barge-in on the still-playing preamble
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    conversation.userTurn('never mind that one');
    await flushMicrotasks();
    // The agent is working with a tool: the new words wait for its turn to end.
    expect(adapter.channels).toHaveLength(1);
    agent.done();
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('never mind that one');
    conversation.speechState('gen_1', 'finished'); // late
    adapter.channels[1]!.text('Okay.');
    adapter.channels[1]!.done();
    await flushMicrotasks();
    expect(speech.calls.join('|')).not.toContain('Stale');
    expect(speech.calls.filter((c) => c.startsWith('cancel'))).toEqual(['cancel barge_in']);
  });

  it('timeout while text is held behind a playing preamble: the held text plays, then listening', async () => {
    const { speech, conversation, agent, scheduler, floors, of } = await speaking();
    agent.push(tool('a'));
    agent.text('Partial.');
    await flushMicrotasks();
    scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(of('notice').map((n) => n.code)).toEqual(['agent_timeout']);
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(-3)).toEqual(['begin gen_2', 'append gen_2 Partial.', 'end gen_2']);
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
    expect(scheduler.pending).toBe(0);
  });
});

describe('ConversationController released text across a boundary, consequence (verifier)', () => {
  it('a cough during the second tool call does not mute the final answer', async () => {
    const { speech, conversation, agent, floors } = await speaking();
    agent.push({ type: 'tool.start', tool_call_id: 'a', tool_name: 'x' });
    agent.push({ type: 'tool.end', tool_call_id: 'a', status: 'success' });
    agent.text('Found it, now booking.');
    agent.push({
      type: 'tool.start',
      tool_call_id: 'b',
      tool_name: 'x',
      display_label: 'Booking…',
    });
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    conversation.speechState('gen_2', 'playing');
    // The words held across tool b's boundary are a closed generation, so they finish playing and
    // tool b then runs in silence. (A cough while gen_2 is still audible would rightly cut it.)
    expect(speech.calls).toContain('end gen_2');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('agent_working(Booking…)');
    conversation.userSpeechStarted(); // a cough in the silence
    conversation.userSpeechDiscarded();
    agent.push({ type: 'tool.end', tool_call_id: 'b', status: 'success' });
    agent.text('You are booked.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.some((c) => c.includes('booked'))).toBe(true);
  });
});

describe('ConversationController heldBoundary lifetime, third pass (verifier)', () => {
  const tool = (id: string) => ({ type: 'tool.start', tool_call_id: id, tool_name: 'x' }) as const;
  const toolEnd = (id: string) =>
    ({ type: 'tool.end', tool_call_id: id, status: 'success' }) as const;

  // heldBoundary is set when text held behind an ended preamble crosses a second boundary. If that
  // preamble then FAILS (TTS drop) rather than finishing, nothing consumes the flag: the agent's next
  // text drains the held text into a fresh open generation without clearing it. The stale flag then
  // fires on the next unrelated release, ending that generation at once, so the rest of the same
  // sentence is held behind it and spoken as yet another generation (an audible gap mid-answer).
  it('a boundary consumed by a TTS failure does not end a later, unrelated released generation', async () => {
    const { speech, conversation, agent } = await speaking();
    agent.push(tool('a'));
    agent.push(toolEnd('a'));
    agent.text('Held one. ');
    agent.push({ type: 'activity', label: 'Thinking…' }); // boundary while held behind gen_1
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed'); // TTS dropped: nothing released yet
    agent.text('Resumed. ');
    await flushMicrotasks();
    expect(speech.calls.slice(-2)).toEqual(['begin gen_2', 'append gen_2 Held one. Resumed. ']);
    agent.push(tool('b'));
    agent.push(toolEnd('b'));
    agent.text('After b ');
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_2'); // 'After b ' is held behind gen_2
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(speech.calls.slice(-2)).toEqual(['begin gen_3', 'append gen_3 After b ']);
    agent.text('continues.');
    agent.done();
    await flushMicrotasks();
    // One generation for the whole post-tool sentence, as without the failure.
    expect(speech.calls.slice(-2)).toEqual(['append gen_3 continues.', 'end gen_3']);
  });

  it('a boundary held after a failed preamble is honoured by the release on caller noise', async () => {
    const { speech, conversation, agent } = await speaking();
    agent.push(tool('a'));
    agent.push(toolEnd('a'));
    agent.text('Held one. ');
    agent.push(tool('b'));
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    conversation.userSpeechStarted(); // nothing audible: only holds
    conversation.userSpeechDiscarded();
    expect(speech.calls.slice(-3)).toEqual(['begin gen_2', 'append gen_2 Held one. ', 'end gen_2']);
  });

  it('boundary held while the caller talks, agent done meanwhile: released once, ended, turn completes', async () => {
    const { speech, conversation, agent, floors, scheduler } = await speaking();
    agent.push(tool('a'));
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    conversation.userSpeechStarted(); // noise in the silence
    agent.push(toolEnd('a'));
    agent.text('Booked it. ');
    agent.push(tool('b'));
    agent.push(toolEnd('b'));
    agent.text('All set.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.at(-1)).toBe('end gen_1');
    conversation.userSpeechDiscarded();
    expect(speech.calls.slice(-3)).toEqual([
      'begin gen_2',
      'append gen_2 Booked it. All set.',
      'end gen_2',
    ]);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
    expect(speech.calls.filter((c) => c.startsWith('begin'))).toHaveLength(2);
    expect(scheduler.pending).toBe(0);
  });

  it('a barge-in on a released-and-ended generation drops the rest; the queued turn then starts clean', async () => {
    const { speech, conversation, agent, adapter } = await speaking();
    agent.push(tool('a'));
    agent.push(toolEnd('a'));
    agent.text('Found it. ');
    agent.push(tool('b'));
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished'); // released as ended gen_2
    conversation.speechState('gen_2', 'playing');
    conversation.userSpeechStarted(); // barge-in on gen_2
    conversation.userPartial('hold on'); // not echo: confirms the barge-in
    agent.push(toolEnd('b'));
    agent.text('Stale rest.');
    await flushMicrotasks();
    conversation.userTurn('a new question please');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1); // queued behind the working turn (ADR-026)
    agent.done();
    await flushMicrotasks();
    const next = adapter.channels[1]!;
    next.text('Fresh.');
    next.push(tool('c'));
    await flushMicrotasks();
    expect(speech.calls.join('|')).not.toContain('Stale');
    expect(speech.calls.slice(-3)).toEqual(['begin gen_3', 'append gen_3 Fresh.', 'end gen_3']);
    conversation.speechState('gen_3', 'finished');
    next.text('More.');
    next.done();
    await flushMicrotasks();
    // Open generation after a clean release: 'More.' is not force-ended by a leftover flag.
    expect(speech.calls.slice(-3)).toEqual(['begin gen_4', 'append gen_4 More.', 'end gen_4']);
  });
});

describe('ConversationController echo rejection (ADR-015)', () => {
  it('an echo partial during agent speech does not cut it; a non-echo partial does', async () => {
    const { speech, conversation, floors, logger, scheduler } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('part one');
    conversation.userPartial('Part');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(floors().at(-1)).toBe('agent_speaking');
    expect(logger.names().filter((n) => n === 'echo_rejected')).toHaveLength(1);
    expect(logger.events.find((e) => e.fields.event === 'echo_rejected')?.fields).toEqual({
      event: 'echo_rejected',
      call_id: CALL_ID,
      phase: 'partial',
      words: 2,
      overlap: 1,
    });
    scheduler.advance(120);
    conversation.userPartial('part one wait');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(floors().at(-1)).toBe('user_speaking');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      confirm_ms: 120,
    });
  });

  it('one new word among echo words is enough to cut', async () => {
    const { speech, conversation } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('one stop');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  it('an echo commit is dropped: agent not called again, answer continues, floor stays on the agent', async () => {
    const { adapter, speech, conversation, floors, agent, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('part');
    conversation.userTurn('Part one');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(agent.signal.aborted).toBe(false);
    expect(logger.names()).not.toContain('agent_turn_superseded');
    expect(logger.names()).not.toContain('barge_in');
    expect(logger.events.find((e) => e.fields.phase === 'commit')?.fields).toEqual({
      event: 'echo_rejected',
      call_id: CALL_ID,
      phase: 'commit',
      words: 2,
      overlap: 1,
    });
    expect(floors().at(-1)).toBe('agent_speaking');
    agent.text('and part two.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls.slice(-3)).toEqual([
      'append gen_1 and part ',
      'append gen_1 two.',
      'end gen_1',
    ]);
    expect(speech.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
  });

  it('a genuine commit during speech still supersedes', async () => {
    const { adapter, speech, conversation, agent, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('what time is it');
    await flushMicrotasks();
    expect(speech.calls).toContain('cancel barge_in');
    expect(agent.signal.aborted).toBe(true);
    expect(logger.names()).toContain('agent_turn_superseded');
    expect(adapter.channels).toHaveLength(2);
  });

  it('speech started then discarded with only echo partials leaves the answer untouched', async () => {
    const { speech, conversation, floors, agent } = await speaking();
    const floorsBefore = floors();
    conversation.userSpeechStarted();
    conversation.userPartial('one');
    conversation.userSpeechDiscarded();
    expect(floors()).toEqual(floorsBefore);
    agent.text('More.');
    agent.done();
    await flushMicrotasks();
    expect(speech.calls).toEqual([
      'begin gen_1',
      'append gen_1 Part one ',
      'append gen_1 More.',
      'end gen_1',
    ]);
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('echo of a finished answer is dropped for ECHO_FINISHED_TAIL_MS, then treated as the caller', async () => {
    const { adapter, conversation, scheduler, logger } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello there.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(ECHO_FINISHED_TAIL_MS - 1);
    conversation.userSpeechStarted();
    conversation.userTurn('hello there');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(logger.names()).toContain('echo_rejected');
    scheduler.advance(1);
    conversation.userSpeechStarted();
    conversation.userTurn('hello there');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  // Issue 80 evidence: what made speech over (or just after) the agent count as the caller. Counts
  // only, never the words.
  it('logs why speech over the agent passed as the caller: on the partial, and at commit', async () => {
    const { conversation, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('part one wait');
    conversation.userTurn('part one wait');
    await flushMicrotasks();
    const passed = logger.events.filter((e) => e.fields.event === 'echo_passed');
    expect(passed.map((e) => e.fields)).toEqual([
      { event: 'echo_passed', call_id: CALL_ID, phase: 'partial', words: 3, overlap: 0.67 },
      { event: 'echo_passed', call_id: CALL_ID, phase: 'commit', words: 3, overlap: 0.67 },
    ]);
  });

  it('logs how close to a finished answer a turn started, and how much of it repeats the answer', async () => {
    const { adapter, conversation, scheduler, logger } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello there, how are you.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(900);
    conversation.userSpeechStarted();
    conversation.userTurn('how are you');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.events.find((e) => e.fields.event === 'echo_passed')?.fields).toEqual({
      event: 'echo_passed',
      call_id: CALL_ID,
      phase: 'after_tail',
      since_end_ms: 900,
      words: 3,
      overlap: 1,
      would_drop: true,
    });
  });

  it('logs nothing for a turn that starts well after the answer finished', async () => {
    const { adapter, conversation, scheduler, logger } = setup();
    conversation.userTurn('hi');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hello there.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(5_000);
    conversation.userSpeechStarted();
    conversation.userTurn('hello there');
    await flushMicrotasks();
    expect(logger.names()).not.toContain('echo_passed');
  });

  it('a committed echo never supersedes a working turn', async () => {
    const { adapter, speech, conversation, agent, floors } = await speaking();
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished'); // silent tool call: no generation
    conversation.userSpeechStarted(); // holds, caller has the floor
    expect(floors().at(-1)).toBe('user_speaking');
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('Found it.');
    await flushMicrotasks();
    conversation.userTurn('part one');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(agent.signal.aborted).toBe(false);
    // Released as if it were noise.
    expect(speech.calls.slice(-2)).toEqual(['begin gen_2', 'append gen_2 Found ']);
  });

  it('echo logs never carry transcript text', async () => {
    const { conversation, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('part one');
    conversation.userTurn('part one');
    await flushMicrotasks();
    expect(logger.names()).toContain('echo_rejected');
    expect(JSON.stringify(logger.events)).not.toMatch(/part one/i);
  });
});

/** An answer whose text is all sent to TTS at once; the caller is heard while gen_1 plays. */
async function answering(text: string) {
  const ctx = setup();
  ctx.conversation.userTurn('which one');
  await flushMicrotasks();
  const agent = ctx.adapter.channels[0]!;
  agent.text(text);
  await flushMicrotasks();
  ctx.conversation.speechState('gen_1', 'playing');
  return { ...ctx, agent };
}

describe('ConversationController echo rejection, attack pass (verifier)', () => {
  // BUG: once a partial has proved the caller is not echo (barge-in confirmed, answer muted), the
  // commit is judged again from scratch. Filler + the agent's words reaches 60% pairs, so the
  // caller's turn is dropped as echo: the answer is already cut and never resumes -> dead air.
  it('a commit after a confirmed barge-in is not dropped as echo', async () => {
    const { adapter, speech, conversation, floors } = await answering(
      'Option one is the red one. Option two is the blue one. ',
    );
    conversation.userSpeechStarted();
    conversation.userPartial('um'); // not echo: barge-in confirmed, speech cut for good
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    conversation.userTurn('um the blue one'); // "um the" new; "the blue", "blue one" agent's: 2/3
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(floors().at(-1)).toBe('agent_working');
  });

  // BUG: a caller's short interruption appended to an echo transcript is swallowed. On the loud
  // speakerphone this feature targets, Flux keeps one turn open over the echo, so the caller's
  // "stop" lands at the end of an agent-worded transcript: pairs stay >= 60% agent's, the barge-in
  // is never confirmed, and the commit is dropped with the caller's word in it.
  it('the caller saying stop after an echo run is heard', async () => {
    const { adapter, speech, conversation } = await answering(
      'Option one is the red one. Option two is the blue one. ',
    );
    conversation.userSpeechStarted();
    conversation.userPartial('option one is'); // echo: pending, fine
    conversation.userPartial('option one is the red one stop'); // 5/6 pairs agent's
    expect(speech.calls).toContain('cancel barge_in');
    conversation.userTurn('option one is the red one stop');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  // BUG: a short answer to the agent's own question, given within 5 s (the old ECHO_MEMORY_MS) after the question
  // finished playing, is dropped as echo: nothing happens and the call looks dead. The caller's
  // speech started after the agent had gone silent, so it cannot be residual echo.
  it('answering the agent choice question with one of its words is not echo', async () => {
    const { adapter, conversation, scheduler, floors } = await answering(
      'Would you like the red one or the blue one?',
    );
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(1500); // the caller thinks, then answers
    conversation.userSpeechStarted();
    conversation.userPartial('the blue');
    scheduler.advance(400);
    conversation.userTurn('The blue one.');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  // Was RISK (turn-wide echo memory). Now: 30 s into a silent tool call nothing is audible, so the
  // caller repeating two of the preamble's words is heard.
  it('words heard 30 s ago during a silent tool call are not echo', async () => {
    const { adapter, conversation, scheduler, agent, logger } = await answering(
      'Let me check the weather in Paris. ',
    );
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'weather' });
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(30_000);
    conversation.userSpeechStarted();
    conversation.userTurn('in Paris?');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.names()).not.toContain('echo_rejected');
  });

  // Was RISK (text TTS had not played yet counted as echo). Now only the window around the playout
  // position counts: a word from the last sentence, said ~1 s into playout, is the caller.
  it('words the agent has not spoken yet (TTS ahead of playout) are not echo', async () => {
    const { speech, conversation } = await answering(
      'Once upon a time there was a fox. And so on. I could go on, or stop here if you like. ',
    );
    speech.played.set('gen_1', 1000);
    conversation.userSpeechStarted();
    conversation.userPartial('stop'); // said ~1 s into playout; "stop" is only in the last sentence
    expect(speech.calls).toContain('cancel barge_in');
  });

  // RISK (pins current behavior): echo that STT mishears by one word confirms a barge-in (false cut).
  it('RISK: one misheard word in a short echo partial cuts the answer', async () => {
    const { speech, conversation } = await answering("It's sunny in Paris today. ");
    conversation.userSpeechStarted();
    conversation.userPartial('sunny in parish');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  it('two speech starts without a partial open one pending barge-in; one confirm cuts once', async () => {
    const { speech, conversation, logger, scheduler } = await answering('Part one ');
    conversation.userSpeechStarted();
    scheduler.advance(50);
    conversation.userSpeechStarted();
    scheduler.advance(50);
    conversation.userPartial('hold on');
    conversation.userPartial('hold on please');
    expect(speech.calls.filter((c) => c === 'cancel barge_in')).toHaveLength(1);
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      confirm_ms: 100,
    });
  });

  it('a partial with no pending barge-in changes nothing', async () => {
    const { speech, conversation, floors, sent } = await answering('Part one ');
    const before = sent.length;
    conversation.userPartial('hold on');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(sent).toHaveLength(before);
    expect(floors().at(-1)).toBe('agent_speaking');
  });

  it('pending barge-in outliving the turn: floor listening until confirmed, then user_speaking', async () => {
    const { adapter, speech, conversation, floors, agent } = await answering('Part one ');
    conversation.userSpeechStarted();
    conversation.userPartial('part'); // echo: pending
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished'); // turn complete while pending
    expect(floors().at(-1)).toBe('listening');
    conversation.userPartial('part one what'); // "one what" new: 1/2
    expect(floors().at(-1)).toBe('user_speaking');
    expect(speech.calls).not.toContain('cancel barge_in'); // nothing left to cut
    conversation.userTurn('part one what about part two');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(floors().at(-1)).toBe('agent_working');
  });

  it('pending barge-in cleared by an echo commit: the next start opens a fresh one', async () => {
    const { speech, conversation, logger, scheduler } = await answering('Part one ');
    conversation.userSpeechStarted();
    conversation.userTurn('part one'); // echo, dropped; pending cleared
    scheduler.advance(1000);
    conversation.userSpeechStarted();
    scheduler.advance(30);
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      confirm_ms: 30,
    });
  });

  it('close with a pending barge-in: later partials and commits do nothing', async () => {
    const { adapter, speech, conversation, sent } = await answering('Part one ');
    conversation.userSpeechStarted();
    conversation.close();
    const before = sent.length;
    conversation.userPartial('hold on');
    conversation.userTurn('hold on');
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(speech.calls.filter((c) => c === 'cancel barge_in')).toEqual([]);
    expect(adapter.channels).toHaveLength(1);
    expect(sent).toHaveLength(before);
  });

  it('echo commit while text is held behind a playing preamble: released after it finishes', async () => {
    const { speech, conversation, agent, floors } = await answering('One moment. ');
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    await flushMicrotasks();
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('Found it. ');
    await flushMicrotasks();
    conversation.userSpeechStarted(); // over the playing preamble: pending
    conversation.userTurn('one moment'); // echo: dropped, pending cleared
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(-3)).toEqual(['end gen_1', 'begin gen_2', 'append gen_2 Found it. ']);
  });

  it('echo memory is pruned: old turns do not accumulate', async () => {
    const { adapter, conversation, scheduler } = setup();
    for (let i = 0; i < 50; i += 1) {
      conversation.userTurn(`question ${i}`);
      await flushMicrotasks();
      adapter.channels[i]!.text(`Answer number ${i}.`);
      adapter.channels[i]!.done();
      await flushMicrotasks();
      conversation.speechState(`gen_${i + 1}`, 'finished');
      scheduler.advance(ECHO_TAIL_MS);
    }
    const internal = conversation as unknown as { generations: unknown[] };
    expect(internal.generations.length).toBeLessThanOrEqual(1);
  });

  it('echo rejection logs carry counts only, never text, across partial and commit', async () => {
    const { conversation, logger, speech } = await answering('Secret plan alpha bravo. ');
    speech.played.set('gen_1', 1000);
    conversation.userSpeechStarted();
    conversation.userPartial('secret plan');
    conversation.userPartial('secret plan alpha');
    conversation.userTurn('secret plan alpha bravo');
    await flushMicrotasks();
    const echoLogs = logger.events.filter((e) => e.fields.event === 'echo_rejected');
    expect(echoLogs).toHaveLength(2); // one for the partials, one for the commit
    for (const e of echoLogs) {
      expect(Object.keys(e.fields).sort()).toEqual([
        'call_id',
        'event',
        'overlap',
        'phase',
        'words',
      ]);
    }
    expect(JSON.stringify(logger.events)).not.toMatch(/secret|alpha|bravo/i);
  });
});

// Final pass on the audible-window rule (ADR-015 v2). "BUG:" tests assert the intended behaviour and
// fail today; "RISK:" tests pin current behaviour so the trade-off is visible.
describe('ConversationController echo window v2, final pass (verifier)', () => {
  /** Words of `text` whose first character lies in [fromChar, toChar). */
  const slice = (text: string, fromChar: number, toChar: number) =>
    [...text.matchAll(/\S+/g)]
      .filter((m) => m.index >= fromChar && m.index < toChar)
      .map((m) => m[0])
      .join(' ');

  // BUG: on the loud speakerphone ADR-015 targets, Flux keeps one turn open over continuous echo and
  // commits it at a pause. Each partial's tail is echo (pending stays pending), but the commit is
  // judged by echoPrefixLength against ONE run, and each run is a single ~5-8 s window snapshot.
  // An echo commit longer than one window is never covered, so it commits: the answer is cut and
  // the agent is sent its own words as the caller's turn.
  it('BUG: a long echo commit (one sentence, ~8 s) is dropped like a short one', async () => {
    const text =
      'Once upon a time there was a little fox who lived at the edge of a quiet forest near a ' +
      'wide river, and every morning she walked down to the water and watched the fishing boats ' +
      'drift slowly past the old stone bridge. ';
    const cps = 15;
    const { adapter, speech, conversation, scheduler, logger } = await answering(text);
    speech.totals.set('gen_1', (text.length / cps) * 1000); // TTS already done: rate known
    const at = (ms: number) => Math.floor((ms * cps) / 1000);
    const tick = (ms: number) => {
      scheduler.advance(ms);
      speech.played.set('gen_1', scheduler.now());
    };
    tick(1500);
    conversation.userSpeechStarted(); // echo of what played from ~1 s
    while (scheduler.now() < 9500) {
      tick(500);
      // STT lags the heard audio (queue + network + recognition) by ~600 ms.
      conversation.userPartial(slice(text, at(1000), at(scheduler.now() - 600)));
    }
    expect(speech.calls).not.toContain('cancel barge_in'); // every tail was echo
    tick(500);
    conversation.userTurn(slice(text, at(1000), at(scheduler.now() - 600)));
    await flushMicrotasks();
    expect(logger.names()).not.toContain('agent_turn_superseded');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(adapter.channels).toHaveLength(1);
  });

  it('a short echo commit (within one window) is dropped', async () => {
    const text =
      'Once upon a time there was a little fox who lived at the edge of a quiet forest near a ' +
      'wide river, and every morning she walked down to the water. ';
    const { adapter, speech, conversation, scheduler } = await answering(text);
    speech.totals.set('gen_1', (text.length / 15) * 1000);
    scheduler.advance(3000);
    speech.played.set('gen_1', 3000);
    conversation.userSpeechStarted();
    conversation.userPartial('upon a time there');
    conversation.userTurn('upon a time there was a little fox');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(speech.calls).not.toContain('cancel barge_in');
  });

  // BUG: the ECHO_TAIL_MS clock starts when the last frame is handed to LiveKit. The phone plays it
  // ~200 ms (AudioSource queue) + network/jitter later, and Flux reports StartOfTurn a few hundred
  // ms after the caller's onset. A caller answering the agent's closing question promptly (a normal
  // ~300 ms human gap) therefore gets speech-start inside the tail, and a reply made of the
  // question's words ("the blue one") is dropped as echo: dead air, the caller has to repeat.
  it('BUG: a prompt answer to the closing choice question is not dropped as echo', async () => {
    const { adapter, conversation, scheduler, floors } = await answering(
      'Would you like the red one or the blue one?',
    );
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(800); // ~250 ms queue + ~100 ms network + ~250 ms human gap + ~200 ms Flux
    conversation.userSpeechStarted();
    conversation.userPartial('the blue');
    scheduler.advance(400);
    conversation.userTurn('The blue one.');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  // Was RISK (1 s tail after a played-out answer). The finished tail is now ECHO_FINISHED_TAIL_MS.
  it("a one-word answer from the question after the finished tail is the caller's", async () => {
    const { adapter, conversation, scheduler, logger } = await answering(
      'Should I send it now, or later tonight?',
    );
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(700);
    conversation.userSpeechStarted();
    conversation.userTurn('Now.');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.names()).not.toContain('echo_rejected');
  });

  // BUG (normaliser): "3-5" joins single-character hyphen parts into "35" -> "thirty five". TTS says
  // "three to five", so neither "three" nor "to" is in the window and residual echo of any digit
  // range ("2-3 days", "5-10 minutes") confirms a false barge-in.
  it('BUG: echo of a digit range ("3-5 business days") does not cut the answer', async () => {
    const { speech, conversation } = await answering('Delivery takes 3-5 business days. ');
    speech.played.set('gen_1', 1500);
    conversation.userSpeechStarted();
    conversation.userPartial('delivery takes three to five');
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userPartial('delivery takes 3 to 5 business days');
    expect(speech.calls).not.toContain('cancel barge_in');
  });

  // RISK (normaliser): "its" and "it's" are homophones; STT picks either. The agent's "it's" is
  // "it is" in the window, so an STT "its" (or vice versa) is a word not in the window.
  it('RISK: echo of "it\'s" transcribed as "its" cuts the answer', async () => {
    const { speech, conversation } = await answering("It's ready now. ");
    conversation.userSpeechStarted();
    conversation.userPartial('its ready');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  // RISK: until TTS reports the total, the position runs at 14 chars/s. A voice at ~17 chars/s
  // (~175 wpm) outruns the +15% slack after ~35 s, and echo of the words heard now is outside the
  // window. Only when the generation stays open that long (slow-streaming agent, no tool boundary).
  it('RISK: before totalAudioMs is known, a faster voice drifts out of the window on long answers', async () => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}x`); // unique 4-5 char words
    const text = `${words.join(' ')} `;
    const { speech, conversation } = await answering(text);
    const playedMs = 45_000;
    speech.played.set('gen_1', playedMs);
    const heardChar = Math.floor(((playedMs - 600) * 17) / 1000);
    const heard = slice(text, heardChar - 20, heardChar);
    conversation.userSpeechStarted();
    conversation.userPartial(heard);
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    // ...the same audio with the rate known is echo.
    const again = await answering(text);
    again.speech.played.set('gen_1', playedMs);
    again.speech.totals.set('gen_1', (text.length / 17) * 1000);
    again.conversation.userSpeechStarted();
    again.conversation.userPartial(heard);
    expect(again.speech.calls).not.toContain('cancel barge_in');
  });

  // RISK: partials usually add 1-2 words, and tails under 3 words are judged on word membership
  // only. The ordered-pair check therefore rarely runs: a real phrase made only of words in the
  // window never confirms the barge-in; the answer plays over the caller until their commit.
  it('RISK: a real phrase of window words, arriving word by word, never confirms the barge-in', async () => {
    const text = 'I can send it to you by email, or you can pick it up. ';
    const whole = await answering(text);
    whole.speech.played.set('gen_1', 2000); // "I can send it to you by email, or you can" audible
    whole.conversation.userSpeechStarted();
    whole.conversation.userPartial('can you send it');
    expect(whole.speech.calls.at(-1)).toBe('cancel barge_in'); // 1/3 pairs: real

    const { adapter, speech, conversation } = await answering(text);
    speech.played.set('gen_1', 2000);
    conversation.userSpeechStarted();
    for (const partial of ['can', 'can you', 'can you send', 'can you send it'])
      conversation.userPartial(partial);
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userTurn('can you send it'); // not in order: commits, supersedes
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  // A real utterance stays real through later echo partials, but its commit is judged again
  // (issue 80): a commit of 3+ of the agent's words in order is echo even after a cut.
  it('a real utterance stays real through later echo partials; an echo commit is still dropped', async () => {
    const { adapter, speech, conversation } = await answering('Part one of the story. ');
    conversation.userSpeechStarted();
    conversation.userPartial('hmm');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    conversation.userPartial('part one of');
    conversation.userTurn('part one of');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
  });

  // Per-utterance state does not leak: after an echo commit, the next utterance starts fresh.
  it('a new utterance after an echo commit is judged afresh (no lastWords or real flag carried)', async () => {
    const { speech, conversation } = await answering('Part two of the story. ');
    conversation.userSpeechStarted();
    conversation.userTurn('part two'); // echo: dropped
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userPartial('part two of'); // judged whole, not as the tail "of"
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userPartial('part two of wow');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  // Flux revising an earlier word: the whole partial is judged again, so an echo run revised to
  // another echo run stays echo, and a revision that brings in a non-window word confirms.
  it('a Flux revision re-judges the whole partial', async () => {
    const { speech, conversation } = await answering('It is sunny in Paris today. ');
    speech.played.set('gen_1', 1000);
    conversation.userSpeechStarted();
    conversation.userPartial('it is sunny');
    conversation.userPartial('it is sunny in paris');
    conversation.userPartial('is sunny in paris today'); // revised (dropped first word): echo
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userPartial('it is funny in rome today'); // revised with two non-window words
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  // After a cut the generation keeps its window at the frozen position for ECHO_TAIL_MS.
  it('after a cut, echo of the words at the cut is rejected for ECHO_TAIL_MS only', async () => {
    const text = 'Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima. ';
    const { adapter, speech, conversation, scheduler } = await answering(text);
    speech.played.set('gen_1', 2000);
    conversation.userSpeechStarted();
    conversation.userTurn('what was that'); // commits: cut (superseded)
    await flushMicrotasks();
    expect(speech.calls).toContain('cancel barge_in');
    scheduler.advance(ECHO_TAIL_MS - 1);
    conversation.userSpeechStarted();
    conversation.userTurn('bravo charlie delta'); // residual echo of the cut: dropped
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    scheduler.advance(1);
    conversation.userSpeechStarted();
    conversation.userTurn('bravo charlie delta');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(3);
  });

  // Two generations in one turn: the preamble's tail and the answer's window are both audible.
  it('across a tool boundary: preamble tail and the new generation both count, then the tail expires', async () => {
    const { speech, conversation, agent, scheduler } = await answering('Let me check that. ');
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    await flushMicrotasks();
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('The meeting is at noon. ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    conversation.speechState('gen_2', 'playing');
    scheduler.advance(300);
    conversation.userSpeechStarted();
    conversation.userPartial('check that'); // preamble tail
    conversation.userPartial('check that the meeting'); // new generation
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userSpeechDiscarded();
    scheduler.advance(ECHO_TAIL_MS);
    conversation.userSpeechStarted();
    conversation.userPartial('check that'); // preamble no longer audible
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });
});

describe('ConversationController keep talking (merged unanswered turns)', () => {
  const note = '[Your last reply was cut off because I kept talking. Here is my full request:]';

  it('a turn superseded before any of its speech played is merged into the next', async () => {
    const { adapter, conversation, logger, sent } = setup();
    conversation.userTurn('book a table for two');
    await flushMicrotasks();
    adapter.channels[0]!.text('Sure, ');
    await flushMicrotasks();
    conversation.userTurn('at seven tonight');
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe(`${note} book a table for two at seven tonight`);
    expect(JSON.stringify(sent)).not.toContain(note);
    expect(JSON.stringify(logger.events)).not.toContain(note);
    expect(logger.events.find((e) => e.fields.event === 'turn_merged')?.fields).toEqual({
      event: 'turn_merged',
      call_id: CALL_ID,
      merged_turns: 2,
      text_chars: 37,
    });
    expect(
      logger.events.filter((e) => e.fields.event === 'agent_request_started').at(-1)?.fields,
    ).toMatchObject({ text_chars: 37 });
  });

  it('a turn whose speech was heard is not merged', async () => {
    const { adapter, conversation, logger } = await speaking();
    conversation.userTurn('what time is it');
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('what time is it');
    expect(logger.names()).not.toContain('turn_merged');
  });

  it('chains three unanswered turns', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('A');
    await flushMicrotasks();
    conversation.userTurn('B');
    await flushMicrotasks();
    conversation.userTurn('C');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['A', `${note} A B`, `${note} A B C`]);
    expect(adapter.channels[2]!.turn.text.split(note)).toHaveLength(2);
    expect(
      logger.events.filter((e) => e.fields.event === 'turn_merged').at(-1)?.fields,
    ).toMatchObject({ merged_turns: 3, text_chars: 5 });
  });

  it('a barged-in turn that had played is not merged', async () => {
    const { adapter, conversation, speech, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    conversation.userTurn('hold on, actually cancel that');
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('hold on, actually cancel that');
    expect(logger.names()).not.toContain('turn_merged');
  });

  it('bounds the merged text, keeping the most recent', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('x'.repeat(MAX_MERGED_TURN_CHARS));
    await flushMicrotasks();
    conversation.userTurn('the end');
    await flushMicrotasks();
    const ownerText = `${'x'.repeat(MAX_MERGED_TURN_CHARS - 'x the end'.length)}x the end`;
    expect(adapter.channels[1]!.turn.text).toBe(`${note} ${ownerText}`);
    expect(logger.events.find((e) => e.fields.event === 'turn_merged')?.fields).toMatchObject({
      text_chars: MAX_MERGED_TURN_CHARS,
    });
  });

  it('does not prefix normal, queued, or merge-skipped turns', async () => {
    const normal = setup();
    normal.conversation.userTurn('normal request');
    await flushMicrotasks();
    expect(normal.adapter.channels[0]!.turn.text).toBe('normal request');

    const queued = setup();
    queued.conversation.userTurn('working request');
    await flushMicrotasks();
    queued.adapter.channels[0]!.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'work',
    });
    await flushMicrotasks();
    queued.conversation.userTurn('follow-up request');
    await flushMicrotasks();
    queued.adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(queued.adapter.channels[1]!.turn.text).toBe('follow-up request');

    const skipped = setup();
    skipped.conversation.userTurn('answered request');
    await flushMicrotasks();
    skipped.adapter.channels[0]!.push({ type: 'activity', label: 'Working' });
    await flushMicrotasks();
    skipped.adapter.channels[0]!.text('Done.');
    skipped.adapter.channels[0]!.done();
    await flushMicrotasks();
    // Answered, but not heard yet: the request is not sent again.
    skipped.conversation.userTurn('new request');
    await flushMicrotasks();
    expect(skipped.adapter.channels[1]!.turn.text).toBe('new request');
    expect(skipped.logger.names()).toContain('turn_merge_skipped');
  });

  it('never logs transcript text', async () => {
    const { conversation, logger } = setup();
    conversation.userTurn('secret alpha');
    await flushMicrotasks();
    conversation.userTurn('secret beta');
    await flushMicrotasks();
    expect(JSON.stringify(logger.events)).not.toMatch(/secret|alpha|beta/);
  });
});

describe('answered-ring opening line', () => {
  const prompt = '[The owner answered your call. Your ring message was already said.]';

  it('starts TTS before any agent event and shows the line as agent text', () => {
    const { adapter, conversation, speech, scheduler, logger, of } = setup();
    conversation.openingTurn(prompt, ' The build failed ');
    expect(speech.calls).toEqual(['begin gen_1', 'append gen_1 The build failed ']);
    expect(logger.events.find((e) => e.fields.event === 'opening_line')?.fields).toEqual({
      event: 'opening_line',
      call_id: CALL_ID,
      text_chars: 16,
    });
    expect(logger.names()).not.toContain('agent_first_event');
    expect(adapter.channels[0]!.turn.text).toBe(prompt);
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 60_000);
    scheduler.advance(150);
    expect(of('agent_text').at(-1)).toMatchObject({ text: 'The build failed ', final: false });
    conversation.openingTurn('[again]', 'again');
    expect(adapter.channels).toHaveLength(1);
    expect(speech.calls).not.toContain('append gen_1 again ');
  });

  it('appends the agent stream after the line in the same generation', async () => {
    const { adapter, conversation, speech, scheduler, logger } = setup();
    conversation.openingTurn(prompt, 'The build failed');
    adapter.channels[0]!.text('I can walk you through it. ');
    await flushMicrotasks();
    expect(speech.calls).toEqual([
      'begin gen_1',
      'append gen_1 The build failed ',
      'append gen_1 I can walk you through it. ',
    ]);
    scheduler.advance(PROGRESS_LINE_AFTER_MS + OPENING_TURN_QUIET_MS);
    expect(logger.names()).not.toContain('progress_line');
    expect(speech.calls.join(' ')).not.toContain('Still working');
  });

  it('stops the line on barge-in but keeps the opening turn committed', async () => {
    const { adapter, conversation, speech, logger } = setup();
    conversation.openingTurn(prompt, 'The build failed');
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('I need the details now');
    expect(speech.calls).toContain('cancel barge_in');
    expect(adapter.channels[0]!.signal.aborted).toBe(false);
    conversation.userTurn('I need the details now');
    await flushMicrotasks();
    expect(adapter.channels[0]!.turn.text).toBe(prompt);
    expect(adapter.channels[1]!.turn.text).toBe('I need the details now');
    expect(logger.names()).not.toContain('turn_merged');
  });

  it('keeps the opening prompt when the owner speaks before the line is heard', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.openingTurn(prompt, 'The build failed');
    conversation.userTurn('What happened?');
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toContain(`${prompt} What happened?`);
    expect(logger.names()).toContain('turn_merged');
  });

  it('an empty line starts no speech and leaves the prompt unchanged', async () => {
    const { adapter, conversation, speech, logger } = setup();
    conversation.openingTurn(prompt, '   ');
    await flushMicrotasks();
    expect(adapter.channels[0]!.turn.text).toBe(prompt);
    expect(speech.calls).toEqual([]);
    expect(logger.names()).not.toContain('opening_line');
  });
});

describe('ConversationController agent failure policy and limits', () => {
  const answer = async (adapter: ScriptedAdapter, index: number) => {
    const channel = adapter.channels[index]!;
    channel.push({ type: 'run.started' });
    channel.done();
    await flushMicrotasks();
  };

  it('a 401 ends the call even after the agent has answered', async () => {
    const unusable: string[] = [];
    const adapter = new ScriptedAdapter();
    const { conversation } = setup(adapter, (code) => unusable.push(code));
    conversation.userTurn('one');
    await flushMicrotasks();
    await answer(adapter, 0);
    conversation.userTurn('two');
    await flushMicrotasks();
    adapter.channels[1]!.fail(new AdapterError('auth_failed', { httpStatus: 401 }));
    await flushMicrotasks();
    expect(unusable).toEqual(['auth_failed']);
  });

  it('a failed stream logs the adapter, how long the turn ran, events seen and the code', async () => {
    const adapter = new ScriptedAdapter();
    const { conversation, scheduler, logger } = setup(adapter);
    conversation.userTurn('one');
    await flushMicrotasks();
    const channel = adapter.channels[0]!;
    channel.push({ type: 'run.started' });
    await flushMicrotasks();
    scheduler.advance(1_500);
    channel.fail(new AdapterError('connection_lost'));
    await flushMicrotasks();
    const failed = logger.events.find((e) => e.fields.event === 'agent_stream_failed');
    expect(failed?.fields).toMatchObject({
      event: 'agent_stream_failed',
      call_id: CALL_ID,
      turn_id: 'turn_1',
      adapter: 'scripted',
      elapsed_ms: 1_500,
      events_seen: 1,
      code: 'connection_lost',
    });
  });

  it('a stream that ends without done logs the same diagnostics', async () => {
    const adapter = new ScriptedAdapter();
    const { conversation, scheduler, logger } = setup(adapter);
    conversation.userTurn('one');
    await flushMicrotasks();
    scheduler.advance(200);
    adapter.channels[0]!.end();
    await flushMicrotasks();
    const incomplete = logger.events.find((e) => e.fields.event === 'agent_stream_incomplete');
    expect(incomplete?.fields).toMatchObject({
      adapter: 'scripted',
      elapsed_ms: 200,
      events_seen: 0,
    });
  });

  it('a 403 or an unreachable agent ends the call only before any turn was answered', async () => {
    for (const error of [
      () => new AdapterError('auth_failed', { httpStatus: 403 }),
      () => new AdapterError('connection_failed'),
    ]) {
      const unusable: string[] = [];
      const adapter = new ScriptedAdapter();
      const { conversation, of } = setup(adapter, (code) => unusable.push(code));
      conversation.userTurn('one');
      await flushMicrotasks();
      adapter.channels[0]!.fail(error());
      await flushMicrotasks();
      expect(unusable).toHaveLength(1);

      const laterUnusable: string[] = [];
      const later = setup(new ScriptedAdapter(), (code) => laterUnusable.push(code));
      later.conversation.userTurn('one');
      await flushMicrotasks();
      await answer(later.adapter, 0);
      later.conversation.userTurn('two');
      await flushMicrotasks();
      const failure = error();
      later.adapter.channels[1]!.fail(failure);
      await flushMicrotasks();
      expect(laterUnusable).toEqual([]);
      expect(later.of('notice').at(-1)?.code).toBe(
        failure.code === 'connection_failed' ? 'agent_unreachable' : 'agent_failed',
      );
      expect(of('notice')).toEqual([]);
    }
  });

  it('caps the text sent to the agent, keeping the most recent, and logs counts only', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn(`secret ${'y'.repeat(MAX_USER_TURN_CHARS)} tail`);
    await flushMicrotasks();
    const text = adapter.channels[0]!.turn.text;
    expect(text).toHaveLength(MAX_USER_TURN_CHARS);
    expect(text.endsWith('y tail')).toBe(true);
    const capped = logger.events.find((e) => e.fields.event === 'turn_text_capped');
    expect(capped?.fields).toMatchObject({ sent_chars: MAX_USER_TURN_CHARS });
    expect(JSON.stringify(logger.events)).not.toMatch(/secret|tail/);
  });

  it('a non-streaming agent gets the notice once, on its first answered turn, not at connect', async () => {
    const adapter = new ScriptedAdapter();
    adapter.name = 'cord-native';
    adapter.capabilities.streamingText = false;
    const { conversation, of } = setup(adapter);
    await conversation.connect(new AbortController().signal);
    expect(of('notice')).toEqual([]);
    for (let i = 0; i < 2; i += 1) {
      conversation.userTurn(`turn ${i}`);
      await flushMicrotasks();
      await answer(adapter, i);
    }
    expect(of('notice').map((n) => n.code)).toEqual(['agent_not_streaming']);
  });

  it('a built-in test line that does not stream gets no notice', async () => {
    const adapter = new ScriptedAdapter();
    adapter.name = 'repeat';
    adapter.capabilities.streamingText = false;
    const { conversation, of } = setup(adapter);
    conversation.userTurn('hi');
    await flushMicrotasks();
    await answer(adapter, 0);
    expect(of('notice')).toEqual([]);
  });
});

describe('ConversationController floor-control words and short barge-in grace (ADR-017)', () => {
  it('recognises floor-control phrases, repeated or mixed, and nothing else', () => {
    for (const text of ['wait', 'Stop. Stop.', 'Hold on. Hold on.', 'shhh', 'excuse me, one sec']) {
      expect(isFloorControl(echoWords(text))).toBe(true);
    }
    for (const text of ['', 'Rate,', 'wait what', 'stop the timer', 'hold']) {
      expect(isFloorControl(echoWords(text))).toBe(false);
    }
  });

  for (const said of ['wait', 'Stop. Stop.', 'hang on']) {
    it(`a barge-in of only "${said}" is not sent; floor listening, answer stays cut`, async () => {
      const { adapter, speech, conversation, floors, agent, logger } = await speaking();
      conversation.userSpeechStarted();
      conversation.userTurn(said);
      await flushMicrotasks();
      expect(adapter.channels).toHaveLength(1);
      expect(speech.calls.filter((c) => c.startsWith('cancel'))).toEqual(['cancel barge_in']);
      expect(floors().at(-1)).toBe('listening');
      expect(logger.names()).toContain('floor_control');
      // The agent keeps working, muted: nothing more is spoken and the floor stays listening.
      expect(agent.signal.aborted).toBe(false);
      const before = floors().length;
      agent.text('More of the story.');
      agent.done();
      await flushMicrotasks();
      expect(speech.calls.join('|')).not.toContain('More');
      expect(floors().slice(before)).not.toContain('agent_working');
      expect(floors().at(-1)).toBe('listening');
    });
  }

  it('floor-control words, then a real turn: supersedes the muted agent turn as usual', async () => {
    const { adapter, conversation, agent } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('stop');
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userTurn('tell me about Paris');
    await flushMicrotasks();
    expect(agent.signal.aborted).toBe(true);
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(adapter.channels[1]!.turn.text).toBe('tell me about Paris');
  });

  it('a clipped short barge-in merges into the next words, even past the grace', async () => {
    const { adapter, conversation, scheduler, floors, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Rate,');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS - 100);
    conversation.userSpeechStarted();
    expect(floors().at(-1)).toBe('user_speaking');
    scheduler.advance(2000); // the grace ends while the caller is still talking
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    conversation.userTurn('what time is it');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text).toBe('Rate, what time is it');
    const released = logger.events.find((e) => e.fields.event === 'short_turn_released');
    expect(released?.fields).toMatchObject({ words: 1, merged: true });
    // agent_working only for turn_1 before the cut and turn_2 once it is sent.
    expect(floors().filter((f) => f === 'agent_working')).toHaveLength(2);
    expect(floors().at(-1)).toBe('agent_working');
  });

  it('a short barge-in followed by silence is sent alone after the grace', async () => {
    const { adapter, conversation, scheduler, floors, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Right?');
    await flushMicrotasks();
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS - 1);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(1);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text).toBe('Right?');
    expect(floors().at(-1)).toBe('agent_working');
    const released = logger.events.find((e) => e.fields.event === 'short_turn_released');
    expect(released?.fields).toMatchObject({ words: 1, merged: false });
  });

  it('noise during the grace keeps holding; the held text goes out when the grace ends', async () => {
    const { adapter, conversation, scheduler, floors } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Right?');
    scheduler.advance(500);
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(1000);
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('Right?');
  });

  it('noise that outlasts the grace releases the held text when it is discarded', async () => {
    const { adapter, conversation, scheduler } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Right?');
    scheduler.advance(1000);
    conversation.userSpeechStarted();
    scheduler.advance(1000);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('Right?');
  });

  it('a 1–2 word answer while the agent is not audible is sent immediately', async () => {
    const { adapter, conversation, agent, scheduler } = await speaking();
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(ECHO_FINISHED_TAIL_MS);
    conversation.userSpeechStarted();
    conversation.userTurn('yes');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text).toBe('yes');
  });

  it('"stop" while nothing runs is not a turn: there is no work to stop (ADR-028)', async () => {
    const { adapter, conversation } = setup();
    conversation.userSpeechStarted();
    conversation.userTurn('stop');
    await flushMicrotasks();
    expect(adapter.channels).toEqual([]);
  });

  it('closing during the grace sends nothing and leaves no timers', async () => {
    const { adapter, conversation, scheduler } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Right?');
    conversation.close();
    await flushMicrotasks();
    expect(scheduler.pending).toBe(0);
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
  });

  it('never logs what was said on the floor-control and grace paths', async () => {
    const { conversation, scheduler, logger } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('hold on');
    await flushMicrotasks();
    const second = await speaking();
    second.conversation.userSpeechStarted();
    second.conversation.userTurn('secret');
    second.scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    expect(logger.names()).toContain('floor_control');
    expect(second.logger.names()).toContain('short_turn_held');
    expect(second.logger.names()).toContain('short_turn_released');
    const logged = JSON.stringify([...logger.events, ...second.logger.events]);
    expect(logged).not.toMatch(/secret|hold on/i);
  });
});

describe('ConversationController short normal turn hold (ADR-017 amendment)', () => {
  const hold = { shortTurnHoldMs: 800 };

  it('holds one word until 800 ms, then sends it alone with reasoned logs', async () => {
    const { adapter, conversation, scheduler, logger, floors } = setup(
      undefined,
      undefined,
      undefined,
      hold,
    );
    conversation.userSpeechStarted();
    conversation.userTurn('Okay.');
    expect(floors().at(-1)).toBe('listening');
    expect(logger.events.find((e) => e.fields.event === 'short_turn_held')?.fields).toMatchObject({
      words: 1,
      reason: 'turn',
    });
    scheduler.advance(799);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(0);
    scheduler.advance(1);
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['Okay.']);
    expect(
      logger.events.find((e) => e.fields.event === 'short_turn_released')?.fields,
    ).toMatchObject({ words: 1, merged: false, reason: 'turn' });
  });

  it('merges the next words within 800 ms and keeps the first speech start', async () => {
    let wallTime = Date.UTC(2026, 8, 26, 12, 0, 0);
    const { adapter, conversation, scheduler, logger } = setup(undefined, undefined, undefined, {
      ...hold,
      wallClock: () => wallTime,
    });
    conversation.userSpeechStarted();
    conversation.userTurn('Okay.');
    scheduler.advance(500);
    wallTime += 500;
    conversation.userSpeechStarted();
    conversation.userTurn('so what about the tests');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(adapter.channels[0]!.turn.text).toBe('Okay. so what about the tests');
    expect(adapter.channels[0]!.turn.startedAt).toBe(new Date(wallTime - 500).toISOString());
    expect(
      logger.events.find((e) => e.fields.event === 'short_turn_released')?.fields,
    ).toMatchObject({ words: 1, merged: true, reason: 'turn' });
  });

  it('keeps the hold when speech starts before 800 ms and commits after it', async () => {
    const { adapter, conversation, scheduler } = setup(undefined, undefined, undefined, hold);
    conversation.userSpeechStarted();
    conversation.userTurn('Okay.');
    scheduler.advance(700);
    conversation.userSpeechStarted();
    scheduler.advance(200);
    expect(adapter.channels).toHaveLength(0);
    conversation.userTurn('so what about the tests');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['Okay. so what about the tests']);
  });

  it('sends three words, stop requests, and floor-control words without a hold', async () => {
    const three = setup(undefined, undefined, undefined, hold);
    three.conversation.userTurn('Tell me more');
    expect(three.adapter.channels.map((c) => c.turn.text)).toEqual(['Tell me more']);

    const working = setup(undefined, undefined, undefined, hold);
    working.conversation.userTurn('Check the build');
    working.conversation.userTurn('Stop');
    await flushMicrotasks();
    expect(working.adapter.channels).toHaveLength(1);
    expect(working.adapter.channels[0]!.signal.aborted).toBe(true);
    expect(working.logger.names()).toContain('agent_stop_requested');
    expect(working.logger.names()).not.toContain('short_turn_held');

    const floor = setup(undefined, undefined, undefined, hold);
    floor.conversation.userTurn('wait');
    expect(floor.adapter.channels).toHaveLength(0);
    expect(floor.logger.names()).toContain('stop_request_dropped');
    expect(floor.logger.names()).not.toContain('short_turn_held');
  });

  it('accepts a pending approval answer immediately', async () => {
    const t = setup(undefined, undefined, undefined, hold);
    const { adapter, conversation, logger } = t;
    conversation.userTurn('Please do it');
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_short_hold',
      action: 'run_command',
      title: 'Run command',
    });
    await flushMicrotasks();
    hearQuestion(t);
    conversation.userSpeechStarted();
    conversation.userTurn('yes');
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_short_hold', decision: 'approve' }]);
    expect(logger.names()).not.toContain('short_turn_held');
  });

  it.each([undefined, 0])('sends a normal one-word turn immediately with hold %s', (ms) => {
    const { adapter, conversation } = setup(undefined, undefined, undefined, {
      shortTurnHoldMs: ms,
    });
    conversation.userTurn('Okay.');
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['Okay.']);
  });

  it('keeps the floor listening and plays no presence cue while a normal turn is held', async () => {
    const { adapter, conversation, scheduler, logger, floors, speech } = setup(
      undefined,
      undefined,
      undefined,
      { ...hold, presenceCues: true },
    );
    conversation.userTurn('Check the build');
    conversation.userSpeechStarted();
    conversation.userTurn('Tests too.');
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(799);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(logger.names()).not.toContain('presence_tone');
    expect(speech.calls.join(' ')).not.toContain('Still working');
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(1);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);

    const nearProgress = setup(undefined, undefined, undefined, { ...hold, presenceCues: true });
    nearProgress.conversation.userTurn('Check the build');
    nearProgress.scheduler.advance(PROGRESS_LINE_AFTER_MS - 500);
    nearProgress.conversation.userSpeechStarted();
    nearProgress.conversation.userTurn('Okay.');
    const linesBefore = nearProgress.speech.calls.length;
    nearProgress.scheduler.advance(799);
    expect(nearProgress.speech.calls).toHaveLength(linesBefore);
    expect(nearProgress.floors().at(-1)).toBe('listening');
  });
});

describe('ConversationController ADR-017 and keep talking, milestone 5 pass (verifier)', () => {
  it('BUG: "Wait. Wait.": a clipped first word held, then a floor-control-only follow-up, sends nonsense to the agent', async () => {
    // ADR-017 context: the first "wait" is clipped to "Rate,", the repeat is heard as "Wait.".
    const { adapter, conversation, scheduler, floors } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Rate,');
    await flushMicrotasks();
    scheduler.advance(600);
    conversation.userSpeechStarted();
    conversation.userTurn('Wait.');
    await flushMicrotasks();
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    // The caller only asked for the floor: nothing should reach the agent.
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['tell me a story']);
    expect(floors().at(-1)).toBe('listening');
  });

  it('keep talking after a tool ran: the new words are queued, the request is never re-sent', async () => {
    const { adapter, conversation } = setup();
    conversation.userTurn('email Bob the report');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.push({ type: 'tool.start', tool_call_id: 't1', tool_name: 'send_email' });
    first.push({ type: 'tool.end', tool_call_id: 't1', status: 'success' });
    await flushMicrotasks();
    // Nothing audible yet (no preamble); the caller keeps talking.
    conversation.userTurn('and tell him thanks');
    await flushMicrotasks();
    // ADR-026: the working turn is not cancelled; the new words wait for it.
    expect(adapter.channels).toHaveLength(1);
    expect(adapter.cancelled).toEqual([]);
    first.done();
    await flushMicrotasks();
    // The email already went out; merging would ask the agent to send it again.
    expect(adapter.channels[1]!.turn.text).toBe('and tell him thanks');
  });

  it('BUG: keep talking re-sends a turn the agent already completed but that was not played yet', async () => {
    const { adapter, conversation } = setup();
    conversation.userTurn('book a table for two');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.text('Booked for seven.');
    first.done();
    await flushMicrotasks();
    // TTS has not started playing the confirmation when the caller speaks again.
    conversation.userTurn('also order flowers');
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('also order flowers');
  });

  it('a short reply while the agent is still working after a tool waits for its turn to end (ADR-026)', async () => {
    const { adapter, conversation, scheduler, speech } = await speaking();
    const agent = adapter.channels[0]!;
    agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'x' });
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    agent.text('Shall I continue?');
    await flushMicrotasks();
    expect(speech.calls).toContain('begin gen_2');
    scheduler.advance(ECHO_FINISHED_TAIL_MS + 1);
    conversation.userSpeechStarted();
    conversation.userTurn('yes');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    agent.done();
    await flushMicrotasks();
    // Not a sound of gen_2 was out when they spoke: it was taken back, and plays again (ADR-060).
    conversation.speechState('gen_3', 'playing');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text).toBe('yes');
  });

  it('held text is sent exactly once when the grace expires mid-utterance and the utterance is then discarded', async () => {
    const { adapter, conversation, scheduler } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Right?');
    scheduler.advance(1000);
    conversation.userSpeechStarted();
    scheduler.advance(1000); // expired while talking
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    // The agent answers the released turn audibly, so the next turn is not a "keep talking" merge.
    adapter.channels[1]!.text('Yes. ');
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    scheduler.advance(10_000);
    conversation.userSpeechStarted();
    conversation.userPartial('what about');
    conversation.userTurn('what about tomorrow');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual([
      'tell me a story',
      'Right?',
      'what about tomorrow',
    ]);
  });

  it('an echo commit during the grace does not merge; the held text still goes out once, alone', async () => {
    const { adapter, conversation, scheduler, speech } = await speaking();
    speech.totals.set('gen_1', 2000);
    conversation.userSpeechStarted();
    conversation.userTurn('Rate,');
    await flushMicrotasks();
    scheduler.advance(200); // within the cut generation's echo tail
    conversation.userSpeechStarted();
    conversation.userTurn('part one'); // the agent's own words, committed by STT
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['tell me a story', 'Rate,']);
  });

  it('the muted turn running tools during the grace never moves the floor off listening', async () => {
    const { adapter, conversation, floors } = await speaking();
    conversation.userSpeechStarted();
    conversation.userTurn('Rate,');
    await flushMicrotasks();
    const before = floors().length;
    const agent = adapter.channels[0]!;
    agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'x',
      display_label: 'Looking…',
    });
    agent.push({ type: 'activity', label: 'Still looking…' });
    await flushMicrotasks();
    expect(floors().slice(before)).toEqual([]);
    expect(floors().at(-1)).toBe('listening');
  });

  it('the muted yielded turn timing out during the grace does not send the held text early or twice', async () => {
    const { adapter, conversation, scheduler } = setup();
    conversation.userTurn('tell me a story');
    await flushMicrotasks();
    const agent = adapter.channels[0]!;
    agent.text('Part one ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    scheduler.advance(AGENT_TIMEOUTS.idleMs - 100);
    conversation.userSpeechStarted();
    conversation.userTurn('Rate,');
    await flushMicrotasks();
    scheduler.advance(200); // idle budget of the muted turn runs out inside the grace
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['tell me a story', 'Rate,']);
  });
});

describe('ConversationController a working agent is not interrupted by more talk (ADR-026)', () => {
  const toolStart = { type: 'tool.start', tool_call_id: 't', tool_name: 'search' } as const;
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  it('recognises short stop requests, case- and punctuation-insensitively', () => {
    for (const text of [
      'Stop.',
      'CANCEL!',
      'wait, wait',
      'Hold on',
      'Never mind.',
      'nevermind',
      'Stop it!',
      'cancel that',
      'hang on',
      'stop, stop, stop, stop',
    ]) {
      expect(isStopRequest(text), text).toBe(true);
    }
    for (const text of [
      '',
      'stop stop stop stop stop stop stop',
      'stop the build',
      'cancel my meeting',
      'wait for the tests',
      'sorry',
      'never mind that one',
    ]) {
      expect(isStopRequest(text), text).toBe(false);
    }
    expect(STOP_REQUEST_WORDS).toEqual(expect.arrayContaining(['stop', 'cancel', 'never mind']));
    expect(new Set(STOP_REQUEST_WORDS).size).toBe(STOP_REQUEST_WORDS.length);
  });

  it('queues talk while a tool runs, merges it, and sends it once the turn is done', async () => {
    const { adapter, conversation, logger, speech } = setup();
    conversation.userTurn('check the build');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and the tests');
    conversation.userTurn('then tell me');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(adapter.cancelled).toEqual([]);
    expect(first.signal.aborted).toBe(false);
    expect(fields(logger, 'turn_queued').map((f) => f.queued_turns)).toEqual([1, 2]);
    expect(logger.names()).not.toContain('agent_turn_superseded');
    // The current turn's answer still plays normally.
    first.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    first.text('The build is green.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(speech.calls.filter((c) => c.startsWith('append gen_1')).join('')).toMatch(
      /build.*green/,
    );
    // The agent is done: the queue goes now, while the answer plays (owner decision 2026-11-12).
    expect(adapter.channels).toHaveLength(2);
    expect(speech.calls).not.toContain('cancel superseded');
    expect(adapter.channels[1]!.turn.text).toBe('and the tests then tell me');
    expect(fields(logger, 'queued_turn_sent')).toEqual([
      expect.objectContaining({ queued_turns: 2 }),
    ]);
  });

  it('caps queued text like merged text, keeping the most recent words', async () => {
    const { adapter, conversation } = setup();
    conversation.userTurn('deploy it');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn(`A${'a'.repeat(1499)}`);
    conversation.userTurn(`B${'b'.repeat(1499)}`);
    adapter.channels[0]!.done();
    await flushMicrotasks();
    const sent = adapter.channels[1]!.turn.text;
    expect(sent.length).toBeLessThanOrEqual(MAX_MERGED_TURN_CHARS);
    expect(sent.endsWith(`B${'b'.repeat(1499)}`)).toBe(true);
  });

  it('a stop request cancels the working turn and drops the queue', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('rename every file');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and zip them');
    conversation.userTurn('Stop!');
    await flushMicrotasks();
    expect(first.signal.aborted).toBe(true);
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(fields(logger, 'queued_turn_dropped')).toEqual([
      expect.objectContaining({ reason: 'stop_request', queued_turns: 1 }),
    ]);
    expect(logger.names()).toContain('agent_stop_requested');
    // Neither the stop (ADR-028) nor the dropped queue reaches the agent.
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['rename every file']);
  });

  it('without a tool started, more talk still supersedes and merges', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('what is the weather');
    await flushMicrotasks();
    adapter.channels[0]!.push({ type: 'run.started' });
    await flushMicrotasks();
    conversation.userTurn('in Chennai');
    await flushMicrotasks();
    expect(adapter.cancelled).toEqual(['turn_1']);
    expect(adapter.channels[1]!.turn.text).toBe(
      '[Your last reply was cut off because I kept talking. Here is my full request:] what is the weather in Chennai',
    );
    expect(logger.names()).not.toContain('turn_queued');
  });

  it('after the agent was cut off mid-speech but still runs tools, talk is queued', async () => {
    const { adapter, conversation, speech } = setup();
    conversation.userTurn('find my invoices');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.text('Looking now. ');
    first.push(toolStart);
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('also check receipts');
    expect(speech.calls).toContain('cancel barge_in');
    conversation.userTurn('also check receipts');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(adapter.cancelled).toEqual([]);
    first.done();
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe('also check receipts');
  });

  it('a queued turn wins over a hang-up marker in the current answer', async () => {
    const adapter = new ScriptedAdapter();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    let hangups = 0;
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech: new RecordingSpeech(),
      scheduler,
      logger,
      send: () => undefined,
      onAgentHangup: () => (hangups += 1),
    });
    conversation.userTurn('book the flight');
    await flushMicrotasks();
    const first = adapter.channels[0]!;
    first.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and a hotel');
    first.text('Booked. Bye! ⟪hangup⟫');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    scheduler.advance(AGENT_HANGUP_LINGER_MS * 2);
    expect(hangups).toBe(0);
    expect(logger.names()).not.toContain('agent_hangup_requested');
    expect(fields(logger, 'queued_turn_sent')[0]).toEqual(
      expect.objectContaining({ hangup_skipped: true }),
    );
    expect(adapter.channels[1]!.turn.text).toBe('and a hotel');
  });

  it('drops the queue when the call ends', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('run the report');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and email it');
    conversation.close();
    adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(fields(logger, 'queued_turn_dropped')).toEqual([
      expect.objectContaining({ reason: 'call_ended' }),
    ]);
  });
});

describe('ConversationController ADR-026 queue, verifier pass', () => {
  const toolStart = { type: 'tool.start', tool_call_id: 't', tool_name: 'search' } as const;
  const toolEnd = { type: 'tool.end', tool_call_id: 't', status: 'success' } as const;
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  /** A turn that has started a tool, with `queued` said while it works. */
  async function working(queued?: string) {
    const s = setup();
    s.conversation.userTurn('check the build');
    await flushMicrotasks();
    const first = s.adapter.channels[0]!;
    first.push(toolStart);
    await flushMicrotasks();
    if (queued !== undefined) {
      s.conversation.userSpeechStarted();
      s.conversation.userTurn(queued);
      await flushMicrotasks();
    }
    return { ...s, first };
  }

  function hangupSetup() {
    const adapter = new ScriptedAdapter();
    const scheduler = new ManualScheduler();
    const hangups = { count: 0 };
    const logger = recordingLogger();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech: new RecordingSpeech(),
      scheduler,
      logger,
      send: () => undefined,
      onAgentHangup: () => (hangups.count += 1),
    });
    return { adapter, scheduler, hangups, conversation, logger };
  }

  // Owner decision 2026-11-12: words held while the agent worked go to the agent as soon as it is
  // done, while its answer still plays; the next answer waits behind it, so nothing overlaps.
  it('sends the queue as soon as the agent is done, while its answer plays; the next answer follows it', async () => {
    const { adapter, conversation, first, speech, logger } = await working('and the tests');
    first.push(toolEnd);
    first.text('The build passed.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build', 'and the tests']);
    expect(fields(logger, 'queued_turn_sent')).toEqual([
      expect.objectContaining({ queued_turns: 1, early: true }),
    ]);
    conversation.speechState('gen_1', 'playing');
    const second = adapter.channels[1]!;
    second.text('All tests pass.');
    second.done();
    await flushMicrotasks();
    expect(speech.calls.join('|')).not.toContain('All tests');
    expect(speech.calls.at(-1)).toBe('end gen_1');
    const before = speech.calls.length;
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(before)).toEqual([
      'begin gen_2',
      'append gen_2 All tests pass.',
      'end gen_2',
    ]);
    expect(speech.calls).not.toContain('cancel superseded');
  });

  it('a barge-in on the first answer after the early send cuts it, and the next answer waits for the owner', async () => {
    const { adapter, conversation, first, speech } = await working('and the tests');
    first.push(toolEnd);
    first.text('The build passed and the report is ready to go out now.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('hang on a second');
    expect(speech.calls).toContain('cancel barge_in');
    const second = adapter.channels[1]!;
    expect(second.signal.aborted).toBe(false);
    second.text('All tests pass.');
    second.done();
    await flushMicrotasks();
    expect(speech.calls.join('|')).not.toContain('All tests pass');
    conversation.userSpeechDiscarded(); // it was noise after all
    expect(speech.calls.slice(-3)).toEqual([
      'begin gen_2',
      'append gen_2 All tests pass.',
      'end gen_2',
    ]);
  });

  it('text the first turn still holds keeps the queue waiting until it has played', async () => {
    const { adapter, conversation, first } = await working('and the tests');
    first.text('Checking now. ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    first.push({ type: 'activity', label: 'Running' }); // closes gen_1; later text is held behind it
    first.text('The build passed.');
    first.done();
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
  });

  it('BUG: the queue is not sent while the owner is still talking; their commit takes it along', async () => {
    const { adapter, conversation, first, logger } = await working('and the tests');
    conversation.userSpeechStarted(); // the owner goes on talking
    first.push(toolEnd);
    first.done(); // finishes silently while they talk
    await flushMicrotasks();
    // Sending now starts a prompt their commit cancels a moment later (ACP: "not processed").
    expect(adapter.channels).toHaveLength(1);
    conversation.userTurn('and the lint');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual([
      'check the build',
      'and the tests and the lint',
    ]);
    expect(adapter.cancelled).toEqual([]);
    expect(fields(logger, 'queued_turn_sent')).toEqual([
      expect.objectContaining({ queued_turns: 1 }),
    ]);
    expect(conversation.usage().turns).toBe(2);
  });

  it('after the early send, words over the first answer join the queued request (keep talking)', async () => {
    const { adapter, conversation, first, speech } = await working('also email Ram');
    first.push(toolEnd);
    first.text('The build is green and the report is ready to go out now.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build', 'also email Ram']);
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('no use the staging one');
    expect(speech.calls).toContain('cancel barge_in');
    conversation.userTurn('no use the staging one');
    await flushMicrotasks();
    // The queued request had done nothing yet: it is merged with the correction, never lost.
    expect(adapter.channels[2]!.turn.text).toMatch(/also email Ram no use the staging one$/);
    expect(adapter.cancelled).toEqual(['turn_2']);
  });

  it('BUG: an activity in the queued turn before the owner commits no longer loses the queued words', async () => {
    const { adapter, conversation, first } = await working('send the invoice to Ram');
    conversation.userSpeechStarted();
    first.done();
    await flushMicrotasks();
    // Old behaviour: the queue went out here, reported an activity, and the commit below
    // superseded it without merging (agent_acted): the queued request was cancelled and lost.
    adapter.channels[1]?.push({ type: 'activity', label: 'Thinking' });
    await flushMicrotasks();
    conversation.userTurn('and copy me');
    await flushMicrotasks();
    expect(adapter.channels.at(-1)!.turn.text).toContain('send the invoice to Ram');
    expect(adapter.cancelled).toEqual([]);
  });

  it('a deferred queue goes out when the owner’s speech turns out to be noise', async () => {
    const { adapter, conversation, first } = await working('and the tests');
    conversation.userSpeechStarted();
    first.done();
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    conversation.userSpeechDiscarded();
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build', 'and the tests']);
  });

  it('a short barge-in over the first answer after the early send joins the queued request', async () => {
    const { adapter, conversation, first, scheduler } = await working('and the tests');
    first.text('All green so far and more to say about it.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('also lint');
    conversation.userTurn('also lint');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2); // held for its grace
    scheduler.advance(SHORT_BARGE_IN_GRACE_MS);
    await flushMicrotasks();
    expect(adapter.channels[2]!.turn.text).toMatch(/and the tests also lint$/);
  });

  it('"stop" over the first answer drops the early-sent answer even when its agent is already done', async () => {
    const { adapter, conversation, first, logger, speech } = await working('and the tests');
    first.text('Found twelve files in the folder that match.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    const second = adapter.channels[1]!;
    second.text('All tests pass.');
    second.done();
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userPartial('stop');
    conversation.userTurn('Stop.');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    expect(speech.calls.join('|')).not.toContain('All tests pass');
    expect(logger.names()).toContain('agent_stop_requested');
  });

  it('"stop" over the first answer after the early send stops the queued request', async () => {
    const { adapter, conversation, first, logger } = await working('and delete the old ones');
    first.text('Found twelve files in the folder that match.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('stop');
    conversation.userTurn('Stop.');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.signal.aborted).toBe(true);
    expect(logger.names()).toContain('agent_stop_requested');
  });

  it('other floor-control words over the answer send the queue once the owner yields', async () => {
    const { adapter, conversation, first } = await working('and the tests');
    first.text('Found twelve files in the folder that match.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.userPartial('sorry');
    conversation.userTurn('Sorry.');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build', 'and the tests']);
  });

  it('BUG: a stop request is never merged with the unanswered request it cancels', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('delete all my emails');
    await flushMicrotasks();
    adapter.channels[0]!.push({ type: 'run.started' });
    await flushMicrotasks();
    conversation.userTurn('Stop!');
    await flushMicrotasks();
    expect(adapter.cancelled).toEqual(['turn_1']);
    // Merging ("keep talking") re-sent "delete all my emails Stop!": the request being cancelled.
    // Since ADR-028 the stop is not sent at all.
    expect(adapter.channels).toHaveLength(1);
    expect(logger.names()).not.toContain('turn_merged');
  });

  it('a stop request while nothing runs is never sent to the agent (ADR-028)', async () => {
    const { adapter, conversation, logger, speech } = setup();
    conversation.userTurn('Stop.');
    await flushMicrotasks();
    expect(adapter.channels).toEqual([]);
    expect(adapter.cancelled).toEqual([]);
    expect(speech.calls).toEqual([]);
    expect(logger.names()).toContain('stop_request_dropped');
    expect(logger.names()).not.toContain('agent_stop_requested');
  });

  it('a stop word inside a longer sentence is queued, never a cancel', async () => {
    const { adapter, conversation, first } = await working();
    for (const text of ['wait, also send it to Ram', 'Stop the build after tests', 'wait also']) {
      conversation.userTurn(text);
    }
    await flushMicrotasks();
    expect(first.signal.aborted).toBe(false);
    expect(adapter.cancelled).toEqual([]);
    first.done();
    await flushMicrotasks();
    expect(adapter.channels[1]!.turn.text).toBe(
      'wait, also send it to Ram Stop the build after tests wait also',
    );
  });

  it('stop requests survive Unicode punctuation and casing', () => {
    for (const text of [
      'STOP!!!',
      '¡Stop!',
      'Stop…',
      'stop, stop',
      'Wait… wait.',
      'Never-mind.',
      '“Cancel that.”',
      'Hold on, hold on',
      'stop 🛑',
      ' \n stop \t',
    ]) {
      expect(isStopRequest(text), text).toBe(true);
    }
    for (const text of ['…', '🛑', 'stopwatch', 'unstop', 'waiter', 'cancel it now please']) {
      expect(isStopRequest(text), text).toBe(false);
    }
  });

  it('queues ever-growing talk within the merged cap while the agent never finishes', async () => {
    const { adapter, conversation, first, logger } = await working();
    for (let i = 0; i < 200; i += 1) conversation.userTurn(`note ${i} ${'x'.repeat(90)}`);
    await flushMicrotasks();
    const last = fields(logger, 'turn_queued').at(-1)!;
    expect(last.queued_turns).toBe(200);
    expect(last.text_chars as number).toBeLessThanOrEqual(MAX_MERGED_TURN_CHARS);
    first.done();
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text.length).toBeLessThanOrEqual(MAX_MERGED_TURN_CHARS);
    expect(adapter.channels[1]!.turn.text.endsWith(`note 199 ${'x'.repeat(90)}`)).toBe(true);
  });

  for (const end of ['error', 'stream', 'idle', 'total'] as const) {
    it(`sends the queue once when the working turn ends by ${end}`, async () => {
      const { adapter, conversation, first, scheduler, of } = await working('and the tests');
      if (end === 'error') first.push({ type: 'error', code: 'boom', retryable: false });
      if (end === 'stream') first.fail(new Error('socket closed'));
      if (end === 'idle') scheduler.advance(AGENT_TIMEOUTS.idleMs);
      if (end === 'total') {
        for (let t = 0; t < AGENT_TIMEOUTS.totalMs; t += 10_000) {
          first.push({ type: 'activity', label: 'Working…' });
          await flushMicrotasks();
          scheduler.advance(10_000);
        }
      }
      await flushMicrotasks();
      expect(adapter.channels.map((c) => c.turn.text)).toEqual([
        'check the build',
        'and the tests',
      ]);
      expect(first.signal.aborted).toBe(true);
      expect(of('notice').length).toBeGreaterThan(0);
      expect(conversation.usage()).toMatchObject({ turns: 2, failed: 1 });
    });
  }

  it('a queued turn that is answered keeps usage counts right', async () => {
    const { adapter, conversation, first } = await working('and the tests');
    conversation.userTurn('and the docs');
    first.done();
    await flushMicrotasks();
    adapter.channels[1]!.done();
    await flushMicrotasks();
    expect(conversation.usage()).toEqual({ turns: 2, completed: 2, failed: 0, bargeIns: 0 });
  });

  it('TTS failing on the working turn’s answer still sends the queue once', async () => {
    const { adapter, conversation, first } = await working('and the tests');
    first.text('Here is the answer.');
    first.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    conversation.speechState('gen_1', 'failed');
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build', 'and the tests']);
  });

  it('the answered-ring opening turn queues talk once it works with tools', async () => {
    const { adapter, conversation } = setup();
    conversation.openingTurn('[The owner answered your call.]');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('hello?'); // the agent is about to speak first anyway (ADR-060)
    conversation.userTurn('is this about the build');
    conversation.openingTurn('[again]'); // ignored: a turn exists
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    adapter.channels[0]!.done();
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual([
      '[The owner answered your call.]',
      'is this about the build',
    ]);
  });

  it('a marker reply that ends while the owner talks, with a queue: no hang-up, the queue goes with their words', async () => {
    const { adapter, scheduler, hangups, conversation } = hangupSetup();
    conversation.userTurn('book it');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and a cab');
    adapter.channels[0]!.text('Done. Bye ⟪hangup⟫');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.userSpeechStarted();
    conversation.speechState('gen_1', 'finished');
    conversation.userTurn('for six pm');
    await flushMicrotasks();
    scheduler.advance(AGENT_HANGUP_LINGER_MS * 3);
    expect(hangups.count).toBe(0);
    expect(adapter.channels.at(-1)!.turn.text).toContain('and a cab');
  });

  it('echo of the goodbye dropped at commit does not cancel the hang-up (issue 80)', async () => {
    const { adapter, scheduler, hangups, conversation, logger } = hangupSetup();
    conversation.userTurn('that is all');
    await flushMicrotasks();
    adapter.channels[0]!.text('Okay, talk to you later, goodbye. ⟪hangup⟫');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    scheduler.advance(100);
    conversation.userSpeechStarted(); // the phone's echo of the goodbye, in the finished tail
    conversation.userTurn('talk to you later goodbye');
    await flushMicrotasks();
    expect(logger.names()).toContain('echo_rejected');
    expect(adapter.channels).toHaveLength(1);
    scheduler.advance(AGENT_HANGUP_LINGER_MS);
    expect(hangups.count).toBe(1);
  });

  it('an agent that ends every reply with the marker hangs up only after a reply with no queue', async () => {
    const { adapter, scheduler, hangups, conversation } = hangupSetup();
    conversation.userTurn('book it');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and a cab');
    adapter.channels[0]!.text('Booked. ⟪hangup⟫');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    scheduler.advance(AGENT_HANGUP_LINGER_MS * 2);
    expect(hangups.count).toBe(0);
    adapter.channels[1]!.text('Cab booked too. ⟪hangup⟫');
    adapter.channels[1]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    scheduler.advance(AGENT_HANGUP_LINGER_MS);
    expect(hangups.count).toBe(1);
  });

  it('a late done from the turn a stop request cancelled sends nothing more', async () => {
    const { adapter, conversation, first } = await working('and zip them');
    conversation.userTurn('cancel');
    await flushMicrotasks();
    first.done();
    await flushMicrotasks();
    // The stop itself is never sent (ADR-028).
    expect(adapter.channels.map((c) => c.turn.text)).toEqual(['check the build']);
  });

  it('close while a queue waits behind the owner’s speech: nothing is sent', async () => {
    const { adapter, conversation, first, logger } = await working('and the tests');
    conversation.userSpeechStarted();
    first.done();
    await flushMicrotasks();
    conversation.close();
    conversation.userSpeechDiscarded();
    conversation.userTurn('late words');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(fields(logger, 'queued_turn_dropped')).toEqual([
      expect.objectContaining({ reason: 'call_ended' }),
    ]);
  });

  /** The queue went out early: the first answer is playing as gen_1, the queued turn is working. */
  async function early(extra?: Parameters<typeof setup>[3]) {
    const s = setup(undefined, undefined, undefined, extra);
    s.conversation.userTurn('check the build');
    await flushMicrotasks();
    const first = s.adapter.channels[0]!;
    first.push(toolStart);
    await flushMicrotasks();
    s.conversation.userSpeechStarted();
    s.conversation.userTurn('and the tests');
    await flushMicrotasks();
    first.push(toolEnd);
    first.text('The build passed.');
    first.done();
    await flushMicrotasks();
    s.conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(s.adapter.channels).toHaveLength(2);
    return { ...s, first, second: s.adapter.channels[1]! };
  }

  it('early send after a hang-up marker: no hang-up, hangup_skipped logged', async () => {
    const { adapter, scheduler, hangups, conversation, logger } = hangupSetup();
    conversation.userTurn('book it');
    await flushMicrotasks();
    adapter.channels[0]!.push(toolStart);
    await flushMicrotasks();
    conversation.userTurn('and a cab');
    adapter.channels[0]!.text('Booked. Bye ⟪hangup⟫');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(fields(logger, 'queued_turn_sent')).toEqual([
      expect.objectContaining({ early: true, hangup_skipped: true }),
    ]);
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    scheduler.advance(AGENT_HANGUP_LINGER_MS * 3);
    expect(hangups.count).toBe(0);
  });

  it('the inherited answer failing (TTS) with the new agent done: its answer plays once, floor ends listening', async () => {
    const { conversation, second, speech, floors } = await early();
    second.text('All tests pass.');
    second.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    expect(speech.calls.filter((c) => c === 'append gen_2 All tests pass.')).toHaveLength(1);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
    expect(conversation.usage().completed).toBe(2);
  });

  it('the inherited answer failing while the new agent still works: its held text plays', async () => {
    const { conversation, second, speech } = await early();
    second.text('Running the tests now.');
    second.push({ ...toolStart, tool_call_id: 't2' });
    await flushMicrotasks();
    conversation.speechState('gen_1', 'failed');
    expect(speech.calls).toContain('append gen_2 Running the tests now.');
  });

  it('the new agent finishing before the inherited answer ends: its answer plays exactly once after it', async () => {
    const { conversation, second, speech, floors } = await early();
    second.text('All tests pass.');
    second.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    conversation.speechState('gen_1', 'finished'); // duplicate report
    expect(speech.calls.filter((c) => c.startsWith('append gen_2'))).toEqual([
      'append gen_2 All tests pass.',
    ]);
    expect(speech.calls.filter((c) => c === 'begin gen_2')).toHaveLength(1);
    conversation.speechState('gen_2', 'playing');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });

  it('a tool and an activity in the new turn while the inherited answer plays neither end nor cut it', async () => {
    const { conversation, second, speech } = await early();
    const before = speech.calls.length;
    second.text('Let me run them.');
    second.push({ ...toolStart, tool_call_id: 't2' });
    second.push({ type: 'activity', label: 'Running tests' });
    await flushMicrotasks();
    expect(speech.calls.slice(before)).toEqual([]);
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls.slice(before)).toEqual([
      'begin gen_2',
      'append gen_2 Let me run them.',
      'end gen_2',
    ]);
  });

  it('no progress line or tone from the new turn while the inherited answer plays', async () => {
    const { scheduler, logger, second, speech } = await early({ presenceCues: true });
    second.push({ ...toolStart, tool_call_id: 't2' });
    await flushMicrotasks();
    const before = speech.calls.length;
    scheduler.advance(60_000);
    expect(logger.names()).not.toContain('progress_line');
    expect(logger.names()).not.toContain('presence_tone');
    expect(speech.calls.slice(before).filter((c) => c.startsWith('begin'))).toEqual([]);
  });

  it('the call closing while inherited aborts the new turn and speaks nothing more', async () => {
    const { conversation, second, speech } = await early();
    conversation.close();
    await flushMicrotasks();
    expect(second.signal.aborted).toBe(true);
    const before = speech.calls.length;
    conversation.speechState('gen_1', 'finished');
    second.text('late');
    second.done();
    await flushMicrotasks();
    expect(speech.calls.slice(before).filter((c) => c.startsWith('begin'))).toEqual([]);
  });

  it('a long commit over the inherited answer after the new turn started a tool is queued again, nothing lost', async () => {
    const { adapter, conversation, second } = await early();
    second.push({ ...toolStart, tool_call_id: 't2' });
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userPartial('and also the lint please');
    conversation.userTurn('and also the lint please');
    await flushMicrotasks();
    expect(second.signal.aborted).toBe(false);
    expect(adapter.channels).toHaveLength(2);
    second.push({ ...toolEnd, tool_call_id: 't2' });
    second.text('Tests pass.');
    second.done();
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    await flushMicrotasks();
    expect(adapter.channels.map((c) => c.turn.text)).toEqual([
      'check the build',
      'and the tests',
      'and also the lint please',
    ]);
  });

  it('floors through the hand-over never stick on agent_speaking', async () => {
    const { conversation, second, floors } = await early();
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_1', 'finished');
    expect(floors().at(-1)).toBe('agent_working');
    second.text('Tests pass.');
    second.done();
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    expect(floors().at(-1)).toBe('agent_speaking');
    conversation.speechState('gen_2', 'finished');
    expect(floors().at(-1)).toBe('listening');
  });
});

describe('ConversationController presence cues while the agent works (ADR-028)', () => {
  const toolStart = {
    type: 'tool.start',
    tool_call_id: 't',
    tool_name: 'shell.exec',
    display_label: 'Running a command…',
  } as const;
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  class ToneSpeech extends RecordingSpeech {
    tones = 0;
    playTone(): void {
      this.tones += 1;
    }
  }

  function presence(options: { presenceCues?: boolean; agentName?: string } = {}) {
    const adapter = new ScriptedAdapter();
    const speech = new ToneSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: () => undefined,
      wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0),
      presenceCues: options.presenceCues ?? true,
      agentName: options.agentName ?? 'Hermes',
    });
    const lines = () =>
      speech.calls.filter((c) => /^append gen_\d+ (Still working|Okay, stopped)/.test(c));
    return { adapter, speech, scheduler, logger, conversation, lines };
  }

  async function committed(p = presence(), text = 'check the build') {
    p.conversation.userSpeechStarted();
    p.conversation.userTurn(text);
    await flushMicrotasks();
    return { ...p, agent: p.adapter.channels.at(-1)! };
  }

  /** Lets the line just started play out. */
  function playOut(p: { conversation: ConversationController; speech: RecordingSpeech }): void {
    const id = /begin (gen_\d+)/.exec(
      p.speech.calls.filter((c) => c.startsWith('begin')).at(-1)!,
    )![1]!;
    p.conversation.speechState(id, 'playing');
    p.conversation.speechState(id, 'finished');
  }

  it('names every number', () => {
    expect(PRESENCE_TONE_AFTER_MS).toBe(700);
    expect(PROGRESS_LINE_AFTER_MS).toBe(4_000);
    expect(PROGRESS_LINE_REPEAT_MS).toBe(15_000);
    expect(MAX_PROGRESS_LINES).toBe(4);
    expect(OPENING_TURN_QUIET_MS).toBe(2_000);
    expect(MAX_STOP_REQUEST_WORDS).toBe(6);
  });

  it('plays the tone once, 700 ms after the commit, when the agent has said nothing', async () => {
    const { scheduler, speech, logger } = await committed();
    scheduler.advance(PRESENCE_TONE_AFTER_MS - 1);
    expect(speech.tones).toBe(0);
    scheduler.advance(1);
    expect(speech.tones).toBe(1);
    expect(fields(logger, 'presence_tone')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1' }),
    ]);
    scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(speech.tones).toBe(1);
  });

  it('plays no tone when the agent’s text comes first', async () => {
    const { scheduler, speech, agent } = await committed();
    scheduler.advance(300);
    agent.text('Sure. ');
    await flushMicrotasks();
    scheduler.advance(PRESENCE_TONE_AFTER_MS);
    expect(speech.tones).toBe(0);
  });

  it('plays no tone while the owner is speaking', async () => {
    const { scheduler, speech, conversation, logger } = await committed();
    conversation.userSpeechStarted();
    scheduler.advance(PRESENCE_TONE_AFTER_MS);
    expect(speech.tones).toBe(0);
    expect(logger.names()).not.toContain('presence_tone');
  });

  it('plays no tone for a queued turn or an answered ring’s opening turn', async () => {
    const p = presence();
    p.conversation.openingTurn('The owner answered; greet them.');
    await flushMicrotasks();
    p.scheduler.advance(PRESENCE_TONE_AFTER_MS);
    expect(p.speech.tones).toBe(0);
  });

  it('speaks one generic line after 12 s of silence, never sent to the agent', async () => {
    const { scheduler, speech, logger, lines, adapter, conversation } = await committed();
    scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(lines()).toEqual([]);
    scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS - PROGRESS_LINE_AFTER_MS - 1);
    expect(lines()).toEqual([]);
    scheduler.advance(1);
    expect(lines()).toEqual([`append gen_1 ${GENERIC_PROGRESS_LINE}`]);
    expect(GENERIC_PROGRESS_LINE).toBe('Still working on it.');
    expect(speech.calls).toContain('end gen_1');
    expect(fields(logger, 'progress_line')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1', label_kind: 'generic', line: 1 }),
    ]);
    expect(adapter.channels).toHaveLength(1);
    expect(conversation.usage()).toMatchObject({ turns: 1, completed: 0, bargeIns: 0 });
  });

  it('says what the agent is really doing when its label is safe to speak', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual(['append gen_1 Still working: running a command.']);
    expect(fields(p.logger, 'progress_line')[0]).toMatchObject({ label_kind: 'tool' });
  });

  it('falls back to the generic line for unsafe labels and once a tool ended', () => {
    expect(progressLine('Searching the web…')).toBe('Still working: searching the web.');
    expect(progressLine('NPM install')).toBe('Still working: NPM install.');
    for (const label of [
      undefined,
      'Working…',
      'shell.exec',
      'run_command',
      'getWeather',
      '50% done',
      'Almost done',
      'Step 3 of 4',
      '<b>Deleting</b> files',
      'Reading /etc/passwd',
      'x'.repeat(MAX_SPOKEN_LABEL_CHARS + 1),
    ]) {
      expect(progressLine(label), String(label)).toBe(GENERIC_PROGRESS_LINE);
    }
    expect(spokenActivityLabel('Searching…')).toBe('searching');
  });

  it('a tool end leaves only the generic line', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    p.agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual([]);
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS - PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual([`append gen_1 ${GENERIC_PROGRESS_LINE}`]);
  });

  it('speaks the generic line only once during a long silent turn', async () => {
    const p = await committed();
    let played = false;
    for (let t = 0; t < 120_000; t += 500) {
      // A quiet agent keeps its turn alive with events that carry no label or text.
      if (t % 10_000 === 0) p.agent.push({ type: 'run.started' });
      await flushMicrotasks();
      p.scheduler.advance(500);
      if (p.lines().length === 1 && !played) {
        playOut(p);
        played = true;
      }
    }
    expect(p.lines()).toEqual([`append gen_1 ${GENERIC_PROGRESS_LINE}`]);
    expect(fields(p.logger, 'progress_line')).toHaveLength(1);
  });

  it('speaks a new specific label after a different one', async () => {
    const p = await committed();
    p.agent.push({ type: 'activity', label: 'Running a command' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    playOut(p);
    p.agent.push({ type: 'activity', label: 'Working…' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    expect(p.lines()).toEqual(['append gen_1 Still working: running a command.']);
    p.agent.push({ type: 'activity', label: 'Reading a web page' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    expect(p.lines()).toEqual([
      'append gen_1 Still working: running a command.',
      'append gen_2 Still working: reading a web page.',
    ]);
    expect(fields(p.logger, 'progress_line').map((f) => f.label_kind)).toEqual([
      'activity',
      'activity',
    ]);
  });

  it('does not repeat an unchanged spoken label', async () => {
    const p = await committed();
    p.agent.push({ type: 'activity', label: 'Running a command' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    playOut(p);
    p.agent.push({ type: 'activity', label: 'Running a command…' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    p.agent.push({ type: 'activity', label: 'Running a command' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    expect(p.lines()).toEqual(['append gen_1 Still working: running a command.']);
    expect(fields(p.logger, 'progress_line')).toHaveLength(1);
  });

  it('speaks a specific label after one generic line', async () => {
    const p = await committed();
    // A working agent reports it started, as real ones do (the first-event timeout is 20 s).
    p.agent.push({ type: 'run.started' });
    await flushMicrotasks();
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS);
    playOut(p);
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    expect(p.lines()).toEqual([`append gen_1 ${GENERIC_PROGRESS_LINE}`]);
    p.agent.push({ type: 'activity', label: 'Reading a web page' });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_REPEAT_MS);
    expect(p.lines()).toEqual([
      `append gen_1 ${GENERIC_PROGRESS_LINE}`,
      'append gen_2 Still working: reading a web page.',
    ]);
    expect(fields(p.logger, 'progress_line').map((f) => f.label_kind)).toEqual([
      'generic',
      'activity',
    ]);
  });

  it('keeps the 15 s gap and 4-line cap with many different labels', async () => {
    const p = await committed();
    const at: number[] = [];
    for (let i = 0; i < MAX_PROGRESS_LINES + 2; i += 1) {
      p.agent.push({
        type: 'activity',
        label: `Checking ${['build', 'tests', 'logs', 'deploy', 'status', 'queue'][i]}`,
      });
      await flushMicrotasks();
      p.scheduler.advance(i === 0 ? PROGRESS_LINE_AFTER_MS : PROGRESS_LINE_REPEAT_MS);
      if (p.lines().length > at.length) {
        at.push(p.scheduler.now());
        playOut(p);
      }
    }
    expect(at).toEqual([4_000, 19_000, 34_000, 49_000]);
    expect(p.lines()).toHaveLength(MAX_PROGRESS_LINES);
  });

  it('counts the 4 s from the agent’s last text and from the end of its speech', async () => {
    const p = await committed();
    p.agent.text('Let me check. ');
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.scheduler.advance(6_000);
    expect(p.lines()).toEqual([]); // the preamble is still playing
    p.conversation.speechState('gen_1', 'finished');
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS - 1);
    expect(p.lines()).toEqual([]);
    p.scheduler.advance(1);
    expect(p.lines()).toEqual(['append gen_2 Still working: running a command.']);
  });

  it('the owner talking over a line stops it; the turn keeps working and still answers', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.userSpeechStarted();
    p.conversation.userPartial('and also the tests');
    expect(p.speech.calls.at(-1)).toBe('cancel barge_in');
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'progress', reason: 'barge_in' }),
    ]);
    expect(p.agent.signal.aborted).toBe(false);
    expect(p.conversation.usage().bargeIns).toBe(0);
    p.conversation.userSpeechDiscarded();
    p.agent.text('All green.');
    p.agent.done();
    await flushMicrotasks();
    expect(p.speech.calls.filter((c) => c.startsWith('append gen_2')).join('')).toContain('green');
  });

  it('the agent’s text cuts a line in progress and starts at once, never overlapping', async () => {
    const p = await committed();
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.agent.text('The build is green.');
    await flushMicrotasks();
    const at = p.speech.calls.indexOf('cancel superseded');
    expect(at).toBeGreaterThan(-1);
    expect(p.speech.calls.slice(at, at + 2)).toEqual(['cancel superseded', 'begin gen_2']);
  });

  it('a line about a turn that finishes without text is cut', async () => {
    const p = await committed();
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS);
    p.agent.done();
    await flushMicrotasks();
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'progress', reason: 'superseded' }),
    ]);
  });

  it('recognises natural stop phrasings, with the agent’s name, and nothing longer', () => {
    for (const text of [
      'Hermes, stop',
      'please stop',
      'No, cancel.',
      'okay just stop',
      'Hey Hermes, stop it please',
      'stop, please, stop',
      'Ok wait',
    ]) {
      expect(isStopRequest(text, 'Hermes'), text).toBe(true);
    }
    for (const text of [
      'stop the build after tests',
      'please',
      'Hermes',
      'no',
      'hey Hermes',
      'please please please please please please stop',
      'Hermes stop the deploy',
      'no wait for the tests',
    ]) {
      expect(isStopRequest(text, 'Hermes'), text).toBe(false);
    }
    expect(isStopRequest('Hermes, stop')).toBe(false);
    expect(isStopRequest('Laptop Claude, stop', 'Laptop Claude')).toBe(true);
  });

  for (const withTool of [false, true]) {
    it(`"Hermes, stop" in a long wait cancels the turn ${withTool ? 'with' : 'without'} tools and says "Okay, stopped."`, async () => {
      const p = await committed();
      if (withTool) p.agent.push(toolStart);
      await flushMicrotasks();
      p.scheduler.advance(withTool ? PROGRESS_LINE_AFTER_MS : GENERIC_PROGRESS_LINE_AFTER_MS);
      p.conversation.speechState('gen_1', 'playing');
      p.conversation.userSpeechStarted();
      p.conversation.userTurn('Hermes, stop.');
      await flushMicrotasks();
      expect(p.agent.signal.aborted).toBe(true);
      expect(p.adapter.cancelled).toEqual(['turn_1']);
      // The line was silenced first, then Twring said it stopped. The agent got nothing new.
      expect(p.speech.calls).toContain('cancel barge_in');
      expect(p.lines()).toEqual([
        `append gen_1 ${withTool ? 'Still working: running a command.' : GENERIC_PROGRESS_LINE}`,
        `append gen_2 ${STOPPED_LINE}`,
      ]);
      expect(STOPPED_LINE).toBe('Okay, stopped.');
      expect(p.adapter.channels).toHaveLength(1);
      expect(fields(p.logger, 'agent_stop_requested')).toEqual([
        expect.objectContaining({ turn_id: 'turn_1', working: true, tool_started: withTool }),
      ]);
      // Nothing more is said about a turn that is gone.
      p.scheduler.advance(60_000);
      expect(p.lines()).toHaveLength(2);
      expect(p.conversation.usage().turns).toBe(1);
    });
  }

  it('"stop" with nothing playing still cancels at once', async () => {
    const p = await committed();
    p.scheduler.advance(1_000);
    p.conversation.userTurn('please stop');
    await flushMicrotasks();
    expect(p.adapter.cancelled).toEqual(['turn_1']);
    expect(p.lines()).toEqual([`append gen_1 ${STOPPED_LINE}`]);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('a long sentence with a stop word is not a stop', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.conversation.userTurn('stop the build after tests');
    await flushMicrotasks();
    expect(p.adapter.cancelled).toEqual([]);
    expect(fields(p.logger, 'turn_queued')).toHaveLength(1);
  });

  it('the kill switch turns off both the tone and the lines', async () => {
    const p = await committed(presence({ presenceCues: false }));
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.scheduler.advance(120_000);
    expect(p.speech.tones).toBe(0);
    expect(p.lines()).toEqual([]);
    expect(p.logger.names()).not.toContain('progress_line');
  });

  it('says nothing during the hang-up linger', async () => {
    const p = await committed();
    p.agent.text('Bye now. [[hangup]]');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    expect(p.logger.names()).toContain('agent_hangup_requested');
    p.scheduler.advance(AGENT_HANGUP_LINGER_MS - 1);
    expect(p.lines()).toEqual([]);
    expect(p.speech.tones).toBe(0);
  });

  it('a queued turn handed off gets no tone and no line before its own long silence', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    await flushMicrotasks();
    p.scheduler.advance(500);
    p.conversation.userTurn('and the tests');
    p.scheduler.advance(200); // the first turn’s tone
    expect(p.speech.tones).toBe(1);
    p.agent.text('Built.');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    expect(p.adapter.channels).toHaveLength(2);
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS - 1);
    expect(p.speech.tones).toBe(1);
    expect(p.lines()).toEqual([]);
    p.scheduler.advance(1);
    expect(fields(p.logger, 'progress_line')).toEqual([
      expect.objectContaining({ turn_id: 'turn_2' }),
    ]);
  });

  it('an answered ring’s opening turn stays quiet for its first 2 s', async () => {
    const p = presence();
    p.conversation.openingTurn('Greet the owner.');
    await flushMicrotasks();
    p.scheduler.advance(OPENING_TURN_QUIET_MS);
    expect(p.lines()).toEqual([]);
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS - OPENING_TURN_QUIET_MS);
    expect(p.lines()).toHaveLength(1);
  });

  it('keeps per-turn timers bounded across a long wait', async () => {
    const p = await committed();
    p.agent.push(toolStart);
    await flushMicrotasks();
    for (let i = 0; i < 100; i += 1) {
      p.scheduler.advance(1_000);
      expect(p.conversation.retainedState().turnTimers).toBeLessThanOrEqual(5);
    }
  });
});

describe('ConversationController instant acknowledgement (ADR-032)', () => {
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  function ack(options: { acknowledge?: boolean; presenceCues?: boolean } = {}) {
    const adapter = new ScriptedAdapter();
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const sent: StatusMessage[] = [];
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: (message) => sent.push(message),
      wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0),
      presenceCues: options.presenceCues ?? true,
      acknowledge: options.acknowledge ?? true,
      agentName: 'Hermes',
    });
    const acks = () =>
      speech.calls.filter(
        (c) => c.startsWith('append ') && ACK_LINES.some((line) => c.endsWith(` ${line}`)),
      );
    return { adapter, speech, scheduler, logger, sent, conversation, acks };
  }

  async function said(p = ack(), text = 'check the build') {
    p.conversation.userSpeechStarted();
    p.conversation.userTurn(text);
    await flushMicrotasks();
    return { ...p, agent: p.adapter.channels.at(-1)! };
  }

  function finish(p: { conversation: ConversationController }, id: string): void {
    p.conversation.speechState(id, 'playing');
    p.conversation.speechState(id, 'finished');
  }

  it('names its number and keeps every line short, plain and different', () => {
    expect(ACK_LINE_AFTER_MS).toBe(1_500);
    expect(ACK_LINES.length).toBeGreaterThanOrEqual(3);
    expect(new Set(ACK_LINES).size).toBe(ACK_LINES.length);
    for (const line of ACK_LINES) {
      expect(line.split(' ').length, line).toBeLessThanOrEqual(4);
      // Letters only (no digits or markup a voice could misread), one sentence.
      expect(line, line).toMatch(/^[A-Z][a-z]*(,? [a-z]+)+\.$/);
      expect(line, line).not.toMatch(/\b(done|almost|finished|checking|looking)\b/i);
    }
    for (let n = 0; n < 20; n += 1) expect(ackLine(n + 1)).not.toBe(ackLine(n));
    expect(ackLine(0)).toBe(ACK_LINES[0]);
  });

  it('speaks one short line 2.5 s after the owner’s turn while the agent says nothing', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS - 1);
    expect(p.acks()).toEqual([]);
    p.scheduler.advance(1);
    expect(p.acks()).toEqual([`append gen_1 ${ACK_LINES[0]}`]);
    expect(p.speech.calls).toContain('end gen_1');
    expect(fields(p.logger, 'ack_line')).toEqual([expect.objectContaining({ turn_id: 'turn_1' })]);
    // On the call screen once it is heard, and only once.
    const lines = () => p.sent.filter((message) => message.type === 'agent_line');
    expect(lines()).toEqual([]);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'playing');
    expect(lines()).toEqual([expect.objectContaining({ line_id: 'gen_1', text: ACK_LINES[0] })]);
    // Twring's own words: never sent to the agent, never a turn.
    expect(p.adapter.channels).toHaveLength(1);
    expect(p.conversation.usage()).toMatchObject({ turns: 1, completed: 0, bargeIns: 0 });
  });

  it('stops the moment the agent’s first words arrive, and they play at once', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.agent.text('The build is green. ');
    await flushMicrotasks();
    const cut = p.speech.calls.indexOf('cancel superseded');
    expect(cut).toBeGreaterThan(-1);
    expect(p.speech.calls.indexOf('begin gen_2')).toBeGreaterThan(cut);
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'ack', reason: 'superseded' }),
    ]);
    expect(p.speech.calls.filter((c) => c.startsWith('append gen_2')).join('')).toContain(
      'build is green',
    );
  });

  it('says nothing when the agent answers first', async () => {
    const p = await said();
    p.scheduler.advance(1_000);
    p.agent.text('Sure. ');
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(p.acks()).toEqual([]);
    expect(p.logger.names()).not.toContain('ack_line');
  });

  it('still answers an agent that went straight to a tool without a word', async () => {
    const p = await said();
    p.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'search' });
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(p.acks()).toEqual([`append gen_1 ${ACK_LINES[0]}`]);
  });

  it('speaks once per turn, and the long-silence line still comes 12 s after it', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS);
    expect(p.speech.calls).toContain(`append gen_2 ${GENERIC_PROGRESS_LINE}`);
    finish(p, 'gen_2');
    p.scheduler.advance(60_000);
    expect(p.acks()).toEqual([`append gen_1 ${ACK_LINES[0]}`]);
    expect(fields(p.logger, 'ack_line')).toHaveLength(1);
  });

  it('never talks over the owner, and a missed moment is not made up later', async () => {
    const p = await said();
    p.scheduler.advance(1_000);
    p.conversation.userSpeechStarted();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.userSpeechDiscarded();
    p.scheduler.advance(2_000);
    expect(p.acks()).toEqual([]);
    expect(p.logger.names()).not.toContain('ack_line');
  });

  it('not for an answered ring’s opening turn', async () => {
    const p = ack();
    p.conversation.openingTurn('The owner answered; greet them.');
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
    expect(p.acks()).toEqual([]);
  });

  it('not for a queued turn: the owner already heard one for the turn it waited behind', async () => {
    const p = await said();
    p.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'search' });
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests');
    await flushMicrotasks();
    p.agent.push({ type: 'tool.end', tool_call_id: 't', status: 'success' });
    p.agent.done();
    await flushMicrotasks();
    expect(p.adapter.channels).toHaveLength(2);
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
    expect(p.acks()).toHaveLength(1);
  });

  it('a turn that takes in an acknowledged one is not acknowledged again', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests too');
    await flushMicrotasks();
    expect(p.logger.names()).toContain('turn_merged');
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
    expect(p.acks()).toHaveLength(1);
  });

  it('a turn that takes in one not acknowledged yet gets its line', async () => {
    const p = await said();
    p.scheduler.advance(1_000);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests too');
    await flushMicrotasks();
    expect(p.logger.names()).toContain('turn_merged');
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(p.acks()).toEqual([`append gen_1 ${ACK_LINES[0]}`]);
    expect(fields(p.logger, 'ack_line')).toEqual([expect.objectContaining({ turn_id: 'turn_2' })]);
  });

  it('varies the line from one turn to the next', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    // A slow answer: the next turn's wait is long enough for a line too.
    p.scheduler.advance(ACK_EXPECTED_WAIT_MS);
    p.agent.text('Green. ');
    p.agent.done();
    await flushMicrotasks();
    finish(p, 'gen_2');
    const next = await said(p, 'and the tests');
    next.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(next.acks()).toEqual([`append gen_1 ${ACK_LINES[0]}`, `append gen_3 ${ACK_LINES[1]}`]);
  });

  it('not while an approval waits for the owner’s answer', async () => {
    const p = await said();
    p.agent.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    finish(p, 'gen_1');
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
    expect(p.acks()).toEqual([]);
  });

  it('is off unless switched on, and off with presence cues', async () => {
    for (const options of [{ acknowledge: false }, { presenceCues: false }]) {
      const p = await said(ack(options));
      p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
      expect(p.acks(), JSON.stringify(options)).toEqual([]);
    }
  });
});

describe('ConversationController instant acknowledgement, review pass (ADR-032)', () => {
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  /** Records when each generation was said to start, as the pipeline times its first audio. */
  class TimedSpeech extends RecordingSpeech {
    readonly startedAt: (number | undefined)[] = [];
    override begin(committedAt?: number): string {
      this.startedAt.push(committedAt);
      return super.begin();
    }
  }

  async function said(text = 'check the build') {
    const adapter = new ScriptedAdapter();
    const speech = new TimedSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: () => undefined,
      wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0),
      presenceCues: true,
      acknowledge: true,
      agentName: 'Hermes',
    });
    scheduler.advance(10_000);
    conversation.userSpeechStarted();
    conversation.userTurn(text);
    await flushMicrotasks();
    const acks = () =>
      speech.calls.filter(
        (c) => c.startsWith('append ') && ACK_LINES.some((line) => c.endsWith(` ${line}`)),
      );
    return {
      adapter,
      speech,
      scheduler,
      logger,
      conversation,
      acks,
      agent: adapter.channels.at(-1)!,
    };
  }

  it('no line is a stop-talking phrase, so its echo cannot pass for the owner asking to wait', () => {
    for (const line of ACK_LINES) {
      for (const words of FLOOR_CONTROL_WORDS) {
        expect(line.toLowerCase(), line).not.toContain(words);
      }
    }
  });

  it('is timed from when it starts, not from the owner’s turn, so first-audio numbers stay the agent’s', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(p.speech.startedAt).toEqual([10_000 + ACK_LINE_FIRST_AFTER_MS]);
    expect(fields(p.logger, 'ack_line')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1', generation_id: 'gen_1' }),
    ]);
    p.agent.text('Green. ');
    await flushMicrotasks();
    // The agent's answer is still timed from the owner's turn.
    expect(p.speech.startedAt).toEqual([10_000 + ACK_LINE_FIRST_AFTER_MS, 10_000]);
  });

  it('its echo a moment after it ends is dropped, not taken as the owner talking', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    p.scheduler.advance(ECHO_FINISHED_TAIL_MS + 300);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn(ACK_LINES[0]!);
    await flushMicrotasks();
    expect(fields(p.logger, 'echo_rejected')).toEqual([
      expect.objectContaining({ phase: 'commit' }),
    ]);
    expect(p.adapter.channels).toHaveLength(1);
    expect(p.agent.signal.aborted).toBe(false);
    expect(p.logger.names()).not.toContain('agent_turn_superseded');
    // Well after the tail, the same words are the owner's.
    p.scheduler.advance(ECHO_TAIL_MS);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn(ACK_LINES[0]!);
    await flushMicrotasks();
    expect(p.adapter.channels).toHaveLength(2);
  });

  it('the owner talking over it stops it; the turn keeps working and still answers', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.userSpeechStarted();
    p.conversation.userPartial('and also the tests');
    expect(p.speech.calls.at(-1)).toBe('cancel barge_in');
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'ack', reason: 'barge_in' }),
    ]);
    expect(p.agent.signal.aborted).toBe(false);
    expect(p.conversation.usage().bargeIns).toBe(0);
    p.conversation.userSpeechDiscarded();
    p.agent.text('All green.');
    p.agent.done();
    await flushMicrotasks();
    expect(p.speech.calls.filter((c) => c.startsWith('append gen_2')).join('')).toContain('green');
  });

  it('logs how much of a cut line was heard', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.played.set('gen_1', 420);
    p.agent.text('Green. ');
    await flushMicrotasks();
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'ack', reason: 'superseded', played_ms: 420 }),
    ]);
  });

  it('a quick follow-up after an acknowledged, unanswered turn is not acknowledged again', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    p.scheduler.advance(ECHO_TAIL_MS + 1);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and tell me about the tests');
    await flushMicrotasks();
    expect(p.logger.names()).toContain('turn_merged');
    expect(p.adapter.channels).toHaveLength(2);
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS * 2);
    expect(p.acks()).toHaveLength(1);
  });
});

describe('ConversationController calmer lines (ADR-032 amendment, 2026-10-24)', () => {
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  async function said(text = 'check the build') {
    const adapter = new ScriptedAdapter();
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: () => undefined,
      wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0),
      presenceCues: true,
      acknowledge: true,
      agentName: 'Hermes',
    });
    conversation.userSpeechStarted();
    conversation.userTurn(text);
    await flushMicrotasks();
    const lines = () =>
      speech.calls.filter((c) => /^append gen_\d+ (Still working|Okay, one moment)/.test(c));
    return { adapter, speech, scheduler, logger, conversation, lines, agent: adapter.channels[0]! };
  }

  function finish(p: { conversation: ConversationController }, id: string): void {
    p.conversation.speechState(id, 'playing');
    p.conversation.speechState(id, 'finished');
  }

  it('names its numbers', () => {
    expect(GENERIC_PROGRESS_LINE_AFTER_MS).toBe(12_000);
    expect(CUE_FINISH_GRACE_MS).toBe(500);
  });

  it('after "one moment", no "Still working on it" follows until a long silence', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual(['append gen_1 Okay, one moment.']);
    // Counted from the end of "one moment" (it ended at once here).
    p.scheduler.advance(GENERIC_PROGRESS_LINE_AFTER_MS - PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual([
      'append gen_1 Okay, one moment.',
      `append gen_2 ${GENERIC_PROGRESS_LINE}`,
    ]);
  });

  it('a real activity is still said, 4 s after "one moment" ends', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'shell.exec',
      display_label: 'Running a command…',
    });
    await flushMicrotasks();
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS);
    expect(p.lines()).toEqual([
      'append gen_1 Okay, one moment.',
      'append gen_2 Still working: running a command.',
    ]);
  });

  it('an activity that starts after 4 s is said as soon as it starts', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    finish(p, 'gen_1');
    p.scheduler.advance(4_500);
    expect(p.lines()).toHaveLength(1);
    p.agent.push({ type: 'activity', label: 'Reading the logs' });
    await flushMicrotasks();
    p.scheduler.advance(0);
    expect(p.lines().at(-1)).toBe('append gen_2 Still working: reading the logs.');
  });

  it('a line that is nearly done finishes, then the answer starts at once', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.totals.set('gen_1', 1_000);
    p.speech.played.set('gen_1', 1_000 - CUE_FINISH_GRACE_MS + 100);
    p.agent.text('The build is green. ');
    await flushMicrotasks();
    expect(p.speech.calls).not.toContain('cancel superseded');
    expect(p.speech.calls).not.toContain('begin gen_2');
    p.conversation.speechState('gen_1', 'finished');
    expect(p.speech.calls).toContain('begin gen_2');
    expect(p.speech.calls.filter((c) => c.startsWith('append gen_2')).join('')).toContain(
      'build is green',
    );
    expect(fields(p.logger, 'presence_cue_cut')).toEqual([]);
  });

  it('a line far from done is still cut by the answer', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.totals.set('gen_1', 1_000);
    p.speech.played.set('gen_1', 200);
    p.agent.text('The build is green. ');
    await flushMicrotasks();
    expect(p.speech.calls).toContain('cancel superseded');
    expect(p.speech.calls).toContain('begin gen_2');
  });

  it('the answer never waits long: a line that does not report its end is cut', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.totals.set('gen_1', 1_000);
    p.speech.played.set('gen_1', 900);
    p.agent.text('The build is green. ');
    await flushMicrotasks();
    expect(p.speech.calls).not.toContain('begin gen_2');
    p.scheduler.advance(CUE_FINISH_GRACE_MS + 200);
    expect(p.speech.calls).toContain('cancel superseded');
    expect(p.speech.calls).toContain('begin gen_2');
  });

  it('an agent that finishes while the line ends still gets its answer heard', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.totals.set('gen_1', 1_000);
    p.speech.played.set('gen_1', 800);
    p.agent.text('Green. ');
    p.agent.done();
    await flushMicrotasks();
    expect(p.speech.calls).not.toContain('begin gen_2');
    p.conversation.speechState('gen_1', 'finished');
    expect(p.speech.calls.filter((c) => c.startsWith('append gen_2')).join('')).toContain('Green');
    finish(p, 'gen_2');
    expect(p.conversation.usage()).toMatchObject({ completed: 1 });
  });

  it('an approval question asked while the answer waits is heard in full, never cut', async () => {
    const p = await said();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.conversation.speechState('gen_1', 'playing');
    p.speech.totals.set('gen_1', 1_000);
    p.speech.played.set('gen_1', 800);
    p.agent.text('I need to run this. ');
    await flushMicrotasks();
    p.agent.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'run_command',
      title: 'Run the tests',
    });
    await flushMicrotasks();
    const prompt = p.speech.calls.find((c) => c.startsWith('append gen_2'))!;
    expect(prompt).toContain('Say yes or no');
    p.scheduler.advance(CUE_FINISH_GRACE_MS + 500);
    expect(fields(p.logger, 'presence_cue_cut').map((f) => f.kind)).toEqual(['ack']);
    // The question replaced the preamble, as it cuts an agent's speech that is already playing.
    expect(p.speech.calls.join(' ')).not.toContain('I need to run this');
  });

  it('after "one moment", a line about a real activity waits 4 s from the end of it', async () => {
    const p = await said();
    p.agent.push({
      type: 'tool.start',
      tool_call_id: 't',
      tool_name: 'shell.exec',
      display_label: 'Running a command…',
    });
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    p.scheduler.advance(1_000);
    finish(p, 'gen_1'); // the line ends 2.5 s after the turn
    p.scheduler.advance(PROGRESS_LINE_AFTER_MS - 1);
    expect(p.lines()).toEqual(['append gen_1 Okay, one moment.']);
    p.scheduler.advance(1);
    expect(p.lines().at(-1)).toBe('append gen_2 Still working: running a command.');
  });
});

describe('ConversationController in the owner’s language', () => {
  it('speaks the Hindi acknowledgement and approval prompt, and takes a Hindi yes', async () => {
    const adapter = new ScriptedAdapter();
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger: recordingLogger(),
      send: () => undefined,
      wallClock: () => Date.UTC(2026, 8, 26, 12, 0, 0) + scheduler.now(),
      presenceCues: true,
      acknowledge: true,
      agentName: 'Hermes',
      language: 'hi',
    });
    conversation.userSpeechStarted();
    conversation.userTurn('बिल्ड देखो');
    await flushMicrotasks();
    scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(speech.calls).toContain(`append gen_1 ${LINES.hi.ack[0]}`);
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_hi',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    expect(speech.calls.join(' ')).toContain(LINES.hi.approvalPrompt('Hermes', 'delete_files'));
    hearQuestion({ conversation, scheduler, speech });
    conversation.userSpeechStarted();
    conversation.userTurn('हाँ जी');
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_hi', decision: 'approve' }]);
    conversation.close();
  });
});

describe('ConversationController acknowledgement only for a long wait (ADR-032 amendment, 2026-11-23)', () => {
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  function call() {
    const adapter = new ScriptedAdapter();
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: () => undefined,
      wallClock: () => Date.UTC(2026, 10, 23, 12, 0, 0),
      presenceCues: true,
      acknowledge: true,
      agentName: 'Hermes',
    });
    const acks = () =>
      speech.calls.filter(
        (c) => c.startsWith('append ') && ACK_LINES.some((line) => c.endsWith(` ${line}`)),
      );
    return { adapter, speech, scheduler, logger, conversation, acks };
  }

  /** Every generation begun so far plays to its end. */
  function playAll(p: ReturnType<typeof call>): void {
    for (const c of p.speech.calls) {
      if (!c.startsWith('end ')) continue;
      p.conversation.speechState(c.slice(4), 'playing');
      p.conversation.speechState(c.slice(4), 'finished');
    }
  }

  /** One owner turn the agent answers after `afterMs`; every line it caused plays to the end. */
  async function turn(p: ReturnType<typeof call>, afterMs: number): Promise<void> {
    p.conversation.userSpeechStarted();
    p.conversation.userTurn(`question ${p.adapter.channels.length + 1}`);
    await flushMicrotasks();
    p.scheduler.advance(afterMs);
    const agent = p.adapter.channels.at(-1)!;
    agent.text('Here it is.');
    agent.done();
    await flushMicrotasks();
    playAll(p);
    p.scheduler.advance(10_000);
  }

  it('names its numbers, and the expected wait is the median', () => {
    expect(ACK_LINE_FIRST_AFTER_MS).toBe(2_500);
    expect(ACK_EXPECTED_WAIT_MS).toBe(4_000);
    expect(expectedWaitMs([])).toBeUndefined();
    expect(expectedWaitMs([6_000])).toBe(6_000);
    expect(expectedWaitMs([1_000, 9_000])).toBe(5_000);
    expect(expectedWaitMs([9_000, 1_000, 2_000])).toBe(2_000);
  });

  it('the first turn of a call is acknowledged at 2.5 s, not 1.5 s; the tone still comes first', async () => {
    const p = call();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('check the build');
    await flushMicrotasks();
    p.scheduler.advance(PRESENCE_TONE_AFTER_MS);
    expect(p.logger.names()).toContain('presence_tone');
    p.scheduler.advance(ACK_LINE_AFTER_MS - PRESENCE_TONE_AFTER_MS);
    expect(p.acks()).toEqual([]);
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS - ACK_LINE_AFTER_MS - 1);
    expect(p.acks()).toEqual([]);
    p.scheduler.advance(1);
    expect(p.acks()).toHaveLength(1);
  });

  it('after quick answers the next turn gets no line, says why, and still gets its tone', async () => {
    const p = call();
    await turn(p, 1_000);
    await turn(p, 2_000);
    const before = p.acks().length;
    const tones = fields(p.logger, 'presence_tone').length;
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests');
    await flushMicrotasks();
    expect(fields(p.logger, 'ack_skipped')).toEqual([
      expect.objectContaining({ turn_id: 'turn_2', expected_ms: 1_000 }),
      expect.objectContaining({ turn_id: 'turn_3', expected_ms: 1_500 }),
    ]);
    p.scheduler.advance(30_000);
    expect(p.acks()).toHaveLength(before);
    expect(fields(p.logger, 'presence_tone')).toHaveLength(tones + 1);
  });

  it('after slow answers the next turn is acknowledged at 1.5 s', async () => {
    const p = call();
    await turn(p, 6_000);
    const before = p.acks().length;
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests');
    await flushMicrotasks();
    p.scheduler.advance(ACK_LINE_AFTER_MS - 1);
    expect(p.acks()).toHaveLength(before);
    p.scheduler.advance(1);
    expect(p.acks()).toHaveLength(before + 1);
    expect(p.logger.names()).not.toContain('ack_skipped');
  });

  it('a ring opening line spoken by Twring is not counted as a 0 ms agent answer', async () => {
    const p = call();
    p.conversation.openingTurn('[The owner answered your call.]', 'The build failed.');
    await flushMicrotasks();
    p.adapter.channels[0]!.done();
    await flushMicrotasks();
    playAll(p);
    p.scheduler.advance(10_000);
    await turn(p, 6_000);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and the tests');
    await flushMicrotasks();
    // Only the 6 s answer was measured: the next turn is acknowledged, not skipped.
    expect(p.logger.names()).not.toContain('ack_skipped');
  });

  it('a turn that never gave text is not counted', async () => {
    const p = call();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('one');
    await flushMicrotasks();
    p.adapter.channels[0]!.fail(new Error('socket reset'));
    await flushMicrotasks();
    playAll(p);
    p.scheduler.advance(10_000);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('two');
    await flushMicrotasks();
    expect(p.logger.names()).not.toContain('ack_skipped');
    const before = p.acks().length;
    p.scheduler.advance(ACK_LINE_FIRST_AFTER_MS);
    expect(p.acks()).toHaveLength(before + 1);
  });
});

describe('ConversationController an answer that breaks off', () => {
  const fields = (logger: ReturnType<typeof recordingLogger>, event: string) =>
    logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);

  async function answering() {
    const adapter = new ScriptedAdapter();
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const logger = recordingLogger();
    const sent: StatusMessage[] = [];
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger,
      send: (message) => sent.push(message),
      wallClock: () => Date.UTC(2026, 10, 23, 12, 0, 0),
      agentName: 'Hermes',
    });
    conversation.userSpeechStarted();
    conversation.userTurn('tell me about the build');
    await flushMicrotasks();
    return { adapter, speech, scheduler, logger, sent, conversation, agent: adapter.channels[0]! };
  }

  const broken = (speech: RecordingSpeech) =>
    speech.calls.filter((c) => c.endsWith(` ${LINES.en.replyBroken}`));

  it('says the rest was lost once the spoken part has played', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places. The first is ');
    await flushMicrotasks();
    p.agent.fail(new Error('socket reset'));
    await flushMicrotasks();
    expect(fields(p.logger, 'agent_reply_broken')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1' }),
    ]);
    // Not over the part still playing.
    expect(broken(p.speech)).toEqual([]);
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    expect(broken(p.speech)).toEqual([`append gen_2 ${LINES.en.replyBroken}`]);
    expect(p.speech.calls).toContain('end gen_2');
    // Its text stays on the call screen: the line does not take its place.
    p.conversation.speechState('gen_2', 'playing');
    expect(p.sent.some((message) => message.type === 'agent_line')).toBe(false);
    // Twring's own words: never sent to the agent.
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('says it too when Twring times the agent out after part of an answer', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places. The first is ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.scheduler.advance(AGENT_TIMEOUTS.idleMs);
    await flushMicrotasks();
    expect(p.logger.names()).toContain('agent_timeout');
    expect(fields(p.logger, 'agent_reply_broken')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1' }),
    ]);
    expect(broken(p.speech)).toEqual([]);
    p.conversation.speechState('gen_1', 'finished');
    expect(broken(p.speech)).toEqual([`append gen_2 ${LINES.en.replyBroken}`]);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('has a line in every language, none of them a stop-talking phrase', () => {
    for (const language of Object.keys(LINES) as (keyof typeof LINES)[]) {
      const { replyBroken, noAnswer, agentFailed } = LINES[language];
      for (const line of [replyBroken, noAnswer, agentFailed]) {
        expect(line.length, language).toBeGreaterThan(0);
        for (const words of FLOOR_CONTROL_WORDS) {
          expect(line.toLowerCase(), language).not.toContain(words);
        }
      }
    }
  });

  it('not when the agent failed before any answer: that has its own line', async () => {
    const p = await answering();
    p.agent.fail(new Error('socket reset'));
    await flushMicrotasks();
    p.scheduler.advance(10_000);
    expect(broken(p.speech)).toEqual([]);
    expect(p.logger.names()).not.toContain('agent_reply_broken');
  });

  it('not when the owner talked over the answer', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places. The first is ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.userSpeechStarted();
    p.conversation.userPartial('wait what about the tests');
    p.scheduler.advance(2_000);
    p.agent.fail(new Error('socket reset'));
    await flushMicrotasks();
    p.scheduler.advance(10_000);
    expect(broken(p.speech)).toEqual([]);
  });

  it('says it when the voice lost the end of an answer the owner was hearing', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places. The first is the linker.');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    expect(broken(p.speech)).toEqual([]);
    p.conversation.speechState('gen_1', 'failed', true);
    expect(broken(p.speech)).toEqual([`append gen_2 ${LINES.en.replyBroken}`]);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('not for a voice failure before anything was heard', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places.');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'failed');
    p.scheduler.advance(10_000);
    expect(broken(p.speech)).toEqual([]);
  });

  it('not for a voice failure while the owner is talking', async () => {
    const p = await answering();
    p.agent.text('The build failed in two places. The first is the linker.');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.userSpeechStarted();
    p.conversation.speechState('gen_1', 'failed', true);
    p.scheduler.advance(10_000);
    expect(broken(p.speech)).toEqual([]);
  });
});

// Production, 2026-12-25: the agent sent nothing for 20 s, Twring gave up with only a notice on the
// screen, and the caller sat in silence for 100 s before hanging up.
describe('ConversationController an agent that never answers', () => {
  const unanswered = (speech: RecordingSpeech) =>
    speech.calls.filter((c) => c.startsWith('append ') && c.endsWith(` ${LINES.en.noAnswer}`));

  async function asked() {
    const p = setup();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('tell me about the build');
    await flushMicrotasks();
    return { ...p, agent: p.adapter.channels[0]! };
  }
  const giveUp = async (
    p: { scheduler: ManualScheduler },
    ms: number = AGENT_TIMEOUTS.firstEventMs,
  ) => {
    p.scheduler.advance(ms);
    await flushMicrotasks();
  };

  it('says so aloud, once, and never to the agent', async () => {
    const p = await asked();
    await giveUp(p);
    expect(p.of('notice').map((n) => n.code)).toEqual(['agent_timeout']);
    expect(unanswered(p.speech)).toHaveLength(1);
    await giveUp(p, 120_000);
    expect(unanswered(p.speech)).toHaveLength(1);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('says so when the agent worked on something and then went quiet', async () => {
    const p = await asked();
    p.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'Bash' });
    await flushMicrotasks();
    await giveUp(p, AGENT_TIMEOUTS.idleMs);
    expect(unanswered(p.speech)).toHaveLength(1);
  });

  it('the caller can ask again, and the answer plays', async () => {
    const p = await asked();
    await giveUp(p);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    expect(p.adapter.channels).toHaveLength(2);
    p.adapter.channels[1]!.text('They pass. ');
    await flushMicrotasks();
    expect(p.speech.calls.some((c) => c.endsWith(' They pass. '))).toBe(true);
  });

  it('not over the caller, who is already talking', async () => {
    const p = await asked();
    p.scheduler.advance(AGENT_TIMEOUTS.firstEventMs - 100);
    p.conversation.userSpeechStarted();
    await giveUp(p, 100);
    expect(p.of('notice').map((n) => n.code)).toEqual(['agent_timeout']);
    expect(unanswered(p.speech)).toEqual([]);
  });

  it('not after part of an answer: that has its own line', async () => {
    const p = await asked();
    p.agent.text('The first is ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    await giveUp(p, AGENT_TIMEOUTS.idleMs);
    p.conversation.speechState('gen_1', 'finished');
    expect(unanswered(p.speech)).toEqual([]);
  });

  it('not when the call has ended', async () => {
    const p = await asked();
    p.conversation.close();
    await giveUp(p);
    expect(unanswered(p.speech)).toEqual([]);
  });
});

// Production, 16 to 27 December 2026: 43 agent errors before any words, none followed by speech. One
// caller asked four times, heard nothing, and rated the call 1 star: "Did nothing no answers".
describe('ConversationController an agent that fails before any words', () => {
  const said = (speech: RecordingSpeech, line: string) =>
    speech.calls.filter((c) => c.startsWith('append ') && c.endsWith(` ${line}`));
  const failedLine = (speech: RecordingSpeech) => said(speech, LINES.en.agentFailed);

  async function asked() {
    const p = setup();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('tell me about the build');
    await flushMicrotasks();
    return { ...p, agent: p.adapter.channels[0]! };
  }

  it.each([
    [
      'an error event',
      (a: ScriptedAdapter['channels'][0]) => a.push({ type: 'error', code: 'agent_failed' }),
    ],
    [
      'done as failed',
      (a: ScriptedAdapter['channels'][0]) => a.push({ type: 'done', status: 'failed' }),
    ],
    ['a stream that ends early', (a: ScriptedAdapter['channels'][0]) => a.end()],
    [
      'a stream that breaks',
      (a: ScriptedAdapter['channels'][0]) => a.fail(new Error('socket reset')),
    ],
  ] as const)('says so aloud, once, after %s', async (_name, fail) => {
    const p = await asked();
    fail(p.agent);
    await flushMicrotasks();
    expect(p.of('notice').map((n) => n.code)).toEqual(['agent_failed']);
    expect(failedLine(p.speech)).toHaveLength(1);
    expect(said(p.speech, LINES.en.noAnswer)).toEqual([]);
    const lines = p.logger.events.map((e) => e.fields);
    expect(lines.filter((f) => f.event === 'no_answer_line')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1', reason: 'failed' }),
    ]);
    p.scheduler.advance(120_000);
    await flushMicrotasks();
    expect(failedLine(p.speech)).toHaveLength(1);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('says so each time the caller asks and it fails again', async () => {
    const p = await asked();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    p.adapter.channels[1]!.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toHaveLength(2);
  });

  it('not over the caller, who is already talking, nor after their next words', async () => {
    const p = await asked();
    p.conversation.userSpeechStarted();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(p.of('notice').map((n) => n.code)).toEqual(['agent_failed']);
    expect(failedLine(p.speech)).toEqual([]);
    p.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    p.adapter.channels[1]!.text('They pass. ');
    p.adapter.channels[1]!.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'finished');
    expect(failedLine(p.speech)).toEqual([]);
  });

  it('waits out a noise at the moment of the failure', async () => {
    const p = await asked();
    p.conversation.userSpeechStarted();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toEqual([]);
    p.conversation.userSpeechDiscarded();
    expect(failedLine(p.speech)).toHaveLength(1);
    p.conversation.userSpeechStarted();
    p.conversation.userSpeechDiscarded();
    expect(failedLine(p.speech)).toHaveLength(1);
  });

  it('is dropped by any words, even ones that never become a turn', async () => {
    const p = setup(undefined, undefined, undefined, { shortTurnHoldMs: 800 });
    p.conversation.userTurn('tell me about the build');
    await flushMicrotasks();
    p.conversation.userSpeechStarted();
    p.adapter.channels[0]!.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    p.conversation.userTurn('hello');
    p.conversation.userTurn('stop');
    p.scheduler.advance(30_000);
    p.conversation.userSpeechStarted();
    p.conversation.userSpeechDiscarded();
    expect(failedLine(p.speech)).toEqual([]);
    expect(p.adapter.channels).toHaveLength(1);
  });

  it('waits for a Twring notice that is playing instead of cutting it', async () => {
    const p = await asked();
    expect(p.conversation.sayNotice('minuteLeft')).toBe(true);
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toEqual([]);
    p.conversation.speechState('gen_1', 'finished');
    expect(failedLine(p.speech)).toHaveLength(1);
  });

  it.each(['voice', 'tap', 'timeout'] as const)(
    'not after a request refused by %s: the caller has already heard "no"',
    async (by) => {
      const p = await asked();
      p.agent.push({
        type: 'approval.required',
        approval_id: 'apr_1',
        action: 'delete_files',
        title: 'Delete files',
      });
      await flushMicrotasks();
      expect(p.conversation.resolveApproval('apr_1', 'deny', by)).toBe(true);
      p.agent.push({ type: 'error', code: 'agent_failed' });
      await flushMicrotasks();
      p.scheduler.advance(10_000);
      expect(failedLine(p.speech)).toEqual([]);
    },
  );

  it('says so when the agent fails while its own request is still open', async () => {
    const p = await asked();
    p.agent.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toHaveLength(1);
  });

  it('text that only the screen shows still counts as silence', async () => {
    const p = await asked();
    p.agent.text('**');
    await flushMicrotasks();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toHaveLength(1);
  });

  it('a first word still held back when the agent fails counts as part of an answer', async () => {
    const p = await asked();
    p.agent.text('Sure');
    await flushMicrotasks();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.speechState('gen_1', 'finished');
    expect(failedLine(p.speech)).toEqual([]);
    expect(said(p.speech, LINES.en.replyBroken)).toHaveLength(1);
  });

  it('not when the agent asked to hang up', async () => {
    const p = await asked();
    p.agent.text('[[hangup]]');
    await flushMicrotasks();
    p.agent.end();
    await flushMicrotasks();
    expect(failedLine(p.speech)).toEqual([]);
  });

  it('not after part of an answer: that has its own line', async () => {
    const p = await asked();
    p.agent.text('The first is ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'finished');
    expect(failedLine(p.speech)).toEqual([]);
    expect(said(p.speech, LINES.en.replyBroken)).toHaveLength(1);
  });

  it('not when the call has ended', async () => {
    const p = await asked();
    p.conversation.close();
    p.agent.push({ type: 'error', code: 'agent_failed' });
    await flushMicrotasks();
    expect(failedLine(p.speech)).toEqual([]);
  });
});

// The caller hears why, when a stable code says so, and never the agent's own words.
describe('ConversationController an agent that fails for a known reason', () => {
  const REASONS = agentFailureReasonSchema.options;
  const ENGLISH = new Set<string>([
    ...REASONS.map((reason) => LINES.en.failed[reason]),
    LINES.en.agentFailed,
    LINES.en.replyBroken,
    LINES.en.noAnswer,
  ]);
  /** Every failure line spoken, in order. */
  const failures = (speech: RecordingSpeech, lines: ReadonlySet<string> = ENGLISH) =>
    speech.calls.flatMap((c) => {
      const text = /^append \S+ (.*)$/s.exec(c)?.[1];
      return text !== undefined && lines.has(text) ? [text] : [];
    });
  const { failed } = LINES.en;

  async function asked(
    options: { onComputer?: boolean; extra?: Parameters<typeof setup>[3] } = {},
  ) {
    const adapter = new ScriptedAdapter();
    if (options.onComputer ?? true) adapter.name = 'cord-connector';
    const p = setup(adapter, undefined, undefined, options.extra);
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('tell me about the build');
    await flushMicrotasks();
    return { ...p, agent: p.adapter.channels[0]! };
  }
  const fail = async (agent: ScriptedAdapter['channels'][0], code: string) => {
    agent.push({ type: 'error', code });
    await flushMicrotasks();
  };

  it.each([
    ['agent_signed_out', 'sign_in_expired'],
    ['agent_usage_limit', 'usage_limit'],
    ['agent_unavailable', 'agent_not_running'],
    ['agent_provider_error', 'provider_error'],
  ] as const)('%s: says so once, and tells the phone', async (code, reason) => {
    for (const language of ['en', 'ta'] as const) {
      const p = await asked();
      p.conversation.setLanguage(language);
      await fail(p.agent, code);
      p.scheduler.advance(120_000);
      await flushMicrotasks();
      const lines = LINES[language];
      const all = new Set([...Object.values(lines.failed), lines.agentFailed, lines.replyBroken]);
      expect(failures(p.speech, all)).toEqual([lines.failed[reason]]);
      expect(p.of('notice')).toEqual([
        { v: 1, type: 'notice', call_id: CALL_ID, code: 'agent_failed', reason },
      ]);
      expect(p.logger.events.map((e) => e.fields)).toContainEqual(
        expect.objectContaining({ event: 'no_answer_line', reason: 'failed', why: reason }),
      );
    }
  });

  it.each([
    'agent_failed',
    'agent_key_missing',
    'constructor',
    'key sk-123 refused by example.com',
  ])('an unknown code (%s) keeps the general line, and its text goes nowhere', async (code) => {
    const p = await asked();
    await fail(p.agent, code);
    expect(failures(p.speech)).toEqual([LINES.en.agentFailed]);
    expect(p.of('notice')).toEqual([
      { v: 1, type: 'notice', call_id: CALL_ID, code: 'agent_failed' },
    ]);
    if (code.includes(' '))
      expect(p.speech.calls.join() + JSON.stringify(p.sent)).not.toContain(code);
  });

  it.each([
    ['connection_lost', 'computer_offline', 'agent_unreachable'],
    ['agent_offline', 'computer_offline', 'agent_unreachable'],
  ] as const)('the computer going away (%s) is named, once', async (code, reason, notice) => {
    const p = await asked();
    p.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'Bash' });
    p.agent.fail(new AdapterError(code));
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([failed[reason]]);
    expect(p.of('notice')).toEqual([expect.objectContaining({ code: notice, reason })]);
    // The phone rejoins, and the computer is back: the old failure is not said again.
    p.conversation.speechState('gen_1', 'finished');
    p.conversation.callerBack();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    p.adapter.channels[1]!.text('They pass. ');
    p.adapter.channels[1]!.done();
    await flushMicrotasks();
    expect(failures(p.speech)).toHaveLength(1);
    expect(p.of('notice')).toHaveLength(1);
  });

  it('a computer that cannot be reached for a later turn keeps the unreachable notice', async () => {
    const p = await asked();
    p.agent.text('Done. ');
    p.agent.done();
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'finished');
    p.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    p.adapter.channels[1]!.fail(new AdapterError('connection_failed'));
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([failed.computer_offline]);
    expect(p.of('notice')).toEqual([
      expect.objectContaining({ code: 'agent_unreachable', reason: 'computer_offline' }),
    ]);
  });

  it('someone the agent is shared with hears nothing about "your computer"', async () => {
    const { usage_limit, provider_error } = failed;
    for (const [code, line] of [
      ['agent_signed_out', LINES.en.agentFailed],
      ['agent_unavailable', LINES.en.agentFailed],
      ['agent_usage_limit', usage_limit],
      ['agent_provider_error', provider_error],
    ] as const) {
      const p = await asked({ extra: { sharedAgent: true } });
      await fail(p.agent, code);
      expect(failures(p.speech)).toEqual([line]);
      expect(line).not.toMatch(/computer/);
    }
    const p = await asked({ extra: { sharedAgent: true } });
    p.agent.fail(new AdapterError('connection_lost'));
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([LINES.en.agentFailed]);
    expect(p.of('notice')[0]).not.toHaveProperty('reason');
  });

  it('an agent whose computer no longer offers it gets the general line', async () => {
    const p = await asked();
    p.agent.fail(new AdapterError('agent_not_on_computer'));
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([LINES.en.agentFailed]);
  });

  it('an agent elsewhere is never said to be on the computer', async () => {
    for (const code of ['agent_signed_out', 'agent_unavailable']) {
      const p = await asked({ onComputer: false });
      await fail(p.agent, code);
      expect(failures(p.speech)).toEqual([LINES.en.agentFailed]);
    }
    const p = await asked({ onComputer: false });
    p.agent.fail(new AdapterError('connection_lost'));
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([LINES.en.agentFailed]);
    expect(p.of('notice')[0]).not.toHaveProperty('reason');
  });

  it('after part of the answer, the reason comes in place of "I lost the rest"', async () => {
    const p = await asked();
    p.agent.text('The first is ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    await fail(p.agent, 'agent_usage_limit');
    expect(failures(p.speech)).toEqual([]);
    p.conversation.speechState('gen_1', 'finished');
    p.scheduler.advance(120_000);
    expect(failures(p.speech)).toEqual([failed.usage_limit]);
  });

  it.each([
    ['agent_usage_limit', LINES.en.failed.usage_limit],
    ['agent_failed', LINES.en.replyBroken],
  ])(
    'part of the answer, then a noise as it ends (%s): the line waits it out',
    async (code, line) => {
      const p = await asked();
      p.agent.text('The first is ');
      await flushMicrotasks();
      p.conversation.speechState('gen_1', 'playing');
      await fail(p.agent, code);
      p.conversation.userSpeechStarted();
      p.conversation.speechState('gen_1', 'finished');
      expect(failures(p.speech)).toEqual([]);
      p.conversation.userSpeechDiscarded();
      expect(failures(p.speech)).toEqual([line]);
    },
  );

  it('waits out a noise, and the next words drop it', async () => {
    const noise = await asked();
    noise.conversation.userSpeechStarted();
    await fail(noise.agent, 'agent_usage_limit');
    expect(failures(noise.speech)).toEqual([]);
    noise.conversation.userSpeechDiscarded();
    expect(failures(noise.speech)).toEqual([failed.usage_limit]);

    const words = await asked();
    words.conversation.userSpeechStarted();
    await fail(words.agent, 'agent_usage_limit');
    words.conversation.userTurn('what about the tests');
    await flushMicrotasks();
    expect(failures(words.speech)).toEqual([]);
    expect(words.adapter.channels).toHaveLength(2);
  });

  it('a barge-in on the answer: nothing over the caller, and their words go on', async () => {
    const p = await asked();
    p.agent.text('The first is a long one ');
    await flushMicrotasks();
    p.conversation.speechState('gen_1', 'playing');
    p.conversation.userSpeechStarted();
    p.conversation.userPartial('what about the weather');
    await fail(p.agent, 'agent_usage_limit');
    p.conversation.userTurn('what about the weather');
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([]);
    expect(p.adapter.channels).toHaveLength(2);
    // The same limit again: said now, once.
    await fail(p.adapter.channels[1]!, 'agent_usage_limit');
    expect(failures(p.speech)).toEqual([failed.usage_limit]);
  });

  it('words queued behind the failing turn are sent, without a line in between', async () => {
    const p = await asked();
    p.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'Bash' });
    await flushMicrotasks();
    p.conversation.userSpeechStarted();
    p.conversation.userTurn('and what is the weather');
    await flushMicrotasks();
    expect(p.adapter.channels).toHaveLength(1);
    await fail(p.agent, 'agent_provider_error');
    expect(failures(p.speech)).toEqual([]);
    expect(p.adapter.channels).toHaveLength(2);
    await fail(p.adapter.channels[1]!, 'agent_provider_error');
    expect(failures(p.speech)).toEqual([failed.provider_error]);
  });

  it('while its own request is open: the request is closed, then one line', async () => {
    const p = await asked();
    p.agent.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    await fail(p.agent, 'agent_signed_out');
    expect(p.of('approval_resolved')).toEqual([
      expect.objectContaining({ approval_id: 'apr_1', decision: 'deny' }),
    ]);
    p.scheduler.advance(120_000);
    expect(failures(p.speech)).toEqual([failed.sign_in_expired]);
  });

  it('a timeout keeps its own line', async () => {
    const p = await asked();
    p.scheduler.advance(AGENT_TIMEOUTS.firstEventMs);
    await flushMicrotasks();
    expect(failures(p.speech)).toEqual([LINES.en.noAnswer]);
    expect(p.of('notice')[0]).not.toHaveProperty('reason');
  });

  it.each(REASONS)('the echo of the %s line is not a turn, in any language', async (reason) => {
    const code = {
      sign_in_expired: 'agent_signed_out',
      usage_limit: 'agent_usage_limit',
      agent_not_running: 'agent_unavailable',
      provider_error: 'agent_provider_error',
      computer_offline: 'connection_lost',
    }[reason];
    for (const language of Object.keys(LINES) as (keyof typeof LINES)[]) {
      const p = await asked();
      p.conversation.setLanguage(language);
      await fail(p.agent, code);
      const id = `gen_${p.speech.calls.filter((c) => c.startsWith('begin')).length}`;
      p.conversation.speechState(id, 'playing');
      p.speech.totals.set(id, 5_000);
      const line = LINES[language].failed[reason];
      p.conversation.userSpeechStarted();
      // The phone's speaker is heard as it plays, and all of it is taken for the caller's words.
      for (let played = 500; played <= 5_000; played += 500) {
        p.speech.played.set(id, played);
        p.scheduler.advance(500);
        const heard = line.slice(0, Math.floor((line.length * played) / 5_000));
        // Whole words only, as speech recognition gives them (Japanese has no spaces).
        p.conversation.userPartial(heard.replace(language === 'ja' ? /[A-Z]+$/ : /\S*$/, ''));
      }
      p.conversation.userTurn(line);
      await flushMicrotasks();
      expect(p.adapter.channels, `${language}: ${line}`).toHaveLength(1);
    }
  });

  it('twenty failures in a row: one line each, never two at once', async () => {
    const p = await asked();
    for (let i = 0; i < 20; i += 1) {
      await fail(p.adapter.channels[i]!, i % 2 === 0 ? 'agent_usage_limit' : 'agent_failed');
      expect(failures(p.speech)).toHaveLength(i + 1);
      p.conversation.speechState(`gen_${i + 1}`, 'playing');
      p.conversation.speechState(`gen_${i + 1}`, 'finished');
      p.scheduler.advance(10_000);
      p.conversation.userSpeechStarted();
      p.conversation.userTurn(`please try number ${i} again`);
      await flushMicrotasks();
    }
    expect(p.speech.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
  });
});

describe('captions in step with speech (ADR-050)', () => {
  const appended = (speech: RecordingSpeech, id: string) =>
    speech.calls
      .filter((c) => c.startsWith(`append ${id} `))
      .map((c) => c.slice(`append ${id} `.length))
      .join('');

  async function speaking(reply: string) {
    const ctx = setup();
    ctx.conversation.userTurn('tell me');
    await flushMicrotasks();
    const agent = ctx.adapter.channels[0]!;
    agent.text(reply);
    await flushMicrotasks();
    return { ...ctx, agent, texts: () => ctx.of('agent_text').map((m) => m.text) };
  }

  it('sends nothing before the first audio has played', async () => {
    const { scheduler, texts } = await speaking('Hello there, my friend. ');
    scheduler.advance(2_000);
    expect(texts()).toEqual([]);
  });

  it('grows with the playout, even when the agent sends nothing new', async () => {
    const { conversation, speech, scheduler, texts } = await speaking(
      'one two three four five six seven eight nine ten ',
    );
    conversation.speechState('gen_1', 'playing');
    scheduler.advance(150);
    expect(texts()).toEqual([]); // nothing heard yet
    speech.played.set('gen_1', 300); // 14 chars a second: "one "
    scheduler.advance(150);
    expect(texts().at(-1)).toBe('one ');
    speech.played.set('gen_1', 1_000); // 14 chars: "one two three "
    scheduler.advance(150);
    expect(texts().at(-1)).toBe('one two three ');
    const count = texts().length;
    scheduler.advance(600);
    expect(texts()).toHaveLength(count); // unchanged: nothing sent
  });

  it('uses the exact rate once TTS reports the audio length, and never moves back', async () => {
    const reply = 'one two three four five six seven eight nine ten ';
    const { conversation, speech, scheduler, texts } = await speaking(reply);
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000);
    scheduler.advance(150);
    expect(texts().at(-1)).not.toContain('four');
    speech.totals.set('gen_1', 2_000); // 50 chars in 2 s
    speech.played.set('gen_1', 1_100); // mid "six"
    scheduler.advance(150);
    expect(texts().at(-1)).toBe('one two three four five six');
    speech.totals.set('gen_1', 20_000); // slower: would be 5 chars, but captions never go back
    scheduler.advance(150);
    expect(texts().at(-1)).toBe('one two three four five six');
  });

  it('shows at most a window of the heard text, ending where the voice is', async () => {
    const words = Array.from({ length: 600 }, (_, i) => `w${String(i).padStart(3, '0')}`);
    const reply = `${words.join(' ')} `;
    expect(reply.length).toBe(3_000);
    const { conversation, speech, scheduler, texts } = await speaking(reply);
    conversation.speechState('gen_1', 'playing');
    speech.totals.set('gen_1', 3_000); // one char a ms
    speech.played.set('gen_1', 2_002); // in the middle of w400
    scheduler.advance(150);
    const caption = texts().at(-1)!;
    expect(caption.length).toBeLessThanOrEqual(400);
    expect(caption.startsWith('…')).toBe(true);
    expect(caption.endsWith('w400')).toBe(true);
    expect(caption.slice(1)).toMatch(/^w\d{3} /); // starts on a word
    expect(reply.includes(caption.slice(1))).toBe(true);
  });

  it('passes a code block once the speech reaches its end', async () => {
    const { conversation, speech, scheduler, agent, texts } = await speaking('Look at this: ');
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 500);
    scheduler.advance(150);
    expect(texts().at(-1)).not.toContain('const');
    agent.text('```\nconst x = 1;\n```\n');
    await flushMicrotasks();
    const said = appended(speech, 'gen_1');
    speech.totals.set('gen_1', said.length); // one char a ms
    speech.played.set('gen_1', said.length);
    scheduler.advance(150);
    expect(texts().at(-1)).toContain('const x = 1;');
  });

  it('a barge-in keeps what was heard, even once the agent finishes, and stops the ticker', async () => {
    const reply = 'one two three four five six seven eight nine ten ';
    const { conversation, speech, scheduler, texts, agent } = await speaking(reply);
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000);
    scheduler.advance(150);
    const heard = texts().at(-1);
    expect(heard).toBe('one two three ');
    conversation.userSpeechStarted();
    conversation.userPartial('hang on a second please');
    expect(texts().at(-1)).toBe(heard);
    const count = texts().length;
    speech.played.set('gen_1', 2_000);
    scheduler.advance(1_000);
    expect(texts()).toHaveLength(count);
    // The rest was never said: it does not appear when the agent finishes either.
    agent.done();
    await flushMicrotasks();
    expect(texts().at(-1)).toBe(heard);
    // The caller commits a turn: the cut answer stays on what they heard.
    conversation.userTurn('what about tomorrow');
    await flushMicrotasks();
    expect(texts()).not.toContain(reply);
  });

  it('noise over a finished answer shows the whole answer, since it never resumes', async () => {
    const reply = 'one two three four five six seven eight nine ten ';
    const { conversation, speech, scheduler, texts, of, agent } = await speaking(reply);
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000);
    scheduler.advance(150);
    conversation.userSpeechStarted();
    conversation.userPartial('hang on a second please');
    expect(texts().at(-1)).toBe('one two three ');
    conversation.userSpeechDiscarded(); // it was only noise
    expect(of('agent_text').at(-1)).toMatchObject({ text: reply, final: true });
    // Once only: later noise sends nothing more.
    const count = texts().length;
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    expect(texts()).toHaveLength(count);
    expect(scheduler.pending).toBe(0);
  });

  it('real words over a finished answer keep it on what was heard', async () => {
    const reply = 'one two three four five six seven eight nine ten ';
    const { conversation, speech, scheduler, texts, agent } = await speaking(reply);
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000);
    scheduler.advance(150);
    conversation.userSpeechStarted();
    conversation.userPartial('hang on a second please');
    conversation.userTurn('hang on a second please');
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    expect(texts()).not.toContain(reply);
  });

  it('close() leaves no caption timer behind', async () => {
    const { conversation, speech, scheduler } = await speaking('one two three four ');
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 200);
    scheduler.advance(150);
    conversation.close();
    expect(scheduler.pending).toBe(0);
  });

  it('final while speaking keeps the window; played out, the whole reply is final', async () => {
    const reply = 'one two three four five six seven eight nine ten ';
    const { conversation, speech, scheduler, agent, of } = await speaking(reply);
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000);
    agent.done();
    await flushMicrotasks();
    expect(of('agent_text').at(-1)).toMatchObject({ text: 'one two three ', final: true });
    speech.played.set('gen_1', 2_000);
    scheduler.advance(150);
    expect(of('agent_text').at(-1)).toMatchObject({ final: true });
    expect(of('agent_text').at(-1)?.text).toContain('five');
    conversation.speechState('gen_1', 'finished');
    expect(of('agent_text').at(-1)).toMatchObject({ text: reply, final: true });
    expect(scheduler.pending).toBe(0);
  });

  it('falls back to the whole reply when TTS fails', async () => {
    const { conversation, agent, of } = await speaking('One thing first. ');
    conversation.speechState('gen_1', 'failed');
    expect(of('agent_text').at(-1)?.text).toBe('One thing first. ');
    agent.done();
    await flushMicrotasks();
    expect(of('agent_text').at(-1)).toMatchObject({ text: 'One thing first. ', final: true });
  });

  it('a carried unheard answer does not show the new turn words early', async () => {
    const ctx = setup();
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    ctx.adapter.channels[0]!.text('It is sunny.');
    ctx.adapter.channels[0]!.done();
    await flushMicrotasks();
    ctx.conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    ctx.adapter.channels[1]!.text('Rain tomorrow, heavy in the evening.');
    await flushMicrotasks();
    ctx.conversation.speechState('gen_1', 'playing');
    ctx.speech.played.set('gen_1', 600); // inside "It is sunny. "
    ctx.scheduler.advance(300);
    const turn2 = ctx.of('agent_text').filter((m) => m.turn_id === 'turn_2');
    expect(turn2.every((m) => !m.text.includes('Rain'))).toBe(true);
    ctx.speech.played.set('gen_1', 1_500); // past the carried answer, into "Rain"
    ctx.scheduler.advance(150);
    expect(ctx.of('agent_text').at(-1)).toMatchObject({ turn_id: 'turn_2' });
    expect(ctx.of('agent_text').at(-1)?.text).toMatch(/^Rain/);
  });
});

describe('call transcript (ADR-050)', () => {
  it('records turns in order, agent lines once their speech ends', async () => {
    const { adapter, conversation } = setup();
    expect(conversation.transcript()).toBeUndefined();
    conversation.userTurn('what is the weather');
    await flushMicrotasks();
    adapter.channels[0]!.text('It is sunny.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    expect(conversation.transcript()?.lines).toEqual([{ who: 'you', text: 'what is the weather' }]);
    conversation.speechState('gen_1', 'finished');
    conversation.userTurn('thanks');
    await flushMicrotasks();
    expect(conversation.transcript()).toEqual({
      lines: [
        { who: 'you', text: 'what is the weather' },
        { who: 'agent', text: 'It is sunny.' },
        { who: 'you', text: 'thanks' },
      ],
    });
  });

  it('a merged turn replaces the line of the turn it took in', async () => {
    const { conversation } = setup();
    conversation.userTurn('book a table');
    await flushMicrotasks();
    conversation.userSpeechStarted();
    conversation.userTurn('for two at eight');
    await flushMicrotasks();
    expect(conversation.transcript()?.lines).toEqual([
      { who: 'you', text: 'book a table for two at eight' },
    ]);
  });

  it('a barge-in records only what was heard, marked cut', async () => {
    const { adapter, conversation, speech } = setup();
    conversation.userTurn('count');
    await flushMicrotasks();
    adapter.channels[0]!.text('one two three four five six seven eight nine ten');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 1_000); // "one two three "
    conversation.userSpeechStarted();
    conversation.userPartial('that is enough thanks');
    expect(conversation.transcript()?.lines).toEqual([
      { who: 'you', text: 'count' },
      { who: 'agent', text: 'one two three', cut: true },
    ]);
  });

  it('a carried answer is recorded once, where it is spoken', async () => {
    const ctx = setup();
    ctx.conversation.userTurn('check the weather');
    await flushMicrotasks();
    ctx.conversation.userSpeechStarted();
    ctx.adapter.channels[0]!.text('It is sunny.');
    ctx.adapter.channels[0]!.done();
    await flushMicrotasks();
    ctx.conversation.userTurn('and tomorrow?');
    await flushMicrotasks();
    ctx.adapter.channels[1]!.text('Rain tomorrow.');
    ctx.adapter.channels[1]!.done();
    await flushMicrotasks();
    ctx.conversation.speechState('gen_1', 'playing');
    ctx.conversation.speechState('gen_1', 'finished');
    expect(ctx.conversation.transcript()?.lines).toEqual([
      { who: 'you', text: 'check the weather' },
      { who: 'you', text: 'and tomorrow?' },
      { who: 'agent', text: 'It is sunny. Rain tomorrow.' },
    ]);
  });

  it('leaves out Twring lines, stop requests and approval answers', async () => {
    const { adapter, conversation } = setup(undefined, undefined, undefined, {
      agentName: 'Hermes',
      presenceCues: true,
    });
    conversation.userTurn('delete the logs');
    await flushMicrotasks();
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete logs',
    });
    await flushMicrotasks();
    conversation.userTurn('yes');
    adapter.channels[0]!.push({ type: 'tool.start', tool_call_id: 't1', tool_name: 'rm' });
    await flushMicrotasks();
    conversation.userTurn('stop');
    await flushMicrotasks();
    expect(conversation.transcript()).toEqual({
      lines: [{ who: 'you', text: 'delete the logs' }],
    });
  });

  it('an answered ring prompt is not the owner line; its spoken line is the agent line', () => {
    const { conversation, speech } = setup();
    conversation.openingTurn('[The owner answered your call.]', 'The build failed.');
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 600);
    conversation.close();
    expect(conversation.transcript()?.lines).toEqual([
      { who: 'agent', text: 'The build', cut: true },
    ]);
  });

  it('never logs the transcript', async () => {
    const { adapter, conversation, logger } = setup();
    conversation.userTurn('my secret plan');
    await flushMicrotasks();
    adapter.channels[0]!.text('Hidden words here.');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    conversation.speechState('gen_1', 'finished');
    conversation.close();
    expect(conversation.transcript()?.lines).toHaveLength(2);
    expect(JSON.stringify(logger.events)).not.toMatch(/secret|Hidden/);
  });
});

// Issue 80: speakerphone echo with one word misheard by STT, and echo of a line that just played out.
describe('ConversationController echo with misheard words and after playout (issue 80)', () => {
  const ANSWER = 'It is sunny in Paris today, around twenty degrees with a light breeze. ';

  async function playing() {
    const ctx = await answering(ANSWER);
    ctx.speech.totals.set('gen_1', (ANSWER.length / 14) * 1000);
    ctx.speech.played.set('gen_1', 3000);
    return ctx;
  }

  async function playedOut(text: string, sinceEndMs: number) {
    const ctx = setup();
    ctx.conversation.userTurn('hi');
    await flushMicrotasks();
    ctx.adapter.channels[0]!.text(text);
    ctx.adapter.channels[0]!.done();
    await flushMicrotasks();
    ctx.conversation.speechState('gen_1', 'finished');
    ctx.scheduler.advance(sinceEndMs);
    return ctx;
  }

  it('a partial with one misheard word, then a commit of the agent’s words, is echo', async () => {
    const { adapter, speech, conversation, logger } = await playing();
    conversation.userSpeechStarted();
    conversation.userPartial('it is sunny in parish today around');
    conversation.userTurn('it is sunny in Paris today around');
    await flushMicrotasks();
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(adapter.channels).toHaveLength(1);
    expect(logger.events.find((e) => e.fields.phase === 'commit')?.fields.event).toBe(
      'echo_rejected',
    );
  });

  it('a partial and a commit both with a misheard word are echo', async () => {
    const { adapter, conversation, logger } = await playing();
    conversation.userSpeechStarted();
    conversation.userPartial('sunny in parish today around twenty');
    conversation.userTurn('sunny in parish today around twenty degrees');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(logger.names()).not.toContain('agent_turn_superseded');
  });

  it('a commit is judged again even after a short partial proved it real', async () => {
    const { adapter, conversation, logger } = await playing();
    conversation.userSpeechStarted();
    conversation.userPartial('sunny in parish'); // three words: exact, so real
    conversation.userTurn('sunny in parish today around twenty');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(logger.events.find((e) => e.fields.phase === 'commit')?.fields.event).toBe(
      'echo_rejected',
    );
  });

  it('speech 900 ms after a line played out is never dropped, only shadow-judged', async () => {
    const { adapter, conversation, logger } = await playedOut(
      'Thanks for picking up. This is a reminder about your meeting at four.',
      900,
    );
    conversation.userSpeechStarted();
    conversation.userTurn('thanks for picking up this is a remainder about your meeting at four');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.names()).not.toContain('echo_rejected');
    expect(logger.events.find((e) => e.fields.event === 'echo_passed')?.fields).toMatchObject({
      phase: 'after_tail',
      since_end_ms: 900,
      words: 13,
      would_drop: true,
    });
  });

  it('a real answer 900 ms after the reply is the caller', async () => {
    const { adapter, conversation, logger } = await playedOut(
      'I can book that table for you now. Should I do that?',
      900,
    );
    conversation.userSpeechStarted();
    conversation.userTurn('yes please do that');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.names()).not.toContain('echo_rejected');
  });

  it('repeating the agent 2500 ms after it finished is the caller (logged only)', async () => {
    const { adapter, conversation, logger } = await playedOut(
      'Thanks for picking up. This is a reminder about your meeting at four.',
      2500,
    );
    conversation.userSpeechStarted();
    conversation.userTurn('a reminder about your meeting at four');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(logger.events.find((e) => e.fields.event === 'echo_passed')?.fields).toMatchObject({
      phase: 'after_tail',
      since_end_ms: 2500,
      would_drop: false,
    });
  });

  it('"yes" after the agent asked "yes or no" is the caller', async () => {
    const { adapter, conversation } = await playedOut('Shall I send it, yes or no?', 900);
    conversation.userSpeechStarted();
    conversation.userTurn('Yes.');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
  });

  it.each([
    ['If you want, I can tell you more about it. ', 'tell me more about it'],
    ['Should I send you the full details now? ', 'send me the full details'],
    ['Your meeting is at three pm tomorrow. ', 'your meeting is at four pm tomorrow'],
    ['I have set a timer for fifteen minutes. ', 'a timer for fifty minutes'],
    ['Book the flight to Paris on Monday morning. ', 'to paris on tuesday morning'],
  ])('agent "%s": a caller saying "%s" over it reaches the agent', async (agent, caller) => {
    const { adapter, speech, conversation } = await answering(agent);
    speech.totals.set('gen_1', (agent.length / 14) * 1000);
    speech.played.set('gen_1', (agent.length / 14) * 1000);
    conversation.userSpeechStarted();
    conversation.userPartial(caller);
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    conversation.userTurn(caller);
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    expect(adapter.channels[1]!.turn.text).toBe(caller);
  });

  it.each(['wait it is sunny', 'no it is sunny in paris'])(
    'a first partial "%s" confirms the barge-in at once',
    async (partial) => {
      const { speech, conversation } = await playing();
      conversation.userSpeechStarted();
      conversation.userPartial(partial);
      expect(speech.calls.at(-1)).toBe('cancel barge_in');
    },
  );

  it('barge-in timing is unchanged: a caller word cuts the answer on the first partial', async () => {
    const { speech, conversation, scheduler, logger } = await playing();
    conversation.userSpeechStarted();
    scheduler.advance(80);
    conversation.userPartial('wait');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      confirm_ms: 80,
    });
  });
});

describe('ConversationController barge-in duck (ADR-015, 2026-12-05)', () => {
  const ONSET = { peakDbfs: -18.04, floorDbfs: -41.26 };
  /** Two seconds into a long answer: past its first second, far from its end. */
  async function ducking() {
    const ctx = await speaking();
    ctx.speech.played.set('gen_1', 2_000);
    return ctx;
  }
  const released = (logger: ReturnType<typeof recordingLogger>) =>
    logger.events.filter((e) => e.fields.event === 'duck_released').map((e) => e.fields.reason);

  it('ducks at the onset; the first word that is not echo cuts, and the volume never comes back', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    expect(speech.calls.at(-1)).toBe('duck');
    expect(logger.events.find((e) => e.fields.event === 'barge_in_ducked')?.fields).toEqual({
      event: 'barge_in_ducked',
      call_id: CALL_ID,
      generation_id: 'gen_1',
      peak_dbfs: -18,
      floor_dbfs: -41.3,
    });
    scheduler.advance(700);
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls.slice(-1)).toEqual(['cancel barge_in']);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
    expect(released(logger)).toEqual(['barge_in']);
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      ducked_ms: 700,
    });
    scheduler.advance(5_000);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
  });

  it('echo words lift the duck and the answer plays on', async () => {
    const { speech, conversation, logger } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.userSpeechStarted();
    conversation.userPartial('part one');
    expect(speech.calls.slice(-2)).toEqual(['duck', 'unduck learn']);
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(released(logger)).toEqual(['echo']);
  });

  it('no word within the release time lifts it', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    scheduler.advance(1_199);
    expect(speech.calls.at(-1)).toBe('duck');
    scheduler.advance(1);
    expect(speech.calls.at(-1)).toBe('unduck learn');
    expect(released(logger)).toEqual(['timeout']);
  });

  it('a turn that proves to be noise lifts it', async () => {
    const { speech, conversation, logger } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    expect(speech.calls.at(-1)).toBe('unduck learn');
    expect(released(logger)).toEqual(['discarded']);
  });

  it('two ducks that came to nothing turn ducking off for the call', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    expect(logger.names()).toContain('duck_disabled');
    conversation.callerOnset(ONSET);
    expect(speech.calls.filter((c) => c === 'duck')).toHaveLength(2);
    // The real barge-in path still works exactly as before.
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });

  describe('a duck on a sure voice STT gave no words for (ADR-086)', () => {
    /** `ms` of the caller's audio surely was speech. */
    const voiceFor = (ms: number | undefined) => ({
      callerSpeechMs: (_since: number, minProb = 0.5) => (minProb >= 0.9 ? ms : 400),
    });
    const ducks = (speech: { calls: string[] }) => speech.calls.filter((c) => c === 'duck').length;

    it('does not turn ducking off: the next try still ducks', async () => {
      const { speech, conversation, logger, scheduler } = await ducking();
      Object.assign(speech, voiceFor(100));
      for (let i = 0; i < 5; i += 1) {
        conversation.callerOnset(ONSET);
        scheduler.advance(1_200);
      }
      expect(ducks(speech)).toBe(5);
      expect(logger.names()).not.toContain('duck_disabled');
      // Released and learned exactly as before.
      expect(speech.calls.filter((c) => c === 'unduck learn')).toHaveLength(5);
      expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields).toMatchObject({
        reason: 'timeout',
        voice: true,
      });
    });

    it('a whole turn that was the agent’s own echo, with no words before it, counts as before', async () => {
      const { speech, conversation, logger } = await ducking();
      Object.assign(speech, voiceFor(400));
      for (let i = 0; i < 2; i += 1) {
        conversation.callerOnset(ONSET);
        conversation.userSpeechStarted();
        conversation.userTurn('part one');
      }
      expect(released(logger)).toEqual(['echo', 'echo']);
      expect(logger.names()).toContain('duck_disabled');
      conversation.callerOnset(ONSET);
      expect(ducks(speech)).toBe(2);
    });

    it('a voice that never becomes words (a TV) still turns it off, after six', async () => {
      const { speech, conversation, logger, scheduler } = await ducking();
      Object.assign(speech, voiceFor(400));
      for (let i = 0; i < 8; i += 1) {
        conversation.callerOnset(ONSET);
        scheduler.advance(1_200);
      }
      expect(ducks(speech)).toBe(6);
      expect(logger.names().filter((n) => n === 'duck_disabled')).toHaveLength(1);
      conversation.userSpeechStarted();
      conversation.userPartial('hold on');
      expect(speech.calls.at(-1)).toBe('cancel barge_in');
    });

    it('noise in between still counts: two of those turn it off as before', async () => {
      const { speech, conversation, logger, scheduler } = await ducking();
      for (const ms of [200, 0, 200, 80]) {
        Object.assign(speech, voiceFor(ms));
        conversation.callerOnset(ONSET);
        scheduler.advance(1_200);
      }
      expect(logger.names()).toContain('duck_disabled');
      conversation.callerOnset(ONSET);
      expect(ducks(speech)).toBe(4);
    });

    it.each([
      ['words that were the agent’s own echo', 400],
      ['no speech detector', undefined],
    ])('%s count as before', async (_name, ms) => {
      const { speech, conversation, logger, scheduler } = await ducking();
      Object.assign(speech, voiceFor(ms));
      for (let i = 0; i < 2; i += 1) {
        conversation.callerOnset(ONSET);
        if (ms !== undefined) {
          conversation.userSpeechStarted();
          conversation.userPartial('part one');
          conversation.userSpeechDiscarded();
        }
        scheduler.advance(1_200);
      }
      expect(logger.names()).toContain('duck_disabled');
    });
  });

  it('does not duck once STT heard the turn start, or before the answer is audible', async () => {
    const ctx = await ducking();
    ctx.conversation.userSpeechStarted();
    ctx.conversation.callerOnset(ONSET);
    expect(ctx.speech.calls).not.toContain('duck');

    const quiet = setup();
    quiet.conversation.userTurn('tell me a story');
    await flushMicrotasks();
    quiet.adapter.channels[0]!.text('Part one ');
    await flushMicrotasks();
    quiet.conversation.callerOnset(ONSET); // synthesized, nothing played yet
    expect(quiet.speech.calls).not.toContain('duck');
  });

  it('an answer that finishes while ducked is brought back up for the next one', async () => {
    const { speech, conversation, logger, agent } = await ducking();
    conversation.callerOnset(ONSET);
    agent.done();
    await flushMicrotasks();
    conversation.speechState('gen_1', 'finished');
    expect(speech.calls).toContain('unduck'); // the caller was not wrong: nothing to learn
    expect(released(logger)).toEqual(['speech_ended']);
  });

  it('the call ending while ducked releases nothing and leaves no timer behind', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.close();
    scheduler.advance(5_000);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
    expect(released(logger)).toEqual(['call_ended']);
  });

  it('STT still judging a turn it heard start: the duck holds past the release time until the words cut', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.userSpeechStarted();
    scheduler.advance(1_600);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(released(logger)).toEqual(['barge_in']);
    expect(logger.names()).not.toContain('duck_disabled');
  });

  it('caller still loud when STT reports the turn 1.5 s after the onset: the duck holds and the words cut', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    speech.active = true;
    scheduler.advance(1_500);
    expect(released(logger)).toEqual([]);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(released(logger)).toEqual(['barge_in']);
    expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields).toMatchObject({
      held_loud: true,
    });
    // Another false duck would turn ducking off: this one did not count.
    conversation.callerOnset(ONSET);
    expect(logger.names()).not.toContain('duck_disabled');
  });

  it('echo (caller quiet once ducked) still lifts at the release time', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    expect(speech.calls.at(-1)).toBe('unduck learn');
    expect(released(logger)).toEqual(['timeout']);
    const fields = logger.events.find((e) => e.fields.event === 'duck_released')?.fields;
    expect(fields?.held_ms).toBe(1_200);
    expect(fields).not.toHaveProperty('held_loud');
  });

  it('caller loud but no word ever comes: lifted at the 3 s cap and counted', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    speech.active = true;
    scheduler.advance(2_999);
    expect(released(logger)).toEqual([]);
    scheduler.advance(DUCK_RECHECK_MS);
    expect(speech.calls.at(-1)).toBe('unduck learn');
    expect(released(logger)).toEqual(['timeout']);
    const fields = logger.events.find((e) => e.fields.event === 'duck_released')?.fields;
    expect(fields).toMatchObject({ held_ms: DUCK_HOLD_MAX_MS, held_loud: true });
    speech.active = false;
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    expect(logger.names()).toContain('duck_disabled');
  });

  it('caller goes quiet during the hold: lifted at the next recheck', async () => {
    const { speech, conversation, logger, scheduler } = await ducking();
    conversation.callerOnset(ONSET);
    speech.active = true;
    scheduler.advance(1_800);
    expect(released(logger)).toEqual([]);
    speech.active = false;
    scheduler.advance(DUCK_RECHECK_MS);
    expect(speech.calls.at(-1)).toBe('unduck learn');
    expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields).toMatchObject({
      reason: 'timeout',
      held_ms: 2_000,
      held_loud: true,
    });
  });

  /** `ducking()` with the caller's sound since its onset under the test's control (ms). */
  async function clicking() {
    const ctx = await ducking();
    const voice: { ms: number | undefined } = { ms: 40 };
    Object.assign(ctx.speech, { callerVoiceMs: () => voice.ms });
    const last = (event: string) =>
      ctx.logger.events.filter((e) => e.fields.event === event).at(-1)?.fields;
    return { ...ctx, voice, last };
  }

  it('a click gone quiet lifts at once, once, and leaves no timer behind', async () => {
    const { speech, conversation, logger, scheduler, last } = await clicking();
    const timers = scheduler.pending;
    conversation.callerOnset(ONSET);
    scheduler.advance(340);
    conversation.callerQuiet();
    expect(speech.calls.at(-1)).toBe('unduck');
    expect(last('duck_released')).toMatchObject({ reason: 'quiet', click: true, held_ms: 340 });
    expect(scheduler.pending).toBe(timers);
    scheduler.advance(5_000);
    expect(released(logger)).toEqual(['quiet']);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toHaveLength(1);
  });

  it('a sound of 200 ms or more ignores the quiet and lifts at the release time as before', async () => {
    const { speech, conversation, logger, scheduler, voice } = await clicking();
    voice.ms = 200;
    conversation.callerOnset(ONSET);
    scheduler.advance(500);
    conversation.callerQuiet();
    scheduler.advance(699);
    expect(released(logger)).toEqual([]);
    scheduler.advance(1);
    expect(released(logger)).toEqual(['timeout']);
    expect(speech.calls.at(-1)).toBe('unduck learn');
  });

  it('a turn STT heard start keeps the duck through the quiet, and the next words still cut', async () => {
    const { speech, conversation, logger, scheduler } = await clicking();
    conversation.callerOnset(ONSET);
    scheduler.advance(200);
    conversation.userSpeechStarted();
    scheduler.advance(140);
    conversation.callerQuiet();
    expect(released(logger)).toEqual([]);
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
    expect(released(logger)).toEqual(['barge_in']);
  });

  it('never pumps: a click soon after a quick release holds the full release time', async () => {
    const { conversation, logger, scheduler } = await clicking();
    conversation.callerOnset(ONSET);
    scheduler.advance(340);
    conversation.callerQuiet();
    scheduler.advance(500);
    conversation.callerOnset(ONSET);
    scheduler.advance(340);
    conversation.callerQuiet();
    scheduler.advance(859);
    expect(released(logger)).toEqual(['quiet']);
    scheduler.advance(1);
    expect(released(logger)).toEqual(['quiet', 'timeout']);
    // More than 1.2 s after the quick release, a click lifts quickly again.
    conversation.callerOnset(ONSET);
    scheduler.advance(340);
    conversation.callerQuiet();
    expect(released(logger)).toEqual(['quiet', 'timeout', 'quiet']);
  });

  it('spaced clicks never turn ducking off and are never learned as echo', async () => {
    const { speech, conversation, logger, scheduler } = await clicking();
    for (let i = 0; i < 3; i += 1) {
      conversation.callerOnset(ONSET);
      scheduler.advance(340);
      conversation.callerQuiet();
      scheduler.advance(1_500);
    }
    expect(released(logger)).toEqual(['quiet', 'quiet', 'quiet']);
    expect(speech.calls).not.toContain('unduck learn');
    expect(logger.names()).not.toContain('duck_disabled');
    conversation.callerOnset(ONSET);
    expect(speech.calls.at(-1)).toBe('duck');
  });

  it('quiet does nothing without a known voice length, without a duck, or after the call', async () => {
    const { speech, conversation, logger, scheduler, voice } = await clicking();
    conversation.callerQuiet(); // no duck
    voice.ms = undefined;
    conversation.callerOnset(ONSET);
    conversation.callerQuiet();
    expect(released(logger)).toEqual([]);
    voice.ms = 40;
    conversation.close();
    conversation.callerQuiet();
    scheduler.advance(5_000);
    expect(released(logger)).toEqual(['call_ended']);
    expect(speech.calls.filter((c) => c.startsWith('unduck'))).toEqual([]);
  });

  it('the next duck and barge-in say how long after a quick release they came', async () => {
    const { conversation, scheduler, last } = await clicking();
    conversation.callerOnset(ONSET);
    expect(last('barge_in_ducked')).not.toHaveProperty('since_quiet_ms');
    scheduler.advance(340);
    conversation.callerQuiet();
    scheduler.advance(400);
    conversation.callerOnset(ONSET);
    expect(last('barge_in_ducked')).toMatchObject({ since_quiet_ms: 400 });
    scheduler.advance(300);
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(last('barge_in')).toMatchObject({ since_quiet_ms: 700, ducked_ms: 300 });
  });

  it('never ducks a sentence that has not started because the last one is still in its echo tail', async () => {
    const { speech, conversation, agent, scheduler } = await ducking();
    conversation.speechState('gen_1', 'finished'); // sentence one played out, its tail is audible
    agent.text('Part two ');
    await flushMicrotasks();
    scheduler.advance(100);
    conversation.callerOnset(ONSET);
    expect(speech.calls).not.toContain('duck');
  });

  it('a barge-in it did not duck logs what the detector saw', async () => {
    const { speech, conversation, logger } = await ducking();
    Object.assign(speech, {
      duckSnapshot: () => ({
        armed: true,
        frozen: false,
        floorDbfs: -46.04,
        callerPeakDbfs: -31.26,
        longestLoudFrames: 2,
      }),
    });
    conversation.userSpeechStarted();
    conversation.userPartial('stop');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      duck_armed: true,
      duck_frozen: false,
      duck_floor_dbfs: -46,
      duck_caller_peak_dbfs: -31.3,
      duck_loud_frames: 2,
      duck_false: 0,
    });
  });

  it('an onset that must not duck says why', async () => {
    const { conversation, logger } = await ducking();
    conversation.userSpeechStarted();
    conversation.callerOnset(ONSET);
    expect(logger.events.find((e) => e.fields.event === 'duck_skipped')?.fields).toMatchObject({
      reason: 'stt_started',
      peak_dbfs: -18,
      floor_dbfs: -41.3,
    });
  });
  it('never ducks in the first second of an answer: its first words can be far louder than the echo before them', async () => {
    // Staging 2026-12-05: a duck 0.1 s into an answer, after the "one moment" line, was false and
    // hid the answer's first words for 1.5 s.
    const { speech, conversation, logger } = await speaking();
    speech.played.set('gen_1', 999);
    conversation.callerOnset(ONSET);
    expect(speech.calls).not.toContain('duck');
    expect(logger.events.find((e) => e.fields.event === 'duck_skipped')?.fields).toMatchObject({
      reason: 'answer_start',
    });
    speech.played.set('gen_1', 1_000);
    conversation.callerOnset(ONSET);
    expect(speech.calls.at(-1)).toBe('duck');
  });

  it('never ducks the last second of an answer, which is about to stop by itself', async () => {
    const { speech, conversation, logger } = await ducking();
    speech.totals.set('gen_1', 2_999);
    conversation.callerOnset(ONSET);
    expect(speech.calls).not.toContain('duck');
    expect(logger.events.find((e) => e.fields.event === 'duck_skipped')?.fields).toMatchObject({
      reason: 'answer_end',
    });
    speech.totals.set('gen_1', 3_000);
    conversation.callerOnset(ONSET);
    expect(speech.calls.at(-1)).toBe('duck');
  });

  it('a caller who talks in the first second still cuts the answer through STT', async () => {
    const { speech, conversation } = await speaking();
    speech.played.set('gen_1', 200);
    conversation.callerOnset(ONSET);
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls).not.toContain('duck');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
  });
});

describe('ConversationController caller voice episodes (diagnostics, 2026-12-05)', () => {
  const ONSET = { peakDbfs: -18.04, floorDbfs: -41.26 };
  const STATS = {
    peakDbfs: -15,
    floorDbfs: -41.26,
    loudMs: 900,
    spanMs: 1_400,
    gaps: 2,
    longestGapMs: 260,
    endQuietMs: 700,
  };
  const episodes = (logger: ReturnType<typeof recordingLogger>) =>
    logger.events.filter((e) => e.fields.event === 'caller_voice_episode').map((e) => e.fields);
  async function ducking() {
    const ctx = await speaking();
    ctx.speech.played.set('gen_1', 2_000);
    return ctx;
  }

  it('heard: STT starts 1.5 s after the onset and the barge-in cuts; logged once after the grace', async () => {
    const { conversation, scheduler, logger, speech } = await ducking();
    conversation.callerOnset(ONSET);
    speech.active = true;
    scheduler.advance(1_500);
    conversation.userSpeechStarted();
    scheduler.advance(100);
    conversation.userPartial('hold on');
    conversation.callerVoiceEnded(STATS);
    expect(episodes(logger)).toEqual([]);
    scheduler.advance(3_000);
    expect(episodes(logger)).toEqual([
      {
        event: 'caller_voice_episode',
        call_id: CALL_ID,
        generation_id: 'gen_1',
        peak_dbfs: -15,
        floor_dbfs: -41.3,
        loud_ms: 900,
        span_ms: 1_400,
        gaps: 2,
        longest_gap_ms: 260,
        speech_ms: 0,
        duck: 'ducked',
        stt_start_ms: 1_500,
        barge_in_ms: 1_600,
        cut: true,
        cut_source: 'stt',
        paused: false,
        resumed: false,
        heard: true,
      },
    ]);
  });

  it('unheard: ducking off for the call and STT never starts', async () => {
    const { conversation, scheduler, logger } = await ducking();
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    conversation.callerVoiceEnded(STATS);
    conversation.callerOnset(ONSET);
    scheduler.advance(1_200);
    conversation.callerVoiceEnded(STATS);
    expect(logger.names()).toContain('duck_disabled');
    conversation.callerOnset(ONSET);
    conversation.callerVoiceEnded(STATS);
    scheduler.advance(3_000);
    const last = episodes(logger).at(-1);
    expect(last).toMatchObject({
      duck: 'disabled',
      heard: false,
      stt_start_ms: null,
      barge_in_ms: null,
      cut: false,
    });
  });

  it('the call ending with an episode open logs it once and leaves no timer', async () => {
    const { conversation, scheduler, logger } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.close();
    scheduler.advance(10_000);
    expect(episodes(logger)).toHaveLength(1);
    expect(episodes(logger)[0]).toMatchObject({ heard: false, loud_ms: 0 });
    expect(scheduler.pending).toBe(0);
  });

  it('a call-end summary counts heard and unheard episodes', async () => {
    const { conversation, scheduler, logger } = await ducking();
    conversation.callerOnset(ONSET);
    conversation.callerVoiceEnded(STATS);
    scheduler.advance(3_000);
    conversation.callerOnset(ONSET);
    conversation.userSpeechStarted();
    conversation.callerVoiceEnded({ ...STATS, loudMs: 400 });
    conversation.close();
    expect(
      logger.events.find((e) => e.fields.event === 'caller_voice_summary')?.fields,
    ).toMatchObject({
      episodes: 2,
      episodes_heard: 1,
      episodes_unheard: 1,
      unheard_loud_ms_total: 900,
    });
  });
});

describe('ConversationController voice pause (ADR-015, 2026-12-05)', () => {
  const VOICE = { voiceMs: 200, detectMs: 220 };
  const ENDED = {
    peakDbfs: -10,
    floorDbfs: -40,
    loudMs: 400,
    spanMs: 400,
    gaps: 0,
    longestGapMs: 0,
    endQuietMs: 700,
  };
  async function pausing() {
    const ctx = await speaking();
    ctx.speech.played.set('gen_1', 2_000);
    return ctx;
  }
  const resumed = (logger: ReturnType<typeof setup>['logger']) =>
    logger.events.filter((e) => e.fields.event === 'voice_resumed').map((e) => e.fields);

  it('pauses the answer at once: nothing cancelled, the agent keeps streaming', async () => {
    const { speech, conversation, logger, agent } = await pausing();
    conversation.callerOnset({ peakDbfs: -10, floorDbfs: -40 });
    conversation.callerVoiceSustained(VOICE);
    expect(speech.calls.slice(-2)).toEqual(['unduck', 'pause']);
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(logger.events.find((e) => e.fields.event === 'voice_paused')?.fields).toMatchObject({
      generation_id: 'gen_1',
      voice_ms: 200,
      detect_ms: 220,
    });
    expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields.reason).toBe(
      'voice_paused',
    );
    expect(conversation.usage().bargeIns).toBe(0);
    agent.text('more of the story ');
    await flushMicrotasks();
    expect(speech.calls.filter((c) => c.startsWith('append gen_1')).length).toBeGreaterThan(1);
    expect(speech.calls).not.toContain('cancel barge_in');
  });

  it('no STT: resumes 1 s after the caller went quiet, counted unconfirmed', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    scheduler.advance(300);
    conversation.callerVoiceEnded(ENDED); // quiet for 700 ms already
    scheduler.advance(299);
    expect(speech.calls).not.toContain('resume');
    scheduler.advance(1);
    expect(speech.calls.at(-1)).toBe('resume');
    expect(resumed(logger)).toEqual([
      expect.objectContaining({ reason: 'quiet', paused_ms: 600, false_voice_pauses: 1 }),
    ]);
  });

  it('the caller speaking again restarts the wait from their new end of speech', async () => {
    const { speech, conversation, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(200);
    conversation.callerOnset({ peakDbfs: -10, floorDbfs: -40 });
    expect(speech.calls.filter((c) => c === 'duck')).toEqual([]); // no duck while paused
    scheduler.advance(2_000);
    expect(speech.calls).not.toContain('resume');
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(299);
    expect(speech.calls).not.toContain('resume');
    scheduler.advance(1);
    expect(speech.calls.at(-1)).toBe('resume');
  });

  it('an STT word that is not echo makes it the real barge-in; the turn goes on as usual', async () => {
    const { speech, adapter, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(200);
    conversation.userSpeechStarted();
    scheduler.advance(3_000); // STT is in a turn: no resume on quiet
    expect(speech.calls).not.toContain('resume');
    conversation.userPartial('what about the weather');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields).toMatchObject({
      source: 'voice',
      voice_ms: 200,
      pause_ms: 3_200,
    });
    conversation.userTurn('what about the weather');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(2);
    scheduler.advance(10_000);
    expect(speech.calls).not.toContain('resume');
    expect(logger.names()).not.toContain('voice_resumed');
  });

  it('echo or noise from STT resumes it', async () => {
    const echo = await pausing();
    echo.conversation.callerVoiceSustained(VOICE);
    echo.conversation.userSpeechStarted();
    echo.conversation.userPartial('part one');
    expect(echo.speech.calls.at(-1)).toBe('resume');
    expect(resumed(echo.logger)[0]?.reason).toBe('echo');

    const noise = await pausing();
    noise.conversation.callerVoiceSustained(VOICE);
    noise.conversation.userSpeechStarted();
    noise.conversation.callerVoiceEnded(ENDED); // quiet for 700 ms already
    noise.conversation.userSpeechDiscarded();
    noise.scheduler.advance(299);
    expect(noise.speech.calls).not.toContain('resume');
    noise.scheduler.advance(1);
    expect(noise.speech.calls).toContain('resume');
    expect(noise.speech.calls).not.toContain('cancel barge_in');
    expect(resumed(noise.logger)[0]?.reason).toBe('discarded');
  });

  // Staging call 2026-12-23, Cartesia: turn.start came 212 ms in, its first word 1.7 s later.
  it('pauses when STT heard the turn start but no word yet; the first word cuts', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerOnset({ peakDbfs: -20, floorDbfs: -40 });
    conversation.userSpeechStarted();
    conversation.callerVoiceSustained(VOICE);
    expect(speech.calls.at(-1)).toBe('pause');
    scheduler.advance(1_640);
    expect(speech.calls).not.toContain('resume');
    conversation.userPartial('Tunggu');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(resumed(logger)).toEqual([]);
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields.source).toBe('voice');
  });

  it('a pause STT was already in ends by itself: noise when quiet, else at the cap', async () => {
    const noise = await pausing();
    noise.conversation.userSpeechStarted();
    noise.conversation.callerVoiceSustained(VOICE);
    noise.conversation.callerVoiceEnded(ENDED);
    noise.scheduler.advance(2_000);
    expect(noise.speech.calls).not.toContain('resume'); // STT is still in the turn
    noise.conversation.userSpeechDiscarded();
    noise.scheduler.advance(0);
    expect(resumed(noise.logger).map((e) => e.reason)).toEqual(['discarded']);

    const stuck = await pausing();
    stuck.conversation.userSpeechStarted();
    stuck.conversation.callerVoiceSustained(VOICE);
    stuck.scheduler.advance(6_000);
    expect(resumed(stuck.logger).map((e) => e.reason)).toEqual(['cap']);
  });

  // The same call: a turn with no words was dropped in the breath after "Tunggu,", and the answer
  // played for 55 ms before the rest of the sentence paused it again.
  it('stays paused when STT drops a wordless turn while the caller is still talking', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.userSpeechStarted();
    scheduler.advance(787);
    conversation.userSpeechDiscarded();
    scheduler.advance(55);
    conversation.callerOnset({ peakDbfs: -16, floorDbfs: -41 });
    scheduler.advance(262);
    conversation.userSpeechStarted();
    conversation.userPartial('berhenti dulu');
    expect(speech.calls).not.toContain('resume');
    expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(1);
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(resumed(logger)).toEqual([]);
  });

  it('after a dropped wordless turn, resumes 1 s after the voice ends', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.userSpeechStarted();
    conversation.userSpeechDiscarded();
    scheduler.advance(500);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(299);
    expect(speech.calls).not.toContain('resume');
    scheduler.advance(1);
    expect(resumed(logger).map((e) => e.reason)).toEqual(['quiet']);
  });

  it('a backchannel resumes it, is not sent, and is not counted', async () => {
    const { speech, adapter, conversation, logger } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.userSpeechStarted();
    conversation.userPartial('yeah');
    expect(speech.calls).not.toContain('cancel barge_in');
    conversation.userTurn('Yeah.');
    await flushMicrotasks();
    expect(speech.calls).toContain('resume');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(adapter.channels).toHaveLength(1);
    expect(resumed(logger)[0]).toMatchObject({ reason: 'backchannel', false_voice_pauses: 0 });
  });

  it('"yes" over a paused answer is an answer, not a backchannel: it interrupts', async () => {
    const { speech, conversation } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.userSpeechStarted();
    conversation.userPartial('yes');
    expect(speech.calls).toContain('cancel barge_in');
    expect(speech.calls).not.toContain('resume');
  });

  it('playback stopped elsewhere (voice lost, cut) drops the pause: no resume later', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.callerVoiceEnded(ENDED);
    conversation.playbackStopped();
    scheduler.advance(7_000);
    expect(speech.calls).not.toContain('resume');
    expect(resumed(logger)).toEqual([]);
    conversation.playbackStopped(); // idempotent
  });

  it('resumes at the 6 s cap whatever STT is doing', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.userSpeechStarted();
    scheduler.advance(5_999);
    expect(speech.calls).not.toContain('resume');
    scheduler.advance(1);
    expect(speech.calls.at(-1)).toBe('resume');
    expect(resumed(logger)[0]?.reason).toBe('cap');
  });

  it('three unconfirmed pauses stop pausing; STT barge-in still works', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    for (let i = 0; i < 3; i += 1) {
      conversation.callerVoiceSustained(VOICE);
      conversation.callerVoiceEnded(ENDED);
      scheduler.advance(1_300);
    }
    expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(3);
    expect(speech.calls.filter((c) => c === 'resume')).toHaveLength(3);
    expect(logger.names()).toContain('voice_pause_disabled');
    conversation.callerVoiceSustained(VOICE);
    expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(3);
    conversation.userSpeechStarted();
    conversation.userPartial('hold on');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logger.events.find((e) => e.fields.event === 'barge_in')?.fields.source).toBe('stt');
  });

  describe('in the first second of an answer (ADR-086)', () => {
    /** The detector is sure on the very frame that reports the voice. */
    const CLEAR = { ...VOICE, speechProb: 0.95 };

    it('a loud noise right after speech is not a voice: the detector has let go by then', async () => {
      const { speech, conversation } = await early(200);
      conversation.callerVoiceSustained({ ...VOICE, speechProb: 0.89 });
      conversation.callerVoiceSustained(VOICE);
      expect(speech.calls).not.toContain('pause');
    });

    it('no pause once the loudspeaker holds turned themselves off: that echo fooled them already', async () => {
      const { speech, conversation, logger, scheduler } = await pausing();
      conversation.setHold('on');
      for (let i = 0; i < 3; i += 1) {
        conversation.callerVoiceSustained({ ...CLEAR, sure: true });
        conversation.callerVoiceEnded(ENDED);
        scheduler.advance(6_000);
      }
      expect(logger.names()).toContain('voice_hold_disabled');
      conversation.setHold('off'); // what the runtime does then
      const before = speech.calls.filter((c) => c === 'pause').length;
      speech.played.set('gen_1', 400);
      Object.assign(speech, { callerSpeechMs: () => 200 });
      conversation.callerVoiceSustained(CLEAR);
      expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(before);
      // Past the first second the ordinary pause is there, as before.
      speech.played.set('gen_1', 2_000);
      conversation.callerVoiceSustained(CLEAR);
      expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(before + 1);
    });

    const clear = (ms: number) => ({
      callerSpeechMs: (_since: number, minProb = 0.5) => (minProb >= 0.9 ? ms : 200),
    });
    const early = async (ms: number, played = 400) => {
      const ctx = await speaking();
      ctx.speech.played.set('gen_1', played);
      Object.assign(ctx.speech, clear(ms));
      return ctx;
    };

    it('a clear voice pauses the answer, still without ducking it, and the word cuts', async () => {
      const { speech, conversation } = await early(100);
      conversation.callerOnset({ peakDbfs: -10, floorDbfs: -40 });
      expect(speech.calls).not.toContain('duck');
      conversation.callerVoiceSustained(CLEAR);
      expect(speech.calls.at(-1)).toBe('pause');
      conversation.userSpeechStarted();
      conversation.userPartial('hold on');
      expect(speech.calls.at(-1)).toBe('cancel barge_in');
    });

    it('with no words the answer goes on after a second, and it counts as any other pause', async () => {
      const { speech, conversation, logger, scheduler } = await early(100);
      conversation.callerVoiceSustained(CLEAR);
      conversation.callerVoiceEnded(ENDED);
      scheduler.advance(1_300);
      expect(speech.calls.at(-1)).toBe('resume');
      expect(resumed(logger)[0]?.false_voice_pauses).toBe(1);
    });

    it.each([
      ['not clearly a voice', 80, 400],
      ['the line before it is still in the last 200 ms', 200, 180],
    ])('no pause: %s', async (_name, ms, played) => {
      const { speech, conversation, logger } = await early(ms, played);
      conversation.callerVoiceSustained(CLEAR);
      expect(speech.calls).not.toContain('pause');
      expect(
        logger.events.find((e) => e.fields.event === 'voice_pause_skipped')?.fields.reason,
      ).toBe('answer_start');
    });

    it.each(['shadow', 'on'] as const)(
      'no pause on an Android loudspeaker (hold %s): its echo is loudest there',
      async (mode) => {
        const { speech, conversation } = await early(200);
        conversation.setHold(mode);
        conversation.callerVoiceSustained(CLEAR);
        conversation.callerVoiceSustained({ ...CLEAR, sure: true });
        expect(speech.calls).not.toContain('pause');
      },
    );

    it('a short answer in its last second is still left to end', async () => {
      const { speech, conversation } = await early(200);
      speech.totals.set('gen_1', 1_200);
      conversation.callerVoiceSustained(CLEAR);
      expect(speech.calls).not.toContain('pause');
    });
  });

  it('never in the first second, muted, over Twring lines, or on words STT judged echo', async () => {
    const early = await speaking();
    early.speech.played.set('gen_1', 999);
    early.conversation.callerVoiceSustained(VOICE);
    expect(early.speech.calls).not.toContain('pause');
    expect(
      early.logger.events.find((e) => e.fields.event === 'voice_pause_skipped')?.fields.reason,
    ).toBe('answer_start');

    const stt = await pausing();
    stt.conversation.userSpeechStarted(); // pending barge-in, STT in a turn
    stt.conversation.userPartial('part one');
    stt.conversation.callerVoiceSustained(VOICE);
    expect(stt.speech.calls).not.toContain('pause');

    const muted = await pausing();
    muted.conversation.userSpeechStarted();
    muted.conversation.userPartial('tell me more'); // the barge-in mutes the turn
    muted.conversation.callerVoiceSustained(VOICE);
    expect(muted.speech.calls).not.toContain('pause');

    const line = setup();
    line.conversation.userTurn('tell me');
    await flushMicrotasks();
    line.scheduler.advance(30_000); // a presence line may play, never the turn's speech
    line.conversation.callerVoiceSustained(VOICE);
    expect(line.speech.calls).not.toContain('pause');
  });

  it('the call ending while paused leaves no timer and resumes nothing', async () => {
    const { speech, conversation, scheduler } = await pausing();
    conversation.callerVoiceSustained(VOICE);
    conversation.callerVoiceEnded(ENDED);
    conversation.close();
    scheduler.advance(10_000);
    expect(speech.calls).not.toContain('resume');
    expect(scheduler.pending).toBe(0);
  });

  it('a duck that lifts after under 200 ms of voice was a click: not counted, not learned', async () => {
    const { speech, conversation, logger, scheduler } = await pausing();
    let voiceMs = 160;
    Object.assign(speech, { callerVoiceMs: () => voiceMs });
    for (let i = 0; i < 3; i += 1) {
      conversation.callerOnset({ peakDbfs: -10, floorDbfs: -40 });
      scheduler.advance(1_200);
    }
    expect(speech.calls.filter((c) => c === 'duck')).toHaveLength(3);
    expect(speech.calls).not.toContain('unduck learn');
    expect(logger.names()).not.toContain('duck_disabled');
    expect(logger.events.find((e) => e.fields.event === 'duck_released')?.fields).toMatchObject({
      reason: 'timeout',
      click: true,
    });
    voiceMs = 400;
    conversation.callerOnset({ peakDbfs: -10, floorDbfs: -40 });
    scheduler.advance(1_200);
    expect(speech.calls.at(-1)).toBe('unduck learn');
  });
});

describe('an approval when the call switches to Tamil (ADR-069)', () => {
  const ask = async (language: 'before' | 'after') => {
    const t = setup(undefined, undefined, undefined, { agentName: 'Hermes' });
    t.conversation.userTurn('do it');
    await flushMicrotasks();
    if (language === 'before') t.conversation.setLanguage('ta');
    t.adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    t.conversation.setLanguage('ta');
    return t;
  };

  it('asked in English, it is phone only from the switch on', async () => {
    const { conversation, adapter, speech } = await ask('after');
    for (const said of ['yes', 'no', 'yes please']) conversation.userTurn(said);
    expect(adapter.approvalDecisions).toEqual([]);
    expect(asks(speech, LINES.ta.approvalPrompt('Hermes', 'delete_files'))).toBe(1);
    expect(conversation.resolveApproval('apr_1', 'deny', 'tap')).toBe(true);
    conversation.close();
  });

  it.each(['before', 'after'] as const)(
    'asked %s the switch, the card asks for a tap, and is sent once more at most',
    async (when) => {
      const { conversation, sent } = await ask(when);
      conversation.setLanguage('ta');
      const cards = sent.flatMap((one) => (one.type === 'approval' ? [one.tap_only] : []));
      expect(cards).toEqual(when === 'before' ? [true] : [undefined, true]);
      conversation.close();
    },
  );

  it('a stop still refuses it', async () => {
    const { conversation, adapter } = await ask('after');
    conversation.userTurn('stop');
    expect(adapter.approvalDecisions).toEqual([{ id: 'apr_1', decision: 'deny' }]);
    conversation.close();
  });

  it.each(['before', 'after'] as const)(
    'asked %s the switch, it stays phone only after an undo, and the lines say so',
    async (when) => {
      const { conversation, adapter, speech } = await ask(when);
      conversation.leaveLanguage('ta', 'en', 'undone');
      expect(speech.calls.join(' ')).toContain(approvalPhonePrompt('Hermes', 'delete_files'));
      conversation.userTurn('speak English');
      conversation.userTurn('yes');
      conversation.userTurn('no');
      expect(adapter.approvalDecisions).toEqual([]);
      expect(speech.calls.at(-2)).toContain(approvalPhonePrompt('Hermes', 'delete_files'));
      expect(conversation.resolveApproval('apr_1', 'approve', 'tap')).toBe(true);
      conversation.close();
    },
  );

  it('one asked after the undo takes a spoken yes again', async () => {
    const t = setup(undefined, undefined, undefined, { agentName: 'Hermes' });
    t.conversation.setLanguage('ta');
    t.conversation.leaveLanguage('ta', 'en', 'undone');
    t.conversation.userTurn('do it');
    await flushMicrotasks();
    t.adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    expect(t.speech.calls.join(' ')).toContain(LINES.en.approvalPrompt('Hermes', 'delete_files'));
    hearQuestion(t);
    t.conversation.userSpeechStarted();
    t.conversation.userTurn('yes');
    expect(t.adapter.approvalDecisions).toEqual([{ id: 'apr_1', decision: 'approve' }]);
    t.conversation.close();
  });

  it('asked in Tamil, only the phone answers, whatever is said', async () => {
    const { conversation, adapter, speech } = await ask('before');
    expect(speech.calls.join(' ')).toContain(LINES.ta.approvalPrompt('Hermes', 'delete_files'));
    for (const said of ['yes', 'no', 'ஆமாம்', 'வேண்டாம்']) conversation.userTurn(said);
    expect(adapter.approvalDecisions).toEqual([]);
    expect(asks(speech, LINES.ta.approvalPrompt('Hermes', 'delete_files'))).toBe(2);
    expect(conversation.resolveApproval('apr_1', 'approve', 'tap')).toBe(true);
    conversation.close();
  });
});

describe('ConversationController loudspeaker hold (ADR-015, 2026-12-30)', () => {
  const SURE = {
    voiceMs: 40,
    detectMs: 20,
    speechProb: 0.99,
    sure: true as const,
    marginDb: 18.2,
  };
  const VOICE = { voiceMs: 200, detectMs: 220 };
  const ENDED = {
    peakDbfs: -10,
    floorDbfs: -40,
    loudMs: 40,
    spanMs: 40,
    gaps: 0,
    longestGapMs: 0,
    endQuietMs: 700,
  };
  async function holding(mode: 'off' | 'shadow' | 'on' = 'on', onHoldDisabled?: () => void) {
    const ctx = await speaking(onHoldDisabled === undefined ? {} : { onHoldDisabled });
    ctx.speech.played.set('gen_1', 2_000);
    ctx.conversation.setHold(mode);
    const count = (call: string) => ctx.speech.calls.filter((c) => c === call).length;
    const logged = (event: string) =>
      ctx.logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
    /** One short word that comes to nothing: held, then resumed 3 s after it. */
    const falseHold = () => {
      ctx.conversation.callerVoiceSustained(SURE);
      ctx.scheduler.advance(700);
      ctx.conversation.callerVoiceEnded(ENDED);
      ctx.scheduler.advance(2_300);
    };
    return { ...ctx, count, logged, falseHold };
  }

  it('a short word silences the agent, which listens for 3 s and goes on in the same turn', async () => {
    const { conversation, count, logged, scheduler, floors, of } = await holding();
    const [speakingTurn] = of('floor').slice(-1);
    conversation.callerOnset({ peakDbfs: -20, floorDbfs: -38 });
    conversation.callerVoiceSustained(SURE);
    expect(count('pause')).toBe(1);
    expect(floors().at(-1)).toBe('listening');
    expect(logged('voice_hold')).toEqual([
      expect.objectContaining({
        generation_id: 'gen_1',
        voice_ms: 40,
        speech_prob: 0.99,
        margin_db: 18.2,
        sure: true,
      }),
    ]);
    expect(logged('voice_paused')).toEqual([]);
    scheduler.advance(700);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(2_299);
    expect(count('resume')).toBe(0);
    expect(floors().at(-1)).toBe('listening');
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    expect(floors().slice(-3)).toEqual(['agent_speaking', 'listening', 'agent_speaking']);
    expect(of('floor').at(-1)?.turn_id).toBe(speakingTurn?.turn_id);
    expect(logged('voice_resumed')).toEqual([
      expect.objectContaining({
        reason: 'quiet',
        paused_ms: 3_000,
        hold: true,
        hold_strikes: 1,
        false_voice_pauses: 0,
      }),
    ]);
  });

  it('the 200 ms pause uses the same times on this route', async () => {
    const { conversation, count, scheduler } = await holding();
    conversation.callerVoiceSustained(VOICE);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(2_299);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
  });

  it('counts 3 s from the last loud frame, also one no onset fired for', async () => {
    const { speech, conversation, count, scheduler } = await holding();
    let loudAt = scheduler.now();
    Object.assign(speech, { callerLoudAt: () => loudAt });
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(700);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(1_300);
    loudAt = scheduler.now(); // 2 s in
    scheduler.advance(2_999);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
  });

  it('a word during the hold is the cut; "wait" only takes the floor', async () => {
    for (const [words, sent] of [
      ['what about tomorrow then', 2],
      ['wait', 1],
    ] as const) {
      const { adapter, conversation, speech, count, logged, floors, scheduler } = await holding();
      conversation.callerVoiceSustained(SURE);
      scheduler.advance(1_500);
      conversation.userSpeechStarted();
      expect(floors().at(-1)).toBe('listening');
      conversation.userPartial(words);
      expect(speech.calls.at(-1)).toBe('cancel barge_in');
      expect(logged('barge_in')).toEqual([
        expect.objectContaining({ source: 'voice', hold: true, voice_ms: 40, pause_ms: 1_500 }),
      ]);
      conversation.userTurn(words);
      await flushMicrotasks();
      expect(adapter.channels).toHaveLength(sent);
      expect(logged('floor_control')).toHaveLength(sent === 1 ? 1 : 0);
      if (sent === 1) expect(floors().at(-1)).toBe('listening');
      scheduler.advance(10_000);
      expect(count('resume')).toBe(0);
    }
  });

  it('"mm-hmm" goes on at once without a strike', async () => {
    const { adapter, conversation, count, logged, falseHold, scheduler, floors } = await holding();
    falseHold();
    falseHold();
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(1_200);
    conversation.userSpeechStarted();
    conversation.userPartial('Mm-hmm');
    conversation.userTurn('Mm-hmm.');
    await flushMicrotasks();
    expect(count('resume')).toBe(3);
    expect(count('cancel barge_in')).toBe(0);
    expect(adapter.channels).toHaveLength(1);
    expect(floors().at(-1)).toBe('agent_speaking');
    expect(logged('voice_resumed').at(-1)).toMatchObject({
      reason: 'backchannel',
      hold_strikes: 0,
    });
    expect(logged('voice_hold_disabled')).toEqual([]);
  });

  it('3 holds in a row that came to nothing put the call back on the 200 ms and 1 s rule', async () => {
    const { conversation, count, logged, falseHold, scheduler, floors } = await holding();
    for (let i = 0; i < 3; i += 1) falseHold();
    expect(count('resume')).toBe(3);
    expect(logged('voice_hold_disabled')).toEqual([
      expect.objectContaining({ reason: 'in_a_row', hold_strikes: 3, hold_strikes_total: 3 }),
    ]);
    conversation.callerVoiceSustained(SURE);
    expect(count('pause')).toBe(3);
    for (let i = 0; i < 3; i += 1) {
      conversation.callerVoiceSustained(VOICE);
      expect(floors().at(-1)).toBe('agent_speaking');
      conversation.callerVoiceEnded(ENDED);
      scheduler.advance(300);
    }
    expect(count('resume')).toBe(6);
    expect(logged('voice_pause_disabled')).toEqual([
      expect.objectContaining({ false_voice_pauses: 3 }),
    ]);
    conversation.callerVoiceSustained(VOICE);
    expect(count('pause')).toBe(6);
  });

  it('a hold that became a barge-in starts the count again', async () => {
    const { adapter, conversation, speech, count, logged, falseHold, scheduler } = await holding();
    falseHold();
    falseHold();
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(1_000);
    conversation.userSpeechStarted();
    conversation.userTurn('tell me something else instead');
    await flushMicrotasks();
    adapter.channels[1]!.text('Another answer entirely ');
    await flushMicrotasks();
    conversation.speechState('gen_2', 'playing');
    speech.played.set('gen_2', 2_000);
    falseHold();
    falseHold();
    expect(logged('voice_hold_disabled')).toEqual([]);
    falseHold();
    expect(logged('voice_hold_disabled')).toHaveLength(1);
    expect(count('resume')).toBe(5);
  });

  it('goes on after 8 s whatever STT is doing', async () => {
    const { conversation, count, logged, scheduler } = await holding();
    conversation.callerVoiceSustained(SURE);
    conversation.userSpeechStarted();
    scheduler.advance(7_999);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'cap', hold_strikes: 1 }),
    ]);
  });

  it('a word the agent also said is the caller once its echo is gone, and echo before that', async () => {
    const late = await holding();
    const from = late.scheduler.now();
    // Speech from 1 s into the hold on.
    Object.assign(late.speech, {
      callerSpeechMs: (since: number) => (since >= from + 1_000 ? 100 : 400),
    });
    late.conversation.callerVoiceSustained(SURE);
    late.scheduler.advance(1_000);
    late.conversation.userSpeechStarted();
    late.conversation.userPartial('part one');
    expect(late.speech.calls.at(-1)).toBe('cancel barge_in');
    expect(late.conversation.isOwnVoice('part one')).toBe(false);
    late.conversation.userTurn('part one');
    expect(late.logged('echo_rejected')).toEqual([]);
    expect(late.logged('short_turn_held')).toHaveLength(1);

    const early = await holding();
    early.conversation.callerVoiceSustained(SURE);
    early.scheduler.advance(999);
    early.conversation.userSpeechStarted();
    early.conversation.userPartial('part one');
    expect(early.count('resume')).toBe(1);
    expect(early.logged('voice_resumed')[0]).toMatchObject({ reason: 'echo', hold_strikes: 1 });
  });

  it('a turn STT began early counts as the caller too, once they were loud after the echo', async () => {
    const { speech, conversation, scheduler, logged } = await holding();
    let spokeMs = 0;
    Object.assign(speech, { callerSpeechMs: () => spokeMs });
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(200);
    conversation.userSpeechStarted();
    scheduler.advance(1_300);
    spokeMs = 100;
    conversation.userPartial('part one');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    expect(logged('echo_rejected')).toEqual([]);
  });

  it('a noise in the hold is not the caller: the words of the agent stay echo', async () => {
    const { speech, conversation, scheduler, logged } = await holding();
    // A cough 1.2 s in: loud, 80 ms of it scored as speech at most.
    Object.assign(speech, { callerLoudAt: () => scheduler.now(), callerSpeechMs: () => 80 });
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(1_500);
    conversation.userSpeechStarted();
    conversation.userPartial('part one');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(logged('echo_rejected')).toHaveLength(1);
  });

  /** The caller said this much, clearly, right at the onset. */
  const clearly = (ms: number) => ({
    callerSpeechMs: (_since: number, minProb = 0.5) => (minProb >= 0.9 ? ms : 400),
  });

  it('after 100 ms of clear speech it waits 4.5 s for the word, below that 3 s', async () => {
    for (const [ms, wait] of [
      [100, 4_500],
      [80, 3_000],
    ] as const) {
      const { speech, conversation, count, scheduler } = await holding();
      const asked: number[] = [];
      Object.assign(speech, {
        callerSpeechMs: (since: number, minProb = 0.5) => {
          if (minProb === 0.9) asked.push(since);
          return minProb === 0.9 ? ms : 400;
        },
      });
      const from = scheduler.now();
      conversation.callerVoiceSustained(SURE);
      scheduler.advance(700);
      conversation.callerVoiceEnded(ENDED);
      scheduler.advance(wait - 701);
      expect(count('resume')).toBe(0);
      scheduler.advance(1);
      expect(count('resume')).toBe(1);
      // From the onset 20 ms before the hold, with half a frame of slack.
      expect(new Set(asked)).toEqual(new Set([from - 30]));
    }
  });

  it('a word STT reports 3.6 s after the onset stops the agent, which never went on', async () => {
    const { speech, conversation, count, logged, scheduler } = await holding();
    Object.assign(speech, clearly(180));
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(700);
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(2_880);
    conversation.userSpeechStarted();
    conversation.userPartial('stop');
    expect(speech.calls.at(-1)).toBe('cancel barge_in');
    scheduler.advance(10_000);
    expect(count('resume')).toBe(0);
    expect(logged('voice_resumed')).toEqual([]);
  });

  it('the cap is a full strike, also after clear speech', async () => {
    const { speech, conversation, logged, scheduler } = await holding();
    Object.assign(speech, clearly(300));
    conversation.callerVoiceSustained(SURE);
    conversation.userSpeechStarted();
    scheduler.advance(8_000);
    expect(logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'cap', hold_strikes: 1, hold_strikes_total: 1 }),
    ]);
  });

  it('6 strikes over the call end the hold, however many barge-ins came between', async () => {
    const onHoldDisabled = vi.fn();
    const { adapter, conversation, speech, logged, falseHold, scheduler } = await holding(
      'on',
      onHoldDisabled,
    );
    for (let i = 0; i < 3; i += 1) {
      falseHold();
      if (i === 2) expect(onHoldDisabled).not.toHaveBeenCalled();
      falseHold();
      if (i === 2) break;
      conversation.callerVoiceSustained(SURE);
      scheduler.advance(1_000);
      conversation.userSpeechStarted();
      conversation.userTurn('tell me something else instead');
      await flushMicrotasks();
      adapter.channels[i + 1]!.text('Another answer entirely ');
      await flushMicrotasks();
      conversation.speechState(`gen_${i + 2}`, 'playing');
      speech.played.set(`gen_${i + 2}`, 2_000);
    }
    expect(logged('barge_in')).toHaveLength(2);
    expect(logged('voice_hold_disabled')).toEqual([
      expect.objectContaining({ reason: 'total', hold_strikes: 2, hold_strikes_total: 6 }),
    ]);
    expect(onHoldDisabled).toHaveBeenCalledTimes(1);
    const holds = logged('voice_hold').length;
    conversation.setHold('on'); // the route is reported again: still off
    falseHold();
    expect(logged('voice_hold')).toHaveLength(holds);
  });

  it('without a speech detector, a turn that began 1 s into the hold is never echo', async () => {
    for (const [at, echo] of [
      [999, true],
      [1_000, false],
    ] as const) {
      const { speech, conversation, scheduler, logged } = await holding();
      Object.assign(speech, { callerSpeechMs: () => undefined });
      conversation.callerVoiceSustained(VOICE);
      scheduler.advance(at);
      conversation.userSpeechStarted();
      scheduler.advance(500);
      conversation.userPartial('part one');
      expect(logged('echo_rejected')).toHaveLength(echo ? 1 : 0);
      expect(logged('barge_in')).toHaveLength(echo ? 0 : 1);
    }
  });

  it('a caller STT did not hear counts half: 6 such holds in a row, not 3', async () => {
    const { speech, logged, falseHold: hold, scheduler } = await holding();
    Object.assign(speech, clearly(300));
    const falseHold = () => {
      hold();
      scheduler.advance(1_500);
    };
    for (let i = 0; i < 5; i += 1) falseHold();
    expect(logged('voice_hold')).toHaveLength(5);
    expect(logged('voice_hold_disabled')).toEqual([]);
    falseHold();
    expect(logged('voice_hold_disabled')).toEqual([expect.objectContaining({ hold_strikes: 3 })]);
    falseHold();
    expect(logged('voice_hold')).toHaveLength(6);
  });

  it('once the agent goes on, what STT hears may be its echo again', async () => {
    const { speech, conversation, scheduler, logged } = await holding();
    conversation.callerVoiceSustained(SURE);
    scheduler.advance(2_000);
    conversation.userSpeechStarted();
    scheduler.advance(6_000); // the cap
    conversation.userPartial('part one');
    expect(speech.calls).not.toContain('cancel barge_in');
    expect(logged('echo_rejected')).toHaveLength(1);
  });

  it('an approval during a hold releases the output and is asked', async () => {
    const { speech, agent, conversation, scheduler, floors, logged } = await holding();
    conversation.callerVoiceSustained(SURE);
    agent.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    expect(speech.calls).toContain('resume');
    expect(speech.calls.indexOf('resume')).toBeLessThan(speech.calls.indexOf('begin gen_2'));
    expect(floors().at(-1)).not.toBe('listening');
    conversation.speechState('gen_2', 'playing');
    speech.played.set('gen_2', 2_000);
    conversation.callerVoiceSustained(SURE); // never over the question
    expect(speech.calls.filter((c) => c === 'pause')).toHaveLength(1);
    scheduler.advance(10_000);
    expect(logged('voice_resumed')).toEqual([]);
  });

  it('a voice that fails during a hold releases the output and the floor', async () => {
    const { conversation, count, scheduler, floors, logged } = await holding();
    conversation.callerVoiceSustained(SURE);
    conversation.speechState('gen_1', 'failed');
    expect(count('resume')).toBe(1);
    expect(floors().at(-1)).toBe('agent_working');
    scheduler.advance(10_000);
    expect(count('resume')).toBe(1);
    expect(logged('voice_resumed')).toEqual([]);
  });

  it('playback stopped elsewhere gives the floor back', async () => {
    const { conversation, floors } = await holding();
    conversation.callerVoiceSustained(SURE);
    conversation.playbackStopped();
    expect(floors().at(-1)).toBe('agent_speaking');
  });

  it('the call ending during a hold leaves no timer, resumes nothing and sends no floor', async () => {
    const { conversation, count, scheduler, of } = await holding();
    conversation.callerVoiceSustained(SURE);
    conversation.callerVoiceEnded(ENDED);
    const floorsSent = of('floor').length;
    conversation.close();
    scheduler.advance(10_000);
    expect(count('resume')).toBe(0);
    expect(of('floor')).toHaveLength(floorsSent);
    expect(scheduler.pending).toBe(0);
  });

  it('text that arrives during a hold goes to the same speech, in order, and the floor stays', async () => {
    const { speech, agent, conversation, floors, falseHold, scheduler } = await holding();
    conversation.callerVoiceSustained(SURE);
    agent.text('part two. ');
    agent.text('part three. ');
    await flushMicrotasks();
    expect(floors().at(-1)).toBe('listening');
    conversation.callerVoiceEnded(ENDED);
    scheduler.advance(2_300);
    const texts = speech.calls.filter((c) => c.startsWith('append')).join('|');
    expect(texts).toMatch(/^append gen_1 Part one .*part two.*part three/s);
    expect(speech.calls.filter((c) => c.startsWith('begin'))).toHaveLength(1);
    expect(speech.calls.at(-1)).toBe('resume');
    falseHold();
  });

  it('a hang-up the agent asked for during a hold waits until the answer has played', async () => {
    const adapter = new ScriptedAdapter();
    const hangups: number[] = [];
    const speech = new RecordingSpeech();
    const scheduler = new ManualScheduler();
    const conversation = new ConversationController({
      callId: CALL_ID,
      adapter,
      speech,
      scheduler,
      logger: recordingLogger(),
      send: () => undefined,
      onAgentHangup: () => hangups.push(scheduler.now()),
    });
    conversation.setHold('on');
    conversation.userTurn('that is all');
    await flushMicrotasks();
    adapter.channels[0]!.text('Goodbye then, talk to you soon. ');
    await flushMicrotasks();
    conversation.speechState('gen_1', 'playing');
    speech.played.set('gen_1', 2_000);
    conversation.callerVoiceSustained(SURE);
    adapter.channels[0]!.text('[[hangup]]');
    adapter.channels[0]!.done();
    await flushMicrotasks();
    scheduler.advance(7_999);
    expect(hangups).toEqual([]);
    scheduler.advance(1);
    expect(speech.calls.at(-1)).toBe('resume');
    conversation.speechState('gen_1', 'finished');
    expect(hangups).toEqual([]);
    scheduler.advance(60_000);
    expect(hangups).toHaveLength(1);
  });

  it('shadow only logs a short word, and pauses as before at 200 ms', async () => {
    const { speech, conversation, count, logged, scheduler, floors } = await holding('shadow');
    conversation.callerOnset({ peakDbfs: -20, floorDbfs: -38 });
    const before = [...speech.calls];
    conversation.callerVoiceSustained(SURE);
    expect(speech.calls).toEqual(before);
    expect(floors().at(-1)).toBe('agent_speaking');
    expect(logged('voice_hold_shadow')).toEqual([
      expect.objectContaining({ voice_ms: 40, speech_prob: 0.99, margin_db: 18.2 }),
    ]);
    conversation.callerVoiceSustained(VOICE);
    expect(logged('voice_paused')).toHaveLength(1);
    conversation.callerVoiceEnded(ENDED);
    conversation.callerVoiceSustained(SURE); // during a pause: must not hold it longer
    scheduler.advance(300);
    expect(count('resume')).toBe(1);
    expect(logged('voice_hold_shadow')).toHaveLength(1);
    scheduler.advance(5_000);
    expect(logged('caller_voice_episode')).toEqual([expect.objectContaining({ would_hold: true })]);
  });

  it('shadow logs nothing where a hold could not start, and off ignores short words', async () => {
    const start = await holding('shadow');
    start.speech.played.set('gen_1', 999);
    start.conversation.callerVoiceSustained(SURE);
    expect(start.logged('voice_hold_shadow')).toEqual([]);
    expect(start.logged('voice_pause_skipped')).toEqual([]);

    const off = await holding('off');
    off.conversation.callerVoiceSustained(SURE);
    expect(off.count('pause')).toBe(0);
  });
});

describe('ConversationController hold on loud scraps (ADR-015, SPEAKER_HOLD_LOUD)', () => {
  type Mode = 'off' | 'shadow' | 'on';
  const LOUD = {
    voiceMs: 100,
    detectMs: 60,
    speechProb: 0.42,
    loud: true as const,
    marginDb: 18.2,
  };
  const SURE = { voiceMs: 40, detectMs: 20, speechProb: 0.99, sure: true as const, marginDb: 18.2 };
  const ENDED = {
    peakDbfs: -10,
    floorDbfs: -40,
    loudMs: 100,
    spanMs: 100,
    gaps: 0,
    longestGapMs: 0,
    endQuietMs: 700,
  };
  async function scraps(holdLoud?: Mode, hold: Mode = 'on') {
    const ctx = await speaking(holdLoud === undefined ? {} : { holdLoud });
    ctx.speech.played.set('gen_1', 2_000);
    ctx.conversation.setHold(hold);
    /** Loud speech at a score of 0.7 or more, and at 0.9 or more, since any moment. */
    const heard = { sure: 0, clear: 0 };
    Object.assign(ctx.speech, {
      callerSpeechMs: (_since: number, minProb = 0.5) =>
        minProb >= 0.9 ? heard.clear : minProb >= 0.7 ? heard.sure : 0,
    });
    const count = (call: string) => ctx.speech.calls.filter((c) => c === call).length;
    const logged = (event: string) =>
      ctx.logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
    /** The voice went quiet 700 ms ago, and `ms` more pass. */
    const quiet = (ms: number) => {
      ctx.scheduler.advance(700);
      ctx.conversation.callerVoiceEnded(ENDED);
      ctx.scheduler.advance(ms);
    };
    const falseLoud = () => {
      ctx.conversation.callerVoiceSustained(LOUD);
      quiet(800);
    };
    const falseSure = () => {
      ctx.conversation.callerVoiceSustained(SURE);
      quiet(2_300);
    };
    return { ...ctx, heard, count, logged, quiet, falseLoud, falseSure };
  }

  it('silences the agent, and without speech in it goes on after 1.5 s of quiet', async () => {
    const { conversation, count, logged, quiet, scheduler, floors } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(1);
    expect(floors().at(-1)).toBe('listening');
    expect(logged('voice_hold')).toEqual([
      expect.objectContaining({
        trigger: 'loud',
        voice_ms: 100,
        speech_prob: 0.42,
        margin_db: 18.2,
      }),
    ]);
    quiet(799);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    expect(logged('voice_resumed')).toEqual([
      expect.objectContaining({
        reason: 'quiet',
        paused_ms: 1_500,
        trigger: 'loud',
        loud_strikes: 1,
        loud_strikes_total: 1,
        hold_strikes: 0,
        hold_strikes_total: 0,
      }),
    ]);
  });

  it('STT in a turn without words does not keep such a hold, before or after the quiet', async () => {
    for (const early of [true, false]) {
      const { conversation, count, quiet, scheduler } = await scraps('on');
      conversation.callerVoiceSustained(LOUD);
      if (early) conversation.userSpeechStarted();
      quiet(400);
      if (!early) conversation.userSpeechStarted();
      scheduler.advance(399);
      expect(count('resume')).toBe(0);
      scheduler.advance(1);
      expect(count('resume')).toBe(1);
    }
  });

  it('speech in it makes it an ordinary hold: 3 s, 4.5 s when clear', async () => {
    for (const [sure, clear, rest] of [
      [20, 0, 800],
      [40, 0, 2_300],
      [100, 100, 3_800],
    ] as const) {
      const { conversation, count, heard, quiet, scheduler } = await scraps('on');
      conversation.callerVoiceSustained(LOUD);
      Object.assign(heard, { sure, clear });
      quiet(rest - 1);
      expect(count('resume')).toBe(0);
      scheduler.advance(1);
      expect(count('resume')).toBe(1);
    }
  });

  it('speech that shows up during the short wait still makes it the long one', async () => {
    const { conversation, count, heard, quiet, scheduler } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    quiet(500);
    heard.sure = 40;
    scheduler.advance(1_799);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
  });

  it('with speech in it, an open turn of STT is waited for up to the 8 s cap', async () => {
    const { conversation, count, heard, logged, quiet, scheduler } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    conversation.userSpeechStarted();
    quiet(100);
    heard.sure = 40;
    scheduler.advance(7_199);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(logged('voice_resumed')).toEqual([expect.objectContaining({ reason: 'cap' })]);
  });

  it('a sure piece during it makes it an ordinary hold too', async () => {
    const { conversation, count, quiet, scheduler } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    scheduler.advance(100);
    conversation.callerVoiceSustained(SURE);
    expect(count('pause')).toBe(1);
    quiet(2_299);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
  });

  it('3 in a row turn only this trigger off; the ordinary hold keeps all its strikes', async () => {
    const { conversation, count, logged, falseLoud, falseSure } = await scraps('on');
    for (let i = 0; i < 3; i += 1) falseLoud();
    expect(logged('voice_hold_loud_disabled')).toEqual([
      expect.objectContaining({ reason: 'in_a_row', loud_strikes: 3, loud_strikes_total: 3 }),
    ]);
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(3);
    falseSure();
    falseSure();
    expect(count('pause')).toBe(5);
    expect(logged('voice_hold_disabled')).toEqual([]);
    falseSure();
    expect(logged('voice_hold_disabled')).toEqual([
      expect.objectContaining({ hold_strikes: 3, hold_strikes_total: 3 }),
    ]);
  });

  it('counts its own false alarms; a hold with speech in it is an ordinary one, whatever began it', async () => {
    const { conversation, logged, heard, falseLoud, falseSure, quiet } = await scraps('on');
    falseSure();
    falseSure();
    falseLoud();
    expect(logged('voice_resumed').at(-1)).toMatchObject({ hold_strikes: 2, loud_strikes: 1 });
    conversation.callerVoiceSustained(LOUD);
    Object.assign(heard, { sure: 100, clear: 100 });
    quiet(3_800);
    // The caller clearly spoke and STT missed it: half.
    expect(logged('voice_resumed').at(-1)).toMatchObject({ hold_strikes: 2.5, loud_strikes: 1 });
    expect(logged('voice_hold_disabled')).toEqual([]);
  });

  it('a TV that begins them and scores as speech turns the hold off after 3, not after 6', async () => {
    const { conversation, count, logged, heard, quiet } = await scraps('on');
    heard.sure = 40;
    for (let i = 0; i < 5; i += 1) {
      conversation.callerVoiceSustained(LOUD);
      quiet(2_300);
    }
    expect(count('pause')).toBe(3);
    expect(logged('voice_hold_disabled')).toHaveLength(1);
  });

  it('a noise that never goes quiet ends it after 3 s; speech in it keeps the 8 s cap', async () => {
    for (const [sure, cap] of [
      [0, 3_000],
      [40, 8_000],
    ] as const) {
      const { conversation, count, heard, logged, scheduler } = await scraps('on');
      conversation.callerVoiceSustained(LOUD);
      heard.sure = sure;
      scheduler.advance(cap - 1);
      expect(count('resume')).toBe(0);
      scheduler.advance(1);
      expect(logged('voice_resumed')).toEqual([
        expect.objectContaining({ reason: 'cap', paused_ms: cap }),
      ]);
      scheduler.advance(20_000);
      expect(count('resume')).toBe(1);
    }
  });

  it('a barge-in out of one starts the row again; 6 in the call are the end of it', async () => {
    const { adapter, conversation, speech, logged, falseLoud, scheduler } = await scraps('on');
    for (let round = 1; round <= 3; round += 1) {
      falseLoud();
      falseLoud();
      if (round === 3) break;
      expect(logged('voice_hold_loud_disabled')).toEqual([]);
      conversation.callerVoiceSustained(LOUD);
      scheduler.advance(1_000);
      conversation.userSpeechStarted();
      conversation.userTurn('tell me something else instead');
      expect(logged('barge_in')).toHaveLength(round);
      expect(logged('barge_in').at(-1)).toMatchObject({ hold: true, trigger: 'loud' });
      await flushMicrotasks();
      adapter.channels[round]!.text('Another answer entirely ');
      await flushMicrotasks();
      conversation.speechState(`gen_${round + 1}`, 'playing');
      speech.played.set(`gen_${round + 1}`, 2_000);
    }
    expect(logged('voice_hold_loud_disabled')).toEqual([
      expect.objectContaining({ reason: 'total', loud_strikes: 2, loud_strikes_total: 6 }),
    ]);
  });

  it('never in the first or last second of an answer', async () => {
    const { conversation, speech, count, logged } = await scraps('on');
    speech.played.set('gen_1', 999);
    conversation.callerVoiceSustained(LOUD);
    speech.played.set('gen_1', 2_000);
    Object.assign(speech, { totalAudioMs: () => 2_999 });
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(0);
    expect(logged('voice_pause_skipped').map((e) => e.reason)).toEqual([
      'answer_start',
      'answer_end',
    ]);
    Object.assign(speech, { totalAudioMs: () => 3_000 });
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(1);
  });

  it('never while an approval waits', async () => {
    const { adapter, speech, conversation, count, scheduler, logged } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    adapter.channels[0]!.push({
      type: 'approval.required',
      approval_id: 'apr_1',
      action: 'delete_files',
      title: 'Delete files',
    });
    await flushMicrotasks();
    expect(count('resume')).toBe(1); // the hold gives way to the question
    conversation.speechState('gen_2', 'playing');
    speech.played.set('gen_2', 2_000);
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(1);
    scheduler.advance(10_000);
    expect(logged('voice_resumed')).toEqual([]);
  });

  it('off, or without the hold itself, it does nothing at all', async () => {
    for (const [loud, hold] of [
      [undefined, 'on'],
      ['off', 'on'],
      ['on', 'off'],
      ['on', 'shadow'],
      ['shadow', 'shadow'],
    ] as const) {
      const { conversation, count, logger } = await scraps(loud, hold);
      const lines = logger.events.length;
      conversation.callerVoiceSustained(LOUD);
      expect(count('pause')).toBe(0);
      expect(logger.events).toHaveLength(lines);
    }
  });

  it('shadow logs one line and leaves an ordinary hold as it is', async () => {
    const { conversation, count, logged, quiet, scheduler } = await scraps('shadow');
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(0);
    expect(logged('voice_hold_shadow')).toEqual([
      expect.objectContaining({ trigger: 'loud', voice_ms: 100 }),
    ]);
    conversation.callerVoiceSustained(SURE);
    conversation.callerVoiceSustained(LOUD);
    expect(logged('voice_hold')).toEqual([expect.objectContaining({ trigger: 'sure' })]);
    quiet(2_299);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    expect(logged('voice_hold_shadow')).toHaveLength(1);
    expect(logged('voice_resumed')[0]).not.toHaveProperty('trigger');
  });

  it('a route change during it changes nothing of its end', async () => {
    const { conversation, count, quiet, scheduler } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    conversation.setHold('off');
    quiet(799);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    conversation.callerVoiceSustained(LOUD);
    expect(count('pause')).toBe(1);
  });

  it('the end of the call during it leaves no timer that does anything', async () => {
    const { conversation, count, logged, quiet, scheduler } = await scraps('on');
    conversation.callerVoiceSustained(LOUD);
    quiet(100);
    conversation.close();
    scheduler.advance(20_000);
    expect(count('resume')).toBe(0);
    expect(logged('voice_resumed')).toEqual([]);
  });
});

describe('ConversationController second listener in a hold (ADR-015, SPEAKER_HOLD_SECOND)', () => {
  const SURE = { voiceMs: 40, detectMs: 20, speechProb: 0.99, sure: true as const, marginDb: 18.2 };
  const ENDED = {
    peakDbfs: -10,
    floorDbfs: -40,
    loudMs: 40,
    spanMs: 40,
    gaps: 0,
    longestGapMs: 0,
    endQuietMs: 700,
  };
  type Mode = NonNullable<ConversationOptions['holdSecond']>;

  /** The agent speaks on an Android loudspeaker; `say` is clear speech our own detector hears. */
  async function listening(holdSecond: Mode = 'on', hold: Mode = 'on') {
    const ctx = await speaking({ holdSecond });
    const { conversation, scheduler, speech, logger, adapter } = ctx;
    speech.played.set('gen_1', 2_000);
    conversation.setHold(hold);
    const spoken: { at: number; ms: number; prob: number }[] = [];
    const detector = { on: true };
    Object.assign(speech, {
      callerSpeechMs: (since: number, minProb = 0.5) =>
        detector.on
          ? spoken
              .filter(({ at, prob }) => at >= since && prob >= minProb)
              .reduce((sum, { ms }) => sum + ms, 0)
          : undefined,
    });
    const say = (ms = 300, prob = 0.98) => void spoken.push({ at: scheduler.now() - 1, ms, prob });
    /** What the phone's echo canceller leaves of a short word said over the agent. */
    const weakly = () => say(40, 0.86);
    let index = -1;
    const start = () => {
      index += 1;
      conversation.secondHeard({ type: 'speech_started', turnIndex: index });
    };
    const partial = (text: string) =>
      conversation.secondHeard({ type: 'partial', turnIndex: index, text });
    const end = (text: string, mean = 0.9) =>
      conversation.secondHeard({
        type: 'turn_ended',
        turnIndex: index,
        text,
        confidence: { mean, min: mean, lowWords: 0 },
      });
    /** The second listener hears a whole turn at once. */
    const turn = (text: string) => {
      start();
      partial(text);
      end(text);
    };
    const count = (call: string) => speech.calls.filter((c) => c === call).length;
    const logged = (event: string) =>
      logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
    /** What the agent was asked after the first turn. */
    const asked = async () => {
      await flushMicrotasks();
      return adapter.channels.slice(1).map(({ turn }) => turn.text);
    };
    /** Main says the whole turn, 200 ms from its start to its end. */
    const main = (text: string) => {
      conversation.userSpeechStarted();
      conversation.userPartial(text);
      scheduler.advance(200);
      conversation.userTurn(text);
    };
    /** Held, said clearly, committed 1.5 s after the turn's end. */
    const committed = (text: string) => {
      conversation.callerVoiceSustained(SURE);
      say();
      scheduler.advance(500);
      turn(text);
      scheduler.advance(1_500);
    };
    return {
      ...ctx,
      detector,
      say,
      weakly,
      start,
      partial,
      end,
      turn,
      count,
      logged,
      asked,
      main,
      committed,
    };
  }

  it('sends what only it heard 1.5 s after its last turn, long before the cap', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.conversation.userSpeechStarted(); // the call's own hearing: a turn without a word
    for (const text of ['Stop that please.', 'What is the weather', 'in Chennai tomorrow?']) {
      t.say();
      t.scheduler.advance(600);
      t.turn(text);
    }
    t.scheduler.advance(1_499);
    expect(await t.asked()).toEqual([]);
    expect(t.count('cancel barge_in')).toBe(0);
    t.scheduler.advance(1);
    expect(await t.asked()).toEqual(['Stop that please. What is the weather in Chennai tomorrow?']);
    expect(t.logged('second_turn_committed')).toEqual([
      {
        event: 'second_turn_committed',
        call_id: CALL_ID,
        generation_id: 'gen_1',
        reason: 'second_done',
        turns: 3,
        words: 10,
        hold_ms: 3_300,
        since_last_ms: 1_500,
        main: 'open',
        conf_mean: 0.9,
      },
    ]);
    expect(t.logged('barge_in')).toEqual([
      expect.objectContaining({ heard_by: 'second', hold: true, source: 'voice' }),
    ]);
    t.scheduler.advance(10_000);
    expect(t.count('resume')).toBe(0);
    expect(t.logged('voice_resumed')).toEqual([]);
    expect(await t.asked()).toHaveLength(1);
    // Numbers and codes only.
    expect(JSON.stringify(t.logger.events)).not.toMatch(/Chennai|weather/i);
  });

  it('a new turn of its own starts the 1.5 s again', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.turn('Cancel the meeting');
    t.scheduler.advance(1_400);
    t.start(); // no word yet
    t.scheduler.advance(1_000);
    expect(await t.asked()).toEqual([]);
    t.end('with the bank on Friday');
    t.scheduler.advance(1_499);
    expect(await t.asked()).toEqual([]);
    t.scheduler.advance(1);
    expect(await t.asked()).toEqual(['Cancel the meeting with the bank on Friday']);
  });

  it('clear speech since its last turn holds the early send back until it is heard', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.turn('Cancel the meeting');
    t.scheduler.advance(1_000);
    t.say();
    t.scheduler.advance(1_000);
    expect(await t.asked()).toEqual([]);
    t.turn('no wait keep it');
    t.scheduler.advance(1_500);
    expect(await t.asked()).toEqual(['Cancel the meeting no wait keep it']);
  });

  it('a turn it gave up on lets the wait go on', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.turn('Cancel the meeting');
    t.scheduler.advance(1_000);
    t.start();
    t.scheduler.advance(1_000);
    t.conversation.secondHeard({ type: 'speech_discarded', turnIndex: 1 });
    t.scheduler.advance(0);
    expect(await t.asked()).toEqual(['Cancel the meeting']);
  });

  it('without clear speech nothing is sent: 4.5 s, then on with half a strike', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say(80);
    t.scheduler.advance(700);
    t.conversation.callerVoiceEnded(ENDED);
    t.scheduler.advance(1_000);
    t.turn('Cancel the meeting'); // after the 3 s wait had begun
    t.scheduler.advance(2_799);
    expect(t.count('resume')).toBe(0);
    t.scheduler.advance(1);
    expect(await t.asked()).toEqual([]);
    expect(t.logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'quiet', paused_ms: 4_500, hold_strikes: 0.5 }),
    ]);
    expect(t.logged('second_turn_unused')).toEqual([
      expect.objectContaining({ reason_code: 'not_clear', words: 3 }),
    ]);
    expect(t.logged('second_turn_committed')).toEqual([]);
  });

  it('commits at the end of the quiet when speech since kept it from doing so before', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.scheduler.advance(700);
    t.conversation.callerVoiceEnded(ENDED);
    t.turn('Cancel the meeting');
    t.scheduler.advance(100);
    t.say();
    t.scheduler.advance(3_700);
    expect(await t.asked()).toEqual(['Cancel the meeting']);
    expect(t.logged('second_turn_committed')[0]).toMatchObject({ reason: 'quiet', main: 'silent' });
  });

  it('a sentence it is still in keeps the agent waiting, but never past the cap', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.scheduler.advance(700);
    t.conversation.callerVoiceEnded(ENDED);
    t.start();
    t.partial('What about the');
    t.scheduler.advance(7_299);
    expect(t.count('resume')).toBe(0);
    t.scheduler.advance(1);
    expect(t.logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'cap', hold_strikes: 1 }),
    ]);
    expect(t.logged('second_turn_unused')).toEqual([
      expect.objectContaining({ reason_code: 'no_turn' }),
    ]);
    expect(await t.asked()).toEqual([]);
  });

  it('echo, an old turn and other letters are never sent', async () => {
    for (const [text, reason] of [
      ['Part one', 'echo'],
      ['what about tomorrow then', 'began_before'],
      ['வாட் அபௌட் டுமாரோ', 'other_script'],
    ] as const) {
      const t = await listening();
      t.start();
      if (reason === 'began_before') t.scheduler.advance(1_021);
      t.conversation.callerVoiceSustained(SURE);
      t.say();
      t.partial(text);
      t.end(text);
      t.scheduler.advance(8_000);
      expect(await t.asked()).toEqual([]);
      expect(t.count('resume')).toBe(1);
      expect(t.logged('second_ignored')).toEqual([
        expect.objectContaining({ reason_code: reason }),
      ]);
      expect(t.logged('voice_hold_second')).toHaveLength(reason === 'other_script' ? 1 : 0);
    }
  });

  it('"mm-hmm" goes on without a strike and is no turn', async () => {
    const t = await listening();
    t.committed('Mm-hmm.');
    expect(await t.asked()).toEqual([]);
    expect(t.logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'backchannel', hold_strikes: 0 }),
    ]);
    t.main('Mm-hmm.'); // its late copy
    expect(await t.asked()).toEqual([]);
    expect(t.count('cancel barge_in')).toBe(0);
  });

  it('"wait" only takes the floor, and one word waits 1.5 s for more', async () => {
    const wait = await listening();
    wait.committed('Wait.');
    expect(wait.count('cancel barge_in')).toBe(1);
    expect(wait.logged('floor_control')).toHaveLength(1);
    wait.scheduler.advance(5_000);
    expect(await wait.asked()).toEqual([]);

    const word = await listening();
    word.committed('Tomorrow?');
    word.scheduler.advance(1_499);
    expect(await word.asked()).toEqual([]);
    word.main('Tomorrow?'); // late: dropped, and the held word goes once
    expect(await word.asked()).toEqual(['Tomorrow?']);
    word.scheduler.advance(5_000);
    expect(await word.asked()).toHaveLength(1);
  });

  it('once the call’s own hearing has words, only those count', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.conversation.userSpeechStarted();
    t.conversation.userPartial('yeah');
    t.turn('yeah what about tomorrow');
    t.scheduler.advance(2_000);
    expect(await t.asked()).toEqual([]);
    expect(t.logged('second_ignored')).toEqual([
      expect.objectContaining({ reason_code: 'main_words' }),
    ]);
    t.conversation.userTurn('yeah what about tomorrow');
    t.scheduler.advance(10_000);
    expect(await t.asked()).toEqual(['yeah what about tomorrow']);
    expect(t.logged('second_turn_committed')).toEqual([]);
  });

  describe('the same words from the call’s own hearing afterwards', () => {
    const SAID = 'What about tomorrow then';
    async function after() {
      const t = await listening();
      t.committed(SAID);
      expect(await t.asked()).toEqual([SAID]);
      t.adapter.channels[1]!.text('Another answer entirely ');
      await flushMicrotasks();
      t.conversation.speechState('gen_2', 'playing');
      t.speech.played.set('gen_2', 2_000);
      return t;
    }

    it('are dropped, and do not cut the answer to them', async () => {
      const t = await after();
      t.main('What about tomorrow, Ben?');
      expect(await t.asked()).toHaveLength(1);
      expect(t.count('cancel barge_in')).toBe(1);
      expect(t.floors().at(-1)).toBe('agent_speaking');
      expect(t.logged('second_late_dropped')).toEqual([
        expect.objectContaining({ reason_code: 'no_new_speech', words: 4, words_kept: 0 }),
      ]);
      t.say(); // new speech changes nothing about the same words
      t.main('What about tomorrow then?');
      expect(await t.asked()).toHaveLength(1);
      expect(t.count('cancel barge_in')).toBe(1);
      expect(t.logged('second_late_dropped')[1]).toMatchObject({ reason_code: 'same_words' });
    });

    it('with more said since: only that is sent', async () => {
      const t = await after();
      t.say();
      t.main('What about tomorrow then and also on Friday');
      expect(t.count('cancel barge_in')).toBe(2);
      expect(await t.asked()).toEqual([SAID, 'and also on Friday']);
      expect(t.logged('second_late_trimmed')).toEqual([
        expect.objectContaining({ words: 8, words_kept: 4 }),
      ]);
    });

    it('a new sentence that begins like it is whole', async () => {
      const t = await after();
      t.say();
      t.main('What time is it');
      expect(await t.asked()).toEqual([SAID, 'What time is it']);
    });

    it('"stop" and "no" over the new answer cut it, however weak', async () => {
      for (const [word, weak, sent] of [
        ['stop', true, 1],
        ['stop', false, 1], // not a trace of it left for our detector
        ['one second', false, 1],
        ['no', true, 2],
        ['no', false, 2],
      ] as const) {
        const t = await after();
        if (weak) t.weakly();
        t.conversation.userSpeechStarted();
        t.conversation.userPartial(word);
        expect(t.count('cancel barge_in')).toBe(2);
        t.conversation.userTurn(word);
        t.scheduler.advance(1_500); // a short word waits for more
        expect(await t.asked()).toHaveLength(sent);
        expect(t.logged('floor_control')).toHaveLength(sent === 1 ? 1 : 0);
        expect(t.logged('second_late_dropped')).toEqual([]);
      }
    });

    it('the same in a new hold: the word is the cut, not a hold that goes on', async () => {
      for (const word of ['stop', 'no']) {
        const t = await after();
        t.conversation.callerVoiceSustained(SURE);
        t.weakly();
        t.scheduler.advance(500);
        t.conversation.userSpeechStarted();
        t.conversation.userPartial(word);
        expect(t.logged('barge_in')).toHaveLength(2);
        t.turn('stop it now please'); // the second listener's no longer count
        t.conversation.userTurn(word);
        t.scheduler.advance(10_000);
        expect(t.count('resume')).toBe(0);
        expect(t.logged('second_turn_committed')).toHaveLength(1);
        expect((await t.asked()).length).toBe(word === 'no' ? 2 : 1);
      }
    });

    it('a short answer heard a little differently is not sent twice', async () => {
      for (const [said, late] of [
        ['Sure.', 'Yeah, sure.'],
        ['Sure.', 'Sure, sure.'],
        ['Yes.', 'Yeah, okay.'],
        ['No.', 'Oh no.'],
        ['Send it.', 'Okay send it.'],
      ] as const) {
        const t = await listening();
        t.committed(said);
        t.scheduler.advance(1_600); // a short turn waits before it goes
        expect(await t.asked()).toEqual([said]);
        t.weakly();
        t.main(late);
        t.scheduler.advance(5_000);
        expect(await t.asked()).toEqual([said]);
        expect(t.logged('second_late_dropped')).toEqual([
          expect.objectContaining({ reason_code: 'same_words' }),
        ]);
      }
    });

    it('what follows a short answer is new', async () => {
      const t = await listening();
      t.committed('Sure.');
      t.scheduler.advance(1_600);
      expect(await t.asked()).toEqual(['Sure.']);
      t.weakly();
      t.main('Yeah, sure, book a table for two');
      t.scheduler.advance(5_000);
      const asked = await t.asked();
      expect(asked).toHaveLength(2);
      expect(asked[1]).toMatch(/Sure\. book a table for two$/); // over the first answer: one request
      expect(asked[1]).not.toContain('Yeah');
    });

    it('a short answer heard differently approves nothing', async () => {
      const t = await listening();
      t.committed('Sure.');
      t.scheduler.advance(1_600);
      await flushMicrotasks();
      t.adapter.channels[1]!.push({
        type: 'approval.required',
        approval_id: 'apr_1',
        action: 'delete_files',
        title: 'Delete files',
      });
      await flushMicrotasks();
      t.say();
      t.main('Yeah, sure.');
      expect(t.adapter.approvalDecisions).toEqual([]);
      expect(t.logged('second_late_dropped')).toEqual([
        expect.objectContaining({ reason_code: 'approval' }),
      ]);
      t.conversation.close();
    });

    it('a new request goes on when little of it is left for our detector', async () => {
      const t = await after();
      t.weakly();
      t.main('Book a table for two');
      expect(t.count('cancel barge_in')).toBe(2);
      expect(await t.asked()).toEqual([SAID, 'Book a table for two']);
    });

    it('a detector that failed since says nothing against new words', async () => {
      const t = await after();
      t.detector.on = false;
      t.main(SAID);
      expect(await t.asked()).toEqual([SAID]);
      t.main('Book a table for two');
      expect(await t.asked()).toEqual([SAID, 'Book a table for two']);
    });

    it('a stop said again cuts again; other words said again stay a copy', async () => {
      for (const [word, cuts] of [
        ['Stop.', 2],
        ['One second.', 2],
        ['No.', 1],
      ] as const) {
        const t = await listening();
        t.committed(`${word} What about tomorrow then`);
        await flushMicrotasks();
        t.adapter.channels[1]!.text('Another answer entirely ');
        await flushMicrotasks();
        t.conversation.speechState('gen_2', 'playing');
        t.speech.played.set('gen_2', 2_000);
        t.main(word); // its late copy
        expect(t.count('cancel barge_in')).toBe(1);
        t.weakly();
        t.main(word);
        expect(t.count('cancel barge_in')).toBe(cuts);
        t.scheduler.advance(5_000);
        expect(await t.asked()).toHaveLength(1);
      }
    });

    it('"one second" said again into silence is no request', async () => {
      const t = await listening();
      t.committed('One second.');
      t.weakly();
      t.main('One second.');
      t.scheduler.advance(5_000);
      expect(await t.asked()).toEqual([]);
    });

    describe('in a turn that was open at the time', () => {
      async function open() {
        const t = await listening();
        t.conversation.callerVoiceSustained(SURE);
        t.conversation.userSpeechStarted();
        t.say();
        t.turn(SAID);
        t.scheduler.advance(1_500);
        expect(await t.asked()).toEqual([SAID]);
        return t;
      }

      it('a "yes" never approves what was asked meanwhile: it is asked again', async () => {
        const t = await open();
        t.adapter.channels[1]!.push({
          type: 'approval.required',
          approval_id: 'apr_1',
          action: 'delete_files',
          title: 'Delete files',
        });
        await flushMicrotasks();
        t.say();
        t.conversation.userTurn('yes');
        expect(t.adapter.approvalDecisions).toEqual([]);
        expect(t.logged('second_late_dropped')).toEqual([
          expect.objectContaining({ reason_code: 'approval' }),
        ]);
        expect(asks(t.speech, 'wants to delete files. Say yes or no')).toBe(2);
        t.conversation.close();
      });

      it('the new answer’s echo is dropped, alone or after the words', async () => {
        for (const text of ['Another answer entirely', `${SAID} another answer entirely`]) {
          const t = await open();
          t.adapter.channels[1]!.text('Another answer entirely ');
          await flushMicrotasks();
          t.conversation.speechState('gen_2', 'playing');
          t.speech.played.set('gen_2', 2_000);
          t.say();
          t.conversation.userTurn(text);
          expect(await t.asked()).toEqual([SAID]);
          expect(t.logged('second_late_dropped')).toEqual([
            expect.objectContaining({ reason_code: 'echo' }),
          ]);
        }
      });

      it('"one second" over the new answer only takes the floor', async () => {
        const t = await open();
        t.adapter.channels[1]!.text('Another answer entirely ');
        await flushMicrotasks();
        t.conversation.speechState('gen_2', 'playing');
        t.speech.played.set('gen_2', 2_000);
        t.conversation.userTurn('One second.');
        expect(t.count('cancel barge_in')).toBe(2);
        expect(await t.asked()).toEqual([SAID]);
      });
    });

    it('a "yes" with no voice since the question never approves', async () => {
      const t = await listening();
      t.committed(SAID);
      await flushMicrotasks();
      t.weakly(); // before the question
      t.scheduler.advance(100);
      t.adapter.channels[1]!.push({
        type: 'approval.required',
        approval_id: 'apr_1',
        action: 'delete_files',
        title: 'Delete files',
      });
      await flushMicrotasks();
      t.main('yes');
      expect(t.adapter.approvalDecisions).toEqual([]);
      expect(asks(t.speech, 'wants to delete files. Say yes or no')).toBe(2);
      hearQuestion(t);
      t.weakly();
      t.main('yes');
      expect(t.adapter.approvalDecisions).toEqual([{ id: 'apr_1', decision: 'approve' }]);
      t.conversation.close();
    });

    it('6 s later it is a turn like any other', async () => {
      const t = await after();
      t.scheduler.advance(6_001);
      t.main(SAID);
      expect(await t.asked()).toEqual([SAID, SAID]);
    });

    it('a turn open at the time is judged whenever it ends', async () => {
      const t = await listening();
      t.conversation.callerVoiceSustained(SURE);
      t.conversation.userSpeechStarted();
      t.say();
      t.turn(SAID);
      t.scheduler.advance(1_500);
      expect(await t.asked()).toEqual([SAID]);
      t.scheduler.advance(7_000);
      t.conversation.userPartial(SAID);
      t.conversation.userTurn(SAID);
      expect(await t.asked()).toEqual([SAID]);
      t.main('and now something else'); // the next turn is not
      expect(await t.asked()).toHaveLength(2);
    });

    it('never answer an approval asked meanwhile', async () => {
      const t = await listening();
      t.committed('yes do that');
      await flushMicrotasks();
      t.adapter.channels[1]!.push({
        type: 'approval.required',
        approval_id: 'apr_1',
        action: 'delete_files',
        title: 'Delete files',
      });
      await flushMicrotasks();
      t.main('yes do that');
      t.say();
      t.main('yes do that yes');
      expect(t.adapter.approvalDecisions).toEqual([]);
      expect(t.logged('second_late_dropped').map((f) => f.reason_code)).toEqual([
        'approval',
        'approval',
      ]);
      expect(asks(t.speech, 'wants to delete files. Say yes or no')).toBe(2);
      hearQuestion(t);
      t.scheduler.advance(6_001);
      t.say();
      t.main('yes');
      expect(t.adapter.approvalDecisions).toEqual([{ id: 'apr_1', decision: 'approve' }]);
      t.conversation.close();
    });
  });

  it('words in other letters make the hold wait, but are a whole strike', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.conversation.callerVoiceEnded(ENDED);
    t.turn('வாட் அபௌட் டுமாரோ');
    t.scheduler.advance(3_799);
    expect(t.count('resume')).toBe(0);
    t.scheduler.advance(1);
    expect(t.logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'quiet', hold_strikes: 1 }),
    ]);
  });

  it('gone in the middle of a hold: what it finished still counts, and nothing hangs', async () => {
    const t = await listening();
    t.conversation.callerVoiceSustained(SURE);
    t.say();
    t.turn('Cancel the meeting');
    t.start();
    t.partial('with the');
    t.conversation.secondGone();
    t.scheduler.advance(1_500);
    expect(await t.asked()).toEqual(['Cancel the meeting']);

    const open = await listening();
    open.conversation.callerVoiceSustained(SURE);
    open.start();
    open.partial('Cancel the');
    open.conversation.secondGone();
    open.conversation.callerVoiceEnded(ENDED);
    open.scheduler.advance(3_800);
    expect(open.count('resume')).toBe(1);
    // The next one numbers its turns from the start.
    open.conversation.callerVoiceSustained(SURE);
    open.say();
    const again = { turnIndex: 0, text: 'Cancel the meeting' };
    open.conversation.secondHeard({ type: 'turn_ended', ...again });
    open.scheduler.advance(1_500);
    expect(await open.asked()).toEqual(['Cancel the meeting']);
  });

  it('the call ending, or playback stopping, leaves no timer and sends nothing', async () => {
    for (const stop of ['close', 'playbackStopped'] as const) {
      const t = await listening();
      t.conversation.callerVoiceSustained(SURE);
      t.say();
      t.turn('Cancel the meeting');
      const before = t.scheduler.pending;
      t.conversation[stop]();
      if (stop === 'close') expect(t.scheduler.pending).toBe(0);
      else expect(t.scheduler.pending).toBe(before - 2); // the cap and the 1.5 s
      t.scheduler.advance(10_000);
      expect(await t.asked()).toEqual([]);
    }
  });

  it('off and shadow act alike, and shadow logs what on would send, once', async () => {
    const run = async (mode: Mode) => {
      const t = await listening(mode);
      t.conversation.callerVoiceSustained(SURE);
      t.say();
      t.scheduler.advance(700);
      t.conversation.callerVoiceEnded(ENDED);
      t.turn('Cancel the meeting');
      t.start();
      t.partial('and the');
      t.scheduler.advance(3_000);
      t.end('and the other one');
      t.scheduler.advance(10_000);
      // A quiet one: words from it alone do not make the wait longer.
      t.conversation.callerVoiceSustained(SURE);
      t.turn('Cancel the meeting');
      t.conversation.callerVoiceEnded(ENDED);
      t.scheduler.advance(10_000);
      expect(await t.asked()).toEqual([]);
      const second = (event: unknown) => String(event).includes('second');
      const [extra, same] = [true, false].map((want) =>
        t.logger.events.filter((e) => second(e.fields.event) === want).map((e) => e.fields),
      );
      return { calls: t.speech.calls, floors: t.floors(), same, extra: extra! };
    };
    const off = await run('off');
    const { extra, ...shadow } = await run('shadow');
    expect({ ...shadow, extra: [] }).toEqual(off);
    expect(extra.filter((f) => f.event === 'second_turn_shadow')).toEqual([
      expect.objectContaining({ reason: 'quiet', turns: 2 }),
    ]);
  });

  it('shadow only logs the early send too', async () => {
    const t = await listening('shadow');
    t.committed('Cancel the meeting');
    expect(t.logged('second_turn_shadow')).toEqual([
      expect.objectContaining({ reason: 'second_done', words: 3 }),
    ]);
    expect(t.logged('second_turn_committed')).toEqual([]);
    expect(await t.asked()).toEqual([]);
    expect(t.count('cancel barge_in')).toBe(0);
    t.scheduler.advance(6_000); // the cap, as without it
    expect(t.logged('voice_resumed')).toEqual([
      expect.objectContaining({ reason: 'cap', hold_strikes: 1 }),
    ]);
    expect(t.logged('second_turn_shadow')).toHaveLength(1);
  });

  it('does nothing in an ordinary pause, or once the phone has left the loudspeaker', async () => {
    const pause = await listening('on', 'off');
    pause.conversation.callerVoiceSustained({ voiceMs: 200, detectMs: 220 });
    pause.say();
    pause.turn('Cancel the meeting');
    pause.conversation.callerVoiceEnded(ENDED);
    pause.scheduler.advance(300);
    expect(pause.count('resume')).toBe(1);

    const left = await listening();
    left.conversation.callerVoiceSustained(SURE);
    left.conversation.setHold('off');
    left.say();
    left.turn('Cancel the meeting');
    left.scheduler.advance(8_000);
    expect(left.count('resume')).toBe(1);
    for (const t of [pause, left]) {
      expect(await t.asked()).toEqual([]);
      expect(t.logger.events.some((e) => String(e.fields.event).includes('second'))).toBe(false);
    }
  });

  it('sending resets the strikes in a row, not those of the call', async () => {
    const t = await listening();
    const falseHold = () => {
      t.conversation.callerVoiceSustained(SURE);
      t.conversation.callerVoiceEnded(ENDED);
      t.scheduler.advance(3_000);
    };
    falseHold();
    falseHold();
    t.committed('Tell me something else');
    expect(await t.asked()).toHaveLength(1);
    t.adapter.channels[1]!.text('Another answer entirely ');
    await flushMicrotasks();
    t.conversation.speechState('gen_2', 'playing');
    t.speech.played.set('gen_2', 2_000);
    falseHold();
    expect(t.logged('voice_resumed').at(-1)).toMatchObject({
      hold_strikes: 1,
      hold_strikes_total: 3,
    });
  });

  it('waits behind an agent that works with tools, once', async () => {
    const t = await listening();
    t.agent.push({ type: 'tool.start', tool_call_id: 't', tool_name: 'read' });
    await flushMicrotasks();
    t.agent.text('Part two of it ');
    await flushMicrotasks();
    t.conversation.speechState('gen_1', 'finished');
    await flushMicrotasks();
    const id = t.speech.calls.filter((c) => c.startsWith('begin')).length;
    t.conversation.speechState(`gen_${id}`, 'playing');
    t.speech.played.set(`gen_${id}`, 2_000);
    t.committed('What about tomorrow then');
    expect(t.logged('second_turn_committed')).toHaveLength(1);
    t.main('What about tomorrow then');
    expect(await t.asked()).toEqual([]);
    expect(t.logged('turn_queued')).toHaveLength(1);
    t.conversation.close();
  });
});

describe('ConversationController "Yes?" in a hold (ADR-015, SPEAKER_HOLD_LINE)', () => {
  const SURE = { voiceMs: 40, detectMs: 20, speechProb: 0.99, sure: true as const, marginDb: 18.2 };
  const ENDED = {
    peakDbfs: -10,
    floorDbfs: -40,
    loudMs: 100,
    spanMs: 100,
    gaps: 0,
    longestGapMs: 0,
    endQuietMs: 700,
  };
  async function held(holdLine = true, ready = true) {
    const ctx = await speaking({ holdLine, holdSecond: 'on' });
    ctx.speech.played.set('gen_1', 2_000);
    ctx.conversation.setHold('on');
    /** Clear speech since the onset, and since "Yes?" was over. */
    const heard = { clear: 60, after: 0, loudAt: undefined as number | undefined };
    const saidAt: number[] = [];
    Object.assign(ctx.speech, {
      callerSpeechMs: (since: number) =>
        since > (saidAt.at(-1) ?? Infinity) ? heard.after : heard.clear,
      callerLoudAt: () => heard.loudAt,
      prepareHoldLine: (language: string, text: string) =>
        ctx.speech.calls.push(`prepare ${language} ${text}`),
      sayInHold: () => {
        if (!ready) return undefined;
        saidAt.push(ctx.scheduler.now());
        return 400;
      },
    });
    const logged = (event: string) =>
      ctx.logger.events.filter((e) => e.fields.event === event).map((e) => e.fields);
    const count = (call: string) => ctx.speech.calls.filter((c) => c === call).length;
    /** One word over the agent, then quiet for 700 ms (when the episode closes). */
    const word = () => {
      ctx.conversation.callerVoiceSustained(SURE);
      ctx.scheduler.advance(700);
      ctx.conversation.callerVoiceEnded(ENDED);
    };
    return { ...ctx, heard, saidAt, logged, count, word };
  }

  it('is made ready once the agent plays on such a loudspeaker, in the language of the call', async () => {
    const { conversation, count } = await held();
    conversation.speechState('gen_1', 'playing');
    expect(count('prepare en Yes?')).toBe(1);
    const off = await held(false);
    off.conversation.speechState('gen_1', 'playing');
    expect(off.count('prepare en Yes?')).toBe(0);
  });

  it('is said once, 0.8 s after the voice ended, and the caller gets 3 s from its end', async () => {
    const { word, scheduler, saidAt, count, logged } = await held();
    word();
    scheduler.advance(99);
    expect(saidAt).toHaveLength(0);
    scheduler.advance(1);
    expect(saidAt).toHaveLength(1);
    expect(logged('hold_line')).toEqual([
      expect.objectContaining({ since_hold_ms: 800, since_quiet_ms: 800, audio_ms: 400 }),
    ]);
    scheduler.advance(3_399);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    expect(saidAt).toHaveLength(1);
    expect(logged('hold_line_unanswered')).toHaveLength(1);
  });

  it('stays silent when words came first, the voice was not surely speech, or it is off', async () => {
    const words = await held();
    words.word();
    words.conversation.userSpeechStarted();
    words.conversation.userPartial('okay');
    words.scheduler.advance(2_000);
    expect(words.saidAt).toHaveLength(0);

    const noise = await held();
    noise.heard.clear = 20;
    noise.word();
    noise.scheduler.advance(2_000);
    expect(noise.saidAt).toHaveLength(0);

    const off = await held(false);
    off.word();
    off.scheduler.advance(2_000);
    expect(off.saidAt).toHaveLength(0);

    const second = await held();
    second.word();
    second.conversation.secondHeard({ type: 'speech_started', turnIndex: 0 });
    second.conversation.secondHeard({ type: 'partial', turnIndex: 0, text: 'tell me more' });
    second.scheduler.advance(2_000);
    expect(second.saidAt).toHaveLength(0);
  });

  it('waits while the caller goes on talking', async () => {
    const { word, scheduler, saidAt, heard } = await held();
    word();
    heard.loudAt = scheduler.now() + 50;
    scheduler.advance(100);
    expect(saidAt).toHaveLength(0);
    scheduler.advance(749);
    expect(saidAt).toHaveLength(0);
    scheduler.advance(1);
    expect(saidAt).toHaveLength(1);
  });

  it('a voice that is not ready leaves the hold as it was', async () => {
    const { word, scheduler, count, logged } = await held(true, false);
    word();
    scheduler.advance(2_299);
    expect(count('resume')).toBe(0);
    scheduler.advance(1);
    expect(count('resume')).toBe(1);
    expect(logged('hold_line_skipped')).toEqual([
      expect.objectContaining({ reason_code: 'not_ready' }),
    ]);
  });

  it('its own echo neither cuts the answer nor reaches the agent', async () => {
    const { word, scheduler, conversation, adapter, count, logged } = await held();
    word();
    scheduler.advance(300);
    conversation.userSpeechStarted();
    conversation.userPartial('Yes?');
    expect(count('cancel barge_in')).toBe(0);
    expect(count('resume')).toBe(0);
    conversation.userTurn('Yes?');
    await flushMicrotasks();
    expect(adapter.channels).toHaveLength(1);
    expect(logged('echo_rejected')).toEqual([expect.objectContaining({ phase: 'hold_line' })]);
    scheduler.advance(4_000);
    expect(count('resume')).toBe(1);
  });

  it("its echo in front of the caller's words is taken off, also in a turn that began before it", async () => {
    for (const before of [true, false]) {
      const { word, scheduler, conversation, adapter, count, logged } = await held();
      word();
      if (before) conversation.userSpeechStarted();
      scheduler.advance(200);
      if (!before) conversation.userSpeechStarted();
      conversation.userPartial('Yes?');
      conversation.userPartial('Yes? What about tomorrow');
      expect(count('cancel barge_in')).toBe(1);
      expect(logged('hold_line_answered')).toHaveLength(1);
      conversation.userTurn('Yes? What about tomorrow');
      await flushMicrotasks();
      expect(adapter.channels.at(-1)!.turn.text).toBe('What about tomorrow');
    }
  });

  it('its echo misheard as another word is no word of the caller either', async () => {
    for (const misheard of ['Guess', 'Yeah.']) {
      const { word, scheduler, conversation, adapter, count, logged } = await held();
      word();
      scheduler.advance(300);
      conversation.userSpeechStarted();
      conversation.userPartial(misheard);
      conversation.userTurn(misheard);
      await flushMicrotasks();
      expect(count('cancel barge_in')).toBe(0);
      expect(adapter.channels).toHaveLength(1);
      scheduler.advance(4_000);
      expect(count('resume')).toBe(1);
      expect(logged('hold_line_unanswered')).toHaveLength(1);
      expect(logged('hold_line_answered')).toHaveLength(0);
    }
  });

  it('keeps a word that stops the agent, one with a voice, and one begun before it', async () => {
    for (const [said, after, before] of [
      ['Stop', 0, false],
      ['No', 0, false],
      ['Tomorrow', 60, false],
      ['Tomorrow', 0, true],
    ] as const) {
      const { word, scheduler, conversation, heard, count } = await held();
      word();
      heard.after = after;
      if (before) conversation.userSpeechStarted();
      scheduler.advance(300);
      if (!before) conversation.userSpeechStarted();
      conversation.userPartial(said);
      expect(count('cancel barge_in')).toBe(1);
    }
  });

  it('a "Yes, ..." begun well after it keeps its yes', async () => {
    const { word, scheduler, conversation, heard, adapter } = await held();
    word();
    scheduler.advance(1_100);
    heard.after = 200;
    conversation.userSpeechStarted();
    conversation.userTurn('Yes, but only the first one');
    await flushMicrotasks();
    expect(adapter.channels.at(-1)!.turn.text).toBe('Yes, but only the first one');
  });

  it('is not said when the hold is about to end anyway', async () => {
    const { word, scheduler, conversation, heard, saidAt } = await held();
    word();
    for (let i = 0; i < 9; i += 1) {
      heard.loudAt = scheduler.now();
      conversation.callerVoiceEnded(ENDED);
      scheduler.advance(700);
    }
    scheduler.advance(2_000);
    expect(saidAt).toHaveLength(0);
  });

  it('a "yes" the caller clearly said after it is theirs', async () => {
    const { word, scheduler, conversation, heard, count } = await held();
    word();
    scheduler.advance(1_200);
    heard.after = 200;
    conversation.userSpeechStarted();
    conversation.userPartial('Yes');
    expect(count('cancel barge_in')).toBe(1);
  });

  it('the second listener hearing it is no word of the caller', async () => {
    const { word, scheduler, conversation, adapter, count } = await held();
    word();
    scheduler.advance(300);
    conversation.secondHeard({ type: 'speech_started', turnIndex: 0 });
    conversation.secondHeard({ type: 'turn_ended', turnIndex: 0, text: 'Yes?' });
    scheduler.advance(4_500);
    await flushMicrotasks();
    expect(count('resume')).toBe(1);
    expect(adapter.channels).toHaveLength(1);
  });

  it('nor when it finishes that turn long after the line', async () => {
    const { word, scheduler, conversation, adapter, heard, count } = await held();
    heard.clear = 200;
    word();
    scheduler.advance(400);
    conversation.secondHeard({ type: 'speech_started', turnIndex: 0 });
    conversation.secondHeard({ type: 'partial', turnIndex: 0, text: 'Yes?' });
    scheduler.advance(1_200);
    conversation.secondHeard({ type: 'turn_ended', turnIndex: 0, text: 'Yes?' });
    scheduler.advance(5_000);
    await flushMicrotasks();
    expect(count('cancel barge_in')).toBe(0);
    expect(count('resume')).toBe(1);
    expect(adapter.channels).toHaveLength(1);
  });

  it('an answer starts the count of unanswered ones again', async () => {
    const { word, scheduler, conversation, heard, logged } = await held();
    heard.after = 60;
    word();
    scheduler.advance(5_000);
    expect(logged('hold_line_unanswered')).toEqual([expect.objectContaining({ in_a_row: 1 })]);
    word();
    scheduler.advance(200);
    conversation.userSpeechStarted();
    conversation.userPartial('What about tomorrow');
    expect(logged('hold_line_answered')).toHaveLength(1);
    expect(logged('hold_line_unanswered')).toHaveLength(1);
  });

  it('two in a row without an answer end it for the call', async () => {
    const { word, scheduler, saidAt, heard } = await held();
    heard.after = 60; // every later word is clear speech as well
    for (let i = 0; i < 3; i += 1) {
      word();
      scheduler.advance(5_000);
    }
    expect(saidAt).toHaveLength(2);
  });

  it('nothing is said after the call ended', async () => {
    const { word, scheduler, conversation, saidAt } = await held();
    word();
    conversation.close();
    scheduler.advance(5_000);
    expect(saidAt).toHaveLength(0);
  });
});
