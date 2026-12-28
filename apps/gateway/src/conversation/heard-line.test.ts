import type { TwringAgentAdapter } from '@twring/agent-adapter';
import {
  agentFailureReason,
  agentFailureReasonSchema,
  type AgentEvent,
  type StatusMessage,
  type UserTurn,
} from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { ConversationController, isFloorControl, type SpeechOutput } from './controller';
import { echoWords } from './echo';
import { LINES, type LineLanguage } from './lines';
import {
  HEARD_GENERIC_GAPS_MS,
  HEARD_LINE_AFTER_MS,
  MAX_PROGRESS_LINES,
  PROGRESS_LINE_REPEAT_MS,
} from './presence';

const [FIRST_GAP, SECOND_GAP, LAST_GAP] = HEARD_GENERIC_GAPS_MS;
const LANGUAGES = Object.keys(LINES) as LineLanguage[];
const HEARD = LINES.en.heardWorking;
const heardLines = new Set(LANGUAGES.map((l) => LINES[l].heardWorking));
const genericLines = new Set(LANGUAGES.map((l) => LINES[l].progress));
const ackLines = new Set(LANGUAGES.flatMap((l) => LINES[l].ack));

const failureLines = new Map(
  LANGUAGES.flatMap((l) => [
    ...agentFailureReasonSchema.options.map((why) => [LINES[l].failed[why], why] as const),
    [LINES[l].agentFailed, undefined] as const,
    [LINES[l].replyBroken, undefined] as const,
    [LINES[l].answerOnScreen, undefined] as const,
  ]),
);

type LineKind = 'heard' | 'generic' | 'label' | 'ack';
/** Which of Twring's working lines `text` is; undefined for the agent's words and the rest. */
function lineKind(text: string): LineKind | undefined {
  if (heardLines.has(text)) return 'heard';
  if (genericLines.has(text)) return 'generic';
  if (ackLines.has(text)) return 'ack';
  return text.startsWith('Still working: ') ? 'label' : undefined;
}

/** One sent turn: the test feeds its events by hand. */
class Run {
  private readonly events: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private seq = 0;
  over = false;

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

  activity = (label = 'Thinking') => this.push({ type: 'activity', label });
  tool = (label?: string) =>
    this.push({
      type: 'tool.start',
      tool_call_id: `t${this.seq}`,
      tool_name: 'search',
      ...(label !== undefined && { display_label: label }),
    });
  text = (delta: string) => this.push({ type: 'text.delta', message_id: 'm', delta });
  approval = (id: string) =>
    this.push({
      type: 'approval.required',
      approval_id: id,
      action: 'run_command',
      title: 'Run a command',
    });
  done = () => {
    this.over = true;
    return this.push({ type: 'done', status: 'completed' });
  };
  fail = (code = 'boom') => {
    this.over = true;
    return this.push({ type: 'error', code, retryable: false });
  };

