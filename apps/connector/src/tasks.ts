import { createHash } from 'node:crypto';

import {
  connectorTaskListSchema,
  connectorTaskSavedSchema,
  errorResponseSchema,
  isOpenTask,
  MAX_OPEN_TASKS_PER_AGENT,
  MAX_TASK_NOTE_CHARS,
  MAX_TASK_TITLE_CHARS,
  namedTaskKey,
  nameOfTaskKey,
  sanitizeRingText,
  taskStateSchema,
  taskText,
  type ConnectorTaskUpsert,
  type OpenWork,
  type TaskState,
  type WorkMark,
} from '@twring/contracts';

import { apiUrl, checkServerUrl, type ConnectorConfig } from './config';
import { envSessionScope, pickAgent, withTimeout, type FetchFn } from './ring';

/**
 * The work list (ADR-064, ADR-084): saves the jobs an agent writes down, in its reply or with the
 * `note_work` tool and the `work` command. Logs carry codes only, never a title, note or key.
 */

/** One try; the owner may be on the line. A second try comes only after no answer or a 5xx. */
export const TASK_TRY_MS = 3_500;
const TRIES = 2;
/** Sessions whose unsaved jobs are remembered, and jobs for each. */
const MAX_UNSAVED_SESSIONS = 50;
const MAX_UNSAVED = 10;

export type TaskBody = Omit<ConnectorTaskUpsert, 'local_agent'>;
/** `code`: Twring's own, or `unsure` (it may have been saved), `removed` (the owner took it off). */
export type TaskResult = { saved: true; state: TaskState } | { saved: false; code: string };

interface TaskDeps {
  fetch?: FetchFn;
  signal?: AbortSignal;
}

/** Saves one task. Trying again is safe: the same key is the same task. Never throws. */
export async function postTask(
  config: Pick<ConnectorConfig, 'server' | 'token'>,
  localAgentId: string,
  body: TaskBody,
  deps: TaskDeps = {},
): Promise<TaskResult> {
  for (let attempt = 0; attempt < TRIES; attempt++) {
    if (deps.signal?.aborted === true) break;
    try {
      const response = await (deps.fetch ?? fetch)(
        apiUrl(checkServerUrl(config.server), '/v1/connectors/tasks'),
        {
          method: 'POST',
          headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ local_agent: localAgentId, ...body }),
          redirect: 'error',
          signal: withTimeout(deps.signal, TASK_TRY_MS),
        },
      );
      if (response.status >= 500) continue;
      const answer: unknown = await response.json().catch(() => undefined);
      if (response.ok) {
        const saved = connectorTaskSavedSchema.safeParse(answer);
        if (!saved.success) return { saved: false, code: 'unsure' };
        return saved.data.removed === true
          ? { saved: false, code: 'removed' }
          : { saved: true, state: saved.data.state };
      }
      const refusal = errorResponseSchema.safeParse(answer);
      return { saved: false, code: refusal.success ? refusal.data.error.code : 'refused' };
    } catch {
      // No answer: it may have been saved all the same.
    }
  }
  return { saved: false, code: 'unsure' };
}

/** This agent's open jobs that it can name; undefined when the server did not say. Never throws. */
async function fetchOpen(
  config: Pick<ConnectorConfig, 'server' | 'token'>,
  localAgentId: string,
  deps: TaskDeps,
): Promise<OpenWork[] | undefined> {
  try {
    const url = new URL(apiUrl(checkServerUrl(config.server), '/v1/connectors/tasks'));
    url.searchParams.set('local_agent', localAgentId);
    const response = await (deps.fetch ?? fetch)(url.toString(), {
      headers: { authorization: `Bearer ${config.token}` },
      redirect: 'error',
      signal: withTimeout(deps.signal, TASK_TRY_MS),
    });
    if (!response.ok) return undefined;
    return connectorTaskListSchema.parse(await response.json()).tasks.flatMap((task) => {
      const name = nameOfTaskKey(task.key);
      return name === undefined ? [] : [{ name, state: task.state, title: task.title }];
    });
  } catch {
    return undefined;
  }
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 24);

/** The key of a job written in a reply: one per session and short name. */
export function workLineKey(session: string, name: string): string {
  return `w-${hash(`${session}\0${name}`)}`;
}

