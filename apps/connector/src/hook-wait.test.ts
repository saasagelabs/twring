import { spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { saveConfig, type ConnectorConfig } from './config';
import {
  encodeHookJob,
  findCodexRollout,
  HOOK_WAIT_ENV,
  sessionSize,
  startHookWait,
  takeHookJob,
  waitFolder,
  waitThenRing,
} from './hook-wait';
import { parseHookInput } from './hooks';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'twring-wait-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A wait of `waitMs` on a fake clock; `sizeAt` gives the watched size at each moment. */
function fakeWait(options: {
  waitMs: number;
  baseline?: number;
  settle?: boolean;
  sizeAt?: (ms: number) => number | undefined;
  /** Extra time each sleep takes, as when the computer sleeps. */
  extra?: (ms: number) => number;
  ring?: () => Promise<unknown>;
}) {
  let now = 1_000_000;
  const start = now;
  const rungAt: number[] = [];
  const outcome = waitThenRing(
    { deadline: start + options.waitMs, baseline: options.baseline, settle: options.settle },
    {
      now: () => now,
      sleep: (ms) => {
        now += ms + (options.extra?.(now - start) ?? 0);
        return Promise.resolve();
      },
      size: () => Promise.resolve(options.sizeAt?.(now - start)),
      ring: () => {
        rungAt.push(now - start);
        return options.ring?.() ?? Promise.resolve();
      },
    },
  );
  return outcome.then((result) => ({ result, rungAt, ended: now - start }));
}

describe('waitThenRing', () => {
  it('rings once, at the deadline, when nothing changed', async () => {
    for (const waitMs of [60_000, 114_000, 120_000]) {
      const out = await fakeWait({ waitMs, baseline: 10, sizeAt: () => 10 });
      expect(out).toEqual({ result: 'rang', rungAt: [waitMs], ended: waitMs });
    }
  });

  it('never rings once the size changed, even in the last seconds', async () => {
    const early = await fakeWait({
      waitMs: 114_000,
      baseline: 10,
      sizeAt: (ms) => (ms > 12_000 ? 11 : 10),
    });
    expect(early).toEqual({ result: 'moved_on', rungAt: [], ended: 15_000 });
    const late = await fakeWait({
      waitMs: 114_000,
      baseline: 10,
      sizeAt: (ms) => (ms > 112_000 ? 11 : 10),
    });
    expect(late).toEqual({ result: 'moved_on', rungAt: [], ended: 114_000 });
  });

  it('does not ring long after the moment: the computer was asleep', async () => {
    const out = await fakeWait({
      waitMs: 60_000,
      baseline: 10,
      sizeAt: () => 10,
      extra: (ms) => (ms === 20_000 ? 3_600_000 : 0),
    });
    expect(out.result).toBe('overslept');
    expect(out.rungAt).toEqual([]);
  });

  it('with nothing to watch, waits and then rings', async () => {
    const out = await fakeWait({ waitMs: 114_000 });
    expect(out).toEqual({ result: 'rang', rungAt: [114_000], ended: 114_000 });
  });

  it('a size that cannot be read just now is not a change', async () => {
    const out = await fakeWait({
      waitMs: 60_000,
      baseline: 10,
      sizeAt: (ms) => (ms < 30_000 ? undefined : 10),
    });
    expect(out.result).toBe('rang');
  });

  it('settle: the end of the turn written just after is not the owner, later growth is', async () => {
    const quiet = await fakeWait({
      waitMs: 120_000,
      baseline: 10,
      settle: true,
      sizeAt: () => 20,
    });
    expect(quiet.result).toBe('rang');
    const answered = await fakeWait({
      waitMs: 120_000,
      baseline: 10,
      settle: true,
      sizeAt: (ms) => (ms > 40_000 ? 30 : 20),
    });
    expect(answered.result).toBe('moved_on');
  });

  it('settle: tried again while the size cannot be read', async () => {
    const sizeAt = (ms: number) => (ms < 12_000 ? undefined : ms > 60_000 ? 30 : 20);
    const answered = await fakeWait({ waitMs: 120_000, baseline: 10, settle: true, sizeAt });
    expect(answered).toMatchObject({ result: 'moved_on', ended: 65_000 });
    const quiet = await fakeWait({
      waitMs: 60_000,
      baseline: 10,
      settle: true,
      sizeAt,
    });
    expect(quiet.result).toBe('rang');
  });

  it('a ring that fails is not tried again and does not throw', async () => {
    const out = await fakeWait({ waitMs: 60_000, ring: () => Promise.reject(new Error('down')) });
    expect(out).toEqual({ result: 'ring_failed', rungAt: [60_000], ended: 60_000 });
  });

  it('ends within three minutes, without ringing, if the deadline never comes', async () => {
    const out = await fakeWait({ waitMs: 3_600_000 });
    expect(out.result).toBe('gave_up');
    expect(out.rungAt).toEqual([]);
    expect(out.ended).toBeLessThanOrEqual(180_000);
  });
});

describe('what is watched', () => {
  it('counts the transcript and its subagents; a missing file is 0', async () => {
    const dir = await tempDir();
    const transcript = join(dir, 'abc.jsonl');
    expect(await sessionSize(transcript, true)).toBe(0);
    await writeFile(transcript, '12345');
    expect(await sessionSize(transcript, true)).toBe(5);
    await mkdir(join(dir, 'abc', 'subagents'), { recursive: true });
    await writeFile(join(dir, 'abc', 'subagents', 'agent-1.jsonl'), '123');
    await writeFile(join(dir, 'abc', 'subagents', 'agent-1.meta.json'), 'ignored');
    expect(await sessionSize(transcript, true)).toBe(8);
    await appendFile(join(dir, 'abc', 'subagents', 'agent-1.jsonl'), '45');
    expect(await sessionSize(transcript, true)).toBe(10);
    expect(await sessionSize(transcript, false)).toBe(5);
  });

  it.each([
    ['permission_prompt', 'rang'],
    ['idle_prompt', 'moved_on'],
  ])('a subagent writing while the main session stays quiet: %s %s', async (type, outcome) => {
    const dir = await tempDir();
    const transcript = join(dir, 'abc.jsonl');
    const subagents = join(dir, 'abc', 'subagents');
    await mkdir(subagents, { recursive: true });
    await writeFile(transcript, '12345');
    await writeFile(join(subagents, 'agent-1.jsonl'), '123');
    const hook = parseHookInput(
      'claude',
      JSON.stringify({ notification_type: type, transcript_path: transcript }),
    )!;
    const watch = hook.watch as { transcript: string; subagents: boolean };
    const size = () => sessionSize(watch.transcript, watch.subagents);
    const baseline = await size();
    await appendFile(join(subagents, 'agent-1.jsonl'), '45');
    let now = 0;
    const ring = vi.fn(() => Promise.resolve());
    const result = await waitThenRing(
      { deadline: hook.waitMs, baseline },
      { now: () => now, sleep: (ms) => Promise.resolve(void (now += ms)), size, ring },
    );
    expect(result).toBe(outcome);
    expect(ring).toHaveBeenCalledTimes(outcome === 'rang' ? 1 : 0);
  });

  it("finds a Codex thread's file, in any day's folder", async () => {
    const root = await tempDir();
    const thread = '0199a213-81c0-7800-8aa1-bbab2a035a53';
    expect(await findCodexRollout(root, thread)).toBeUndefined();
    const old = join(root, 'sessions', '2025', '12', '31');
    const recent = join(root, 'sessions', '2026', '12', '27');
    await mkdir(old, { recursive: true });
    await mkdir(recent, { recursive: true });
    const file = join(old, `rollout-2025-12-31T10-00-00-${thread}.jsonl`);
    await writeFile(file, 'x');
    await writeFile(join(recent, 'rollout-2026-12-27T10-00-00-another.jsonl'), 'x');
    expect(await findCodexRollout(root, thread)).toBe(file);
    expect(await findCodexRollout(root, 'nope')).toBeUndefined();
  });
});

describe('the job handed to the waiting copy', () => {
  it('fits a Windows environment variable, cutting only the text', () => {
    const job = { reason: 'Done', text: '"\n'.repeat(500_000), deadline: 5, file: '/t.jsonl' };
    const value = encodeHookJob(job);
    expect(HOOK_WAIT_ENV.length + value.length).toBeLessThan(32_767);
    const env = { [HOOK_WAIT_ENV]: value };
    const read = takeHookJob(env)!;
    expect(read).toMatchObject({ reason: 'Done', deadline: 5, file: '/t.jsonl' });
    expect(read.text!.endsWith('…')).toBe(true);
    expect(env).toEqual({});
  });

  it("the copy never runs in the installed connector's folder", () => {
    expect(waitFolder(join(tmpdir(), 'cord-connect', 'twring-connect.mjs'))).toBe(homedir());
  });

  it('nothing, or junk, is no job', () => {
    expect(takeHookJob({})).toBeUndefined();
    expect(takeHookJob({ [HOOK_WAIT_ENV]: 'junk' })).toBeUndefined();
    expect(takeHookJob({ [HOOK_WAIT_ENV]: '{"reason":1}' })).toBeUndefined();
  });

  it('says so when the copy cannot be started', async () => {
    const launch = {
      execPath: join(tmpdir(), 'no-such-node'),
      script: CLI,
      execArgv: [],
      platform: process.platform,
    };
    const job = { reason: 'x', deadline: 0 };
    await expect(startHookWait(launch, 'ring', 'claude', job)).rejects.toThrow();
    await expect(
      startHookWait({ ...launch, script: undefined }, 'ring', 'claude', job),
    ).rejects.toThrow('no path');
  });
});

// --- The real command line, against a local server ----------------------------------------------

interface Post {
  url: string;
  body: Record<string, unknown>;
}

async function fakeTwring(dir: string): Promise<Post[]> {
  const posts: Post[] = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      posts.push({ url: req.url ?? '', body: JSON.parse(text) as Post['body'] });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          req.url === '/v1/connectors/ring'
            ? { invite_id: `inv_${'a'.repeat(26)}`, expires_at: '2026-10-01T00:00:30.000Z' }
            : { message_id: 'msg_1', delivery: 'push' },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const config: ConnectorConfig = {
    server: `http://localhost:${(server.address() as AddressInfo).port}`,
    connector_id: `con_${'d'.repeat(20)}`,
    token: `cct_${'a'.repeat(43)}`,
    name: 'Laptop',
    agents: [
      {
        id: 'claude-code',
        label: 'Claude Code',
        kind: 'claude-code',
        command: 'claude',
        args: [],
        cwd: dir,
      },
    ],
  };
  await saveConfig(join(dir, 'config.json'), config);
  return posts;
}

/** A preload that writes each node process's id and arguments to a file, to find the copy by. */
async function recordStarts(dir: string) {
  const log = join(dir, 'starts.log');
  const preload = join(dir, 'record.mjs');
  await writeFile(
    preload,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, argv: process.argv }) + '\\n');
