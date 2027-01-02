import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { CredentialCipher, messageKeys } from '../store/cipher';
import { createMemoryStores, type AgentRecord } from '../store/repositories';
import { ThreadService } from '../threads/service';
import { SqliteThreadStore } from '../threads/store';

import { savedAgentFactory } from './service';
import { AddressWorkLists } from './work-lines';

/** A job from a call to an agent behind a web address, to its end, with everything but the call. */

const agentId = `agt_${'a'.repeat(20)}`;
const closing: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** An agent that remembers nothing: all it knows is in each request. */
async function forgetfulAgent(seen: { system: string; text: string }[]): Promise<string> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      const [system, user] = (JSON.parse(body) as { messages: { content: string }[] }).messages;
      seen.push({ system: system!.content, text: user!.content });
      const tag = /⟪work (\S+) </.exec(system!.content)![1]!;
      const open = new RegExp(`Open now: ${tag} (\\S+) \\(working\\)`).exec(system!.content)?.[1];
      const answer = user!.content.startsWith('From Twring')
        ? `It is noon in London.\n⟪work ${tag} ${open} done: Noon.⟫`
        : `I will. Bye!\n⟪work ${tag} london-time working: Tell the time in London⟫`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closing.push(() => void server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

describe('a job from a call to an agent behind a web address', () => {
  it('goes on the list, is given to the agent after the call, and is closed by it', async () => {
    const keys = { currentVersion: 1, keys: new Map([[1, randomBytes(32).toString('base64')]]) };
    const stores = createMemoryStores(keys);
    const seen: { system: string; text: string }[] = [];
    const record: AgentRecord = {
      id: agentId,
      user_id: 'owner',
      name: 'Agent',
      protocol: 'openai-chat',
      endpoint_url: await forgetfulAgent(seen),
      voice_id: 'flux-aura-en',
      status: 'ready',
      created_at: '2027-01-01T00:00:00.000Z',
      updated_at: '2027-01-01T00:00:00.000Z',
    };
    await stores.agents.create(record);
    const store = new SqliteThreadStore(':memory:', new CredentialCipher(messageKeys(keys)));
    closing.push(() => store.close());
    const live: { service?: ThreadService } = {};
    const workLists = new AddressWorkLists({ keys, afterCall: true, threads: () => live.service });
    const policy = { env: 'development' as const, workLists };
    const agentFactory = (userId: string, agent: AgentRecord) =>
      savedAgentFactory(userId, agent, stores, policy);
    const service = new ThreadService({
      store,
      agents: stores.agents,
      agentFactory,
      agentStatus: () => 'online',
      hasLiveCallToAgent: () => false,
      callAgent: (_userId, callId) => (callId === callId1 ? agentId : undefined),
      notify: () => undefined,
    });
    live.service = service;

    // The call.
    const callId1 = `call_${randomUUID()}`;
    const signal = new AbortController().signal;
    const saved = (await stores.agents.get('owner', agentId))!;
    const adapter = await agentFactory('owner', saved)(callId1);
    await adapter.connect({ callId: callId1, sessionId: 's' }, signal);
    let spoken = '';
    const at = new Date().toISOString();
    const text = 'Tell me the time in London after this call.';
    const turn = { callId: callId1, sessionId: 's', turnId: 't1', role: 'user' as const, text, startedAt: at, committedAt: at }; // prettier-ignore
    for await (const event of adapter.sendTurn(turn, signal))
      if (event.type === 'text.delta') spoken += event.delta;
    await adapter.close();
    await workLists.idle();
    expect(spoken).toBe('I will. Bye!\n');
    expect(service.openAfterCall('owner', agentId, [callId1])).toBe(1);

    // After it.
    expect(await service.sendAfterCall('owner', agentId, [callId1], () => true)).toEqual({
      kind: 'sent',
      count: 1,
    });
    await expect
      .poll(async () => (await service.openTasks('owner', agentId)).tasks, { timeout: 3_000 })
      .toEqual([]);
    expect(seen[1]!.text).toContain('- Tell the time in London');
    expect(seen[1]!.system).toContain('london-time (working): "Tell the time in London"');
    expect(await service.sendAfterCall('owner', agentId, [callId1], () => true)).toEqual({
      kind: 'none',
    });
    expect(seen).toHaveLength(2);
  });
});
