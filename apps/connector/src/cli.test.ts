import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RELAY_CLOSE,
  RELAY_REFUSAL,
  WORK_LINE_FEATURE,
  type SealedPayload,
} from '@twring/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { openIncoming } from './e2e/sealed';
import { pairedFixture } from './e2e/test-fixtures';
import { deleteConfigIfOwned, loadConfig, saveConfig, type ConnectorConfig } from './config';
import { updateE2e } from './e2e/store';
import { readStatus } from './service';
import { workTag } from './task-markers';

/** The real `cord-connect` process against a scripted gateway. */

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const CONNECTOR_ID = `con_${'d'.repeat(20)}`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cord-cli-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

async function gatewayClosingWith(code: number): Promise<string> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => new Promise((resolve) => wss.close(() => resolve())));
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (ws) => ws.once('message', () => ws.close(code, 'bye')));
  return `http://localhost:${(wss.address() as AddressInfo).port}`;
}

function config(server: string, dir: string, connectorId = CONNECTOR_ID): ConnectorConfig {
  return {
    server,
    connector_id: connectorId,
    token: `cct_${'t'.repeat(43)}`,
    name: 'Laptop',
    agents: [{ id: 'echo', label: 'Echo', kind: 'command', command: 'echo', args: [], cwd: dir }],
  };
}

