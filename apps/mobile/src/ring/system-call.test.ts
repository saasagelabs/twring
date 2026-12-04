import { describe, expect, it } from 'vitest';

import { answeredRing, openedNotificationRoute } from './system-call';

const ring = {
  type: 'cord.ring',
  invite_id: 'inv_aaaaaaaaaaaaaaaaaaaaaaaaaa',
  agent_id: 'agt_aaaaaaaaaaaaaaaaaaaa',
  agent_name: 'Hermes',
  reason: 'The build failed',
  expires_at: '2026-10-20T10:00:30.000Z',
  server_time: '2026-10-20T10:00:00.000Z',
};

describe('iOS system call', () => {
  it('takes an answered ring from the VoIP payload, and ignores anything else', () => {
    expect(answeredRing({ ...ring, aps: {} })).toMatchObject({ invite_id: ring.invite_id });
    expect(answeredRing(null)).toBeUndefined();
    expect(answeredRing({ type: 'cord.message' })).toBeUndefined();
  });

  it('opens a message notification in its chat, and a missed call in Recents', () => {
    expect(openedNotificationRoute({ type: 'cord.message', agent_id: 'agt_1' })).toEqual({
      pathname: '/chats/[agentId]',
      params: { agentId: 'agt_1' },
    });
    expect(openedNotificationRoute({ type: 'cord.ring_cancel', status: 'missed' })).toEqual({
      pathname: '/history',
    });
    expect(openedNotificationRoute({ type: 'cord.message' })).toBeUndefined();
    expect(openedNotificationRoute(undefined)).toBeUndefined();
  });

  it('opens a missed call in the agent chat when it names the agent, never a call', () => {
    const route = openedNotificationRoute({
      type: 'cord.ring_cancel',
      status: 'missed',
      agent_id: 'agt_1',
    });
    expect(route).toEqual({ pathname: '/chats/[agentId]', params: { agentId: 'agt_1' } });
    expect(JSON.stringify(route)).not.toMatch(/call|listen/i);
  });

  it('opens Recents for a missed call that names no agent, and for other cancels', () => {
    expect(openedNotificationRoute({ type: 'cord.ring_cancel', status: 'missed' })).toEqual({
      pathname: '/history',
    });
    expect(
      openedNotificationRoute({ type: 'cord.ring_cancel', status: 'cancelled', agent_id: 'agt_1' }),
    ).toEqual({ pathname: '/history' });
  });

  it('ignores a tapped message alert for another account', () => {
    const tap = { type: 'cord.message', agent_id: 'agt_1', user_ref: 'ref_a' };
    expect(openedNotificationRoute(tap, 'ref_a')).toEqual({
      pathname: '/chats/[agentId]',
      params: { agentId: 'agt_1' },
    });
    expect(openedNotificationRoute(tap, 'ref_b')).toBeUndefined();
    expect(openedNotificationRoute(tap, null)).toBeUndefined();
    // An alert without an account (an older server) opens as before.
    expect(openedNotificationRoute({ type: 'cord.message', agent_id: 'agt_1' }, 'ref_b')).toEqual({
      pathname: '/chats/[agentId]',
      params: { agentId: 'agt_1' },
    });
  });
});