  async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    for (;;) {
      const next = this.events.shift();
      if (next !== undefined) yield next;
      else if (this.signal.aborted) throw new Error('aborted');
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/** The controller's own view, for checks the outside cannot make. */
interface Inside {
  turn?: {
    id: string;
    muted: boolean;
    agentDone: boolean;
    approval?: object;
    heardLineAt?: number;
    generationId?: string;
    heldSpeech: string;
    yielded: boolean;
    saidNo: boolean;
  };
  cue?: { kind: string };
  heldShort?: object;
  queued?: { text: string };
}

interface Options {
  heardLine?: boolean;
  presenceCues?: boolean;
  acknowledge?: boolean;
  language?: LineLanguage;
  /** Audio length of every generation. */
  audioMs?: number;
  adapterName?: string;
}

const START_MS = 100;

/** A conversation on a voice that plays out by itself, one generation at a time. */
function setup(options: Options = {}) {
  const audioMs = options.audioMs ?? 1_500;
  const runs: Run[] = [];
  const statuses: StatusMessage[] = [];
  const spoken: { at: number; id: string; text: string }[] = [];
  const scheduler = new ManualScheduler();
  const logger = recordingLogger();
  const phone = { present: true, loud: false };
  const hooks: { onSpoken?: (text: string) => void } = {};
  let made = 0;
  let playing:
    | { id: string; startedAt?: number; begun: boolean; ended: boolean; cancels: (() => void)[] }
    | undefined;
  const lengths = new Map<string, number>();
  const stopAudio = () => {
    for (const cancel of playing?.cancels ?? []) cancel();
    playing = undefined;
  };
  const adapter: TwringAgentAdapter = {
    name: options.adapterName ?? 'scripted',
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
      stopAudio();
      made += 1;
      playing = { id: `gen_${made}`, begun: false, ended: false, cancels: [] };
      return playing.id;
    },
    append: (id, text) => {
      spoken.push({ at: scheduler.now(), id, text });
      hooks.onSpoken?.(text);
      const now = playing;
      if (now?.id !== id || now.begun) return;
      now.begun = true;
      now.cancels.push(
        scheduler.setTimeout(() => {
          now.startedAt = scheduler.now();
          conversation.speechState(id, 'playing');
        }, START_MS),
      );
    },
    end: (id) => {
      const now = playing;
      if (now?.id !== id) return;
      now.ended = true;
      if (!now.begun) {
        playing = undefined;
        conversation.speechState(id, 'finished');
        return;
      }
      lengths.set(id, audioMs);
      now.cancels.push(
        scheduler.setTimeout(() => {
          if (playing === now) playing = undefined;
          conversation.speechState(id, 'finished');
        }, START_MS + audioMs),
      );
    },
    cancel: stopAudio,
    callerOnsetAt: () => undefined,
    callerActive: () => phone.loud,
    playedMs: (id) =>
      playing?.id === id && playing.startedAt !== undefined
        ? Math.min(audioMs, scheduler.now() - playing.startedAt)
        : 0,
    totalAudioMs: (id) => lengths.get(id),
    playTone: () => undefined,
  };
  const conversation: ConversationController = new ConversationController({
    callId: 'call_aaaaaaaaaaaaaaaaaaaa',
    adapter,
    speech,
    scheduler,
    logger,
    send: (message) => void statuses.push(message),
    agentName: 'Hermes',
    shortTurnHoldMs: 800,
    // Long waits are the point: the agent's own budgets stay out of the way.
    timeouts: { firstEventMs: 3_600_000, idleMs: 3_600_000, totalMs: 3_600_000 },
    presenceCues: options.presenceCues ?? true,
    acknowledge: options.acknowledge ?? false,
    heardLine: options.heardLine ?? true,
    callerPresent: () => phone.present,
    ...(options.language !== undefined && { language: options.language }),
  });
  const wait = async (ms: number) => {
    scheduler.advance(ms);
    await flushMicrotasks();
  };
  /** The caller says `text` with live words first, so it cuts what is playing. */
  const say = async (text: string) => {
    conversation.userSpeechStarted();
    conversation.userPartial(text);
    conversation.userTurn(text);
    await flushMicrotasks();
  };
  const lines = () =>
    spoken.flatMap(({ at, text }) => {
      const kind = lineKind(text);
      return kind === undefined ? [] : [{ at, text, kind }];
    });
  const heard = () => lines().filter((line) => line.kind === 'heard');
  const events = (name: string) =>
    logger.events.filter((e) => e.fields.event === name).map((e) => e.fields);
  const inside = conversation as unknown as Inside;
  return {
    adapterName: adapter.name,
    conversation,
    scheduler,
    logger,
    runs,
    statuses,
    spoken,
    phone,
    hooks,
    say,
    wait,
    lines,
    heard,
    events,
    inside,
    sent: () => runs.map((run) => run.turn.text),
    now: () => scheduler.now(),
  };
}

const REQUEST = 'what is on my calendar';
const MORE = 'and what is the weather';

/** Path A up to the barge-in: the agent said a few words, started a tool, and still speaks. */
async function talking(options: Options = {}) {
  const t = setup(options);
  await t.say(REQUEST);
  await t.runs[0]!.text('Let me look that up for you. ');
  await t.runs[0]!.tool();
  await t.wait(500);
  expect(t.inside.turn?.muted).toBe(false);
  return t;
}

/** Path A: the caller's words over the agent wait behind the muted, working turn. */
async function cutAndQueued(options: Options = {}) {
  const t = await talking(options);
  await t.say(MORE);
  expect(t.inside.turn?.muted).toBe(true);
  expect(t.inside.queued?.text).toBe(MORE);
  return { ...t, from: t.now() };
}

/** Path E: nothing plays while the caller's words are queued. */
async function quietAndQueued(options: Options = {}) {
  const t = setup(options);
  await t.say(REQUEST);
  await t.runs[0]!.tool();
  await t.wait(500);
  await t.say(MORE);
  expect(t.inside.turn?.muted).toBe(false);
  expect(t.inside.queued?.text).toBe(MORE);
  return { ...t, from: t.now() };
}

describe('the heard-line after talking over a working agent (ADR-028)', () => {
  it('A: a barge-in whose words wait gets one line, 3 s later', async () => {
    const t = await cutAndQueued();
    await t.wait(HEARD_LINE_AFTER_MS - 1);
    expect(t.lines()).toEqual([]);
    await t.wait(1);
    expect(t.lines()).toEqual([{ at: t.from + HEARD_LINE_AFTER_MS, text: HEARD, kind: 'heard' }]);
    expect(t.events('heard_line')).toEqual([
      expect.objectContaining({ turn_id: 'turn_1', muted: true, queued_turns: 1 }),
    ]);
    await t.wait(30_000);
    expect(t.heard()).toHaveLength(1);
  });

  it('B: a one-word barge-in gets it 3 s after its hold ran out', async () => {
    const t = await talking();
    await t.say('weather');
    await t.wait(1_500);
    expect(t.inside.queued?.text).toBe('weather');
    const from = t.now();
    await t.wait(10_000);
    expect(t.heard().map((line) => line.at)).toEqual([from + HEARD_LINE_AFTER_MS]);
  });

  it('E: words queued while nothing plays get it, even after the generic line is used up', async () => {
    const t = setup();
    await t.say(REQUEST);
    await t.runs[0]!.tool();
    await t.wait(20_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['generic']);
    await t.say(MORE);
    const from = t.now();
    await t.wait(60_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['generic', 'heard', 'generic']);
    expect(t.heard()[0]!.at).toBe(from + HEARD_LINE_AFTER_MS);
  });

  it('F: words behind an unheard turn that cannot be sent again get it', async () => {
    const t = setup();
    await t.say(REQUEST);
    await t.runs[0]!.activity('Working');
    await t.say(MORE);
    const from = t.now();
    await t.wait(10_000);
    expect(t.heard().map((line) => line.at)).toEqual([from + HEARD_LINE_AFTER_MS]);
  });

  it('C: "one second" over the agent stays silent until a real request is queued', async () => {
    const t = await talking();
    await t.say('one second');
    await t.wait(60_000);
    expect(t.lines()).toEqual([]);
    await t.say('sorry');
    await t.wait(60_000);
    expect(t.lines()).toEqual([]);
    await t.say(MORE);
    const from = t.now();
    await t.wait(30_000);
    expect(t.heard().map((line) => line.at)).toEqual([from + HEARD_LINE_AFTER_MS]);
    await t.runs[0]!.done();
    expect(t.sent()).toEqual([REQUEST, `sorry ${MORE}`]);
  });

  it('C: floor words after the request silence it again', async () => {
    const t = await cutAndQueued();
    await t.wait(1_000);
    await t.say('sorry');
    await t.wait(120_000);
    expect(t.lines()).toEqual([]);
  });

  it('D: a barge-in that was noise stays as it was', async () => {
    const t = await talking();
    t.conversation.userSpeechStarted();
    t.conversation.userPartial('mm hmm what');
    t.conversation.userSpeechDiscarded();
    await t.wait(120_000);
    expect(t.inside.turn?.muted).toBe(true);
    expect(t.lines()).toEqual([]);
  });

  it('H: no line for words queued during an approval', async () => {
    const t = await talking();
    await t.runs[0]!.approval('ap_1');
    await t.say('also please remember to look at the weather in Chennai for tomorrow morning');
    expect(t.inside.queued).toBeDefined();
    await t.wait(30_000);
    expect(t.lines()).toEqual([]);
  });

  it('I: "stop" cancels the work and gets only "Okay, stopped."', async () => {
    const t = await cutAndQueued();
    await t.wait(1_000);
    await t.say('stop');
    await t.wait(30_000);
    expect(t.lines()).toEqual([]);
    expect(t.spoken.at(-1)?.text).toBe(LINES.en.stopped);
    expect(t.sent()).toEqual([REQUEST]);
  });

  it('an answer that starts at 2.9 s speaks for itself', async () => {
    const t = await quietAndQueued();
    await t.wait(2_900);
    await t.runs[0]!.text('Two meetings today. ');
    await t.wait(10_000);
    expect(t.heard()).toEqual([]);
  });

  it('nothing once the agent is done at 2.9 s; the queued words go', async () => {
    const t = await cutAndQueued();
    await t.wait(2_900);
    await t.runs[0]!.done();
    await t.wait(5_000);
    expect(t.heard()).toEqual([]);
    expect(t.sent()).toEqual([REQUEST, MORE]);
  });

  it('done on the same tick as the line cuts it', async () => {
    const t = await cutAndQueued();
    t.scheduler.advance(HEARD_LINE_AFTER_MS);
    await t.runs[0]!.done();
    expect(t.heard()).toHaveLength(1);
    expect(t.events('presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'heard', played_ms: 0 }),
    ]);
    expect(t.sent()).toEqual([REQUEST, MORE]);
  });

  it('waits for a caller who is talking, and plays when that was noise', async () => {
    const t = await cutAndQueued();
    await t.wait(2_000);
    t.conversation.userSpeechStarted();
    await t.wait(4_000);
    expect(t.heard()).toEqual([]);
    t.conversation.userSpeechDiscarded();
    await t.wait(1_000);
    expect(t.heard()).toHaveLength(1);
  });

  it.each(['talking', 'loud', 'away'] as const)(
    'waits however long the caller is %s, then plays',
    async (why) => {
      const t = await cutAndQueued();
      if (why === 'talking') t.conversation.userSpeechStarted();
      if (why === 'loud') t.phone.loud = true;
      if (why === 'away') t.phone.present = false;
      await t.wait(60_000);
      expect(t.lines()).toEqual([]);
      expect(t.conversation.retainedState().turnTimers).toBeLessThanOrEqual(4);
      if (why === 'talking') t.conversation.userSpeechDiscarded();
      t.phone.loud = false;
      t.phone.present = true;
      await t.wait(1_000);
      expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    },
  );

  it.each(['cut', 'quiet'] as const)(
    'plays 3 s after an approval settles, for words from before or during it (%s)',
    async (how) => {
      for (const when of ['before', 'during'] as const) {
        for (const end of ['approve', 'deny', 'expiry'] as const) {
          const name = `${when} ${end}`;
          const t = await talking();
          if (how === 'quiet') await t.wait(3_000);
          if (when === 'before' || how === 'cut') await t.say(when === 'before' ? MORE : 'sorry');
          await t.runs[0]!.approval('ap_1');
          if (when === 'during') await t.say(`${MORE} in Chennai for tomorrow`);
          expect(t.inside.queued, name).toBeDefined();
          await t.wait(20_000);
          expect(t.heard(), name).toEqual([]);
          if (end === 'expiry') await t.wait(100_000);
          else t.conversation.resolveApproval('ap_1', end, 'tap');
          expect(t.inside.turn?.muted, name).toBe(how === 'cut');
          expect(t.heard(), name).toEqual([]);
          await t.wait(HEARD_LINE_AFTER_MS + 2_000);
          expect(t.heard(), name).toHaveLength(1);
        }
      }
    },
  );

  it('text only the screen shows is not something heard', async () => {
    const t = await quietAndQueued();
    await t.runs[0]!.text('```\nconst a = 1;\n```\n');
    await t.runs[0]!.tool();
    await t.wait(6_000);
    // The first code block is announced; that was heard, and the next words wait anew.
    expect(t.heard()).toEqual([]);
    await t.say('and the traffic to the airport');
    await t.wait(1_000);
    await t.runs[0]!.text('```\nconst b = 2;\n```\n');
    await t.wait(2_000);
    expect(t.heard()).toHaveLength(1);
  });

  it('a generic line said while the heard-line waits takes its place; the gaps follow it', async () => {
    const t = await quietAndQueued();
    await t.runs[0]!.text('Two meetings today. ');
    await t.runs[0]!.tool();
    await t.wait(12_000);
    expect(t.lines()).toEqual([]);
    await t.wait(400_000);
    const lines = t.lines();
    expect(lines.map((line) => line.kind)).toEqual(['generic', 'generic', 'generic', 'generic']);
    expect(lines.slice(1).map((line, n) => line.at - lines[n]!.at)).toEqual([
      FIRST_GAP,
      SECOND_GAP,
      LAST_GAP,
    ]);
  });

  it('after a long answer in one stretch it waits 45 s, as after a short one', async () => {
    const t = setup({ audioMs: 60_000 });
    await t.say(REQUEST);
    // Named before the words, so no ordinary line comes after the answer.
    await t.runs[0]!.tool('Reading files');
    await t.wait(5_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['label']);
    await t.say(MORE);
    await t.runs[0]!.text('Here is everything about your day. ');
    const over = t.now() + START_MS + 60_000;
    await t.runs[0]!.tool('Reading files');
    await t.wait(120_000);
    expect(t.heard().map((line) => line.at)).toEqual([over + FIRST_GAP]);
  });

  it('plays as soon as a phone that was away for a moment is back', async () => {
    const t = await cutAndQueued();
    t.phone.present = false;
    await t.wait(5_000);
    expect(t.lines()).toEqual([]);
    t.phone.present = true;
    await t.wait(1_000);
    expect(t.heard()).toHaveLength(1);
  });

  it('talking over the line cuts only the line, and it is not said again', async () => {
    const t = await cutAndQueued();
    await t.wait(HEARD_LINE_AFTER_MS + 500);
    await t.say('and the traffic to the airport');
    expect(t.events('presence_cue_cut')).toEqual([
      expect.objectContaining({ kind: 'heard', reason: 'barge_in' }),
    ]);
    expect(t.runs[0]!.signal.aborted).toBe(false);
    await t.wait(30_000);
    expect(t.heard()).toHaveLength(1);
    await t.runs[0]!.done();
    expect(t.sent()).toEqual([REQUEST, `${MORE} and the traffic to the airport`]);
  });

  it('"hello?" after the line waits with the rest and gets no second line', async () => {
    const t = await cutAndQueued();
    await t.wait(6_000);
    await t.say('hello?');
    await t.wait(20_000);
    expect(t.inside.queued?.text).toBe(`${MORE} hello?`);
    expect(t.heard()).toHaveLength(1);
  });

  it('"hello?" soon after the line on a turn still speaking gets no second "still working"', async () => {
    const t = await quietAndQueued();
    await t.wait(6_000);
    await t.say('hello?');
    await t.wait(800);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    await t.wait(FIRST_GAP);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard', 'generic']);
  });

  it('"hello?" right after it, never acknowledged before, gets no "one moment"', async () => {
    const t = setup({ acknowledge: true });
    await t.say(REQUEST);
    await t.runs[0]!.tool();
    await t.say(MORE);
    // Loud at the moment the acknowledgement was due, so it was skipped.
    t.conversation.userSpeechStarted();
    await t.wait(2_600);
    t.conversation.userSpeechDiscarded();
    await t.wait(2_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    await t.say('hello?');
    await t.wait(20_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    expect(t.events('presence_tone').length).toBeGreaterThan(0);
  });

  it('an answer already playing over the words, and over just after them, is no reply', async () => {
    const t = setup({ audioMs: 1_600 });
    await t.say(REQUEST);
    await t.runs[0]!.tool();
    await t.say(MORE);
    await t.runs[0]!.text('Two meetings today. ');
    await t.runs[0]!.done();
    await t.wait(300);
    expect(t.sent()).toEqual([REQUEST, MORE]);
    await t.runs[1]!.tool();
    // Two words over the first answer are held; the next one starts meanwhile.
    await t.say('traffic too');
    await t.runs[1]!.text('Sunny all day. ');
    await t.runs[1]!.tool();
    await t.wait(1_500);
    expect(t.inside.queued?.text).toBe('traffic too');
    expect(t.inside.turn?.generationId).toBeDefined();
    await t.wait(HEARD_LINE_AFTER_MS + 2_500);
    expect(t.heard()).toHaveLength(1);
  });

  it('a "hello?" that used up the last line of a turn with no heard-line leaves no other', async () => {
    const t = await quietAndQueued({ heardLine: false });
    for (const label of ['Reading files', 'Running a command', 'Searching the web']) {
      await t.runs[0]!.tool(label);
      await t.wait(20_000);
    }
    await t.say('hello?');
    await t.wait(800);
    expect(t.events('progress_line')).toHaveLength(MAX_PROGRESS_LINES);
    await t.runs[0]!.tool('Writing a note');
    await t.wait(600_000);
    expect(t.events('progress_line')).toHaveLength(MAX_PROGRESS_LINES);
  });

  it('words held before a part the voice cannot read still play, and the turn ends', async () => {
    const t = setup({ language: 'ta' });
    await t.say(REQUEST);
    await t.runs[0]!.tool();
    await t.say(MORE);
    await t.runs[0]!.approval('ap_1');
    await t.runs[0]!.text('Two meetings today. ');
    expect(t.inside.turn?.heldSpeech).toContain('Two meetings');
    t.conversation.leaveLanguage('ta', 'en', 'undone');
    // Its note is still in Tamil, which the voice of now cannot read.
    await t.runs[0]!.text('\n```\nconst a = 1;\n```\n');
    await t.runs[0]!.done();
    await t.wait(10_000);
    expect(t.spoken.map((s) => s.text).join('')).toContain('Two meetings today.');
    expect(t.sent()).toEqual([REQUEST, MORE]);
  });

  it('fifty barge-ins and queued turns in one turn: one line, bounded timers', async () => {
    const t = await cutAndQueued();
    for (let i = 0; i < 50; i += 1) {
      await t.wait(i % 7 === 0 ? 5_000 : 400);
      await t.say(`and also look at item ${i}`);
      expect(t.conversation.retainedState().turnTimers).toBeLessThanOrEqual(8);
      expect(t.scheduler.pending).toBeLessThan(20);
    }
    await t.wait(10_000);
    expect(t.heard()).toHaveLength(1);
    await t.runs[0]!.done();
    expect(t.sent()).toHaveLength(2);
  });

  it('a "hello?" whose hold ran out during an approval puts no line over the question', async () => {
    const t = setup({ heardLine: false });
    await t.say(REQUEST);
    await t.runs[0]!.tool();
    t.conversation.userTurn('hello?');
    await t.wait(300);
    t.conversation.userSpeechStarted();
    await t.wait(1_000);
    await t.runs[0]!.approval('ap_1');
    t.conversation.userTurn('the blue one over there');
    await t.wait(10_000);
    expect(t.lines()).toEqual([]);
  });

  it('an approval at 2 s: no line, and its question is intact', async () => {
    const t = await cutAndQueued();
    await t.wait(2_000);
    await t.runs[0]!.approval('ap_1');
    await t.wait(20_000);
    expect(t.lines()).toEqual([]);
    expect(t.spoken.at(-1)?.text).toContain('Say yes or no');
    expect(t.events('presence_cue_cut')).toEqual([]);
  });

  it('its own echo is not a turn', async () => {
    const t = await cutAndQueued();
    await t.wait(HEARD_LINE_AFTER_MS + 1_000);
    t.conversation.userSpeechStarted();
    t.conversation.userTurn('got it still working on it');
    expect(t.events('echo_rejected')).toHaveLength(1);
    expect(t.inside.queued?.text).toBe(MORE);
  });

  it.each([{ heardLine: false }, { presenceCues: false }])('is off with %o', async (off) => {
    const t = await cutAndQueued(off);
    await t.wait(120_000);
    expect(t.lines()).toEqual([]);
  });

  it('never speaks the muted answer', async () => {
    const t = await cutAndQueued();
    await t.wait(5_000);
    await t.runs[0]!.text('You have two meetings. ');
    await t.wait(20_000);
    await t.runs[0]!.text('One more at noon. ');
    await t.runs[0]!.done();
    const all = t.spoken.map((s) => s.text).join('');
    expect(all).not.toContain('meetings');
    expect(all).not.toContain('noon');
  });
});

describe('the heard-line in each language', () => {
  it.each(LANGUAGES)('%s has its own words, and none of them ask for quiet', (language) => {
    const line = LINES[language].heardWorking;
    expect(line.trim()).toBe(line);
    expect(line).not.toBe('');
    if (language !== 'en') expect(line).not.toBe(HEARD);
    expect(line).not.toBe(LINES[language].progress);
    expect(isFloorControl(echoWords(line), language)).toBe(false);
  });

  it('follows a switch made while it was due', async () => {
    const t = await cutAndQueued();
    await t.wait(1_000);
    t.conversation.setLanguage('ta');
    await t.wait(2_000);
    expect(t.lines().map((line) => line.text)).toEqual([LINES.ta.heardWorking]);
  });

  it('is said again, once, when the voice of a language failed before it was heard', async () => {
    const t = await cutAndQueued();
    t.conversation.setLanguage('ta');
    await t.wait(HEARD_LINE_AFTER_MS);
    // The voice never delivered it.
    const lost = t.spoken.at(-1)!;
    expect(lost.text).toBe(LINES.ta.heardWorking);
    (
      t.conversation as unknown as { options: { speech: SpeechOutput } }
    ).options.speech.totalAudioMs = () => undefined;
    t.conversation.leaveLanguage('ta', 'en', 'voice_failed');
    await t.wait(30_000);
    expect(t.heard().map((line) => line.text)).toEqual([LINES.ta.heardWorking, HEARD]);
  });

  it('outside English the generic words keep their gaps, whatever the agent names', async () => {
    const t = await cutAndQueued({ language: 'ta' });
    for (const label of ['Reading files', 'Running a command', 'Searching the web']) {
      await t.runs[0]!.tool(label);
      await t.wait(20_000);
    }
    await t.wait(20_000);
    const [heard, generic, ...rest] = t.lines();
    expect(rest).toEqual([]);
    expect(heard!.text).toBe(LINES.ta.heardWorking);
    expect(generic!.text).toBe(LINES.ta.progress);
    expect(generic!.at - heard!.at).toBeGreaterThanOrEqual(FIRST_GAP);
  });
});

describe('after the heard-line, on a wait of minutes', () => {
  it('a new tool is named once the usual gap has passed', async () => {
    const t = await cutAndQueued();
    await t.wait(5_000);
    await t.runs[0]!.tool('Running a command');
    await t.wait(30_000);
    expect(t.lines()).toEqual([
      { at: t.from + HEARD_LINE_AFTER_MS, text: HEARD, kind: 'heard' },
      {
        at: t.from + HEARD_LINE_AFTER_MS + PROGRESS_LINE_REPEAT_MS,
        text: 'Still working: running a command.',
        kind: 'label',
      },
    ]);
  });

  it('ten minutes with nothing to name: the generic line at growing gaps', async () => {
    const t = await cutAndQueued();
    await t.wait(600_000);
    const gaps = [HEARD_LINE_AFTER_MS, FIRST_GAP, SECOND_GAP, LAST_GAP, LAST_GAP];
    let at = t.from;
    expect(t.lines()).toEqual(
      gaps.map((gap, i) => {
        at += gap;
        return i === 0
          ? { at, text: HEARD, kind: 'heard' }
          : { at, text: LINES.en.progress, kind: 'generic' };
      }),
    );
    expect(t.lines()).toHaveLength(1 + MAX_PROGRESS_LINES);
    await t.runs[0]!.done();
    expect(t.sent()).toEqual([REQUEST, MORE]);
  });

  it.each([undefined, 'Searching the web'])(
    'a line said before the words (tool named: %s) takes none of the later ones away',
    async (label) => {
      const t = setup();
      await t.say(REQUEST);
      await t.runs[0]!.text('Let me look. ');
      await t.runs[0]!.tool(label);
      await t.wait(20_000);
      const first = label === undefined ? 'generic' : 'label';
      expect(t.lines().map((line) => line.kind)).toEqual([first]);
      await t.say(MORE);
      await t.wait(300_000);
      const kinds = t.lines().map((line) => line.kind);
      expect(kinds).toEqual([first, 'heard', 'generic', 'generic']);
    },
  );

  it('text of the muted answer does not hold the lines back', async () => {
    const t = await cutAndQueued();
    for (let i = 0; i < 20; i += 1) {
      await t.wait(3_000);
      await t.runs[0]!.text(`Part ${i} of it. `);
    }
    expect(t.lines().map((line) => line.kind)).toEqual(['heard', 'generic']);
  });

  it('five quick tools do not use the later lines up', async () => {
    const t = await cutAndQueued();
    const names = ['Reading files', 'Running a command', 'Searching the web', 'Writing a note'];
    for (const name of [...names, 'Checking the mail']) {
      await t.runs[0]!.tool(name);
      await t.wait(15_000);
    }
    await t.wait(525_000);
    const lines = t.lines();
    expect(lines.map((line) => line.kind)).toEqual([
      'heard',
      ...names.map(() => 'label'),
      'generic',
      'generic',
      'generic',
      'generic',
    ]);
    const gaps = lines.slice(5).map((line, n) => line.at - lines[n + 4]!.at);
    expect(gaps).toEqual([FIRST_GAP, SECOND_GAP, LAST_GAP, LAST_GAP]);
  });

  it('"hello?" long after the tools used the cap up still gets a line, not the tone', async () => {
    const t = await quietAndQueued();
    const names = ['Reading files', 'Running a command', 'Searching the web', 'Writing a note'];
    for (const name of [...names, 'Checking the mail']) {
      await t.runs[0]!.tool(name);
      await t.wait(15_000);
    }
    expect(t.lines().filter((line) => line.kind === 'label')).toHaveLength(MAX_PROGRESS_LINES);
    // The generic line is due, but the caller is loud: their "hello?" is answered at once.
    t.phone.loud = true;
    await t.wait(60_000);
    const before = t.lines().length;
    await t.say('hello?');
    await t.wait(800);
    expect(
      t
        .lines()
        .slice(before)
        .map((line) => line.kind),
    ).toEqual(['generic']);
  });

  it('five busy minutes: tools up to the cap, never close together, none after the end', async () => {
    const t = await cutAndQueued();
    const labels = ['Reading files', 'Running a command', 'Searching the web', 'Writing a note'];
    for (let i = 0; i < 30; i += 1) {
      await t.runs[0]!.tool(labels[i % labels.length]);
      await t.wait(4_000);
      if (i % 5 === 4) {
        // The caller talks through a moment a line could be due in.
        const before = t.lines().length;
        t.conversation.userSpeechStarted();
        await t.wait(6_000);
        expect(t.lines()).toHaveLength(before);
        t.conversation.userSpeechDiscarded();
      } else await t.wait(6_000);
    }
    const lines = t.lines();
    expect(lines.map((line) => line.kind)).toEqual([
      'heard',
      ...Array.from({ length: MAX_PROGRESS_LINES }, () => 'label'),
      'generic',
      'generic',
    ]);
    for (let i = 1; i < lines.length; i += 1)
      expect(lines[i]!.at - lines[i - 1]!.at).toBeGreaterThanOrEqual(PROGRESS_LINE_REPEAT_MS);
    await t.runs[0]!.done();
    await t.wait(60_000);
    // The next turn is new: whatever it says is about its own work.
    expect(t.events('progress_line').filter((e) => e.turn_id === 'turn_1')).toHaveLength(
      MAX_PROGRESS_LINES + 2,
    );
    expect(t.sent()).toEqual([REQUEST, MORE]);
  });

  it.each([
    ['sorry', 'over the line', 500],
    ['one sec', 'after it', 8_000],
    ['excuse me', 'after it', 8_000],
  ])('"%s" %s: nothing more until a new request', async (words, _when, after) => {
    const t = await cutAndQueued();
    await t.wait(HEARD_LINE_AFTER_MS + after);
    await t.say(words);
    for (const label of ['Reading files', 'Running a command']) {
      await t.runs[0]!.tool(label);
      await t.wait(60_000);
    }
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    // A new request lifts the quiet: the turn's lines go on, without a second heard-line.
    await t.say('and the traffic too');
    await t.wait(40_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard', 'label']);
  });

  it('the same on a turn the caller never cut, "hello?" included', async () => {
    const t = await quietAndQueued();
    await t.wait(8_000);
    await t.say('excuse me');
    await t.runs[0]!.tool('Reading files');
    await t.wait(60_000);
    await t.say('hello?');
    await t.wait(60_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
  });

  it('"stop" after it: only "Okay, stopped."', async () => {
    const t = await cutAndQueued();
    await t.wait(8_000);
    await t.say('stop');
    await t.wait(120_000);
    expect(t.lines().map((line) => line.kind)).toEqual(['heard']);
    expect(t.runs[0]!.signal.aborted).toBe(true);
    expect(t.sent()).toEqual([REQUEST]);
  });

  it('a muted turn that had no heard-line stays silent', async () => {
    const t = await cutAndQueued({ heardLine: false });
    await t.runs[0]!.tool('Running a command');
    await t.wait(120_000);
    expect(t.lines()).toEqual([]);
  });
});

/** Small seeded random numbers (mulberry32), so a failing run can be played again. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1));
  return { next, int, pick: <T>(items: readonly T[]): T => items[int(0, items.length - 1)]! };
}

describe('random calls', () => {
  const RUNS = Number(process.env.HEARD_RUNS ?? 1_500);
  const STEPS = 50;
  const FAILURE_CODES = [
    'agent_signed_out',
    'agent_key_missing',
    'agent_unavailable',
    'agent_usage_limit',
    'agent_provider_error',
    'boom',
    'constructor',
    'violation',
  ];
  const LABELS = ['Reading files', 'Running a command', 'Searching the web', undefined];

  /** One random call; throws (with what happened) at the first broken rule. */
  async function play(seed: number) {
    const r = random(seed);
    const t = setup({
      acknowledge: r.next() < 0.5,
      audioMs: r.pick([400, 1_500, 4_000]),
      adapterName: r.pick(['cord-connector', 'cord-native']),
    });
    const { conversation, inside } = t;
    const onComputer = t.adapterName === 'cord-connector';
    const history: string[] = [];
    const check = (ok: boolean, rule: string) => {
      if (!ok) throw new Error(`seed ${seed}: ${rule}\n${history.join('\n')}`);
    };
    let speaking = false;
    let leaving = false;
    let closed = false;
    let items = 0;
    /** Turns the caller silenced: cut with floor words, or any floor words after the line. */
    const quiet = new Set<string>();
    const muted = new Set<string>();
    const heardAt = new Map<string, number>();
    const counts = { heard: 0, after: 0, queued: 0, watched: 0, failures: 0, reasons: 0 };
    /** The last failed turn: whether its line is owed, and how often one was said. */
    let failure: { id: string; code: string; owed: boolean; said: number } | undefined;
    /** Since when nothing keeps an owed failure line back. */
    let failureFrom: number | undefined;
    /** The latest words were only floor words: no line is owed until others are queued. */
    let hushed = false;
    let lastWords = '';
    let queuedText: string | undefined;
    /** When the caller's words last joined the queue, or an approval let them wait again. */
    let waitingFrom = 0;
    let asking = false;
    /** Takes in what happened since the last look; called before every rule is checked. */
    const look = () => {
      const { turn } = inside;
      const text = inside.queued?.text;
      if (text !== queuedText) {
        queuedText = text;
        waitingFrom = t.now();
        hushed = isFloorControl(echoWords(lastWords));
        if (!hushed && turn !== undefined) quiet.delete(turn.id);
      }
      const open = turn?.approval !== undefined;
      if (asking && !open) waitingFrom = t.now();
      asking = open;
    };

    /** When the agent or a line was last heard. */
    let heardLast = 0;
    /** Lines that say nearly the same: the last one of each turn. */
    const alike = new Map<string, number>();
    const acksCut = () => t.events('presence_cue_cut').filter((e) => e.kind === 'ack').length;
    let cuts = 0;
    const generics = new Map<string, number>();
    /** Liveness, looked at four times a second: how long a waiting caller has heard nothing. */
    let clearFrom = 0;
    const watch = () => {
      look();
      const { turn } = inside;
      const now = t.now();
      if (
        failure?.owed === true &&
        failure.said === 0 &&
        turn === undefined &&
        !speaking &&
        inside.cue === undefined &&
        inside.heldShort === undefined
      ) {
        // The caller cut what was left of the answer: silence is what they asked for (as before).
        const { id } = failure;
        if (t.events('barge_in').some((e) => e.turn_id === id)) failure.owed = false;
        failureFrom ??= now;
        check(
          !failure.owed || now - failureFrom <= 500,
          `silence after a failure (${failure.code})`,
        );
      } else failureFrom = undefined;
      const speech = turn?.generationId !== undefined || (turn?.heldSpeech ?? '').trim() !== '';
      if (speech || (inside.cue !== undefined && inside.cue.kind !== 'approval')) heardLast = now;
      if (
        turn === undefined ||
        turn.agentDone ||
        turn.approval !== undefined ||
        inside.queued === undefined ||
        inside.heldShort !== undefined ||
        inside.cue !== undefined ||
        speech ||
        speaking ||
        hushed ||
        quiet.has(turn.id) ||
        t.phone.loud ||
        !t.phone.present
      ) {
        clearFrom = now;
        return;
      }
      counts.watched += 1;
      if (heardAt.has(turn.id)) {
        const gap = HEARD_GENERIC_GAPS_MS[Math.min(generics.get(turn.id) ?? 0, 2)]!;
        // After an approval or the like, the usual 12 s of silence before a generic line.
        check(
          now <= Math.max(clearFrom + 14_000, waitingFrom + 14_000, heardLast + gap + 2_000),
          'silence after it',
        );
      } else {
        const heardSince = heardLast > waitingFrom ? heardLast + FIRST_GAP + 2_000 : 0;
        const soon = Math.max(clearFrom, waitingFrom) + HEARD_LINE_AFTER_MS + 2_500;
        check(now <= Math.max(soon, heardSince), 'words waited in silence');
      }
    };
    const stopWatch = t.scheduler.setInterval(watch, 250);

    t.hooks.onSpoken = (text) => {
      const turn = inside.turn;
      const said = /\bT(\d+)\b/.exec(text)?.[1];
      if (said !== undefined) check(!muted.has(`turn_${said}`), `muted answer spoken: ${text}`);
      if (failureLines.has(text) && !leaving) {
        history.push(`  ${t.now()} [failure] ${text}`);
        check(!closed && !speaking, 'a failure line over the caller, or after the call');
        check(turn === undefined, 'a failure line with no failed turn');
        if (failure === undefined) return;
        failure.said += 1;
        check(failure.said === 1, 'two failure lines for one failed turn');
        const why = agentFailureReason(failure.code, onComputer);
        // What the voice could not read is on the screen, whatever happened after it.
        const unread = text === LINES.en.answerOnScreen;
        check(unread || failureLines.get(text) === why, `the wrong reason for ${failure.code}`);
        counts.failures += 1;
        if (why !== undefined) counts.reasons += 1;
      }
      const kind = lineKind(text);
      if (kind === undefined) return;
      look();
      history.push(`  ${t.now()} [${kind}] on ${turn?.id}`);
      check(!closed, 'a line after the call ended');
      check(!speaking, 'a line over the caller');
      check(turn !== undefined && !turn.agentDone, 'a line with nothing working');
      check(turn?.approval === undefined, 'a line over an approval');
      if (turn === undefined) return;
      check(!quiet.has(turn.id), 'a line after the caller asked for quiet');
      const since = heardAt.get(turn.id);
      if (kind === 'heard' || since !== undefined) {
        check(leaving || (t.phone.present && !t.phone.loud), 'a line to nobody, or over noise');
      }
      if (kind !== 'ack') heardLast = t.now();
      if (kind !== 'label') {
        // Only the caller's own words, or an approval, may come between two that sound the same.
        // (An acknowledgement cut short by a noise was not heard.)
        if (acksCut() > cuts) alike.delete(turn.id);
        const before = alike.get(turn.id);
        if (!leaving && before !== undefined && (kind === 'heard' || since !== undefined)) {
          const between = kind === 'heard' && waitingFrom >= before;
          check(between || t.now() - before >= FIRST_GAP, 'two lines alike close together');
        }
        alike.set(turn.id, t.now());
        cuts = acksCut();
      }
      if (turn.muted) check(kind === 'heard' || since !== undefined, 'a muted turn got a line');
      if (kind === 'heard') {
        check(since === undefined || leaving, 'two heard-lines on one turn');
        if (since === undefined) heardAt.set(turn.id, t.now());
        counts.heard += 1;
      } else if (since !== undefined) {
        counts.after += 1;
        if (kind === 'generic') generics.set(turn.id, (generics.get(turn.id) ?? 0) + 1);
      } else if (kind === 'generic' && turn.heardLineAt !== undefined) {
        heardAt.set(turn.id, t.now()); // it took the heard-line's place
      }
    };

    /** Queued words not yet seen in a sent turn. */
    let waiting = new Set<string>();
    const queuedItems = () => new Set(inside.queued?.text.match(/item\d+/g) ?? []);
    const settle = () => {
      look();
      const dropped = t.events('queued_turn_dropped').length;
      const now = queuedItems();
      counts.queued = Math.max(counts.queued, now.size);
      for (const item of waiting) {
        if (now.has(item) || dropped > drops) continue;
        const holders = t.runs.filter((run) => run.turn.text.split(/\W+/).includes(item));
        check(holders.length > 0, `${item} was queued and lost`);
        // Sent again only inside a request that replaced its own cancelled one.
        check(
          holders.slice(0, -1).every((run) => run.signal.aborted),
          `${item} was sent twice`,
        );
      }
      drops = dropped;
      waiting = now;
      if (inside.turn?.muted === true) muted.add(inside.turn.id);
      check(conversation.retainedState().turnTimers <= 9, 'too many turn timers');
      check(t.scheduler.pending < 30, 'too many timers');
      const progress = new Map<string, { all: number; tools: number }>();
      for (const { turn_id: id, label_kind: named } of t.events('progress_line')) {
        const said = progress.get(String(id)) ?? { all: 0, tools: 0 };
        said.all += 1;
        if (named !== 'generic') said.tools += 1;
        progress.set(String(id), said);
      }
      for (const [id, said] of progress) {
        const counted = heardAt.has(id) ? said.tools : said.all;
        check(counted <= MAX_PROGRESS_LINES, 'too many progress lines');
      }
    };
    let drops = 0;

    const speak = async (text: string) => {
      history.push(`${t.now()} caller: ${text}`);
      speaking = true;
      t.phone.present = true; // words only come from a phone in the call
      t.phone.loud = false;
      conversation.userSpeechStarted();
      if (r.next() < 0.8) conversation.userPartial(text);
      settle();
      await t.wait(r.int(0, 2_500));
      const turn = inside.turn;
      const answering = turn?.approval !== undefined;
      const rejected = t.events('echo_rejected').length;
      const cutNow = turn?.muted === true;
      speaking = false;
      if (r.next() < 0.15) {
        history.push('  (noise)');
        conversation.userSpeechDiscarded();
        return;
      }
      const floors = t.events('floor_control').length;
      const before = lastWords;
      lastWords = text;
      // Their words come first: a line still owed about an earlier failure is out of date.
      if (failure !== undefined) failure.owed = false;
      conversation.userTurn(text);
      if (t.events('echo_rejected').length > rejected) lastWords = before;
      look();
      if (turn === undefined || answering || t.events('echo_rejected').length > rejected) return;
      if (t.events('floor_control').length > floors) hushed = true;
      const floorCut = t.events('floor_control').length > floors && (cutNow || inside.turn?.muted);
      const floorLater = isFloorControl(echoWords(text)) && heardAt.has(turn.id);
      if (floorCut === true || floorLater) quiet.add(turn.id);
    };

    const step = async () => {
      const run = t.runs.at(-1);
      const live = run !== undefined && !run.over && !run.signal.aborted ? run : undefined;
      const roll = r.next();
      if (roll < 0.2 || run === undefined) {
        items += 1;
        const more = r.next() < 0.3 ? ' for me before tomorrow' : '';
        return speak(`please also check item${items}${more}`);
      }
      if (roll < 0.26) {
        items += 1;
        return speak(`item${items}`);
      }
      if (roll < 0.35)
        return speak(
          r.pick(['hello?', 'okay', 'one sec', 'sorry', 'one second', 'yes', 'no', 'stop']),
        );
      if (roll < 0.38) {
        const language = r.pick(['en', 'ta', 'es'] as const);
        history.push(`${t.now()} language ${language}`);
        if (r.next() < 0.7) conversation.setLanguage(language);
        else {
          leaving = true;
          conversation.leaveLanguage('ta', 'en', r.pick(['voice_failed', 'undone'] as const));
          leaving = false;
        }
        return;
      }
      if (roll < 0.41) {
        // Whoever is away or loud mostly comes back or falls quiet.
        t.phone.present = !t.phone.present || r.next() < 0.3;
        t.phone.loud = !t.phone.loud && r.next() < 0.5;
        history.push(`${t.now()} present ${t.phone.present} loud ${t.phone.loud}`);
        return;
      }
      if (roll < 0.43 && inside.cue !== undefined) return speak(t.spoken.at(-1)!.text);
      const approval = t.statuses.findLast((s) => s.type === 'approval');
      if (roll < 0.45 && approval?.type === 'approval') {
        conversation.resolveApproval(approval.approval_id, r.pick(['approve', 'deny']), 'tap');
        return;
      }
      if (roll < 0.7 || live === undefined)
        return t.wait(r.pick([300, 1_500, 5_000, 20_000, 60_000]));
      if (roll < 0.83) {
        history.push(`${t.now()} tool`);
        return live.tool(r.pick(LABELS));
      }
      if (roll < 0.85)
        return live.push({ type: 'tool.end', tool_call_id: 't1', status: 'success' });
      if (roll < 0.93) {
        history.push(`${t.now()} agent text ${live.turn.turnId}`);
        if (r.next() < 0.4) return live.text('\n```\nconst a = 1;\n```\n');
        return live.text(`Here is a part of T${live.turn.turnId.slice(5)} for you. `);
      }
      if (roll < 0.95) {
        history.push(`${t.now()} approval`);
        return live.approval(`ap_${t.now()}_${r.int(0, 9_999)}`);
      }
      history.push(`${t.now()} agent over`);
      if (r.next() < 0.5) return live.done();
      const code = r.pick(FAILURE_CODES);
      history.push(`  failed: ${code}`);
      const now = inside.turn;
      // No line for an answer the caller cut or hushed, after "I said no", or while words wait.
      const owed =
        now?.id === live.turn.turnId &&
        !now.muted &&
        !now.yielded &&
        !now.saidNo &&
        inside.queued === undefined &&
        inside.heldShort === undefined;
      failure = { id: live.turn.turnId, code, owed, said: 0 };
      if (code !== 'violation') return live.fail(code);
      live.over = true;
      return live.push({ type: 'tool.end', tool_call_id: 't1', status: 'no such status' });
    };

    const steps = r.int(10, STEPS);
    for (let i = 0; i < steps; i += 1) {
      await step();
      await flushMicrotasks();
      settle();
    }
    if (r.next() < 0.5) {
      // Every agent finishes: nothing may be left waiting.
      await t.wait(125_000);
      settle();
      for (let i = 0; i < 4; i += 1) {
        const run = t.runs.at(-1);
        if (run !== undefined && !run.over && !run.signal.aborted) await run.done();
        await t.wait(10_000);
        settle();
      }
      check(inside.queued === undefined, 'words still waiting after every answer');
    }
    stopWatch();
    conversation.close();
    closed = true;
    await flushMicrotasks();
    settle();
    await t.wait(300_000);
    check(conversation.retainedState().turnTimers === 0, 'turn timers after the call');
    return counts;
  }

  it(`keeps the rules in ${RUNS} random calls`, async () => {
    const total = { heard: 0, after: 0, queued: 0, watched: 0, failures: 0, reasons: 0 };
    for (let seed = 1; seed <= RUNS; seed += 1) {
      const counts = await play(seed);
      total.heard += counts.heard;
      total.after += counts.after;
      total.queued += counts.queued;
      total.watched += counts.watched;
      total.failures += counts.failures;
      total.reasons += counts.reasons;
    }
    // The calls really reached the cases the rules are about.
    expect(total.heard).toBeGreaterThan(300);
    expect(total.after).toBeGreaterThan(100);
    expect(total.queued).toBeGreaterThan(300);
    expect(total.watched).toBeGreaterThan(10_000);
    expect(total.failures).toBeGreaterThan(300);
    expect(total.reasons).toBeGreaterThan(100);
  }, 600_000);
});
