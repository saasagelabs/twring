import {
  localAgentIdSchema,
  localAgentKindSchema,
  SESSION_REF_PATTERN,
  TEXT_TURN_TAG,
  NoteEcho,
  WorkLineFilter,
  withWorkNote,
  workNote,
  type LocalAgent,
  type OpenWork,
  type WorkLine,
} from '@twring/contracts';
import { z } from 'zod';

import { AcpAdapter } from './adapters/acp';
import {
  ClaudeCodeAdapter,
  EDIT_TOOLS,
  READ_ONLY_TOOLS,
  resolveClaudeBin,
} from './adapters/claude-code';
import { CodexAdapter } from './adapters/codex';
import { CommandAdapter } from './adapters/command';
import { OpenAIAdapter } from './adapters/openai';
import type { LocalAgentAdapter, LocalAgentEvent } from './events';
import { callPreamble } from './preamble';
import { findExecutable, type SpawnFn } from './process';
import type { Unsaved } from './tasks';

/**
 * How to start one agent on this computer. Stays in the local config file; Twring only learns the
 * id, label, and kind.
 */
export const localAgentConfigSchema = z.object({
  id: localAgentIdSchema,
  label: z.string().min(1).max(60),
  kind: localAgentKindSchema,
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  model: z.string().optional(),
  keyEnv: z.string().optional(),
  /** Working directory the agent runs in. */
  cwd: z.string().min(1),
  /** claude-code: also allow Edit and Write (default: read and search only). */
  allowEdits: z.boolean().optional(),
  /** acp: tool kinds allowed when the agent asks permission (default: none). */
  allowKinds: z.array(z.string()).optional(),
  /** codex: `workspace-write` instead of the default `read-only` sandbox. */
  codexSandbox: z.enum(['read-only', 'workspace-write']).optional(),
});
export type LocalAgentConfig = z.infer<typeof localAgentConfigSchema>;

export function publicAgent(config: LocalAgentConfig): LocalAgent {
  return { id: config.id, label: config.label, kind: config.kind };
}

/**
 * One agent per id: a later one replaces an earlier one, in its place. The server refuses a
 * computer that offers two agents with the same id.
 */
export function keepNewest(agents: readonly LocalAgentConfig[]): LocalAgentConfig[] {
  return [...new Map(agents.map((agent) => [agent.id, agent])).values()];
}

interface KnownAgent {
  id: string;
  label: string;
  kind: LocalAgentConfig['kind'];
  bin: string;
  args: string[];
}

/**
 * Agents found by name on PATH. Gemini CLI speaks ACP natively (`--acp`); Hermes has an ACP server
 * (`hermes acp`); Claude Code and Codex use their own documented machine interfaces.
 */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
  { id: 'claude-code', label: 'Claude Code', kind: 'claude-code', bin: 'claude', args: [] },
  { id: 'codex', label: 'Codex', kind: 'codex', bin: 'codex', args: [] },
  // --skip-trust: headless Gemini CLI refuses an untrusted folder; the owner chose this folder by
  // starting cord-connect in it (https://geminicli.com/docs/cli/trusted-folders/).
  {
    id: 'gemini',
    label: 'Gemini CLI',
    kind: 'acp',
    bin: 'gemini',
    args: ['--acp', '--skip-trust'],
  },
  { id: 'hermes', label: 'Hermes', kind: 'acp', bin: 'hermes', args: ['acp'] },
];

export function detectAgents(
  cwd: string,
  find: (bin: string) => boolean = (bin) => findExecutable(bin) !== undefined,
): LocalAgentConfig[] {
  return KNOWN_AGENTS.filter((agent) => find(agent.bin)).map((agent) => ({
    id: agent.id,
    label: agent.label,
    kind: agent.kind,
    command: agent.kind === 'claude-code' ? resolveClaudeBin() : agent.bin,
    args: agent.args,
    cwd,
  }));
}

/**
 * A team member's session: the agent's process gets `TWRING_SESSION_SCOPE`, so the ring, message
 * and words commands it runs (and its hooks) reach that person. Unscoped: unchanged.
 */
export function scopedSpawn(spawn: SpawnFn, scope: string | undefined): SpawnFn {
  if (scope === undefined) return spawn;
  return (request) => spawn({ ...request, env: { ...request.env, TWRING_SESSION_SCOPE: scope } });
}

/** The work list for one of the owner's agents (ADR-084). */
export interface AgentWork {
  tag: string;
  /** What the server does with work lines now; undefined: it takes none, so the agent hears none. */
  offered(): WorkLine | undefined;
  /** What could not be saved for this session, to tell the agent once. */
  takeUnsaved(sessionRef: string | undefined): Unsaved | undefined;
  /** Only for an agent told with every turn (`TOLD_EACH_TURN`): its open jobs, by its own names. */
  open?(): readonly OpenWork[];
  /** That agent repeats what it reads, so it is told no more. */
  muted?(): boolean;
  mute?(): void;
}

/**
 * Kinds Twring has no instructions for: a command that only reads stdin, and an address that may
 * keep no conversation. They are told about the work list after the words of every turn.
 */
export const TOLD_EACH_TURN: ReadonlySet<LocalAgentConfig['kind']> = new Set(['command', 'openai']);

/** A turn's text with a note from Twring in front; the typed-message tag stays first. */
function withNote(note: string, text: string): string {
  return text.startsWith(`${TEXT_TURN_TAG}\n`)
    ? `${TEXT_TURN_TAG}\n${note}\n${text.slice(TEXT_TURN_TAG.length + 1)}`
    : `${note}\n${text}`;
}

