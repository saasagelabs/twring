import { z } from 'zod';

import { utcDay } from '../calls/daily-limits';
import { toSafeError } from '../redact';
import type { Collection } from '../store/collection';

/** Rows older than this many days are dropped on every write. */
export const SPEECH_USAGE_KEEP_DAYS = 90;

/**
 * Daily speech counters for voice notes and Listen, so their cost is known (pricing). One row per
 * person, UTC day, kind, provider and key source. Counts, seconds and characters only: never
 * text, audio, message ids or agent ids.
 */
export const speechUsageRowSchema = z.object({
  user_id: z.string().min(1),
  /** UTC day, `YYYY-MM-DD`. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kind: z.enum(['voice_note', 'listen']),
  provider: z.enum(['deepgram', 'cartesia', 'xai']),
  /** Whose key ran it: the person's own or Twring's. */
  source: z.enum(['own', 'twring']),
  count: z.number().int().nonnegative(),
  /** Voice notes: seconds of audio transcribed. */
  audio_s: z.number().nonnegative(),
  /** Listen: characters sent to TTS. */
  chars: z.number().int().nonnegative(),
});
export type SpeechUsageRow = z.infer<typeof speechUsageRowSchema>;

export interface SpeechUsageEntry {
  kind: SpeechUsageRow['kind'];
  provider: SpeechUsageRow['provider'];
  source: SpeechUsageRow['source'];
  audio_s?: number;
  chars?: number;
}

export class SpeechUsageStore {
  constructor(
    private readonly rows: Collection<SpeechUsageRow>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  record(userId: string, entry: SpeechUsageEntry): Promise<void> {
    const now = this.now();
    const day = utcDay(now);
    const oldest = utcDay(new Date(now.getTime() - SPEECH_USAGE_KEEP_DAYS * 86_400_000));
    return this.rows.update((items) => {
      const kept = items.filter((r) => r.day > oldest);
      const same = (r: SpeechUsageRow) =>
        r.user_id === userId &&
        r.day === day &&
        r.kind === entry.kind &&
        r.provider === entry.provider &&
        r.source === entry.source;
      const current = kept.find(same) ?? {
        user_id: userId,
        day,
        kind: entry.kind,
        provider: entry.provider,
        source: entry.source,
        count: 0,
        audio_s: 0,
        chars: 0,
      };
      const next: SpeechUsageRow = {
        ...current,
        count: current.count + 1,
        audio_s: Math.round((current.audio_s + Math.max(0, entry.audio_s ?? 0)) * 10) / 10,
        chars: current.chars + Math.max(0, Math.round(entry.chars ?? 0)),
      };
      const index = kept.findIndex(same);
      return {
        items: index === -1 ? [...kept, next] : kept.map((r, i) => (i === index ? next : r)),
        result: undefined,
      };
    });
  }

  /** Characters read aloud on Twring's key for the person on a UTC day (the Listen limit). */
  async listenChars(userId: string, day: string): Promise<number> {
    const rows = await this.rows.read();
    return rows
      .filter(
        (r) =>
          r.user_id === userId && r.day === day && r.kind === 'listen' && r.source === 'twring',
      )
      .reduce((sum, r) => sum + r.chars, 0);
  }

  deleteAllForUser(userId: string): Promise<number> {
    return this.rows.update((items) => {
      const kept = items.filter((r) => r.user_id !== userId);
      return { items: kept, result: items.length - kept.length };
    });
  }
}

/** Records one use; never throws and is never awaited, so it cannot fail or slow a request. */
export type SpeechUsageRecorder = (userId: string, entry: SpeechUsageEntry) => void;

export function speechUsageRecorder(
  store: Pick<SpeechUsageStore, 'record'>,
  log: { warn(fields: object, message?: string): void },
): SpeechUsageRecorder {
  return (userId, entry) => {
    try {
      void store.record(userId, entry).catch((error: unknown) => {
        log.warn(
          { event: 'speech_usage_failed', kind: entry.kind, err: toSafeError(error) },
          'could not record speech usage',
        );
      });
    } catch (error) {
      log.warn(
        { event: 'speech_usage_failed', kind: entry.kind, err: toSafeError(error) },
        'could not record speech usage',
      );
    }
  };
}
