import type { CallState } from '@twring/contracts';
import { describe, expect, it, vi } from 'vitest';

import { answeredRing, createSystemCallSync, openedNotificationRoute } from './system-call';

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

describe('iOS system call sync', () => {
  const live = {
    status: 'RECONNECTING',
    callId: 'call_old',
    readiness: { media: false, gateway: false },
  } as const;
  function setup() {
    let view: { call: CallState; muted: boolean } = { call: { status: 'IDLE' }, muted: false };
    const endSystemCall = vi.fn();
    const hangUp = vi.fn();
    let pending = false;
    const sync = createSystemCallSync({
      view: () => view,
      endSystemCall,
      setSystemCallMuted: vi.fn(),
      hangUp,
      setMuted: vi.fn(),
      answerPending: () => pending,
    });
    const show = (call: CallState) => {
      view = { call, muted: false };
      sync.changed();
    };
    const answer = (value: boolean) => {
      pending = value;
    };
    return { sync, show, answer, endSystemCall, hangUp };
  }

  it('keeps the answered system call when it replaces a reconnecting call', () => {
    const { sync, show, endSystemCall, hangUp } = setup();
    show(live);
    sync.answering();
    show({ status: 'ENDING', callId: 'call_old' });
    show({ status: 'ENDED', callId: 'call_old' });
    sync.systemCallEnded();
    show({ status: 'PREPARING' });
    expect(endSystemCall).not.toHaveBeenCalled();
    expect(hangUp).not.toHaveBeenCalled();
    show({ status: 'LISTENING', callId: 'call_new' });
    sync.systemCallEnded();
    expect(hangUp).toHaveBeenCalledTimes(1);
  });

  it('keeps a system call being answered when the old system call ends first', () => {
    const { sync, show, answer, endSystemCall, hangUp } = setup();
    show(live);
    // End & Accept: the old call goes, the new one is answered over the network.
    sync.systemCallEnded(true);
    expect(hangUp).toHaveBeenCalledTimes(1);
    answer(true);
    show({ status: 'ENDING', callId: 'call_old' });
    show({ status: 'ENDED', callId: 'call_old' });
    expect(endSystemCall).not.toHaveBeenCalled();
    sync.answering();
    answer(false);
    show({ status: 'PREPARING' });
    show({ status: 'LISTENING', callId: 'call_new' });
    expect(endSystemCall).not.toHaveBeenCalled();
    show({ status: 'ENDED', callId: 'call_new' });
    expect(endSystemCall).toHaveBeenCalledTimes(1);
  });

  it('hangs up a new call the person ended on the system screen before it began', () => {
    const { sync, show, hangUp } = setup();
    show(live);
    sync.answering();
    sync.systemCallEnded(true);
    show({ status: 'ENDING', callId: 'call_old' });
    show({ status: 'ENDED', callId: 'call_old' });
    expect(hangUp).not.toHaveBeenCalled();
    show({ status: 'PREPARING' });
    expect(hangUp).toHaveBeenCalledTimes(1);
    show({ status: 'ENDED', callId: 'call_new' });
    show({ status: 'PREPARING' });
    expect(hangUp).toHaveBeenCalledTimes(1);
  });

  it('still ends the system call when the app or the agent ends the call', () => {
    const { show, endSystemCall } = setup();
    show({ status: 'LISTENING', callId: 'call_1' });
    show({ status: 'ENDED', callId: 'call_1' });
    expect(endSystemCall).toHaveBeenCalledTimes(1);
  });

  it('hangs up the app call when the system call screen ends it', () => {
    const { sync, show, endSystemCall, hangUp } = setup();
    show({ status: 'LISTENING', callId: 'call_1' });
    sync.systemCallEnded();
    expect(hangUp).toHaveBeenCalledTimes(1);
    show({ status: 'ENDED', callId: 'call_1' });
    expect(endSystemCall).toHaveBeenCalledTimes(1);
  });

  it('ends a newly answered call that fails to start', () => {
    const { sync, show, endSystemCall } = setup();
    sync.answering();
    show({ status: 'PREPARING' });
    show({ status: 'FAILED', error: { code: 'MIC_PERMISSION_DENIED' } as never });
    expect(endSystemCall).toHaveBeenCalledTimes(1);
  });
});
