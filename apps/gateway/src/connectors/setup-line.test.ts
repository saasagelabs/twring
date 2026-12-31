import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { errorResponseSchema, pairingResponseSchema } from '@twring/contracts';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { goCommand } from '../pages/go-page';
import type { OutgoingEmail, SendResult } from '../email/sender';
import { createMemoryStores } from '../store/repositories';
import { TEST_KEYS } from './harness';
import type { ConnectorHub } from './hub';
import { PairingBook, PAIRING_TTL_MS } from './pairing';
import { registerConnectorRoutes, type ConnectorRoutesOptions } from './routes';
import { longSetupMessage, shortSetupLine } from './setup-line';

const SERVER = 'https://api.example.com';
const CODE = 'K7QM-2P9X';

describe('the words an agent gets', () => {
  it('the short line has the tested wording', () => {
    expect(shortSetupLine('https://twring.com/go/K7QM-2P9X')).toBe(
      'Set up Twring: read twring.com/go/K7QM-2P9X',
    );
  });

  it("the long message is the app's, word for word", () => {
    const message = longSetupMessage(CODE, SERVER);
    expect(message)
      .toBe(`Please connect yourself to my Twring app so I can talk to you by voice. On the machine you run on, run this, then tell me the last line it prints:

curl -fsSL https://api.example.com/downloads/twring-connect.mjs -o twring-connect.mjs && node twring-connect.mjs setup --code K7QM-2P9X --server https://api.example.com

It needs Node.js 20 or newer; install it first if it's missing. On Windows PowerShell, use curl.exe instead of curl and run the two parts one after the other. The code works for 10 minutes.

Then read the Twring skill: how to talk on my calls, and to write down anything I ask for on a call so it gets done. Setup adds it for Claude Code, Codex and Hermes; any other agent can download it, unpack it into its skills folder and read SKILL.md: https://api.example.com/downloads/twring-skill.tar.gz`);
    // The app's own copy, read as text: a change there without one here fails.
    const app = readFileSync(
      fileURLToPath(new URL('../../../mobile/src/agents/agent-message.ts', import.meta.url)),
      'utf8',
    );
    const body = /return \[\r?\n([\s\S]*?)\r?\n {2}\]\.join\('\\n'\)/.exec(app)?.[1] ?? '';
    const parts = [...body.matchAll(/^ {4}(?:(['"`])(.*)\1|(command)),$/gm)].map((m) =>
      m[3] === undefined ? m[2]!.replace('${base}', SERVER) : goCommand(CODE, SERVER),
    );
    expect(parts.join('\n')).toBe(message);
    expect(app).toContain(
      'return `curl -fsSL ${download} -o ${file} && node ${file} setup --code ${formatted} --server ${base}`;',
    );
  });
});

function setup(
  options: {
    goLink?: ConnectorRoutesOptions['goLink'];
    email?: boolean;
    result?: () => SendResult;
  } = {},
) {
  let at = Date.parse('2027-01-01T10:00:00.000Z');
  const sent: OutgoingEmail[] = [];
  const logs: Record<string, unknown>[] = [];
  const app = Fastify({
    logger: {
      level: 'info',
      stream: { write: (line: string) => void logs.push(JSON.parse(line) as never) },
    },
  });
  registerConnectorRoutes(app, {
    stores: createMemoryStores(TEST_KEYS),
    hub: { isOnline: () => false } as unknown as ConnectorHub,
    pairings: new PairingBook(() => at),
    userFor: (request) => String(request.headers['x-test-user'] ?? 'u1'),
    profileFor: (request) => {
      const email = request.headers['x-test-email'] ?? 'u1@example.com';
      return typeof email === 'string' && email !== '' ? { email } : {};
    },
    writeRatePerMinute: 1000,
    claimRatePerMinute: 1000,
    socketRatePerMinute: 1000,
    now: () => new Date(at),
    ...(options.goLink !== undefined && { goLink: options.goLink }),
    ...(options.email !== false && {
      emailLine: {
        server: SERVER,
        replyTo: 'support@example.com',
        send: (email) => {
          sent.push(email);
          return Promise.resolve(options.result?.() ?? 'sent');
        },
      },
    }),
  });
  const pair = async (body: object = {}, headers: Record<string, string> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/connectors/pairings',
      payload: body,
      headers,
    });
    expect(res.statusCode).toBe(201);
    return pairingResponseSchema.parse(res.json());
  };
  const mail = (id: string, body: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/v1/connectors/pairings/${id}/email`,
      payload: body,
      headers,
    });
  const claim = (code: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/connectors/claim',
      payload: {
        code,
        name: 'Laptop',
        agents: [{ id: 'claude-code', kind: 'claude-code', label: 'Claude Code' }],
      },
    });
  return { app, sent, logs, pair, mail, claim, advance: (ms: number) => (at += ms) };
}

const GO = { base: 'https://twring.com', agents: ['claude-code', 'hermes'] as const };
const codeOf = (body: unknown) => errorResponseSchema.parse(body).error.code;

describe('the pairing answer', () => {
  it('everything off: exactly what it was, for a new app too', async () => {
    const { pair, mail } = setup({ email: false });
    const pairing = await pair({ agent: 'claude-code' });
    expect(Object.keys(pairing).sort()).toEqual([
      'code',
      'expires_at',
      'pairing_id',
      'server_time',
    ]);
    expect((await mail(pairing.pairing_id, { line: 'long' })).statusCode).toBe(404);
  });

  it('on: the page, who gets it, and that it can be mailed', async () => {
    const { pair } = setup({ goLink: GO });
    const pairing = await pair();
    expect(pairing).toMatchObject({
      go_url: `https://twring.com/go/${pairing.code}`,
      go_agents: ['claude-code', 'hermes'],
      can_email: true,
    });
    expect(await pair({}, { 'x-test-email': 'not an address' })).not.toHaveProperty('can_email');
  });

  it('an agent this server does not know still gets a code', async () => {
    const { pair } = setup();
    expect((await pair({ agent: 'agent-from-2028' })).code).toMatch(/^.{4}-.{4}$/);
  });
});

