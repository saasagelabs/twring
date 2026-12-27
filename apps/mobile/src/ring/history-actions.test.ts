import type { Agent } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { callBackRoute, quickCalls, recentsTap } from './history-actions';

const A = { id: 'agt_aaaaaaaaaaaaaaaaaaaa', name: 'Claude', protocol: 'cord-connector' } as Agent;
const APP = { id: 'agt_bbbbbbbbbbbbbbbbbbbb', name: 'Claude app', protocol: 'mcp-app' } as Agent;

describe('Recents taps', () => {
  it('a tap calls the agent back with its current name', () => {
    expect(recentsTap({ agent_id: A.id, agent_name: 'Old' }, [A])).toEqual({
      kind: 'call',
      agentId: A.id,
      name: 'Claude',
    });
  });
  it('a deleted agent does nothing', () => {
    expect(recentsTap({ agent_id: 'agt_gonegonegonegonegone', agent_name: 'Gone' }, [A])).toEqual({
      kind: 'none',
    });
  });
  it('before the list loads, it calls with the name in the row', () => {
    expect(recentsTap({ agent_id: A.id, agent_name: 'Old' }, undefined)).toEqual({
      kind: 'call',
      agentId: A.id,
      name: 'Old',
    });
  });
  it('an AI app opens its chat', () => {
    expect(recentsTap({ agent_id: APP.id, agent_name: 'x' }, [APP])).toEqual({
      kind: 'chat',
      agentId: APP.id,
    });
  });
});

describe('agents to call from an empty Recents', () => {
  const agent = (id: string, more: Partial<Agent> = {}) =>
    ({ id, name: id, protocol: 'cord-connector', connector_online: true, ...more }) as Agent;
  const ids = (agents: Agent[]) => quickCalls(agents).map((item) => item.id);

  it('the first three, in the order given', () => {
    expect(ids(['d', 'a', 'c', 'b'].map((id) => agent(id)))).toEqual(['d', 'a', 'c']);
  });
  it('leaves out an agent a call would not reach', () => {
    expect(
      ids([
        agent('away', { connector_online: false }),
        agent('unlinked', { connector_removed: true }),
        APP,
        agent('web', { protocol: 'cord-rest', connector_online: undefined }),
        agent('on'),
      ]),
    ).toEqual(['web', 'on']);
  });
  it('none before the list loads', () => expect(ids([])).toEqual([]));
});

describe('missed-call notification Call back', () => {
  it('opens the chat, not a call', () => {
    expect(callBackRoute({ agentId: A.id }, true)).toEqual({
      pathname: '/chats/[agentId]',
      params: { agentId: A.id },
    });
  });
  it('opens the agent page when chats are off', () => {
    expect(callBackRoute({ agentId: A.id }, false)).toEqual({
      pathname: '/agents/[id]',
      params: { id: A.id },
    });
  });
  it('lands on Agents when the agent was deleted', () => {
    expect(callBackRoute({ agentId: 'agt_gonegonegonegonegone' }, true, [A])).toEqual({
      pathname: '/',
    });
  });
  it('keeps the chat when the agent still exists', () => {
    expect(callBackRoute({ agentId: A.id }, true, [A])).toEqual({
      pathname: '/chats/[agentId]',
      params: { agentId: A.id },
    });
  });
});
