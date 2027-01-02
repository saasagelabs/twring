import { createHmac, hkdfSync } from 'node:crypto';

import type { TwringAgentAdapter } from '@twring/agent-adapter';
import type { CredentialKeys } from '@twring/config/gateway';
import {
  MAX_AGENT_DELTA_CHARS,
  MAX_TASK_NOTE_CHARS,
  MAX_TASK_TITLE_CHARS,
  namedTaskKey,
  nameOfTaskKey,
  NoteEcho,
  taskText,
  WorkLineFilter,
  workNote,
  type AgentEvent,
  type UserTurn,
  type WorkMark,
} from '@twring/contracts';

import type { ThreadService } from '../threads/service';

/**
 * The work list for agents behind a web address (ADR-084). An agent on a computer has the connector
 * for this; here the gateway tells the agent about the list with every turn, as it may keep no
 * conversation, and takes the work lines out of its answer before anyone hears or reads them.
 */

/** People's agents whose unsaved jobs are remembered until the next turn, and jobs for each. */
const MAX_LOST_AGENTS = 200;
const MAX_LOST = 5;

/** One agent's list, as its adapter needs it. */
export interface AddressWork {
  tag: string;
  /** What this turn tells the agent; undefined when it is told nothing. Never throws. */
  note(): Promise<string | undefined>;
  /** Never throws and is never waited for by a turn. */
  save(mark: WorkMark, source: string | undefined): void;
  /** The agent repeats what it reads: it is told no more. */
  mute(): void;
}

export interface AddressWorkListsOptions {
  /** Tags are made from it, so they stay the same and nobody outside knows them. */
  keys: CredentialKeys;
  /** Twring gives the agent its open jobs once after the call. */
  afterCall: boolean;
  /** Made after this at start-up; until then nothing is told or saved. */
  threads(): Pick<ThreadService, 'openTasks' | 'saveTask'> | undefined;
  log?: { warn(obj: Record<string, unknown>, msg: string): void };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : 'failed';
};

export class AddressWorkLists {
  private readonly key: Buffer;
  private readonly lost = new Map<string, string[]>();
  private readonly muted = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly options: AddressWorkListsOptions) {
    const { keys, currentVersion } = options.keys;
    const key = keys.get(currentVersion);
    if (key === undefined) throw new Error('current credentials key is missing');
    this.key = Buffer.from(
      hkdfSync('sha256', Buffer.from(key, 'base64'), Buffer.alloc(0), 'twring-work-tag-v1', 32),
    );
  }

  for(userId: string, agentId: string): AddressWork {
    const id = `${userId}\0${agentId}`;
    const tag = this.tagOf(id);
    return {
      tag,
      note: () => this.note(userId, agentId, id, tag),
      save: (mark, source) => this.save(userId, agentId, id, mark, source),
      mute: () => {
        if (this.muted.has(id)) return;
        this.muted.add(id);
        this.warn(agentId, 'note_repeated');
      },
    };
  }

  /** Resolves once every job written down so far was dealt with. */
  async idle(): Promise<void> {
    while (this.queues.size > 0) await Promise.all(this.queues.values());
  }

  private tagOf(id: string): string {
    const hash = createHmac('sha256', this.key).update(id, 'utf8').digest();
    return Array.from(hash.subarray(0, 4), (byte) => BASE32[byte & 31]).join('');
  }

  private async note(
    userId: string,
    agentId: string,
    id: string,
    tag: string,
  ): Promise<string | undefined> {
    const threads = this.options.threads();
    if (threads === undefined || this.muted.has(id)) return undefined;
    try {
      // What it wrote a moment ago is on the list it is told.
      await this.queues.get(id);
      const { tasks } = await threads.openTasks(userId, agentId);
      const open = tasks.flatMap((task) => {
        const name = nameOfTaskKey(task.key);
        return name === undefined ? [] : [{ name, state: task.state, title: task.title }];
      });
      const lost = this.lost.get(id);
      this.lost.delete(id);
      return workNote({ tag, afterCall: this.options.afterCall }, open, lost);
    } catch (error) {
      // A private chat has no list. Anything else must not hold up the turn either.
      if (codeOf(error) !== 'private_thread') this.warn(agentId, codeOf(error));
      return undefined;
    }
  }

  private save(
    userId: string,
    agentId: string,
    id: string,
    mark: WorkMark,
    source: string | undefined,
  ): void {
    const title = mark.state === 'working' ? taskText(mark.text, MAX_TASK_TITLE_CHARS) : '';
    const note = mark.state === 'working' ? '' : taskText(mark.text, MAX_TASK_NOTE_CHARS);
    const saved = (this.queues.get(id) ?? Promise.resolve())
      .then(async () => {
        await this.options.threads()?.saveTask(userId, agentId, {
          key: namedTaskKey(mark.name),
          state: mark.state,
          ...(title !== '' && { title }),
          ...(note !== '' && { note }),
          ...(source !== undefined && { source }),
        });
      })
      .catch((error: unknown) => {
        const code = codeOf(error);
        this.warn(agentId, code);
        if (code !== 'private_thread' && code !== 'agent_not_found')
          this.remember(id, title || mark.name);
      })
      .finally(() => {
        if (this.queues.get(id) === saved) this.queues.delete(id);
      });
    this.queues.set(id, saved);
  }

  private remember(id: string, name: string): void {
    const names = (this.lost.get(id) ?? []).filter((known) => known !== name);
    this.lost.set(id, [...names, name].slice(-MAX_LOST));
    if (this.lost.size > MAX_LOST_AGENTS) this.lost.delete(this.lost.keys().next().value!);
  }

  /** Codes only, never a job's words. */
  private warn(agentId: string, code: string): void {
    this.options.log?.warn({ event: 'work_line', agent_id: agentId, code }, 'work_line');
  }
}

