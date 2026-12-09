import { describe, expect, it } from 'vitest';

import { planIdSchema, startTrialRequestSchema } from './billing';

describe('billing contracts (ADR-057)', () => {
  it('knows exactly the six plans', () => {
    expect(planIdSchema.options).toEqual([
      'free',
      'trial',
      'tester',
      'plus',
      'pro',
      'complimentary',
    ]);
    expect(planIdSchema.safeParse('enterprise').success).toBe(false);
    expect(planIdSchema.safeParse('Free').success).toBe(false);
  });
  it('a trial request carries only a valid phone install id', () => {
    const device_id = `android-${'a'.repeat(32)}`;
    expect(startTrialRequestSchema.parse({ device_id })).toEqual({ device_id });
    expect(startTrialRequestSchema.safeParse({}).success).toBe(false);
    expect(startTrialRequestSchema.safeParse({ device_id: 'short' }).success).toBe(false);
    expect(startTrialRequestSchema.safeParse({ device_id: 'x'.repeat(129) }).success).toBe(false);
    expect(startTrialRequestSchema.safeParse({ device_id: 'has space 1234' }).success).toBe(false);
    expect(startTrialRequestSchema.safeParse({ device_id, plan: 'pro' }).success).toBe(false);
  });
});
