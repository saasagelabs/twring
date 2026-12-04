import { describe, expect, it } from 'vitest';

import type { HistoryEntry } from './protocol';
import {
  isMissedSeen,
  NOTHING_SEEN,
  parseMissedSeen,
  seeAgent,
  seeAll,
  unseenMissedAll,
} from './missed-store';

const missed = (callId: string, agentId: string, at: string) =>
  ({
    kind: 'missed_invite',
    call_id: callId,
    agent_id: agentId,
    agent_name: agentId,
    started_at: at,
    reason: '',
    outcome: 'missed',
  }) as unknown as HistoryEntry & { kind: 'missed_invite' };

const A1 = missed('inv_1', 'agt_a', '2026-11-30T10:00:00.000Z');
const B1 = missed('inv_2', 'agt_b', '2026-11-30T10:05:00.000Z');
const t = (iso: string) => Date.parse(iso);

describe('missed calls seen', () => {
  it('reads nothing as nothing seen, and the old timestamp as all', () => {
    expect(parseMissedSeen(null, null)).toEqual(NOTHING_SEEN);
    expect(parseMissedSeen(null, String(t('2026-11-30T10:02:00.000Z')))).toEqual({
      all: t('2026-11-30T10:02:00.000Z'),
      agents: {},
    });
    expect(parseMissedSeen('not json', null)).toEqual(NOTHING_SEEN);
    expect(parseMissedSeen('{"all":-1,"agents":{"agt_a":"x","agt_b":5}}', null)).toEqual({
      agents: { agt_b: 5 },
    });
  });

  it('seeing one agent leaves the others', () => {
    const seen = seeAgent(NOTHING_SEEN, 'agt_a', t('2026-11-30T11:00:00.000Z'));
    expect(isMissedSeen(A1, seen)).toBe(true);
    expect(isMissedSeen(B1, seen)).toBe(false);
    expect(unseenMissedAll([A1, B1], seen).map((e) => e.call_id)).toEqual(['inv_2']);
  });

  it('seeing all sees every missed call up to now, not later ones', () => {
    const seen = seeAll(NOTHING_SEEN, t('2026-11-30T10:03:00.000Z'));
    expect(unseenMissedAll([A1, B1], seen).map((e) => e.call_id)).toEqual(['inv_2']);
  });

  it('ignores calls and unreadable times', () => {
    const call = { kind: 'call', call_id: 'c1', agent_id: 'agt_a', started_at: 'x' };
    const bad = missed('inv_3', 'agt_a', 'not a date');
    expect(unseenMissedAll([call as unknown as HistoryEntry, bad], NOTHING_SEEN)).toEqual([]);
  });

  it('keeps the agent map small: seeing all drops agent entries it covers', () => {
    const one = seeAgent(NOTHING_SEEN, 'agt_a', 100);
    expect(seeAll(one, 200)).toEqual({ all: 200, agents: {} });
  });

  it('a server time ahead of the phone clock is still seen', () => {
    const ahead = missed('inv_9', 'agt_a', '2026-11-30T12:00:00.000Z');
    const now = t('2026-11-30T11:00:00.000Z');
    expect(unseenMissedAll([ahead], seeAll(NOTHING_SEEN, now, [ahead]))).toEqual([]);
    expect(unseenMissedAll([ahead], seeAgent(NOTHING_SEEN, 'agt_a', now, [ahead]))).toEqual([]);
    expect(seeAgent(NOTHING_SEEN, 'agt_b', now, [ahead]).agents).toEqual({ agt_b: now });
  });
});