describe('"Email it to me"', () => {
  it('mails the short line to the signed-in address only, whatever the body says', async () => {
    const { pair, mail, sent } = setup({ goLink: GO });
    const { pairing_id, code } = await pair();
    const res = await mail(pairing_id, {
      line: 'short',
      agent: 'claude-code',
      email: 'victim@example.com',
      text: 'hello',
    });
    expect(res.statusCode).toBe(204);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'u1@example.com', replyTo: 'support@example.com' });
    expect(sent[0]!.text).toContain(`Set up Twring: read twring.com/go/${code}\n`);
    expect(JSON.stringify(sent)).not.toContain('hello');
  });

  it.each([
    ['codex is not on the list', { line: 'short', agent: 'codex' }, GO],
    ['no page here', { line: 'short', agent: 'claude-code' }, undefined],
    ['asked for', { line: 'long', agent: 'claude-code' }, GO],
    ['an unknown agent', { line: 'short', agent: 'gemini' }, GO],
  ])('mails the long message: %s', async (_why, body, goLink) => {
    const { pair, mail, sent } = setup({ ...(goLink && { goLink }) });
    const { pairing_id, code } = await pair();
    expect((await mail(pairing_id, body)).statusCode).toBe(204);
    expect(sent[0]!.text).toContain(longSetupMessage(code, SERVER));
  });

  it("another person's pairing, or none: 404. No address in the sign-in: 404", async () => {
    const { pair, mail, sent } = setup();
    const { pairing_id } = await pair();
    const other = await mail(pairing_id, { line: 'long' }, { 'x-test-user': 'u2' });
    expect([other.statusCode, codeOf(other.json())]).toEqual([404, 'not_found']);
    expect((await mail('pair_none', { line: 'long' })).statusCode).toBe(404);
    expect((await mail(pairing_id, { line: 'long' }, { 'x-test-email': '' })).statusCode).toBe(404);
    expect((await mail(pairing_id, { line: 'words' })).statusCode).toBe(400);
    expect(sent).toEqual([]);
  });

  it('claimed or expired: 409, nothing sent', async () => {
    const { pair, mail, claim, sent, advance } = setup();
    const claimed = await pair();
    expect((await claim(claimed.code)).statusCode).toBe(201);
    const used = await mail(claimed.pairing_id, { line: 'long' });
    expect([used.statusCode, codeOf(used.json())]).toEqual([409, 'pairing_invalid']);
    const late = await pair();
    advance(PAIRING_TTL_MS);
    expect((await mail(late.pairing_id, { line: 'long' })).statusCode).toBe(409);
    expect(sent).toEqual([]);
  });

  it('three for one pairing, six an hour for a person', async () => {
    const { pair, mail, sent } = setup();
    const send = async (id: string) => (await mail(id, { line: 'long' })).statusCode;
    const first = (await pair()).pairing_id;
    expect([await send(first), await send(first), await send(first)]).toEqual([204, 204, 204]);
    expect(await send(first)).toBe(429);
    const second = (await pair()).pairing_id;
    expect([await send(second), await send(second), await send(second)]).toEqual([204, 204, 204]);
    expect(await send((await pair()).pairing_id)).toBe(429);
    expect(sent).toHaveLength(6);
  });

  it('a failed send gives its place back, yet failing ends after twelve tries an hour', async () => {
    let result: SendResult = 'retry';
    const { pair, mail, sent } = setup({ result: () => result });
    const { pairing_id } = await pair();
    for (let i = 0; i < 9; i += 1) {
      const res = await mail(pairing_id, { line: 'long' });
      expect([res.statusCode, codeOf(res.json())]).toEqual([503, 'service_unavailable']);
    }
    result = 'unknown';
    expect((await mail(pairing_id, { line: 'long' })).statusCode).toBe(503);
    result = 'sent';
    expect((await mail(pairing_id, { line: 'long' })).statusCode).toBe(204);
    expect((await mail(pairing_id, { line: 'long' })).statusCode).toBe(204);
    expect((await mail((await pair()).pairing_id, { line: 'long' })).statusCode).toBe(429);
    expect(sent).toHaveLength(12);
  });

  it('counts in the log, with no code, address or account', async () => {
    const { pair, mail, claim, logs, advance } = setup({ goLink: GO });
    const { pairing_id, code } = await pair({ agent: 'claude-code' });
    await mail(pairing_id, { line: 'short', agent: 'claude-code' });
    advance(42_000);
    await claim(code);
    const events = logs.filter(
      (l) => typeof l.event === 'string' && l.event.startsWith('pairing_'),
    );
    expect(events).toEqual([
      expect.objectContaining({ event: 'pairing_created', agent: 'claude-code', short: true }),
      expect.objectContaining({
        event: 'pairing_line_emailed',
        agent: 'claude-code',
        line: 'short',
        outcome: 'sent',
      }),
      expect.objectContaining({ event: 'pairing_claimed', agent: 'claude-code', seconds: 42 }),
    ]);
    const all = JSON.stringify(logs);
    expect(all).not.toContain(code);
    expect(all).not.toContain('u1@example.com');
    expect(JSON.stringify(events)).not.toContain('"u1"');
  });
});