/** These may come in the middle of a line the agent is writing; anything else ends its text. */
const WITHIN_TEXT: ReadonlySet<AgentEvent['type']> = new Set([
  'run.started',
  'activity',
  'tool.end',
  'approval.resolved',
  'choice.resolved',
]);

/**
 * `adapter` with the work list. Only the text of its answer changes: a message that held nothing but
 * work lines is left out whole, so it counts as no answer.
 */
export function withAddressWork(
  adapter: TwringAgentAdapter,
  work: AddressWork,
): TwringAgentAdapter {
  const connect = adapter.connect.bind(adapter);
  const sendTurn = adapter.sendTurn.bind(adapter);
  let source: string | undefined;
  adapter.connect = (context, signal) => {
    source = context.callId;
    return connect(context, signal);
  };
  adapter.sendTurn = async function* (turn: UserTurn, signal: AbortSignal) {
    const note = await work.note();
    if (signal.aborted) return;
    const filter = new WorkLineFilter(work.tag);
    const echo = new NoteEcho(note);
    const keep = ({ text, marks }: ReturnType<WorkLineFilter['flush']>): string => {
      for (const mark of marks) work.save(mark, source);
      return text;
    };
    const finish = (): string => {
      const text = keep(filter.push(echo.flush())) + keep(filter.flush());
      if (echo.echoed) work.mute();
      return text;
    };
    type Delta = Extract<AgentEvent, { type: 'text.delta' }>;
    let start: AgentEvent | undefined;
    let last: Delta | undefined;
    let extra = 0;
    const say = function* (from: Delta, text: string): Generator<AgentEvent> {
      if (text === '') return;
      if (start !== undefined) yield start;
      start = undefined;
      for (let at = 0; at < text.length;) {
        let to = Math.min(at + MAX_AGENT_DELTA_CHARS, text.length);
        if (to < text.length && /[\ud800-\udbff]/.test(text[to - 1]!)) to -= 1;
        yield { ...from, delta: text.slice(at, to) };
        at = to;
      }
    };
    /** What was still held when the message ended, as one more piece of it. */
    const rest = function* (): Generator<AgentEvent> {
      const text = finish();
      if (last !== undefined)
        yield* say({ ...last, event_id: `${last.event_id}-rest${++extra}` }, text);
      last = undefined;
    };
    try {
      for await (const event of sendTurn(note === undefined ? turn : { ...turn, note }, signal)) {
        if (event.type === 'text.delta') {
          last = event;
          yield* say(event, keep(filter.push(echo.push(event.delta))));
          continue;
        }
        if (WITHIN_TEXT.has(event.type)) {
          yield event;
          continue;
        }
        yield* rest();
        if (event.type === 'text.start') {
          start = event;
        } else if (event.type === 'text.end') {
          if (start === undefined) yield event;
          start = undefined;
        } else {
          yield event;
        }
      }
    } finally {
      // Cut off by the person or the line: a job that had fully arrived still counts.
      finish();
    }
  };
  return adapter;
}