`,
  );
  return {
    nodeOptions: `--import=${pathToFileURL(preload).href}`,
    waiting: async () => {
      const lines = (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      const starts = lines.map((line) => JSON.parse(line) as { pid: number; argv: string[] });
      return starts.find((start) => start.argv.includes('--hook-wait'));
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('ring --from-hook from the command line', () => {
  it('returns at once and holds no output open, while a copy waits; growth ends the copy', async () => {
    const dir = await tempDir();
    const posts = await fakeTwring(dir);
    const starts = await recordStarts(dir);
    const transcript = join(dir, 'abc.jsonl');
    await writeFile(transcript, '{}\n');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', CLI, 'ring', '--from-hook', 'claude'],
      {
        env: {
          ...process.env,
          CORD_CONNECT_CONFIG_DIR: dir,
          NODE_OPTIONS: starts.nodeOptions,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdout.resume();
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.stdin.end(
      JSON.stringify({
        session_id: 'abc',
        transcript_path: transcript,
        hook_event_name: 'Notification',
        notification_type: 'idle_prompt',
        message: 'Secret words',
      }),
    );
    // `close`, not `exit`: it comes only when nobody holds the pipes any more.
    const code = await new Promise((resolve) => child.once('close', resolve));
    expect(code, stderr).toBe(0);
    expect(stderr).toBe('');

    const copy = await vi.waitUntil(starts.waiting, { timeout: 15_000, interval: 100 });
    cleanups.push(() => {
      if (alive(copy.pid)) process.kill(copy.pid);
    });
    expect(alive(copy.pid)).toBe(true);
    expect(copy.argv.join(' ')).not.toContain('Secret');
    expect(copy.argv.slice(2)).toEqual(['ring', '--from-hook', 'claude', '--hook-wait']);
    expect(posts).toEqual([]);

    await appendFile(transcript, '{}\n');
    await vi.waitUntil(() => !alive(copy.pid), { timeout: 15_000, interval: 100 });
    expect(posts).toEqual([]);
  }, 60_000);

  it.each(['ring', 'message'] as const)(
    '%s: the copy sends once at the deadline and leaves nothing behind',
    async (mode) => {
      const dir = await tempDir();
      const posts = await fakeTwring(dir);
      const starts = await recordStarts(dir);
      vi.stubEnv('CORD_CONNECT_CONFIG_DIR', dir);
      vi.stubEnv('NODE_OPTIONS', starts.nodeOptions);
      const launch = {
        execPath: process.execPath,
        script: CLI,
        execArgv: ['--import', 'tsx'],
        platform: process.platform,
      };
      await startHookWait(launch, mode, 'claude', {
        reason: 'Needs you',
        text: 'Needs you: all of it',
        sessionRef: 'abc',
        deadline: Date.now() + 4_000,
      });
      const copy = await vi.waitUntil(starts.waiting, { timeout: 15_000, interval: 100 });
      await vi.waitUntil(() => !alive(copy.pid), { timeout: 20_000, interval: 100 });
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject(
        mode === 'ring'
          ? { url: '/v1/connectors/ring', body: { reason: 'Needs you', session_ref: 'abc' } }
          : { url: '/v1/connectors/messages', body: { text: 'Needs you: all of it' } },
      );
    },
    60_000,
  );
});
