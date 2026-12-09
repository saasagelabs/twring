import { z } from 'zod';

import { deviceIdSchema } from './ring';

/** Paid plans (ADR-057). `complimentary` is the owner's own account only. */
export const planIdSchema = z.enum(['free', 'trial', 'tester', 'plus', 'pro', 'complimentary']);
export type PlanId = z.infer<typeof planIdSchema>;

/** `POST /v1/me/trial` and `POST /v1/me/device`: the phone's install id, hashed on the server. */
export const startTrialRequestSchema = z.object({ device_id: deviceIdSchema }).strict();
export type StartTrialRequest = z.infer<typeof startTrialRequestSchema>;
