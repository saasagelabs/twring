import { spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  MAX_STORED_AGENT_MESSAGE_CHARS,
  sessionRefSchema,
  truncateRingText,
} from '@twring/contracts';
import { z } from 'zod';

import type { HookRing, HookSource } from './hooks';
import type { Launch } from './preamble';

/**
 * The wait before a hook rings (ADR-024, amended 2026-12-27): an owner sitting at the computer
 * answers there, so the phone rings only when nothing has happened for about two minutes.
 *
 * The hook returns at once, so the agent is never held up. It starts this program again on its own
 * (detached), and that copy watches the size of the session's files: any change means the owner
 * answered or the agent went on, and nothing rings. Only sizes are read, never what is in a file.
 */

const TICK_MS = 5_000;
/** Later than this past the deadline, the computer was asleep: the moment to ring has gone. */
const OVERSLEPT_MS = 30_000;
/** No waiting copy lives longer than this, whatever the clock or the server does. */
export const HOOK_WAIT_CAP_MS = 180_000;

export type HookWaitOutcome = 'rang' | 'moved_on' | 'overslept' | 'gave_up' | 'ring_failed';

export interface HookWaitDeps {
  /** Wall clock, so time spent asleep counts. */
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Total size of the watched files, or undefined when it cannot be read just now. */
  size(): Promise<number | undefined>;
  ring(): Promise<unknown>;
}

/** Waits until `deadline`, then rings once, unless the size moves away from `baseline` first. */
export async function waitThenRing(
  options: {
    deadline: number;
    /** Undefined when there is nothing to watch: wait, then ring. */
    baseline: number | undefined;
    /** Takes the baseline again after the first tick, for an agent still writing its turn's end. */
    settle?: boolean;
  },
  deps: HookWaitDeps,
): Promise<HookWaitOutcome> {
  let baseline = options.baseline;
  let settling = options.settle === true;
  // Counted, not timed: a clock set back cannot stretch the wait.
  for (let tick = 0; tick < HOOK_WAIT_CAP_MS / TICK_MS; tick += 1) {
    const left = options.deadline - deps.now();
    if (left < -OVERSLEPT_MS) return 'overslept';
    if ((baseline !== undefined || settling) && tick > 0) {
      const size = await deps.size();
      if (size !== undefined) {
        if (!settling && size !== baseline) return 'moved_on';
        baseline = size;
        settling = false;
      }
    }
    if (left <= 0) {
      try {
        await deps.ring();
        return 'rang';
      } catch {
        return 'ring_failed';
      }
    }
    await deps.sleep(Math.min(TICK_MS, left));
  }
  return 'gave_up';
}

/** A file's size; 0 when it does not exist; undefined when it cannot be told. */
async function fileSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined;
  }
}

/** A session file's size, with its subagents' (`<session>/subagents/*.jsonl`) when asked for. */
export async function sessionSize(
  transcript: string,
  withSubagents: boolean,
): Promise<number | undefined> {
  if (!withSubagents) return fileSize(transcript);
  const subagents = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const names = await readdir(subagents).catch(() => [] as string[]);
  const sizes = await Promise.all([
    fileSize(transcript),
    ...names
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => fileSize(join(subagents, name))),
  ]);
  return sizes.reduce<number | undefined>(
    (sum, size) => (sum === undefined || size === undefined ? undefined : sum + size),
    0,
  );
}

export function codexHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.CODEX_HOME !== undefined && env.CODEX_HOME !== ''
    ? env.CODEX_HOME
    : join(home, '.codex');
}

