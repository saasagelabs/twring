import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';
import { buildPairLink } from '@twring/contracts';

import { runAdminCli } from './admin-cli';
import type { RelayFetch } from './selfhost/relay-client';

const RELAY_KEY = `twr_${'k'.repeat(43)}`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'admin-cli-'));
  const serverKeyFile = join(dir, 'server-key.pem');
  writeFileSync(
    serverKeyFile,
    generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
  );
  const relayKeyFile = join(dir, 'relay-key');
  const env = {
    TWRING_RELAY_URL: 'https://relay.test',
    TWRING_SERVER_KEY_FILE: serverKeyFile,
    TWRING_RELAY_KEY_FILE: relayKeyFile,
  };
  return { dir, env, relayKeyFile };
}

function fakeRelay(reply: (url: string, init: RequestInit) => Response) {
  const seen: { url: string; init: RequestInit }[] = [];
  const relayFetch: RelayFetch = (url, init) => {
    seen.push({ url, init });
    return Promise.resolve(reply(url, init));
  };
  return { relayFetch, seen };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function run(argv: string[], env: Record<string, string>, relayFetch: RelayFetch) {
  const out: string[] = [];
  const code = await runAdminCli(argv, {
    token: undefined,
    env,
    relayFetch,
    out: (text) => out.push(text),
  });
  return { code, text: out.join('\n') };
}

describe('admin-cli offline commands', () => {
  it('ip asks the relay without a key', async () => {
    const { env } = setup();
    const relay = fakeRelay(() => json(200, { ip: '203.0.113.7' }));
    const { code, text } = await run(['ip'], env, relay.relayFetch);
    expect(code).toBe(0);
    expect(text).toBe('203.0.113.7');
    expect(relay.seen[0]!.url).toBe('https://relay.test/v1/ip');
    expect((relay.seen[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('register signs a fresh proof and stores the relay key, mode 600, never printed', async () => {
    const { env, relayKeyFile } = setup();
    const relay = fakeRelay(() =>
      json(201, {
        install_id: 'inst_1',
        relay_key: RELAY_KEY,
        paid_until: '2027-01-01T00:00:00.000Z',
        verified: false,
      }),
    );
    const { code, text } = await run(
      ['register', '--email', 'a@example.com', '--news', 'no', '--address', '203-0-113-7.sslip.io'],
      env,
      relay.relayFetch,
    );
    expect(code).toBe(0);
    expect(text).not.toContain(RELAY_KEY);
    expect(text).toContain('inst_1');
    expect(readFileSync(relayKeyFile, 'utf8').trim()).toBe(RELAY_KEY);
    if (process.platform !== 'win32') expect(statSync(relayKeyFile).mode & 0o777).toBe(0o600);
    const body = JSON.parse(relay.seen[0]!.init.body as string) as Record<string, unknown>;
    expect(relay.seen[0]!.url).toBe('https://relay.test/v1/installs');
    expect(body).toMatchObject({ email: 'a@example.com', news: false });
    const claims = decodeJwt(body.proof as string);
    expect(typeof claims.jti).toBe('string');
    expect(claims.exp! - claims.iat!).toBe(540);
  });

  it('register refuses bad input and leaves no key when the relay refuses', async () => {
    const { env, relayKeyFile } = setup();
    const relay = fakeRelay(() => json(409, { error: { code: 'conflict', message: 'no' } }));
    expect((await run(['register', '--email', 'a@b.c'], env, relay.relayFetch)).code).toBe(2);
    const refused = await run(
      ['register', '--email', 'a@b.c', '--news', 'yes'],
      env,
      relay.relayFetch,
    );
    expect(refused.code).toBe(3);
    expect(() => readFileSync(relayKeyFile)).toThrow();
  });

  it('address sets the probe address with the relay key', async () => {
    const { env, relayKeyFile } = setup();
    writeFileSync(relayKeyFile, `${RELAY_KEY}\n`);
    const relay = fakeRelay(() => json(200, { address: 'home.example.com' }));
    const { code } = await run(['address', 'home.example.com'], env, relay.relayFetch);
    expect(code).toBe(0);
    expect(relay.seen[0]!.init.method).toBe('PUT');
    expect((relay.seen[0]!.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${RELAY_KEY}`,
    );
  });

  it('unregister deletes the install at the relay with the relay key', async () => {
    const { env, relayKeyFile } = setup();
    writeFileSync(
      relayKeyFile,
      `${RELAY_KEY}
`,
    );
    const relay = fakeRelay(() => new Response(null, { status: 204 }));
    const { code } = await run(['unregister'], env, relay.relayFetch);
    expect(code).toBe(0);
    expect(relay.seen[0]!.init.method).toBe('DELETE');
    expect(relay.seen[0]!.url).toMatch(/\/v1\/installs\/self$/);
    expect((relay.seen[0]!.init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${RELAY_KEY}`,
    );
  });

  it('unregister counts an install the relay no longer knows as done, and fails otherwise', async () => {
    const { env, relayKeyFile } = setup();
    writeFileSync(
      relayKeyFile,
      `${RELAY_KEY}
`,
    );
    const gone = fakeRelay(() => json(401, { error: { code: 'unauthorized', message: 'x' } }));
    expect((await run(['unregister'], env, gone.relayFetch)).code).toBe(0);
    const down = fakeRelay(() => new Response(null, { status: 503 }));
    expect((await run(['unregister'], env, down.relayFetch)).code).not.toBe(0);
  });

  it('probe prints the results as JSON and rejects unknown checks', async () => {
    const { env, relayKeyFile } = setup();
    writeFileSync(relayKeyFile, `${RELAY_KEY}\n`);
    const relay = fakeRelay(() =>
      json(200, { results: { tcp7881: { ok: true }, udp7882: { ok: false } } }),
    );
    const { code, text } = await run(
      ['probe', '--address', 'home.example.com', '--checks', 'tcp7881,udp7882'],
      env,
      relay.relayFetch,
    );
    expect(code).toBe(0);
    expect(text).toBe('{"tcp7881":{"ok":true},"udp7882":{"ok":false}}');
    const body = JSON.parse(relay.seen[0]!.init.body as string) as { nonce: string };
    expect(body.nonce).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(
      (await run(['probe', '--address', 'a', '--checks', 'ssh'], env, relay.relayFetch)).code,
    ).toBe(2);
  });

  it('a missing relay key file fails without a stack or key', async () => {
    const { env } = setup();
    const relay = fakeRelay(() => json(200, {}));
    const { code, text } = await run(['address', 'a.example.com'], env, relay.relayFetch);
    expect(code).toBe(3);
    expect(relay.seen).toHaveLength(0);
    expect(text).toMatch(/ring service/);
  });
});

describe('admin-cli first-admin', () => {
  const people = (list: unknown[]) => () => Promise.resolve(json(200, { people: list }));

  it('prints the first admin with a phone', async () => {
    const out: string[] = [];
    const code = await runAdminCli(['first-admin'], {
      token: 't',
      fetch: people([
        { id: 'p_member', role: 'member', devices: [{}] },
        { id: 'p_admin_nophone', role: 'admin', devices: [] },
        { id: 'p_admin', role: 'admin', devices: [{}] },
      ]),
      out: (text) => out.push(text),
    });
    expect(code).toBe(0);
    expect(out).toEqual(['p_admin']);
  });

  it('exits 1 while no admin has paired', async () => {
    const code = await runAdminCli(['first-admin'], {
      token: 't',
      fetch: people([{ id: 'p', role: 'admin', devices: [] }]),
      out: () => undefined,
    });
    expect(code).toBe(1);
  });
});

describe('admin-cli code --qr', () => {
  function listener() {
    const seen: { url: string; body?: string }[] = [];
    const fake = (url: string, init?: RequestInit) => {
      seen.push({ url, body: init?.body as string | undefined });
      if (url.endsWith('/admin/codes')) {
        return Promise.resolve(
          json(201, { code: 'K7QM-2XPA', expires_at: '2026-10-29T12:10:00.000Z' }),
        );
      }
      return Promise.resolve(json(200, { server_id: 'srv_abc', people: 0, admins: 0, devices: 0 }));
    };
    return { fake: fake as unknown as typeof fetch, seen };
  }

  it('prints the code, the pairing link and a terminal QR of that link', async () => {
    const { fake, seen } = listener();
    const out: string[] = [];
    const code = await runAdminCli(['code', '--admin', '--qr'], {
      token: 't',
      fetch: fake,
      env: { CORD_PUBLIC_URL: 'https://203-0-113-7.sslip.io' },
      out: (text) => out.push(text),
    });
    expect(code).toBe(0);
    expect(JSON.parse(seen[0]!.body!)).toEqual({ role: 'admin' });
    const text = out.join('\n');
    expect(text).toContain(
      'twring://pair?server=https%3A%2F%2F203-0-113-7.sslip.io&code=K7QM-2XPA&id=srv_abc',
    );
    expect(text).toContain(
      buildPairLink({
        server: 'https://203-0-113-7.sslip.io',
        code: 'K7QM-2XPA',
        serverId: 'srv_abc',
      }),
    );
    expect(text).toContain('K7QM-2XPA (valid 10 minutes)');
    // A terminal QR: rows of block characters.
    expect(text).toMatch(/[▀▄█]{10,}/);
  });

  it('a member code without --qr stays plain JSON', async () => {
    const { fake } = listener();
    const out: string[] = [];
    expect(
      await runAdminCli(['code', 'member'], { token: 't', fetch: fake, out: (t) => out.push(t) }),
    ).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ code: 'K7QM-2XPA' });
  });
});

describe('admin-cli register refusal', () => {
  it("shows the relay's reason, not its whole body", async () => {
    const { env } = setup();
    const relay = fakeRelay(() =>
      json(403, { error: { code: 'forbidden', message: 'This email cannot register.' } }),
    );
    const { code, text } = await run(
      ['register', '--email', 'a@example.com', '--news', 'no'],
      env,
      relay.relayFetch,
    );
    expect(code).toBe(3);
    expect(text).toContain('403');
    expect(text).toContain('This email cannot register.');
  });
});

describe('usage', () => {
  function dataDir() {
    const dir = mkdtempSync(join(tmpdir(), 'admin-usage-'));
    const today = new Date().toISOString();
    writeFileSync(
      join(dir, 'call-history.json'),
      JSON.stringify([
        {
          user_id: 'person-secret-id',
          call_id: `call_${'a'.repeat(20)}`,
          agent_id: `agt_${'a'.repeat(20)}`,
          agent_name: 'Private name',
          started_at: today,
          duration_s: 120,
          outcome: 'completed',
          speech_providers: { stt: 'deepgram', tts: 'deepgram' },
          speech_source: { deepgram: 'twring' },
        },
      ]),
    );
    writeFileSync(
      join(dir, 'speech-usage.json'),
      JSON.stringify([
        {
          user_id: 'person-secret-id',
          day: today.slice(0, 10),
          kind: 'listen',
          provider: 'deepgram',
          source: 'twring',
          count: 2,
          audio_s: 0,
          chars: 80,
        },
      ]),
    );
    return dir;
  }

  it('prints aggregates from the data folder, with no ids or names, without a token', async () => {
    const lines: string[] = [];
    const code = await runAdminCli(['usage', '7'], {
      token: undefined,
      env: { CORD_DATA_DIR: dataDir() },
      out: (text) => lines.push(text),
    });
    expect(code).toBe(0);
    const report = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(report).toMatchObject({ days: 7, calls: 1, call_minutes: 2, callers: 1 });
    expect(report.listen).toEqual({
      count: 2,
      chars: 80,
      by: { 'deepgram/twring': { count: 2, chars: 80 } },
    });
    expect(lines.join('\n')).not.toContain('person-secret-id');
    expect(lines.join('\n')).not.toContain('Private name');
  });

  it('defaults to 30 days and refuses a bad day count or a missing folder', async () => {
    const lines: string[] = [];
    const out = (text: string) => lines.push(text);
    const env = { CORD_DATA_DIR: dataDir() };
    expect(await runAdminCli(['usage'], { token: undefined, env, out })).toBe(0);
    expect((JSON.parse(lines.pop()!) as { days: number }).days).toBe(30);
    expect(await runAdminCli(['usage', '0'], { token: undefined, env, out })).toBe(2);
    expect(await runAdminCli(['usage', 'x'], { token: undefined, env, out })).toBe(2);
    expect(await runAdminCli(['usage'], { token: undefined, env: {}, out })).toBe(2);
  });

  it('adds this month LiveKit minutes only when livekit-month.json exists', async () => {
    const lines: string[] = [];
    const out = (text: string) => lines.push(text);
    const dir = dataDir();
    await runAdminCli(['usage'], { token: undefined, env: { CORD_DATA_DIR: dir }, out });
    expect(JSON.parse(lines.pop()!)).not.toHaveProperty('livekit_participant_minutes_this_month');
    const month = new Date().toISOString().slice(0, 7);
    writeFileSync(
      join(dir, 'livekit-month.json'),
      JSON.stringify([{ month, participant_s: 1200, alerted: [] }]),
    );
    await runAdminCli(['usage'], { token: undefined, env: { CORD_DATA_DIR: dir }, out });
    expect(JSON.parse(lines.pop()!)).toMatchObject({ livekit_participant_minutes_this_month: 20 });
  });
});

describe('billing commands', () => {
  const runBilling = async (argv: string[], env: Record<string, string>) => {
    const lines: string[] = [];
    const code = await runAdminCli(argv, {
      token: undefined,
      env,
      out: (text) => lines.push(text),
    });
    return { code, text: lines.join('\n') };
  };

  it('grants and shows from the data folder without the admin token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-billing-'));
    const env = { CORD_DATA_DIR: dir };
    const granted = await runBilling(['billing:grant', 'u1', '--topup-minutes', '300'], env);
    expect(granted.code).toBe(0);
    expect(granted.text).toContain('top-up 300 min');
    const rows = JSON.parse(readFileSync(join(dir, 'billing-accounts.json'), 'utf8')) as {
      user_id: string;
      topup_seconds: number;
    }[];
    expect(rows).toMatchObject([{ user_id: 'u1', topup_seconds: 18_000 }]);
    const shown = await runBilling(['billing:show', 'u1'], env);
    expect(shown.code).toBe(0);
    expect(shown.text).toContain('top-up: 18000 s');
  });

  it('refuses a bad flag, a missing folder and self-host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-billing-'));
    const bad = await runBilling(['billing:grant', 'u1', '--topup-minutes', '-5'], {
      CORD_DATA_DIR: dir,
    });
    expect(bad.code).toBe(2);
    expect(bad.text).toMatch(/between 1 and 10000/);
    expect((await runBilling(['billing:show', 'u1'], {})).code).toBe(2);
    const selfhost = await runBilling(['billing:show', 'u1'], {
      CORD_DATA_DIR: dir,
      TWRING_MODE: 'selfhost',
    });
    expect(selfhost.code).toBe(2);
    expect(selfhost.text).toMatch(/self-host/i);
  });
});