/** After one of these the agent's next words are a new message. */
const ENDS_MESSAGE: ReadonlySet<LocalAgentEvent['type']> = new Set([
  'tool.start',
  'approval.required',
  'file',
]);

/**
 * Takes the work lines out of every answer of `adapter`, whoever reads it (a call, the chat, a
 * private chat, a result after the call), and gives them as `task` events. Everything else about the
 * adapter stays its own. `wholeMessages`: each text event is a complete message of the agent.
 * `eachTurn`: the agent is told about the list with every turn.
 */
export function withWorkLines<T extends LocalAgentAdapter>(
  adapter: T,
  work: AgentWork | undefined,
  wholeMessages = false,
  eachTurn = false,
): T {
  const sendTurn = adapter.sendTurn.bind(adapter);
  adapter.sendTurn = async function* (text, signal, options) {
    const filter = new WorkLineFilter(work?.tag);
    const offered =
      eachTurn && options?.sealed !== true && work?.muted?.() !== true
        ? work?.offered()
        : undefined;
    const note = offered && workNote(offered, work?.open?.());
    const echo = new NoteEcho(note);
    const finish = () => {
      const rest = filter.push(echo.flush());
      const end = filter.flush();
      if (echo.echoed) work?.mute?.();
      return { text: rest.text + end.text, marks: [...rest.marks, ...end.marks] };
    };
    const passed = function* (
      found: ReturnType<WorkLineFilter['flush']>,
    ): Generator<LocalAgentEvent> {
      if (found.text !== '') yield { type: 'text', text: found.text };
      for (const mark of found.marks) yield { type: 'task', ...mark };
    };
    const unsaved = work?.takeUnsaved(adapter.sessionRef?.());
    let reached = false;
    try {
      const told = note === undefined ? text : withWorkNote(text, note);
      const turn = unsaved === undefined ? told : withNote(unsaved.line, told);
      for await (const event of sendTurn(turn, signal, options)) {
        reached = true;
        if (event.type === 'text') {
          yield* passed(filter.push(echo.push(event.text)));
          if (wholeMessages) yield* passed(finish());
          continue;
        }
        if (ENDS_MESSAGE.has(event.type)) yield* passed(finish());
        yield event;
      }
    } catch (error) {
      yield* passed(finish());
      // The agent never got this turn, so it did not read the note either.
      if (!reached) unsaved?.putBack();
      throw error;
    }
    if (!reached && signal.aborted) unsaved?.putBack();
    yield* passed(finish());
  };
  return adapter;
}

/** Session references go back on a command line or into JSON-RPC: plain ids only. */
const RESUME_REF = SESSION_REF_PATTERN;

/**
 * A new adapter for one call. With `resumeRef` (an answered ring, ADR-024) the agent resumes that
 * session where its interface allows; a failed resume falls back to a new session.
 */
export function createAdapter(
  config: LocalAgentConfig,
  baseSpawn: SpawnFn,
  resumeRef?: string,
  /** A team member's own session on a shared server agent. */
  scope?: string,
  /** Local log for lines that stay on this computer (why a custom command failed). */
  log?: (line: string) => void,
  /** The owner's work list; unused for a team member, who has none. */
  work?: AgentWork,
): LocalAgentAdapter {
  const mine = scope === undefined ? work : undefined;
  return withWorkLines(
    bareAdapter(config, baseSpawn, resumeRef, scope, log, mine),
    mine,
    // `codex exec` reports each message whole.
    config.kind === 'codex',
    TOLD_EACH_TURN.has(config.kind),
  );
}

function bareAdapter(
  config: LocalAgentConfig,
  baseSpawn: SpawnFn,
  resumeRef: string | undefined,
  scope: string | undefined,
  log: ((line: string) => void) | undefined,
  work: AgentWork | undefined,
): LocalAgentAdapter {
  const resume = resumeRef !== undefined && RESUME_REF.test(resumeRef) ? resumeRef : undefined;
  const spawn = scopedSpawn(baseSpawn, scope);
  const preamble = (sealed: boolean) =>
    callPreamble(undefined, scope, sealed ? undefined : work?.offered());
  switch (config.kind) {
    case 'claude-code':
      return new ClaudeCodeAdapter({
        command: config.command,
        cwd: config.cwd,
        tools: config.allowEdits === true ? EDIT_TOOLS : READ_ONLY_TOOLS,
        spawn,
        ...(resume !== undefined && { resume }),
        ...(scope !== undefined && { scope }),
        ...(work !== undefined && { workLine: () => work.offered() }),
      });
    case 'codex':
      return new CodexAdapter({
        command: config.command,
        cwd: config.cwd,
        spawn,
        sandbox: config.codexSandbox ?? 'read-only',
        preamble,
        ...(resume !== undefined && { resume }),
      });
    case 'acp':
      return new AcpAdapter({
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        ...(config.env !== undefined && { env: config.env }),
        spawn,
        allowKinds: config.allowKinds ?? [],
        preamble,
        ...(resume !== undefined && { resume }),
      });
    case 'openai':
      return new OpenAIAdapter({
        id: config.id,
        url: config.url ?? '',
        model: config.model ?? 'default',
        keyEnv: config.keyEnv,
        resume,
      });
    case 'command':
      return new CommandAdapter({
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        spawn,
        label: config.label,
        ...(log !== undefined && { log }),
      });
  }
}
