import { DEMO_AGENT_ID } from '@twring/contracts';
import { describe, expect, it } from 'vitest';

import type { SpeechUsageRow } from '../threads/speech-usage';
import { usageReport, type UsageHistoryRow } from './usage';

const NOW = new Date('2026-11-30T12:00:00Z');
const agent = `agt_${'a'.repeat(20)}`;
let n = 0;
function call(
  user: string,
  minutes: number,
  extra: Partial<UsageHistoryRow> = {},
  day = '2026-11-29',
): UsageHistoryRow {
  n += 1;
  return {
    user_id: user,
    call_id: `call_${String(n).padStart(20, '0')}`,
    agent_id: agent,
    agent_name: 'Secret agent name',
    started_at: `${day}T10:00:00.000Z`,
    duration_s: minutes * 60,
    outcome: 'completed',
    ...extra,
  };
}
const usage = (ttsChars: number) => ({
  stt_audio_s: 0,
  stt_connected_s: 0,
  tts_chars: ttsChars,
  tts_audio_s: 0,
  agent_turns: 1,
  agent_turns_completed: 1,
  agent_turns_failed: 0,
  barge_ins: 0,
  gateway_connected_s: 0,
  stt_reconnects: 0,
  tts_reconnects: 0,
  stt_audio_dropped_ms: 0,
});
const speechRow = (over: Partial<SpeechUsageRow>): SpeechUsageRow => ({
  user_id: 'u1',
  day: '2026-11-29',
  kind: 'voice_note',
  provider: 'deepgram',
  source: 'twring',
  count: 1,
  audio_s: 0,
  chars: 0,
  ...over,
});

describe('usageReport', () => {
  const history = [
    call('u1', 10, {
      usage: usage(3000),
      speech_providers: { stt: 'deepgram', tts: 'cartesia' },
      speech_source: { deepgram: 'twring', cartesia: 'twring' },
    }),
    call('u1', 2, {
      usage: usage(600),
      speech_providers: { stt: 'deepgram', tts: 'deepgram' },
      speech_source: { deepgram: 'own' },
    }),
    call('u2', 4),
    call('u3', 1, { agent_id: DEMO_AGENT_ID, agent_name: 'Twring demo' }),
    // Outside the window, and a missed ring: neither counts.
    call('u4', 50, {}, '2026-10-01'),
    call('u5', 0, { kind: 'missed_invite', outcome: 'missed' }),
  ];
  const speech = [
    speechRow({ count: 3, audio_s: 90 }),
    speechRow({ user_id: 'u2', provider: 'xai', source: 'own', count: 1, audio_s: 30 }),
    speechRow({ kind: 'listen', provider: 'cartesia', count: 2, chars: 500 }),
    speechRow({ day: '2026-10-01', count: 9, audio_s: 900 }),
  ];
  const report = usageReport({ now: NOW, days: 30, history, speech });

  it('sums calls, minutes and callers in the window', () => {
    expect(report.calls).toBe(4);
    expect(report.call_minutes).toBe(17);
    expect(report.callers).toBe(3);
    expect(report.per_caller_minutes).toEqual({ median: 4, p90: 12, max: 12 });
    expect(report.top5_share).toBe(1);
  });

  it('splits minutes by voice provider and key source', () => {
    expect(report.call_minutes_by_tts_provider).toEqual({ cartesia: 10, deepgram: 2, unknown: 5 });
    expect(report.call_minutes_by_tts_key).toEqual({ twring: 10, own: 2, unknown: 5 });
    expect(report.tts_chars_per_call_minute).toBe(300);
  });

  it('counts demo calls apart', () => {
    expect(report.demo).toEqual({ calls: 1, minutes: 1 });
  });

  it('sums voice notes and Listen by provider and source', () => {
    expect(report.voice_notes).toEqual({
      count: 4,
      audio_minutes: 2,
      by: {
        'deepgram/twring': { count: 3, audio_minutes: 1.5 },
        'xai/own': { count: 1, audio_minutes: 0.5 },
      },
    });
    expect(report.listen).toEqual({
      count: 2,
      chars: 500,
      by: { 'cartesia/twring': { count: 2, chars: 500 } },
    });
  });

  it('carries no user ids, agent ids, agent names or call ids', () => {
    const text = JSON.stringify(report);
    for (const secret of ['u1', 'u2', 'u3', agent, 'Secret agent name', 'Twring demo', 'call_0000'])
      expect(text).not.toContain(secret);
    expect(Object.keys(report).sort()).toEqual(
      [
        'days',
        'since',
        'calls',
        'call_minutes',
        'callers',
        'per_caller_minutes',
        'top5_share',
        'call_minutes_by_tts_provider',
        'call_minutes_by_tts_key',
        'tts_chars_per_call_minute',
        'demo',
        'voice_notes',
        'listen',
      ].sort(),
    );
  });

  it('is all zeros on empty data', () => {
    const empty = usageReport({ now: NOW, days: 7, history: [], speech: [] });
    expect(empty).toMatchObject({
      calls: 0,
      call_minutes: 0,
      callers: 0,
      per_caller_minutes: { median: 0, p90: 0, max: 0 },
      top5_share: 0,
      tts_chars_per_call_minute: 0,
    });
  });
});

describe('LiveKit minutes in the usage report', () => {
  it('adds this month participant minutes when the LiveKit file was read', () => {
    const report = usageReport({
      now: NOW,
      days: 7,
      history: [],
      speech: [],
      livekit: [
        { month: '2026-10', participant_s: 60_000, alerted: [70] },
        { month: '2026-11', participant_s: 6_030, alerted: [] },
      ],
    });
    expect(report.livekit_participant_minutes_this_month).toBe(100);
  });

  it('leaves the field out when there is no LiveKit file', () => {
    const report = usageReport({ now: NOW, days: 7, history: [], speech: [] });
    expect(report).not.toHaveProperty('livekit_participant_minutes_this_month');
  });
});