describe('billing commands: failure paths', () => {
  const runBilling = async (argv: string[], env: Record<string, string>) => {
    const lines: string[] = [];
    const code = await runAdminCli(argv, {
      token: undefined,
      env,
      out: (text) => lines.push(text),
    });
    return { code, text: lines.join('\n') };
  };

  it('refuses a data folder that does not exist instead of creating it', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'admin-billing-')), 'typo');
    const granted = await runBilling(['billing:grant', 'u1', '--topup-minutes', '300'], {
      CORD_DATA_DIR: dir,
    });
    expect(granted.code).toBe(2);
    expect(granted.text).toMatch(/does not exist/);
    expect(existsSync(dir)).toBe(false);
  });

  it('a damaged billing file exits 1, names the file only, and is left as it was', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-billing-'));
    const file = join(dir, 'billing-accounts.json');
    writeFileSync(file, '{"secret-looking": "abc123"');
    const result = await runBilling(['billing:grant', 'u1', '--topup-minutes', '5'], {
      CORD_DATA_DIR: dir,
    });
    expect(result.code).toBe(1);
    expect(result.text).toContain('billing-accounts.json');
    expect(result.text).not.toContain('abc123');
    expect(readFileSync(file, 'utf8')).toBe('{"secret-looking": "abc123"');
  });

  it('a complimentary user from the env is shown as unlimited', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'admin-billing-'));
    const env = { CORD_DATA_DIR: dir, BILLING_COMPLIMENTARY_USERS: ' a , owner ,' };
    await runBilling(['billing:grant', 'owner', '--topup-minutes', '1'], env);
    expect((await runBilling(['billing:show', 'owner'], env)).text).toContain(
      'seconds left: unlimited',
    );
  });
});
