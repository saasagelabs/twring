import type { Agent } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import { callBackRoute, recentsOffer, recentsTap } from './history-actions';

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

describe('what an empty Recents offers', () => {
  const agent = (id: string, more: Partial<Agent> = {}) =>
    ({ id, name: id, protocol: 'cord-connector', connector_online: true, ...more }) as Agent;
  const asIs = (agents: Agent[]) => agents;
  const ids = (data: Agent[]) =>
    recentsOffer({ data, stale: false }, true, asIs).call.map((item) => item.id);

  it('takes the order before it picks three', () => {
    const data = ['a', 'b', 'c', 'd'].map((id) => agent(id));
    const offer = recentsOffer({ data, stale: false }, true, (list) => [...list].reverse());
    expect(offer.call.map((item) => item.id)).toEqual(['d', 'c', 'b']);
  });
  it('waits for the order (pins and chats), then offers a saved copy too', () => {
    const agents = { data: [agent('a')], stale: true };
    expect(recentsOffer(agents, false, asIs).call).toEqual([]);
    expect(recentsOffer(agents, true, asIs).call).toHaveLength(1);
  });
  it('offers to connect only when the server says there are no agents', () => {
    const connect = (data: Agent[] | undefined, stale: boolean) =>
      recentsOffer({ data, stale }, true, asIs).connect;
    expect(connect([], false)).toBe(true);
    expect(connect([], true)).toBe(false);
    expect(connect(undefined, false)).toBe(false);
    expect(connect([agent('away', { connector_online: false })], false)).toBe(false);
  });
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
});

describe('an empty Recents with no agent online', () => {
  const away = (id: string) =>
    ({ id, name: id, protocol: 'cord-connector', connector_online: false }) as Agent;
  const offline = (data: Agent[], stale = false, ready = true) =>
    recentsOffer({ data, stale }, ready, (list) => list).offline.map((item) => item.id);

  it('shows the first three that are offline, never an AI app', () => {
    expect(offline([away('a'), APP, away('b'), away('c'), away('d')])).toEqual(['a', 'b', 'c']);
  });
  it('shows none of them once one agent can be called', () => {
    expect(offline([away('a'), { ...away('b'), connector_online: true }])).toEqual([]);
  });
  it('never says offline from a saved copy, or before the order is known', () => {
    expect(offline([away('a')], true)).toEqual([]);
    expect(offline([away('a')], false, false)).toEqual([]);
  });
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
