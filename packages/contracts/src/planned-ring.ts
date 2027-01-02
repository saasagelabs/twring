import { z } from 'zod';

import { agentIdSchema } from './agents';
import type { RingSettings } from './ring';

/**
 * A planned ring ("Ring me tomorrow", ADR-081): the person picks one time, and at that time their
 * own agent rings them, once. Only the time is kept.
 */

/** Closer than this there is no room to ask the agent first. */
export const PLANNED_RING_MIN_AHEAD_MS = 5 * 60_000;
export const PLANNED_RING_MAX_AHEAD_MS = 48 * 60 * 60_000;
export const MAX_PLANNED_RINGS_PER_USER = 5;

/** `plr_` + 20 base32 characters. */
export const plannedRingIdSchema = z.string().regex(/^plr_[a-z2-7]{20}$/);

export const plannedRingSchema = z.object({
  id: plannedRingIdSchema,
  agent_id: agentIdSchema,
  /** The instant it rings. The phone shows it in the time zone it is in now. */
  due_at: z.iso.datetime(),
  created_at: z.iso.datetime(),
});
export type PlannedRing = z.infer<typeof plannedRingSchema>;

/** `GET /v1/agents/:agentId/planned-ring`. */
export const plannedRingResponseSchema = z.object({
  planned: plannedRingSchema.nullable(),
  /** Whether a ring by this agent can be planned right now. */
  can_plan: z.boolean(),
});
export type PlannedRingResponse = z.infer<typeof plannedRingResponseSchema>;

/** `PUT /v1/agents/:agentId/planned-ring`: plans it, or moves the one there is. */
export const planRingRequestSchema = z.object({ due_at: z.iso.datetime() }).strict();
export type PlanRingRequest = z.infer<typeof planRingRequestSchema>;

export const planRingResponseSchema = z.object({ planned: plannedRingSchema });
export type PlanRingResponse = z.infer<typeof planRingResponseSchema>;

/** Minutes since local midnight in `tz`. */
function localMinutes(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return (hour % 24) * 60 + minute;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Enabled quiet hours cover `at` (a window may wrap midnight; start = end is all day). */
export function inQuietHours(quiet: RingSettings['quiet_hours'], at: Date): boolean {
  if (quiet === null || !quiet.enabled) return false;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start === end) return true;
  let local: number;
  try {
    local = localMinutes(at, quiet.tz);
  } catch {
    return false;
  }
  return start < end ? local >= start && local < end : local >= start || local < end;
}
