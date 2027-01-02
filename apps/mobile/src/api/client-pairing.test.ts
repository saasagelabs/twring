import { expect, it } from 'vitest';

import { createTwringApi } from './client';

const PAIRING = {
  pairing_id: `pair_${'a'.repeat(20)}`,
  code: 'K7QM-2P9X',
  expires_at: '2027-01-01T00:10:00.000Z',
};

function client(status: number, body?: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createTwringApi({
    baseUrl: 'https://api.cord.invalid',
    fetch: (input, init) => {
      calls.push({ url: input, init });
      return Promise.resolve(
        new Response(body === undefined ? null : JSON.stringify(body), { status }),
      );
    },
  });
  return { api, calls };
}

it('reads an older server that offers no short line, and sends the picked agent', async () => {
  const { api, calls } = client(201, PAIRING);
  expect(await api.createPairing()).toEqual(PAIRING);
  await api.createPairing(undefined, 'hermes');
  expect(calls.map((call) => call.init.body)).toEqual(['{}', '{"agent":"hermes"}']);
});

it('a malformed extra never fails the pairing', async () => {
  const pairing = await client(201, {
    ...PAIRING,
    go_url: 5,
    go_agents: 'all',
    can_email: 'yes',
  }).api.createPairing();
  expect(pairing).toMatchObject(PAIRING);
  expect([pairing.go_url, pairing.go_agents, pairing.can_email]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

it('asks for the email of its own pairing, and keeps the status of a refusal', async () => {
  const sent = client(204);
  await sent.api.emailPairing(PAIRING.pairing_id, { line: 'short', agent: 'claude-code' });
  expect(sent.calls[0]?.url).toBe(
    `https://api.cord.invalid/v1/connectors/pairings/${PAIRING.pairing_id}/email`,
  );
  expect(sent.calls[0]?.init.body).toBe('{"line":"short","agent":"claude-code"}');
  await expect(
    client(404, { message: 'Route not found' }).api.emailPairing(PAIRING.pairing_id, {
      line: 'long',
    }),
  ).rejects.toMatchObject({ kind: 'http', status: 404 });
});