/** Em dashes outside `code` count as punctuation, as the Hermes plugin has it. */
function withoutDashes(text: string): string {
  let fence = '';
  return text.replace(/`+|\u2014/g, (token) => {
    if (token === '\u2014') return fence === '' ? ' ' : token;
    if (fence === '') fence = token;
    else if (fence === token) fence = '';
    return token;
  });
}

/** Python's `casefold`, one character at a time; a dotless i stays as it is. */
const fold = (char: string) => (char === 'ı' ? char : char.toUpperCase().toLowerCase());

/**
 * The same key for the same request said again, made exactly as `key_for` in
 * integrations/hermes/twring_tasks.py, so one job keeps one key whichever tool wrote it down.
 */
export function titleKey(title: string): string {
  const clean = withoutDashes(sanitizeRingText(title.replace(LONE_SURROGATE, '')));
  const plain = Array.from(clean.normalize('NFKC'), fold).join('');
  const words = plain
    .replace(/[.,!?;:'"‘’“”…-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `t-${hash(words || plain)}`;
}

/** What an agent is told about jobs that were not saved; `putBack` keeps it for its next turn. */
export interface Unsaved {
  line: string;
  putBack(): void;
}

export interface WorkListOptions extends TaskDeps {
  config: Pick<ConnectorConfig, 'server' | 'token'>;
  /** False while the server says it takes no work lines: nothing is sent then. */
  offered?(): boolean;
  /** An agent told about the list with every turn: its jobs are kept by its own names. */
  named?(agentId: string): boolean;
  log?(line: string): void;
}

/**
 * Sends the jobs agents write in their replies, one after the other for each agent, and remembers
 * what was not saved until that session's next turn, so no request is lost without a word.
 */
export class WorkList {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly unsaved = new Map<string, string[]>();

  /** Open jobs of agents told with every turn, newest first, and how often each list changed here. */
  private readonly jobs = new Map<string, { open: OpenWork[]; changes: number }>();
  private readonly mutes = new Set<string>();

  constructor(private readonly options: WorkListOptions) {}

  /** What is open as far as this computer knows; never waits. */
  open(agentId: string): readonly OpenWork[] {
    return this.jobs.get(agentId)?.open ?? [];
  }

  /** Reads the open jobs again in the background, for after a restart. Never throws. */
  async refresh(agentId: string): Promise<void> {
    if (this.options.named?.(agentId) !== true || this.options.offered?.() === false) return;
    const before = this.jobs.get(agentId)?.changes ?? 0;
    const open = await fetchOpen(this.options.config, agentId, this.options);
    // A job written down meanwhile is newer than this answer.
    if (open === undefined || (this.jobs.get(agentId)?.changes ?? 0) !== before) return;
    this.jobs.set(agentId, { open, changes: before });
  }

  muted = (agentId: string) => this.mutes.has(agentId);

  /** For as long as this process runs: the command repeats its input, so a note would be read out. */
  mute(agentId: string): void {
    if (this.mutes.has(agentId)) return;
    this.mutes.add(agentId);
    this.options.log?.(
      `work list: ${agentId} repeats what it reads, so it is not told about the list`,
    );
  }

  /** Keeps the local list true after a save; `state` undefined: the job is not on the list. */
  private noted(agentId: string, name: string, title: string, state: TaskState | undefined): void {
    const list = this.jobs.get(agentId) ?? { open: [], changes: 0 };
    const key = name.toLowerCase();
    const before = list.open.find((job) => job.name === key);
    const open = list.open.filter((job) => job !== before);
    if (state !== undefined && isOpenTask(state))
      open.unshift({ name: key, state, title: title || before?.title || name });
    this.jobs.set(agentId, { open, changes: list.changes + 1 });
  }

  /** Never throws and is never waited for by a turn; resolves once the job was dealt with. */
  add(
    agentId: string,
    sessionRef: string | undefined,
    mark: WorkMark,
    source?: string,
  ): Promise<void> {
    const before = this.queues.get(agentId) ?? Promise.resolve();
    const sent = before.then(() => this.send(agentId, sessionRef, mark, source));
    this.queues.set(agentId, sent);
    return sent;
  }

  takeUnsaved(agentId: string, sessionRef: string | undefined): Unsaved | undefined {
    const session = sessionKey(agentId, sessionRef);
    const names = this.unsaved.get(session);
    if (names === undefined) return undefined;
    this.unsaved.delete(session);
    const list = names.map((name) => `"${name.replace(/[[\]⟪⟫"]/g, '')}"`).join(', ');
    return {
      line: `[Twring could not put ${list} on the work list. Write ${names.length === 1 ? 'it' : 'them'} in twring-requests.md instead.]`,
      putBack: () => names.forEach((name) => this.remember(session, name)),
    };
  }

  private async send(
    agentId: string,
    sessionRef: string | undefined,
    mark: WorkMark,
    source: string | undefined,
  ): Promise<void> {
    const title = mark.state === 'working' ? taskText(mark.text, MAX_TASK_TITLE_CHARS) : '';
    const note = mark.state === 'working' ? '' : taskText(mark.text, MAX_TASK_NOTE_CHARS);
    const named = this.options.named?.(agentId) === true;
    const result: TaskResult =
      this.options.offered?.() === false
        ? { saved: false, code: 'not_offered' }
        : await postTask(
            this.options.config,
            agentId,
            {
              key: named ? namedTaskKey(mark.name) : workLineKey(sessionRef ?? agentId, mark.name),
              state: mark.state,
              ...(title !== '' && { title }),
              ...(note !== '' && { note }),
              ...(source !== undefined && { source }),
            },
            this.options,
          );
    if (named && (result.saved || result.code === 'removed' || result.code === 'task_not_found'))
      this.noted(agentId, mark.name, title, result.saved ? result.state : undefined);
    if (result.saved) return;
    this.options.log?.(`work list: a job was not saved (${result.code})`);
    // The owner took it off the list: that is their word, not a failure to work around.
    if (result.code !== 'removed')
      this.remember(sessionKey(agentId, sessionRef), title === '' ? mark.name : title);
  }

  private remember(session: string, name: string): void {
    const names = this.unsaved.get(session) ?? [];
    if (!names.includes(name)) names.push(name);
    this.unsaved.set(session, names.slice(-MAX_UNSAVED));
    if (this.unsaved.size > MAX_UNSAVED_SESSIONS)
      this.unsaved.delete(this.unsaved.keys().next().value!);
  }
}

