import type { Agent } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import type { HistoryEntry } from '../ring/protocol';
import {
  canPublishShortcuts,
  recentCallTargets,
  shortcutAction,
  shortcutsKey,
} from './recent-targets';

const agent = (id: string, over: Partial<Agent> = {}) =>
  ({
    id,
    name: `Agent ${id.slice(-1)}`,
    protocol: 'cord-connector',
    connector_online: true,
    updated_at: '2026-11-30T09:00:00.000Z',
    ...over,
  }) as Agent;
const call = (agentId: string, at: string, kind = 'call') =>
  ({
    kind,
    call_id: `${agentId}-${at}`,
    agent_id: agentId,
    agent_name: 'Old name',
    started_at: at,
  }) as unknown as HistoryEntry;

const A = agent('agt_aaaaaaaaaaaaaaaaaaaa');
const B = agent('agt_bbbbbbbbbbbbbbbbbbbb');
const C = agent('agt_cccccccccccccccccccc');
const D = agent('agt_dddddddddddddddddddd');

describe('recentCallTargets', () => {
  it('the three most recently called agents, newest first, each once', () => {
    const entries = [
      call(A.id, '2026-11-30T08:00:00Z'),
      call(B.id, '2026-11-30T09:00:00Z'),
      call(A.id, '2026-11-30T10:00:00Z'),
      call(C.id, '2026-11-30T07:00:00Z'),
      call(D.id, '2026-11-30T06:00:00Z'),
    ];
    expect(recentCallTargets(entries, [A, B, C, D]).map((t) => t.agentId)).toEqual([
      A.id,
      B.id,
      C.id,
    ]);
  });

  it('skips missed rings and deleted agents, and uses the current name', () => {
    const entries = [
      call(A.id, '2026-11-30T10:00:00Z', 'missed_invite'),
      call('agt_gonegonegonegonegone', '2026-11-30T09:00:00Z'),
      call(B.id, '2026-11-30T08:00:00Z'),
    ];
    expect(recentCallTargets(entries, [A, B])).toEqual([{ agentId: B.id, name: B.name }]);
  });

  it('a stable key for an unchanged list', () => {
    const t = [{ agentId: A.id, name: A.name }];
    expect(shortcutsKey(t)).toBe(shortcutsKey([...t]));
    expect(shortcutsKey(t)).not.toBe(shortcutsKey([{ agentId: A.id, name: 'Renamed' }]));
  });
});

describe('canPublishShortcuts', () => {
  it('never publishes from an empty or missing agent list', () => {
    expect(canPublishShortcuts(undefined)).toBe(false);
    expect(canPublishShortcuts([])).toBe(false);
    expect(canPublishShortcuts([A])).toBe(true);
  });
});

describe('shortcutAction', () => {
  it('calls a known online agent', () => {
    expect(shortcutAction(A.id, [A])).toEqual({ kind: 'call', agentId: A.id, name: A.name });
  });
  it('opens the chat of an offline agent instead of failing', () => {
    const off = agent(A.id, { connector_online: false });
    expect(shortcutAction(A.id, [off])).toEqual({ kind: 'chat', agentId: A.id });
  });
  it('opens Agents for a deleted agent or a bad link', () => {
    expect(shortcutAction(A.id, [B])).toEqual({ kind: 'agents' });
    expect(shortcutAction('nope', [A])).toEqual({ kind: 'agents' });
    expect(shortcutAction(undefined, [A])).toEqual({ kind: 'agents' });
  });
  it('calls when the list cannot load, so a shortcut still works offline-first', () => {
    expect(shortcutAction(A.id, undefined)).toEqual({
      kind: 'call',
      agentId: A.id,
      name: 'your agent',
    });
  });
});
