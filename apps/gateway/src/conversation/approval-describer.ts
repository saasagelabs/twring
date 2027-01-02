import type { ApprovalAction } from '@twring/contracts';

/**
 * What a spoken permission question adds about a command (ADR-029, 2026-12-31). The agent's own text
 * is never spoken: it only picks fixed sentences and names from the list below. What is not
 * recognised adds nothing, so a disguised command gets the plain question, never a calmer one.
 */
export const APPROVAL_WARNINGS = ['admin', 'download', 'delete', 'several', 'cut'] as const;
export type ApprovalWarning = (typeof APPROVAL_WARNINGS)[number];

export interface ApprovalFacts {
  /** In the order they are spoken. */
  warnings: readonly ApprovalWarning[];
  /** How the command starts, from the list below ("git push"); only for plain words. */
  start?: string;
}

const ADMIN = new Set(['sudo', 'doas', 'pkexec', 'runas', 'gsudo']);
/** Never the name of anything harmless, wherever they stand. */
const DELETE = new Set(['rm', 'rmdir', 'shred', 'remove-item', 'mkfs', 'diskpart']);
/** Ordinary words too, so only where a command begins ("npm run format" is not one). */
const DELETE_FIRST = new Set(['del', 'erase', 'rd', 'ri', 'unlink', 'truncate', 'format', 'dd']);
const DOWNLOAD = new Set([
  'curl',
  'wget',
  'iwr',
  'irm',
  'invoke-webrequest',
  'invoke-restmethod',
  'start-bitstransfer',
]);
const RUNNERS = new Set([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python3', 'node', 'perl', 'ruby'],
  ...['php', 'iex', 'invoke-expression', 'powershell', 'pwsh', 'cmd', 'eval', 'source', '.'],
]);
/** They run what follows them, so the command begins after them. */
const PREFIXES = new Set([...ADMIN, 'env', 'nohup', 'time', 'command', 'exec', 'xargs', 'nice']);

/** Programs that may be named, with the first words that say enough about them. */
const NAMED: Readonly<Record<string, readonly string[]>> = {
  git: [
    ...['add', 'checkout', 'clone', 'commit', 'diff', 'fetch', 'log', 'merge', 'pull', 'push'],
    ...['rebase', 'reset', 'stash', 'status', 'switch', 'tag'],
  ],
  npm: ['ci', 'install', 'publish', 'run', 'test'],
  pnpm: ['add', 'build', 'install', 'publish', 'run', 'test'],
  yarn: ['add', 'build', 'install', 'publish', 'test'],
  pip: ['install', 'uninstall'],
  docker: ['build', 'compose', 'pull', 'push', 'run', 'stop'],
  kubectl: ['apply', 'delete', 'get'],
  terraform: ['apply', 'destroy', 'plan'],
  brew: ['install', 'uninstall', 'upgrade'],
  apt: ['install', 'remove', 'update', 'upgrade'],
};
/** A word no shell reads as anything else. An option is not one: some of them run a program. */
const PLAIN_WORD = /^(?!-)(?!.*::)[\w@+:,./-]+$/;

const INVISIBLE = /[\p{Cf}\u034f\ufe00-\ufe0f]/gu;
/** The card's title when the command is in its description (the connector's ACP adapter). */
const COMMAND_BELOW = 'Run a command';

/** `/usr/bin/rm`, `RM.EXE`, `'r'm` and `r\m` are all `rm`. */
function names(token: string): string[] {
  const plain = token.replace(/['"\\]/g, '');
  return [token.replace(/['"]/g, '').split(/[/\\]/), plain.split('/')].map((parts) =>
    (parts.at(-1) || parts.join('')).toLowerCase().replace(/\.(exe|cmd|bat)$/, ''),
  );
}

export function describeApproval(
  action: ApprovalAction,
  title: string,
  description = '',
): ApprovalFacts {
  // Any other title may be a sentence, not a command.
  if (action !== 'run_command') return { warnings: [] };
  const shown = (title === COMMAND_BELOW ? description : title).trim();
  const text = shown
    .replace(/[\r\n]+/g, ' ; ')
    .replace(INVISIBLE, '')
    .replace(/\p{Cc}/gu, ' ')
    .normalize('NFKC')
    .replace(/^\s*run:\s*/i, '')
    .trim()
    // Some agents show the command as Markdown code.
    .replace(/^`([^`]*)`$/, '$1');
  const found = new Set<ApprovalWarning>();
  if (/(\u2026|\.\.\.)$/.test(shown)) found.add('cut');

  // Quoted text is not run, except by a shell told to (`-c`) and `$(...)` inside double quotes.
  const inline = /(^|\s)(-[a-z]*c|\/c|-e|-exec|-command|-encodedcommand)\s/i.test(text);
  const unquoted = text.replace(/'[^']*'/g, "''");
  const bare = inline ? text : unquoted.replace(/"[^"]*"/g, '""');
  if (
    /[;|`]|&&|\$\(|[<>]\(|(^|[^>&<])&(?![>&])/.test(bare) ||
    /`|\$\(/.test(unquoted) ||
    /(^|\s)(xargs|-exec|-execdir|eval)(\s|$)/i.test(bare)
  )
    found.add('several');

  let runs = false;
  let downloads = false;
  const segments = text.split(/[;|&`()<>{}]+/).map((part) => part.split(/\s+/).filter(Boolean));
  for (const tokens of segments) {
    let first = true;
    tokens.forEach((token, i) => {
      const is = (set: ReadonlySet<string>) => names(token).some((name) => set.has(name));
      if (is(ADMIN) || (first && is(new Set(['su'])))) found.add('admin');
      if (is(DELETE) || names(token).some((name) => name.startsWith('mkfs.'))) found.add('delete');
      if (is(DOWNLOAD)) downloads = true;
      if (first) {
        if (is(DELETE_FIRST)) found.add('delete');
        if (is(RUNNERS)) runs = true;
        if (is(new Set(['git']))) {
          const rest = tokens.slice(i + 1).map((word) => word.toLowerCase());
          if (rest.includes('clean') || (rest.includes('reset') && rest.includes('--hard')))
            found.add('delete');
        }
        if (is(new Set(['find'])) && tokens.includes('-delete')) found.add('delete');
      }
      // Still at the beginning after `sudo`, `env A=1` and their options.
      first = first && (is(PREFIXES) || /^-/.test(token) || /^\w+=/.test(token));
    });
  }
  if (downloads && runs) found.add('download');

  const warnings = APPROVAL_WARNINGS.filter((warning) => found.has(warning));
  if (warnings.some((warning) => warning !== 'admin')) return { warnings };
  const start = startOf(text);
  return { warnings, ...(start !== undefined && { start }) };
}

/** The program and its first word, when both are on the list and all of it is plain words. */
function startOf(text: string): string | undefined {
  const words = text.split(/\s+/);
  if (!words.every((word) => PLAIN_WORD.test(word))) return undefined;
  const [program, word] = ADMIN.has(words[0]!) ? words.slice(1) : words;
  if (program === undefined || word === undefined || !Object.hasOwn(NAMED, program))
    return undefined;
  return NAMED[program]!.includes(word) ? `${program} ${word}` : undefined;
}
