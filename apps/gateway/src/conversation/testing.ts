import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { AgentEvent, StatusMessage, UserTurn } from '@twring/contracts';

import { ManualScheduler, flushMicrotasks, recordingLogger } from '../calls/testing';

import { ConversationController, type SpeechOutput } from './controller';
import { LINES, type LineLanguage } from './lines';
import { HANG_UP_OFFER, type WorkReach } from './presence';

/** Test helpers: a conversation with a hand-fed agent on a voice that plays out by itself. */

const LANGUAGES = Object.keys(LINES) as LineLanguage[];
const heardLines = new Set(LANGUAGES.map((l) => LINES[l].heardWorking));
const genericLines = new Set(LANGUAGES.map((l) => LINES[l].progress));
const ackLines = new Set(LANGUAGES.flatMap((l) => LINES[l].ack));

export type LineKind = 'heard' | 'generic' | 'offer' | 'label' | 'ack';
/** Which of Twring's working lines `text` is; undefined for the agent's words and the rest. */
export function lineKind(text: string): LineKind | undefined {
  if (heardLines.has(text)) return 'heard';
  if (genericLines.has(text)) return 'generic';
  if (ackLines.has(text)) return 'ack';
  if (Object.values(HANG_UP_OFFER).includes(text)) return 'offer';
  return text.startsWith('Still working: ') ? 'label' : undefined;
}

/** One sent turn: the test feeds its events by hand. */
export class Run {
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
export interface Inside {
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

export interface Options {
  heardLine?: boolean;
  ackAfterMs?: number;
  longWaitLines?: boolean;
  presenceCues?: boolean;
  acknowledge?: boolean;
  language?: LineLanguage;
  /** Audio length of every generation. */
  audioMs?: number;
  adapterName?: string;
  workReach?: () => Promise<WorkReach | undefined>;
}

export const START_MS = 100;

/** A conversation on a voice that plays out by itself, one generation at a time. */
export function setup(options: Options = {}) {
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
    ...(options.ackAfterMs !== undefined && { ackAfterMs: options.ackAfterMs }),
    longWaitLines: options.longWaitLines ?? false,
    ...(options.workReach !== undefined && { workReach: options.workReach }),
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
