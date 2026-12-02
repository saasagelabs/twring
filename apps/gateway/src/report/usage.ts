import { DEMO_AGENT_ID, type CallHistoryItem } from '@twring/contracts';

import { utcDay } from '../calls/daily-limits';
import { participantMinutesIn, type LivekitMonthRow } from '../calls/livekit-month';
import type { SpeechUsageRow } from '../threads/speech-usage';

/** A call history row as stored: the item and whose it is. */
export type UsageHistoryRow = CallHistoryItem & { user_id: string };

/**
 * What calls, voice notes and Listen cost to run over the last `days` UTC days, for pricing
 * (`usage` admin command). Aggregates only: no user id, email, agent name, call id or text.
 * Call history keeps each person's newest 200 calls, so a heavy caller's oldest calls in a long
 * window can be missing.
 */
export interface UsageReport {
  days: number;
  /** The first UTC day counted, `YYYY-MM-DD`. */
  since: string;
  calls: number;
  call_minutes: number;
  callers: number;
  per_caller_minutes: { median: number; p90: number; max: number };
  /** Share of call minutes made by the 5 heaviest callers, 0 to 1. */
  top5_share: number;
  /** By the provider that spoke when the call started; `unknown` on calls before this was kept. */
  call_minutes_by_tts_provider: Record<string, number>;
  /** By whose key the voice ran on: `own`, `twring`, or `unknown`. */
  call_minutes_by_tts_key: Record<string, number>;
  /** Characters sent to TTS per call minute, over calls that recorded usage. */
  tts_chars_per_call_minute: number;
  /** The built-in demo line (also counted in the totals above). */
  demo: { calls: number; minutes: number };
  voice_notes: {
    count: number;
    audio_minutes: number;
    by: Record<string, { count: number; audio_minutes: number }>;
  };
  listen: { count: number; chars: number; by: Record<string, { count: number; chars: number }> };
  /** LiveKit participant minutes this UTC month (livekit-month.json); absent without the file. */
  livekit_participant_minutes_this_month?: number;
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

function add(into: Record<string, number>, key: string, value: number): void {
  into[key] = (into[key] ?? 0) + value;
}

function rounded(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, round1(value)]));
}

/** Nearest-rank percentile of ascending values. */
function percentile(sorted: readonly number[], share: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
}

export function usageReport(input: {
  now: Date;
  days: number;
  history: readonly UsageHistoryRow[];
  speech: readonly SpeechUsageRow[];
  /** Rows of livekit-month.json; undefined when the file does not exist. */
  livekit?: readonly LivekitMonthRow[];
}): UsageReport {
  const { now, days } = input;
  const since = utcDay(new Date(now.getTime() - (days - 1) * 86_400_000));
  const calls = input.history.filter(
    (row) => row.kind !== 'missed_invite' && row.started_at.slice(0, 10) >= since,
  );

  let seconds = 0;
  let ttsChars = 0;
  let meteredSeconds = 0;
  const perCaller = new Map<string, number>();
  const byProvider: Record<string, number> = {};
  const byKey: Record<string, number> = {};
  const demo = { calls: 0, seconds: 0 };
  for (const row of calls) {
    seconds += row.duration_s;
    perCaller.set(row.user_id, (perCaller.get(row.user_id) ?? 0) + row.duration_s);
    const tts = row.speech_providers?.tts;
    add(byProvider, tts ?? 'unknown', row.duration_s / 60);
    add(byKey, (tts && row.speech_source?.[tts]) ?? 'unknown', row.duration_s / 60);
    if (row.usage) {
      ttsChars += row.usage.tts_chars;
      meteredSeconds += row.duration_s;
    }
    if (row.agent_id === DEMO_AGENT_ID) {
      demo.calls += 1;
      demo.seconds += row.duration_s;
    }
  }
  const callerMinutes = [...perCaller.values()].map((s) => s / 60).sort((a, b) => a - b);
  const top5 = callerMinutes.slice(-5).reduce((sum, m) => sum + m, 0);

  const recent = input.speech.filter((row) => row.day >= since);
  const notes = { count: 0, seconds: 0, by: {} as Record<string, { count: number; s: number }> };
  const listen = { count: 0, chars: 0, by: {} as Record<string, { count: number; chars: number }> };
  for (const row of recent) {
    const key = `${row.provider}/${row.source}`;
    if (row.kind === 'voice_note') {
      notes.count += row.count;
      notes.seconds += row.audio_s;
      const entry = (notes.by[key] ??= { count: 0, s: 0 });
      entry.count += row.count;
      entry.s += row.audio_s;
    } else {
      listen.count += row.count;
      listen.chars += row.chars;
      const entry = (listen.by[key] ??= { count: 0, chars: 0 });
      entry.count += row.count;
      entry.chars += row.chars;
    }
  }

  return {
    days,
    since,
    calls: calls.length,
    call_minutes: round1(seconds / 60),
    callers: perCaller.size,
    per_caller_minutes: {
      median: round1(percentile(callerMinutes, 0.5)),
      p90: round1(percentile(callerMinutes, 0.9)),
      max: round1(callerMinutes.at(-1) ?? 0),
    },
    top5_share: seconds === 0 ? 0 : round3(top5 / (seconds / 60)),
    call_minutes_by_tts_provider: rounded(byProvider),
    call_minutes_by_tts_key: rounded(byKey),
    tts_chars_per_call_minute:
      meteredSeconds === 0 ? 0 : Math.round(ttsChars / (meteredSeconds / 60)),
    demo: { calls: demo.calls, minutes: round1(demo.seconds / 60) },
    voice_notes: {
      count: notes.count,
      audio_minutes: round1(notes.seconds / 60),
      by: Object.fromEntries(
        Object.entries(notes.by).map(([key, v]) => [
          key,
          { count: v.count, audio_minutes: round1(v.s / 60) },
        ]),
      ),
    },
    listen,
    ...(input.livekit !== undefined && {
      livekit_participant_minutes_this_month: participantMinutesIn(input.livekit, now),
    }),
  };
}
