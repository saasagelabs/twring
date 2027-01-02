import { expect, it } from 'vitest';

import { createTwringApi } from './client';

const AGENT = 'agt_abcdefghij0123456789';
const MESSAGE = `msg_${'a'.repeat(20)}`;
const FEATURES = 'sealed_chat,approval_detail,office_files,choices,stars,voice_note_empty';
const card = {
  id: MESSAGE,
  agent_id: AGENT,
  seq: 1,
  rev: 2,
  kind: 'approval',
  approval_id: 'approval_1',
  title: 'Run a command',
  status: 'denied',
  expires_at: '2026-12-27T10:10:00.000Z',
  created_at: '2026-12-27T10:00:00.000Z',
  updated_at: '2026-12-27T10:00:00.000Z',
};

function client(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const api = createTwringApi({
    baseUrl: 'https://api.cord.invalid',
    auth: {
      token: () => 'tok',
      refresh: () => Promise.resolve(undefined),
      expired: () => undefined,
    },
    fetch: (input, init) => {
      calls.push({ url: input, init: init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    },
  });
  const sent = (i = 0) => ({
    features: (calls[i].init.headers as Record<string, string>)['x-twring-features'],
    body: calls[i].init.body,
  });
  return { api, calls, sent };
}

it('says approval_detail on sending a message and on the decision', async () => {
  const { api, sent } = client(200, { message: card });
  await api.sendMessage(AGENT, { clientId: 'c', text: 'hi' });
  await api.decideChatApproval(AGENT, MESSAGE, 'approve');
  expect(sent(0).features).toBe(FEATURES);
  expect(sent(1)).toEqual({ features: FEATURES, body: '{"decision":"approve"}' });
});

it('sends read only with an Allow that asks for it', async () => {
  const { api, sent } = client(200, { message: card });
  await api.decideChatApproval(AGENT, MESSAGE, 'approve', undefined, true);
  await api.decideChatApproval(AGENT, MESSAGE, 'deny', undefined, true);
  expect(sent(0).body).toBe('{"decision":"approve","read":true}');
  expect(sent(1).body).toBe('{"decision":"deny"}');
});

it('loads the full text, and refuses an answer without one', async () => {
  const { api, calls, sent } = client(200, { detail: 'rm -rf /srv/old' });
  await expect(api.approvalDetail!(AGENT, MESSAGE)).resolves.toBe('rm -rf /srv/old');
  expect(calls[0].url).toBe(
    `https://api.cord.invalid/v1/agents/${AGENT}/approvals/${MESSAGE}/detail`,
  );
  expect(sent().features).toBe(FEATURES);
  await expect(
    client(200, { detail: '' }).api.approvalDetail!(AGENT, MESSAGE),
  ).rejects.toMatchObject({ kind: 'invalid_response' });
});

it('keeps the settled card of a request that is over', async () => {
  const { api } = client(409, {
    error: { code: 'approval_already_decided', message: 'x', request_id: 'r' },
    message: card,
  });
  await expect(api.approvalDetail!(AGENT, MESSAGE)).rejects.toMatchObject({
    code: 'approval_already_decided',
    currentMessage: { status: 'denied' },
  });
});
