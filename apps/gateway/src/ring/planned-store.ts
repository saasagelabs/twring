import { randomBytes } from 'node:crypto';

import { plannedRingSchema } from '@twring/contracts';
import { z } from 'zod';

import type { Collection } from '../store/collection';

/** A row of `planned-rings.json`: who, which agent and when. Nothing anyone said. */
export const plannedRingRecordSchema = plannedRingSchema.extend({
  user_id: z.string().min(1),
  /** The agent was asked, or is about to be: after a restart this one must not ring. */
  claimed_at: z.iso.datetime().optional(),
});
export type PlannedRingRecord = z.infer<typeof plannedRingRecordSchema>;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `plr_` + 20 base32 characters. */
export function newPlannedRingId(): string {
  let out = 'plr_';
  for (const byte of randomBytes(20)) out += BASE32[byte & 31];
  return out;
}

/** Planned rings (ADR-081), one per person and agent. Every change runs under the file's lock. */
export class PlannedRingRepository {
  constructor(private readonly rows: Collection<PlannedRingRecord>) {}

  all(): Promise<readonly PlannedRingRecord[]> {
    return this.rows.read();
  }

  async get(userId: string, agentId: string): Promise<PlannedRingRecord | undefined> {
    return (await this.rows.read()).find((r) => r.user_id === userId && r.agent_id === agentId);
  }

  /**
   * Saves `record` in place of the ring this person has planned for the agent. The same time again
   * keeps the one there is. `limit`: the person has `max` with other agents already.
   */
  put(
    record: PlannedRingRecord,
    max: number,
  ): Promise<{ record: PlannedRingRecord; created: boolean; replaced?: string } | 'limit'> {
    return this.rows.update<
      { record: PlannedRingRecord; created: boolean; replaced?: string } | 'limit'
    >((items) => {
      const mine = items.filter((row) => row.user_id === record.user_id);
      const old = mine.find((row) => row.agent_id === record.agent_id);
      if (old !== undefined && old.due_at === record.due_at && old.claimed_at === undefined)
        return { items, result: { record: old, created: false } };
      if (old === undefined && mine.length >= max) return { items, result: 'limit' };
      return {
        items: [...items.filter((row) => row !== old), record],
        result: { record, created: true, ...(old !== undefined && { replaced: old.id }) },
      };
    });
  }

  /** Takes the ring for the one agent turn it may cost. False when it is gone or already taken. */
  claim(id: string, now: Date): Promise<boolean> {
    return this.rows.update((items) => {
      const row = items.find((item) => item.id === id);
      if (row === undefined || row.claimed_at !== undefined) return { items, result: false };
      const claimed = { ...row, claimed_at: now.toISOString() };
      return { items: items.map((item) => (item === row ? claimed : item)), result: true };
    });
  }

  /** Gives a claim back: the agent never got the turn. False when the ring is gone. */
  unclaim(id: string): Promise<boolean> {
    return this.rows.update((items) => {
      const row = items.find((item) => item.id === id);
      if (row === undefined) return { items, result: false };
      const free = { ...row };
      delete free.claimed_at;
      return { items: items.map((item) => (item === row ? free : item)), result: true };
    });
  }

  async holds(id: string): Promise<boolean> {
    return (await this.rows.read()).some((row) => row.id === id);
  }

  /** False when it was gone already: whoever removed it had the last word. */
  async remove(id: string): Promise<boolean> {
    return (await this.removeWhere((row) => row.id === id)) > 0;
  }

  /** All of a person's, or only the one with an agent. */
  removeFor(userId: string, agentId?: string): Promise<number> {
    return this.removeWhere(
      (row) => row.user_id === userId && (agentId === undefined || row.agent_id === agentId),
    );
  }

  /** Writes only when there is something to remove, so a server without the feature gets no file. */
  private async removeWhere(gone: (row: PlannedRingRecord) => boolean): Promise<number> {
    if (!(await this.rows.read()).some(gone)) return 0;
    return this.rows.update((items) => {
      const kept = items.filter((row) => !gone(row));
      return { items: kept, result: items.length - kept.length };
    });
  }
}
