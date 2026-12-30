import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  buildClaudeArgs,
  ClaudeCodeAdapter,
  EDIT_TOOLS,
  READ_ONLY_TOOLS,
} from './adapters/claude-code';
import { claudeFileSettings, memberAllowedTools, rulePath } from './adapters/claude-files';
import { configDir } from './config-dir';
import type { SpawnRequest } from './process';
import { fakeSpawner } from './fake-child';

const scope = '0123456789abcdef'.repeat(2);
const home = resolve('/home/me');
const env = { CORD_CONNECT_CONFIG_DIR: '/home/me/.config/cord-connect' };
const at = (path: string) => rulePath(resolve(path));
const LINK = at('/home/me/.config/cord-connect');
const settings = (cwd: string, member = true, more: NodeJS.ProcessEnv = {}) =>
  claudeFileSettings({
    cwd: resolve(cwd),
    home,
    env: { ...env, ...more },
    ...(member && { scope }),
  }).permissions;
const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1]!;

describe('which files Claude Code may open (ADR-079)', () => {
  it("closes the connector's folder in every session, to reading and writing", () => {
    for (const member of [true, false])
      expect(settings('/srv/app', member).deny).toEqual(
        expect.arrayContaining([
          `Read(${LINK})`,
          `Read(${LINK}/**)`,
          `Edit(${LINK})`,
          `Edit(${LINK}/**)`,
        ]),
      );
  });

  it('limits the owner in nothing else', () => {
    expect(settings('/home/me', false).deny).toHaveLength(4);
    expect(settings('/home/me', false)).not.toHaveProperty('blockReadsOutsideWorkingDirectories');
    const args = buildClaudeArgs(READ_ONLY_TOOLS);
    expect(after(args, '--allowedTools')).toBe(READ_ONLY_TOOLS.join(','));
    expect(args).not.toContain('--add-dir');
  });

  it("keeps a team member in the agent's folder, and out of what is private in the home folder", () => {
    for (const cwd of ['/home/me', '/', '/home/me/project', '/srv/app']) {
      const { deny, blockReadsOutsideWorkingDirectories } = settings(cwd);
      expect(blockReadsOutsideWorkingDirectories).toBe(true);
      expect(deny).toEqual(
        expect.arrayContaining([
          `Read(${at('/home/me')}/.*)`,
          `Read(${at('/home/me')}/.*/**)`,
          `Read(${at('/home/me/Library')}/**)`,
        ]),
      );
    }
    // The temp folder with the files they send is in AppData: closed only when the agent's folder
    // holds it.
    expect(settings('/home/me').deny).toContain(`Read(${at('/home/me/AppData')}/**)`);
    expect(settings('/home/me/project').deny).not.toContain(`Read(${at('/home/me/AppData')}/**)`);
    expect(settings('/home/me-too').deny).not.toContain(`Read(${at('/home/me/AppData')}/**)`);
  });

  it("does not close the agent's own folder when it is a hidden one", () => {
    expect(settings('/home/me/.agents/work').deny).not.toContain(`Read(${at('/home/me')}/.*/**)`);
    expect(settings('/home/me/..work').deny).not.toContain(`Read(${at('/home/me')}/.*/**)`);
  });

  it("closes Claude Code's own folder wherever it is", () => {
    expect(settings('/srv/app', true, { CLAUDE_CONFIG_DIR: '/srv/app/claude' }).deny).toContain(
      `Read(${at('/srv/app/claude')}/**)`,
    );
  });

  it('closes a folder given as a relative path where it really is', () => {
    const more = { CORD_CONNECT_CONFIG_DIR: 'twring-link', CLAUDE_CONFIG_DIR: 'claude-home' };
    expect(settings('/srv/app', true, more).deny).toEqual(
      expect.arrayContaining([`Read(${at('twring-link')}/**)`, `Read(${at('claude-home')}/**)`]),
    );
    if (process.platform !== 'win32')
      expect(configDir({ XDG_CONFIG_HOME: '' })).toBe(configDir({}));
  });

  it('closes the real folders too when the home folder is a link', () => {
    const base = mkdtempSync(join(tmpdir(), 'twring-test-'));
    try {
      const real = join(base, 'data');
      const link = join(base, 'me');
      mkdirSync(join(real, '.config', 'cord-connect'), { recursive: true });
      symlinkSync(real, link, 'junction');
      const { deny } = claudeFileSettings({
        cwd: real, // What a service started in the linked home folder reports.
        home: link,
        env: { CORD_CONNECT_CONFIG_DIR: join(link, '.config', 'cord-connect') },
        scope,
      }).permissions;
      for (const place of [link, realpathSync.native(real)])
        expect(deny).toEqual(
          expect.arrayContaining([
            `Read(${rulePath(place)}/.config/cord-connect/**)`,
            `Read(${rulePath(place)}/.*/**)`,
            `Read(${rulePath(place)}/AppData/**)`,
          ]),
        );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('names no file tool a team member could use everywhere', () => {
    expect(memberAllowedTools(READ_ONLY_TOOLS)).toEqual(['WebSearch', 'WebFetch']);
    expect(memberAllowedTools(EDIT_TOOLS)).toEqual(['WebSearch', 'WebFetch', 'Edit(/**)']);
    expect(settings('/srv/app').deny).toEqual(
      expect.arrayContaining(['Edit(.claude/**)', 'Edit(.git/**)', 'Edit(CLAUDE.md)']),
    );
    const args = buildClaudeArgs(
      READ_ONLY_TOOLS,
      undefined,
      undefined,
      scope,
      '/srv/app',
      '/tmp/x',
    );
    expect(after(args, '--tools')).toBe(READ_ONLY_TOOLS.join(','));
    expect(after(args, '--allowedTools')).toBe('WebSearch,WebFetch');
    expect(after(args, '--add-dir')).toBe('/tmp/x');
  });

  it('writes paths the way the rules need them, never covering less', () => {
    expect(rulePath('/home/me/.config/x/')).toBe('//home/me/.config/x');
    expect(rulePath('C:\\Users\\A B\\AppData')).toBe('//c/Users/A B/AppData');
    expect(rulePath('\\\\?\\C:\\Users\\me')).toBe('//c/Users/me');
    expect(rulePath('/home/a[1](x)*!')).toBe('//home/a?1??x???');
  });

  it("starts a team member's Claude Code with the folder their files are saved in", async () => {
    const requests: SpawnRequest[] = [];
    const fake = fakeSpawner();
    const adapter = new ClaudeCodeAdapter({
      command: 'claude',
      cwd: join(home, 'project'),
      tools: READ_ONLY_TOOLS,
      scope,
      spawn: (request) => {
        requests.push(request);
        return fake.spawn(request);
      },
    });
    const turn = adapter.sendTurn('hi', new AbortController().signal)[Symbol.asyncIterator]();
    const first = turn.next().catch(() => undefined);
    const child = await fake.spawned[0]!;
    const init = await child.next((m) => m.type === 'control_request');
    child.out({
      type: 'control_response',
      response: { subtype: 'success', request_id: init.request_id },
    });
    await child.next((m) => m.type === 'user');
    const folder = after(requests[0]!.args, '--add-dir');
    expect(folder.endsWith(`${process.pid}-${scope}`)).toBe(true);
    expect(existsSync(folder)).toBe(true);
    child.out({ type: 'result', subtype: 'success', is_error: false });
    await first;
    adapter.close();
  });
});
