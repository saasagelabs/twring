import { describe, expect, it } from 'vitest';

import { inQuietHours, planRingRequestSchema, plannedRingResponseSchema } from './planned-ring';

const quiet = (start: string, end: string, tz = 'Asia/Kolkata', enabled = true) => ({
  enabled,
  start,
  end,
  tz,
});
/** 09:00 in India. */
const nine = new Date('2027-01-02T03:30:00Z');
/** 23:30 in India. */
const late = new Date('2027-01-02T18:00:00Z');

describe('inQuietHours', () => {
  it('knows a window that wraps midnight', () => {
    expect(inQuietHours(quiet('22:00', '08:00'), late)).toBe(true);
    expect(inQuietHours(quiet('22:00', '08:00'), nine)).toBe(false);
  });

  it('includes the start and leaves out the end', () => {
    expect(inQuietHours(quiet('09:00', '10:00'), nine)).toBe(true);
    expect(inQuietHours(quiet('08:00', '09:00'), nine)).toBe(false);
  });

  it('is all day when start and end are the same', () => {
    expect(inQuietHours(quiet('08:00', '08:00'), nine)).toBe(true);
  });

  it('is never on without quiet hours, when they are off, or with a zone it does not know', () => {
    expect(inQuietHours(null, late)).toBe(false);
    expect(inQuietHours(quiet('22:00', '08:00', 'Asia/Kolkata', false), late)).toBe(false);
    expect(inQuietHours(quiet('22:00', '08:00', 'Mars/Base'), late)).toBe(false);
  });
});

describe('planned ring bodies', () => {
  it('takes one instant and nothing else', () => {
    expect(planRingRequestSchema.safeParse({ due_at: '2027-01-02T03:30:00.000Z' }).success).toBe(
      true,
    );
    expect(planRingRequestSchema.safeParse({ due_at: 'tomorrow' }).success).toBe(false);
    expect(
      planRingRequestSchema.safeParse({ due_at: '2027-01-02T03:30:00.000Z', every: 'day' }).success,
    ).toBe(false);
  });

  it('answers with none planned', () => {
    expect(plannedRingResponseSchema.parse({ planned: null, can_plan: true })).toEqual({
      planned: null,
      can_plan: true,
    });
  });
});