/** Codex's file for a thread: `sessions/YYYY/MM/DD/rollout-<time>-<thread-id>.jsonl`. */
export async function findCodexRollout(root: string, thread: string): Promise<string | undefined> {
  const suffix = `-${thread}.jsonl`;
  const search = async (dir: string, depth: number): Promise<string | undefined> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]);
    const file = entries.find(
      (entry) => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix),
    );
    if (file !== undefined) return join(dir, file.name);
    if (depth === 0) return undefined;
    // Newest first: the folders are dates, and the thread is most likely today's.
    const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const name of folders.sort().reverse()) {
      const found = await search(join(dir, name), depth - 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return search(join(root, 'sessions'), 3);
}

/** The file whose growth means someone went on, or undefined when there is none to watch. */
export async function watchedFile(hook: HookRing): Promise<string | undefined> {
  if (hook.watch === undefined) return undefined;
  if ('transcript' in hook.watch) return hook.watch.transcript;
  return findCodexRollout(codexHome(), hook.watch.thread);
}

/**
 * What the waiting copy needs, handed over in this environment variable: a command line is visible
 * to every user of the computer, an environment is not.
 */
export const HOOK_WAIT_ENV = 'TWRING_HOOK_WAIT';
/** Windows holds at most 32,767 characters in one variable, its name included. */
const MAX_JOB_CHARS = 30_000;

const hookJobSchema = z.object({
  reason: z.string(),
  text: z.string().optional(),
  sessionRef: sessionRefSchema.optional(),
  agent: z.string().optional(),
  deadline: z.number(),
  file: z.string().optional(),
  baseline: z.number().optional(),
  /** Whether the subagents' files count too. */
  subagents: z.boolean().optional(),
});
export type HookJob = z.infer<typeof hookJobSchema>;

/** The job as one variable's value; a text too long for that is cut, and only the text. */
export function encodeHookJob(job: HookJob): string {
  let limit = MAX_STORED_AGENT_MESSAGE_CHARS;
  for (;;) {
    const value = JSON.stringify({
      ...job,
      ...(job.text !== undefined && { text: truncateRingText(job.text, limit, '…') }),
    });
    if (value.length <= MAX_JOB_CHARS) return value;
    if (job.text === undefined || limit < 100) throw new Error('This notification is too large.');
    limit = Math.floor(limit * 0.8);
  }
}

/** Reads the job and removes it from this process's environment. */
export function takeHookJob(env: NodeJS.ProcessEnv = process.env): HookJob | undefined {
  const value = env[HOOK_WAIT_ENV];
  delete env[HOOK_WAIT_ENV];
  if (value === undefined) return undefined;
  try {
    return hookJobSchema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

/**
 * Where the waiting copy runs: the home folder. Windows cannot delete or rename a folder a process
 * runs in, so never the agent's folder, nor the connector's own (an update or uninstall replaces
 * it). From source, next to the script, where Node finds the TypeScript loader.
 */
export function waitFolder(script: string): string {
  return /\.[cm]?ts$/i.test(script) ? dirname(script) : homedir();
}

/** Starts this program again as the waiting copy, on its own. Rejects when it cannot be started. */
export function startHookWait(
  launch: Launch,
  mode: 'ring' | 'message',
  source: HookSource,
  job: HookJob,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (launch.script === undefined || launch.script === '') {
      throw new Error('This script has no path to start again.');
    }
    const child = spawn(
      launch.execPath,
      [...launch.execArgv, launch.script, mode, '--from-hook', source, '--hook-wait'],
      {
        cwd: waitFolder(launch.script),
        env: { ...process.env, [HOOK_WAIT_ENV]: encodeHookJob(job) },
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** The waiting copy: waits on the real clock and files, then rings through `ring`. */
export function runHookWait(
  source: HookSource,
  job: HookJob,
  ring: () => Promise<unknown>,
): Promise<HookWaitOutcome> {
  const { file } = job;
  return waitThenRing(
    {
      deadline: job.deadline,
      baseline: file === undefined ? undefined : job.baseline,
      // Codex runs `notify` just before it writes the end of the turn to its file.
      settle: source === 'codex',
    },
    {
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      size: () =>
        file === undefined ? Promise.resolve(undefined) : sessionSize(file, job.subagents === true),
      ring,
    },
  );
}