function runCli(
  configDir: string,
  args: string[] = [],
  env: Record<string, string> = {},
  stdin?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
    env: { ...process.env, CORD_CONNECT_CONFIG_DIR: configDir, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(stdin ?? '');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const timer = setTimeout(() => child.kill(), 20_000);
  return new Promise((resolve) =>
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    }),
  );
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe('cord-connect', () => {
  async function messageServer(answer: object = {}) {
    const bodies: unknown[] = [];
    const urgencies: unknown[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        const upload = req.url?.includes('/uploads') === true;
        if (!upload) {
          bodies.push(JSON.parse(body) as unknown);
          urgencies.push(req.headers['twring-urgency']);
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    return { url, bodies, urgencies };
  }

  it('message --urgency goes out as a header and says what the phone does', async () => {
    const dir = await tempDir();
    const gateway = await messageServer({ ring: 'later' });
    await saveConfig(join(dir, 'config.json'), config(gateway.url, dir));
    const sent = await runCli(dir, ['message', 'Look soon', '--urgency', 'soon']);
    const wrong = await runCli(dir, ['message', 'Look', '--urgency', 'now']);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain('rings once later');
    expect(wrong.code).toBe(1);
    expect(wrong.stdout).toContain('Use --urgency normal, soon or urgent.');
    expect(gateway.bodies).toEqual([{ local_agent: 'echo', text: 'Look soon', origin: 'agent' }]);
    expect(gateway.urgencies).toEqual(['soon']);
  }, 30_000);

  it('sends message arguments and piped stdin', async () => {
    const dir = await tempDir();
    const gateway = await messageServer();
    await saveConfig(join(dir, 'config.json'), config(gateway.url, dir));
    const arg = await runCli(dir, ['message', 'First report']);
    const pipe = await runCli(dir, ['message'], {}, 'Long report\nwith details');
    expect(arg.code).toBe(0);
    expect(pipe.code).toBe(0);
    expect(arg.stdout).toContain('Sent to your Twring chat.');
    expect(gateway.bodies).toEqual([
      { local_agent: 'echo', text: 'First report', origin: 'agent' },
      { local_agent: 'echo', text: 'Long report\nwith details', origin: 'agent' },
    ]);
  }, 30_000);

  it('uploads repeated files in order, then sends file ids with an optional caption', async () => {
    const dir = await tempDir();
    const requests: { url: string; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push({ url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(201, { 'content-type': 'application/json' });
        if (req.url?.startsWith('/v1/connectors/files')) {
          const n = requests.filter((request) =>
            request.url.startsWith('/v1/connectors/files'),
          ).length;
          res.end(
            JSON.stringify({
              file: {
                id: `fil_${String.fromCharCode(96 + n).repeat(20)}`,
                name: `file${n}.txt`,
                mime_type: 'text/plain',
                size_bytes: 3,
              },
            }),
          );
        } else res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await saveConfig(
      join(dir, 'config.json'),
      config(`http://localhost:${(server.address() as AddressInfo).port}`, dir),
    );
    const first = join(dir, 'first.txt');
    const second = join(dir, 'second.txt');
    await writeFile(first, 'one');
    await writeFile(second, 'two');
    const result = await runCli(dir, ['message', '--file', first, '--file', second]);
    expect(result.code).toBe(0);
    expect(requests.map((request) => new URL(request.url, 'http://localhost').pathname)).toEqual([
      '/v1/connectors/files',
      '/v1/connectors/files',
      '/v1/connectors/messages',
    ]);
    expect(JSON.parse(requests[2]!.body)).toMatchObject({
      text: '',
      file_ids: [`fil_${'a'.repeat(20)}`, `fil_${'b'.repeat(20)}`],
    });
    requests.length = 0;
    const caption = await runCli(dir, ['message', '--file', first, 'A caption']);
    expect(caption.code).toBe(0);
    expect(JSON.parse(requests[1]!.body)).toMatchObject({
      text: 'A caption',
      file_ids: [`fil_${'a'.repeat(20)}`],
    });
    requests.length = 0;
    const scope = 'ab'.repeat(16);
    const scoped = await runCli(dir, ['message', '--file', first], { TWRING_SESSION_SCOPE: scope });
    expect(scoped.code).toBe(0);
    expect(JSON.parse(requests[1]!.body)).toMatchObject({ session_scope: scope });
  }, 30_000);

  it('does not send a message after a file upload fails', async () => {
    const dir = await tempDir();
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(507, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'storage_full', message: 'full' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await saveConfig(
      join(dir, 'config.json'),
      config(`http://localhost:${(server.address() as AddressInfo).port}`, dir),
    );
    const path = join(dir, 'report.txt');
    await writeFile(path, 'report');
    const result = await runCli(dir, ['message', '--file', path]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("Storage is full: the owner's file space is used up.\n");
    expect(requests).toHaveLength(1);
  }, 30_000);

  /** A gateway for a private chat: plain uploads and plain posts are refused, sealed ones kept. */
  async function privateGateway() {
    const requests: {
      url: string;
      headers: Record<string, string | string[] | undefined>;
      body: Buffer;
    }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        requests.push({ url: req.url ?? '', headers: req.headers, body });
        const isUpload = req.url?.startsWith('/v1/connectors/files') === true;
        const sealedUpload = req.url?.includes('sealed=1') === true;
        if (isUpload && !sealedUpload) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'seal_required', message: 'private' } }));
        } else if (isUpload) {
          res.writeHead(201, { 'content-type': 'application/json' });
          const n = requests.filter((request) => request.url.includes('sealed=1')).length;
          res.end(
            JSON.stringify({
              file: {
                id: `fil_${String.fromCharCode(96 + n).repeat(20)}`,
                size_bytes: body.length,
              },
            }),
          );
        } else if (body.toString('utf8').includes('"sealed"')) {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end('{}');
        } else {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'seal_required', message: 'private' } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { url: `http://localhost:${(server.address() as AddressInfo).port}`, requests };
  }

  it('message --file into a private chat: every file is sealed and no plain byte is uploaded', async () => {
    const dir = await tempDir();
    const gateway = await privateGateway();
    const fixture = pairedFixture('echo');
    await saveConfig(join(dir, 'config.json'), {
      ...config(gateway.url, dir, fixture.config.connector_id),
      e2e: fixture.e2e(),
    });
    const first = join(dir, 'first.txt');
    const second = join(dir, 'second.txt');
    await writeFile(first, 'plain-one');
    await writeFile(second, 'plain-two');
    const scope = 'cd'.repeat(16);
    const result = await runCli(dir, ['message', '--file', first, '--file', second, 'Caption'], {
      TWRING_SESSION_SCOPE: scope,
    });
    expect(result.code).toBe(0);
    const plain = gateway.requests.filter(
      (request) =>
        request.url.startsWith('/v1/connectors/files') && !request.url.includes('sealed=1'),
    );
    // Sealed first: no plain upload and no plain post reached the gateway.
    expect(plain).toHaveLength(0);
    expect(
      gateway.requests.some((request) => request.headers['twring-can-seal'] !== undefined),
    ).toBe(false);
    const sealedUploads = gateway.requests.filter((request) => request.url.includes('sealed=1'));
    expect(sealedUploads).toHaveLength(2);
    for (const upload of sealedUploads) {
      expect(upload.body.includes('plain-')).toBe(false);
      expect(upload.url).not.toContain('name=');
    }
    const message = gateway.requests.at(-1)!;
    expect(message.url).toBe('/v1/connectors/messages');
    expect(message.headers['idempotency-key']).toMatch(/:sealed$/);
    expect(message.body.includes('Caption')).toBe(false);
    const body = JSON.parse(message.body.toString('utf8')) as {
      sealed: Parameters<typeof openIncoming>[1][];
      file_ids: string[];
      text?: string;
      session_scope?: string;
    };
    expect(body.session_scope).toBe(scope);
    expect(body.text).toBeUndefined();
    expect(body.file_ids).toEqual([`fil_${'a'.repeat(20)}`, `fil_${'b'.repeat(20)}`]);
    const opened = openIncoming(
      { ...fixture.phoneCtx, accountId: fixture.config.connector_id },
      body.sealed[0]!,
    );
    const payload = (opened as { payload: SealedPayload }).payload;
    expect(payload.text).toBe('Caption');
    expect(payload.files?.map((file) => file.name)).toEqual(['first.txt', 'second.txt']);
  }, 30_000);

  it('message --file: a sealed refusal followed by seal_required fails with exit 1 and never says Sent', async () => {
    const dir = await tempDir();
    const requests: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests.push(req.url ?? '');
        const sealedUpload = req.url?.includes('sealed=1') === true;
        const code = sealedUpload ? 'bad_request' : 'seal_required';
        res.writeHead(sealedUpload ? 400 : 409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code, message: 'x' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const fixture = pairedFixture('echo');
    await saveConfig(join(dir, 'config.json'), {
      ...config(
        `http://localhost:${(server.address() as AddressInfo).port}`,
        dir,
        fixture.config.connector_id,
      ),
      e2e: fixture.e2e(),
    });
    const path = join(dir, 'a.txt');
    await writeFile(path, 'secret');
    const result = await runCli(dir, ['message', '--file', path]);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('Sent');
    expect(requests.filter((url) => url.includes('sealed=1'))).toHaveLength(1);
  }, 30_000);

  it('message --file into a private chat: a failed sealed upload sends nothing and exits 1', async () => {
    const dir = await tempDir();
    const requests: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests.push(req.url ?? '');
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const fixture = pairedFixture('echo');
    await saveConfig(join(dir, 'config.json'), {
      ...config(
        `http://localhost:${(server.address() as AddressInfo).port}`,
        dir,
        fixture.config.connector_id,
      ),
      e2e: fixture.e2e(),
    });
    const path = join(dir, 'a.txt');
    await writeFile(path, 'secret');
    const result = await runCli(dir, ['message', '--file', path]);
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('Sent');
    expect(requests.some((url) => url.startsWith('/v1/connectors/messages'))).toBe(false);
  }, 30_000);

  it('sends shared: true on the claim only with --shared', async () => {
    const claims: unknown[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (body += chunk));
      req.on('end', () => {
        claims.push(JSON.parse(body) as unknown);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'pairing_invalid', message: 'No.' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    const args = [
      '--code',
      'K7QM-2XPA',
      '--server',
      url,
      '--command',
      'echo',
      '--agents',
      'custom',
    ];
    const sharedRun = await runCli(await tempDir(), [...args, '--shared']);
    const plainRun = await runCli(await tempDir(), args);
    const disclosure =
      'Shared agents keep their own memory and files on this computer; everyone who uses them may see what the agent remembers.';
    expect(sharedRun.stdout.replace(/\s+/g, ' ')).toContain(disclosure);
    expect(plainRun.stdout).not.toContain('Shared agents keep');
    const help = await runCli(await tempDir(), ['--help']);
    expect(help.stdout.replace(/\s+/g, ' ')).toContain(disclosure);
    expect(claims).toHaveLength(2);
    expect(claims[0]).toMatchObject({ code: 'K7QM-2XPA', shared: true });
    expect(claims[1]).not.toHaveProperty('shared');
  }, 30_000);

  it('ring, message and words from a scoped session send its scope', async () => {
    const scope = 'ab'.repeat(16);
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (body += chunk));
      req.on('end', () => {
        requests.push({
          url: req.url ?? '',
          body: body === '' ? {} : (JSON.parse(body) as Record<string, unknown>),
        });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(
          req.url === '/v1/connectors/ring'
            ? JSON.stringify({
                invite_id: `inv_${'a'.repeat(26)}`,
                expires_at: new Date().toISOString(),
              })
            : req.url === '/v1/connectors/words'
              ? JSON.stringify({ words: ['Gowri'], not_added: [] })
              : '{}',
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const dir = await tempDir();
    await saveConfig(
      join(dir, 'config.json'),
      config(`http://localhost:${(server.address() as AddressInfo).port}`, dir),
    );
    const env = { TWRING_SESSION_SCOPE: scope };
    expect((await runCli(dir, ['ring', 'Build done'], env)).code).toBe(0);
    expect((await runCli(dir, ['message', 'Report'], env)).code).toBe(0);
    expect((await runCli(dir, ['words', 'Gowri'], env)).code).toBe(0);
    expect(requests.map((r) => r.body.session_scope)).toEqual([scope, scope, scope]);
    requests.length = 0;
    await runCli(dir, ['ring', 'Build done']);
    expect(requests[0]?.body).not.toHaveProperty('session_scope');
  }, 30_000);

  it("refuses an unscoped ring with a session that belongs to someone else's scope", async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      req.resume();
      req.on('end', () => {
        res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const dir = await tempDir();
    await saveConfig(
      join(dir, 'config.json'),
      config(`http://localhost:${(server.address() as AddressInfo).port}`, dir),
    );
    await writeFile(
      join(dir, 'sessions.json'),
      JSON.stringify({ echo: 'sess_owner', [`echo#${'cd'.repeat(16)}`]: 'sess_member' }),
    );
    const refused = await runCli(dir, ['ring', '--session', 'sess_member', 'Done']);
    expect(refused.code).not.toBe(0);
    expect(requests).toEqual([]);
  }, 30_000);

  it('ignores a non-matching message hook event', async () => {
    const dir = await tempDir();
    const gateway = await messageServer();
    await saveConfig(join(dir, 'config.json'), config(gateway.url, dir));
    const out = await runCli(
      dir,
      ['message', '--from-hook', 'codex'],
      {},
      JSON.stringify({ type: 'other' }),
    );
    expect(out.code).toBe(0);
    expect(gateway.bodies).toEqual([]);
  }, 30_000);
  it('forgets its pairing when the computer was removed in the app (4403)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    await saveConfig(path, config(await gatewayClosingWith(RELAY_CLOSE.revoked), dir));
    const { code, stdout, stderr } = await runCli(dir);
    expect(stdout).toContain('no longer paired');
    expect(code, stderr).toBe(0);
    expect(await exists(path)).toBe(false);
  }, 30_000);

  it('keeps its pairing when another copy took over (4409)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    await saveConfig(path, config(await gatewayClosingWith(RELAY_CLOSE.replaced), dir));
    const { code, stdout } = await runCli(dir);
    expect(stdout).toContain('another window or computer');
    // 79: a service is not started again, or the two copies would keep replacing each other.
    expect(code).toBe(79);
    expect(await exists(path)).toBe(true);
  }, 30_000);

  it('a second run with --command replaces the saved command agent, never adds a twin', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    const hellos: unknown[] = [];
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => new Promise((resolve) => wss.close(() => resolve())));
    await new Promise((resolve) => wss.once('listening', resolve));
    wss.on('connection', (ws) =>
      ws.once('message', (data: Buffer) => {
        hellos.push((JSON.parse(data.toString('utf8')) as { agents: unknown }).agents);
        ws.close(RELAY_CLOSE.replaced, 'bye');
      }),
    );
    await saveConfig(path, config(`http://localhost:${(wss.address() as AddressInfo).port}`, dir));
    for (const [script, label] of [
      ['a.mjs', 'First'],
      ['b.mjs', 'Second'],
    ] as const) {
      await runCli(dir, [
        '--command',
        `node ${script}`,
        '--command-label',
        label,
        '--agents',
        'custom',
      ]);
    }
    // The file itself, not loadConfig: loading would hide a twin by repairing it.
    const saved = JSON.parse(await readFile(path, 'utf8')) as ConnectorConfig;
    expect(saved.agents.map(({ id, label, args }) => ({ id, label, args }))).toEqual([
      { id: 'custom', label: 'Second', args: ['b.mjs'] },
    ]);
    expect(hellos).toEqual([
      [{ id: 'custom', label: 'First', kind: 'command' }],
      [{ id: 'custom', label: 'Second', kind: 'command' }],
    ]);
  }, 60_000);

  it('says what is wrong, once, when the server refuses its hello, and keeps trying', async () => {
    const dir = await tempDir();
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => new Promise((resolve) => wss.close(() => resolve())));
    await new Promise((resolve) => wss.once('listening', resolve));
    let connections = 0;
    let problem: string | undefined;
    wss.on('connection', (ws) => {
      connections += 1;
      const nth = connections;
      ws.once('message', () => {
        if (nth < 3) return ws.close(RELAY_CLOSE.protocolError, RELAY_REFUSAL.tooManyAgents);
        // `setup` reads the reason from the status file.
        void (async () => {
          for (let i = 0; i < 100 && problem === undefined; i++) {
            problem = (await readStatus(dir))?.problem;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          ws.close(RELAY_CLOSE.replaced, 'bye');
        })();
      });
    });
    const server = `http://localhost:${(wss.address() as AddressInfo).port}`;
    await saveConfig(join(dir, 'config.json'), config(server, dir));
    const { stdout } = await runCli(dir);
    expect(connections).toBe(3);
    expect(stdout.split('more than 16 agents')).toHaveLength(2);
    expect(stdout.split('Still refused. Trying again in')).toHaveLength(2);
    expect(stdout).not.toContain('Connection lost');
    expect(problem).toContain('more than 16 agents');
    expect(await exists(join(dir, 'config.json'))).toBe(true);
  }, 30_000);

  it('setup without a link or a code says how to get one, and installs nothing', async () => {
    const dir = await tempDir();
    const { code, stdout } = await runCli(dir, ['setup']);
    expect(stdout).toContain('Not linked yet');
    expect(stdout).toContain('setup --code');
    expect(code).toBe(1);
  }, 30_000);

  it('as a service with no link, stops at once instead of showing a code', async () => {
    const dir = await tempDir();
    const { code, stderr } = await runCli(dir, [], { CORD_CONNECT_SERVICE: '1' });
    expect(stderr).toContain('Not linked yet');
    // 78: the service managers are told not to start it again (RestartPreventExitStatus).
    expect(code).toBe(78);
  }, 30_000);

  it('records its pid and a connected status while running', async () => {
    const dir = await tempDir();
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => new Promise((resolve) => wss.close(() => resolve())));
    await new Promise((resolve) => wss.once('listening', resolve));
    wss.on('connection', (ws) =>
      ws.once('message', () => {
        ws.send(
          JSON.stringify({
            type: 'connector.ready',
            protocol: 'cord-relay/1',
            connector_id: CONNECTOR_ID,
            name: 'Laptop',
          }),
        );
        setTimeout(() => ws.close(RELAY_CLOSE.replaced, 'bye'), 500);
      }),
    );
    const server = `http://localhost:${(wss.address() as AddressInfo).port}`;
    await saveConfig(join(dir, 'config.json'), config(server, dir));
    const { stdout } = await runCli(dir);
    expect(stdout).toContain('Connected as "Laptop"');
    const status = await readStatus(dir);
    expect(status?.agents).toEqual(['Echo']);
    // The pid file goes with the process.
    expect(await exists(join(dir, 'cord-connect.pid'))).toBe(false);
  }, 30_000);

  it('a job in an agent’s reply goes on the work list, and the agent hears when it did not', async () => {
    const dir = await tempDir();
    // An agent that answers with the words it got: also the note about the list, which nobody hears.
    const script = join(dir, 'agent.mjs');
    await writeFile(script, 'process.stdin.pipe(process.stdout);');
    const posted: unknown[] = [];
    const heard: string[] = [];
    const http = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      req.on('end', () => {
        if (req.method === 'GET') return void res.writeHead(503).end();
        posted.push({ url: req.url, body: JSON.parse(body) as unknown });
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'tasks_full', message: 'Full.' } }));
      });
    });
    const wss = new WebSocketServer({ server: http });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => wss.close(() => http.close(() => resolve()))));
    const server = `http://localhost:${(http.address() as AddressInfo).port}`;
    const base = config(server, dir);
    // The folder the connector below runs with.
    const line = `⟪work ${workTag(dir)} docs working: Update the docs⟫`;
    wss.on('connection', (ws) => {
      const message = (body: object) =>
        ws.send(JSON.stringify({ type: 'channel.message', channel: 'ch_1', message: body }));
      const turn = (id: string, text: string) =>
        message({
          type: 'user.turn',
          session_id: 's',
          turn_id: id,
          text,
          started_at: 'x',
          committed_at: 'x',
        });
      ws.on('message', (data: Buffer) => {
        const frame = JSON.parse(data.toString('utf8')) as {
          type: string;
          message?: { type: string; turn_id?: string; delta?: string };
        };
        if (frame.type === 'connector.hello') {
          ws.send(
            JSON.stringify({
              type: 'connector.ready',
              protocol: 'cord-relay/1',
              connector_id: CONNECTOR_ID,
              name: 'Laptop',
              features: [WORK_LINE_FEATURE],
            }),
          );
          ws.send(JSON.stringify({ type: 'channel.open', channel: 'ch_1', agent: 'echo' }));
          message({
            type: 'session.hello',
            protocol: 'cord-agent/1',
            session_id: 's',
            call_id: 'call_1',
            capabilities_requested: [],
          });
          turn('t1', `On it.\n${line}`);
        }
        if (frame.message?.delta !== undefined) heard.push(frame.message.delta);
        if (frame.message?.type !== 'done') return;
        // The refusal is on its way back to the connector: give it a moment.
        if (frame.message.turn_id === 't1') setTimeout(() => turn('t2', 'What is next?'), 500);
        else ws.close(RELAY_CLOSE.replaced, 'bye');
      });
    });
    await saveConfig(join(dir, 'config.json'), {
      ...base,
      agents: [{ ...base.agents[0]!, command: process.execPath, args: [script] }],
    });
    const { stdout, stderr } = await runCli(dir);
    expect(posted).toEqual([
      {
        url: '/v1/connectors/tasks',
        body: {
          local_agent: 'echo',
          key: 'a.docs',
          state: 'working',
          title: 'Update the docs',
          source: 'call_1',
        },
      },
    ]);
    expect(heard.join('')).toBe(
      'On it.\n\n[Twring could not put "Update the docs" on the work list. Write it in twring-requests.md instead.]\nWhat is next?',
    );
    expect(stdout).toContain('a job was not saved (tasks_full)');
    expect(stdout).toContain('echo repeats what it reads');
    expect(stdout + stderr).not.toContain('Update the docs');
  }, 30_000);

  it('work writes a job down and says so, or why not', async () => {
    const dir = await tempDir();
    const list = await messageServer({ key: 'k', state: 'done', created: true });
    await saveConfig(join(dir, 'config.json'), config(list.url, dir));
    const done = await runCli(dir, ['work', 'Docs', '--state', 'done', '--note', 'Merged.']);
    expect(done).toMatchObject({ code: 0 });
    expect(done.stdout).toContain('Saved on the work list as t-');
    expect(list.bodies).toEqual([
      expect.objectContaining({ title: 'Docs', state: 'done', note: 'Merged.' }),
    ]);
    const wrong = await runCli(dir, ['work', 'Docs', '--state', 'finished']);
    expect(wrong).toMatchObject({ code: 1 });
    expect(wrong.stdout).toContain('Not saved');
    expect(list.bodies).toHaveLength(1);
  }, 30_000);

  it('an old pairing being revoked never deletes a newer one', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    await saveConfig(path, config('https://cord.example.com/', dir, `con_${'n'.repeat(20)}`));
    expect(await deleteConfigIfOwned(path, CONNECTOR_ID)).toBe(false);
    expect(await exists(path)).toBe(true);
    expect(await deleteConfigIfOwned(path, `con_${'n'.repeat(20)}`)).toBe(true);
    expect(await exists(path)).toBe(false);
  });

  it('a re-link keeps a private chat change the running copy made while it waited (R3-2)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    let answer: (() => void) | undefined;
    let url = '';
    const claimed = new Promise<void>((resolve) => {
      const server = createServer((req, res) => {
        if (req.url !== '/v1/connectors/claim') {
          res.writeHead(404).end();
          return;
        }
        req.resume();
        answer = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ connector_id: CONNECTOR_ID, reused: true }));
        };
        resolve();
      });
      server.listen(0, '127.0.0.1');
      cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
      cleanups.push(() => {
        server.closeAllConnections();
        return Promise.resolve();
      });
      server.once('listening', () => {
        url = `http://localhost:${(server.address() as AddressInfo).port}`;
      });
    });
    while (url === '') await new Promise((resolve) => setTimeout(resolve, 5));
    const fixture = pairedFixture('echo');
    const phone = fixture.e2e().devices[0]!;
    const removed = { ...phone, id: `dev_${'r'.repeat(20)}` };
    await saveConfig(path, {
      ...config(url, dir),
      e2e: { ...fixture.e2e(), seq: 5, devices: [phone, removed] },
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        CLI,
        '--code',
        'K7QM-2XPA',
        '--name',
        'Desk',
        '--command',
        'echo',
        '--agents',
        'custom',
      ],
      { env: { ...process.env, CORD_CONNECT_CONFIG_DIR: dir }, stdio: 'ignore' },
    );
    const exited = new Promise((resolve) => child.once('exit', resolve));
    cleanups.push(async () => {
      child.kill();
      await exited;
    });
    await claimed;
    // Meanwhile the running copy sealed replies and dropped a phone removed in the app.
    await updateE2e(path, (current) => ({
      ...current,
      seq: 9,
      devices: [phone],
      revoked: [removed.id],
    }));
    answer!();
    let saved = await loadConfig(path);
    for (let i = 0; i < 400 && saved?.name !== 'Desk'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      saved = await loadConfig(path);
    }
    expect(saved?.name).toBe('Desk');
    expect(saved?.e2e?.seq).toBe(9);
    expect(saved?.e2e?.devices.map((d) => d.id)).toEqual([phone.id]);
    expect(saved?.e2e?.revoked).toEqual([removed.id]);
  }, 30_000);
  /**
   * Holds the config lock (as a running copy mid-change would), lets the command load the config
   * and reach its write, then changes the private chat part on disk and lets go of the lock.
   */
  async function whileLockHeld(path: string, args: string[], change: () => Promise<void>) {
    const lock = `${path}.lock`;
    await writeFile(lock, 'held by test');
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
      env: { ...process.env, CORD_CONNECT_CONFIG_DIR: dirname(path) },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    cleanups.push(async () => {
      child.kill();
      await exited;
    });
    // The command loads the config at start, then waits here for the lock.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await change();
    await rm(lock);
    return exited;
  }

  it('start with agent flags keeps a private chat change made while it waited (R3-2)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    const fixture = pairedFixture('echo');
    const phone = fixture.e2e().devices[0]!;
    const removed = { ...phone, id: `dev_${'r'.repeat(20)}` };
    await saveConfig(path, {
      ...config('http://127.0.0.1:9', dir),
      e2e: { ...fixture.e2e(), seq: 5, devices: [phone, removed] },
    });
    void whileLockHeld(path, ['--command', 'echo', '--agents', 'custom'], async () => {
      const current = (await loadConfig(path))!;
      await saveConfig(path, {
        ...current,
        e2e: { ...current.e2e!, seq: 9, devices: [phone], revoked: [removed.id] },
      });
    });
    let saved = await loadConfig(path);
    for (let i = 0; i < 600 && !saved?.agents.some((a) => a.id === 'custom'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      saved = await loadConfig(path).catch(() => undefined);
    }
    expect(saved?.agents.map((a) => a.id)).toEqual(['custom']);
    expect(saved?.e2e?.seq).toBe(9);
    expect(saved?.e2e?.devices.map((d) => d.id)).toEqual([phone.id]);
    expect(saved?.e2e?.revoked).toEqual([removed.id]);
  }, 30_000);

  it('private reset keeps its new key when a running copy was mid-change (R3-2)', async () => {
    const dir = await tempDir();
    const path = join(dir, 'config.json');
    const fixture = pairedFixture('echo');
    await saveConfig(path, { ...config('http://127.0.0.1:9', dir), e2e: fixture.e2e() });
    const old = fixture.e2e().public_key;
    await whileLockHeld(path, ['private', 'reset'], async () => {
      // The running copy loaded the old key before the reset and now writes its change back.
      const current = (await loadConfig(path))!;
      await saveConfig(path, { ...current, e2e: { ...fixture.e2e(), seq: 9 } });
    });
    const saved = await loadConfig(path);
    expect(saved?.e2e?.public_key).toBeDefined();
    expect(saved?.e2e?.public_key).not.toBe(old);
  }, 30_000);

  it('cli.ts writes the config only under the lock (R3-2)', async () => {
    const source = await readFile(CLI, 'utf8');
    expect(source).not.toMatch(/saveConfig\(/);
  });
});