const sessionKey = (agentId: string, sessionRef: string | undefined) =>
  `${agentId}\0${sessionRef ?? ''}`;

// The `note_work` tool and the `work` command

export const WORK_EXIT = { saved: 0, error: 1 } as const;

const IN_FILE = 'Write it in twring-requests.md instead.';

function refusalLine(code: string): string {
  switch (code) {
    case 'removed':
      return 'Not saved: your owner took this off the list. Leave it off.';
    case 'task_not_found':
      return 'Not saved: that job is not on the list. Send it again with its title.';
    case 'tasks_full':
      return `Not saved: ${MAX_OPEN_TASKS_PER_AGENT} jobs are open already. Finish or stop one first. ${IN_FILE}`;
    case 'private_chat':
      return `Not saved: your owner made this chat private, so Twring keeps no list. ${IN_FILE}`;
    case 'session_scoped':
      return `Not saved: Twring keeps no work list for a shared computer. ${IN_FILE}`;
    case 'agent_not_saved':
      return `Not saved: your owner has not added this agent in the Twring app. ${IN_FILE}`;
    case 'not_found':
      return `Not saved: this Twring server has no work list yet. ${IN_FILE}`;
    case 'unauthorized':
      return `Not saved: this computer is not linked to Twring any more. ${IN_FILE}`;
    case 'rate_limited':
      return `Not saved: too many updates in the last minute. ${IN_FILE}`;
    case 'unsure':
      return 'Twring did not answer, so it may not be saved. Write it in twring-requests.md, and try again later with the same title or name: that never makes a second one.';
    default:
      return `Not saved: Twring refused it. ${IN_FILE}`;
  }
}

export interface WorkNote {
  title?: string;
  state?: string;
  /** The agent's own name for the job, or the one an earlier answer gave. */
  name?: string;
  note?: string;
}

/** Writes down or updates one job and says in one line whether it was saved, and if not, why. */
export async function noteWork(
  config: ConnectorConfig,
  work: WorkNote & { agent?: string; scope?: string | undefined },
  deps: TaskDeps = {},
): Promise<{ saved: boolean; line: string }> {
  const no = (line: string) => ({ saved: false, line });
  const agent = pickAgent(config, work.agent);
  if (agent === undefined)
    return no(
      `No agent "${work.agent ?? ''}" on this computer. Paired agents: ${config.agents.map((a) => a.id).join(', ')}.`,
    );
  const scope = 'scope' in work ? work.scope : envSessionScope();
  if (scope !== undefined) return no(refusalLine('session_scoped'));
  const title = taskText(work.title ?? '', MAX_TASK_TITLE_CHARS);
  const name = work.name?.trim() ?? '';
  if (title === '' && name === '')
    return no('Not saved: give a title, or the name of the job to change.');
  const asked = work.state === undefined ? undefined : taskStateSchema.safeParse(work.state);
  if (asked?.success === false)
    return no(`Not saved: the state is one of ${taskStateSchema.options.join(', ')}.`);
  const state = asked?.data;
  const note = taskText(work.note ?? '', MAX_TASK_NOTE_CHARS);
  // From the whole title, so two long ones that differ only at the end stay two jobs.
  const key = /^t-[0-9a-f]{24}$/.test(name) ? name : titleKey(name || work.title!);
  const body: TaskBody = {
    key,
    ...(title !== '' && { title }),
    ...(state !== undefined && { state }),
    ...(note !== '' && { note }),
  };
  let result = await postTask(config, agent.id, body, deps);
  const closed = result.saved && state === undefined && !isOpenTask(result.state);
  // A title alone is the same request made again, so a finished job opens again.
  if (closed && name === '' && note === '')
    result = await postTask(config, agent.id, { ...body, state: 'working' }, deps);
  if (!result.saved) return no(refusalLine(result.code));
  const line = `Saved on the work list as ${key} (${result.state}). Use that name to change it.`;
  return {
    saved: true,
    line: isOpenTask(result.state) || state !== undefined ? line : `${line} It is closed.`,
  };
}
