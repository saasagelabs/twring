import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';

import { configDir } from '../config-dir';

/**
 * Which files Claude Code may open in a Twring session (ADR-079). Its `Read` rules also cover Grep,
 * Glob and files named with `@` in a message (checked with Claude Code 2.1.332), and a deny rule
 * wins over every allow rule, whichever settings file that one is in.
 */

export interface ClaudeFileOptions {
  /** The folder the agent runs in. */
  cwd: string;
  /** A team member's session on a shared server agent; undefined: the owner's. */
  scope?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * A path as Claude Code's rules write an absolute one: `//home/me/x`, `//c/Users/me/x`. A character
 * with a meaning in a rule becomes `?` (any one character), so the rule never covers less.
 */
export function rulePath(path: string): string {
  const slashes = path
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    .replace(/[[\](){}*?!#]/g, '?')
    .replace(/\/+$/, '');
  return `/${slashes.startsWith('/') ? slashes : `/${slashes}`}`;
}

/** `path` in full, and where it really is when it is, or is under, a link. */
function places(path: string): string[] {
  const full = resolve(path);
  try {
    return [...new Set([full, realpathSync.native(full)])];
  } catch {
    return [full]; // Not made yet.
  }
}

/** A folder's own entry and everything in it. */
const whole = (rule: string) => [rule, `${rule}/**`];

/**
 * Where a login keeps its keys and app data: every hidden file and folder in the home folder (SSH,
 * cloud and agent sign-ins, everyone's conversations), and the app data of macOS.
 */
const HOME_PRIVATE = ['.*', 'Library'];
/**
 * The same on Windows. Only for an agent whose folder holds the home folder: the temp folder, with
 * the files a person sends, is in there too, and a deny rule cannot leave one folder out.
 */
const HOME_APP_DATA = 'AppData';

/** At any depth of the agent's folder. */
const OWNER_ONLY_EDITS = ['.claude/**', '.git/**', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json'];

/** True when `path` is `folder` or in it. */
function inside(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest === '' || (!/^\.\.([\\/]|$)/.test(rest) && !isAbsolute(rest));
}

/** An agent that runs in a hidden home folder itself: the home rules would close its own folder. */
function runsInPrivateHome(home: string, cwd: string): boolean {
  if (!inside(home, cwd)) return false;
  return /^(\.|Library$|AppData$)/i.test(relative(home, cwd).split(/[\\/]/)[0] ?? '');
}

/**
 * The `--settings` for one session. Everyone: never the connector's own folder. A team member: only
 * the agent's folder (and what they send), without what is private in the home folder.
 */
export function claudeFileSettings(options: ClaudeFileOptions): {
  permissions: { deny: string[]; blockReadsOutsideWorkingDirectories?: true };
} {
  const { cwd, scope, env = process.env, home = homedir() } = options;
  const close = (path: string) => places(path).flatMap((place) => whole(rulePath(place)));
  const paths = close(configDir(env));
  if (scope !== undefined) {
    const claude = env.CLAUDE_CONFIG_DIR;
    if (claude !== undefined && claude !== '') paths.push(...close(claude));
    const homes = places(home);
    const folders = places(cwd);
    const some = (test: (home: string, folder: string) => boolean) =>
      homes.some((place) => folders.some((folder) => test(place, folder)));
    const names = [
      ...(some(runsInPrivateHome) ? [] : HOME_PRIVATE),
      ...(some((place, folder) => inside(folder, place)) ? [HOME_APP_DATA] : []),
    ];
    for (const place of homes)
      paths.push(...names.flatMap((name) => whole(`${rulePath(place)}/${name}`)));
  }
  // Both: older versions of Claude Code apply a `Read` rule to reading only.
  const deny = paths.flatMap((path) => [`Read(${path})`, `Edit(${path})`]);
  if (scope === undefined) return { permissions: { deny } };
  // What Claude Code reads at start, the owner's own sessions included: only the owner changes it.
  deny.push(...OWNER_ONLY_EDITS.map((name) => `Edit(${name})`));
  return { permissions: { deny, blockReadsOutsideWorkingDirectories: true } };
}

/** Allowed without asking, for a team member: only what stays in the agent's folder. */
export function memberAllowedTools(tools: readonly string[]): string[] {
  const allowed = tools.filter((tool) => tool.startsWith('Web'));
  // Read, Grep and Glob need no rule in the agent's folder; naming them would open every folder.
  // An Edit rule covers Write; `/` is the agent's folder.
  if (tools.includes('Edit')) allowed.push('Edit(/**)');
  return allowed;
}
