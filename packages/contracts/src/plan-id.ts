import { z } from 'zod';

/**
 * Paid plans (ADR-057). `complimentary` is the owner's own account only. A leaf module so that
 * `agents.ts` can use it without an import cycle through `billing.ts` and `ring.ts`.
 */
export const planIdSchema = z.enum(['free', 'trial', 'tester', 'plus', 'pro', 'complimentary']);
export type PlanId = z.infer<typeof planIdSchema>;
