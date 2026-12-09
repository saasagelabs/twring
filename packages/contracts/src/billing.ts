import { z } from 'zod';

import { deviceIdSchema } from './ring';

export { type PlanId, planIdSchema } from './plan-id';

/** `POST /v1/me/trial` and `POST /v1/me/device`: the phone's install id, hashed on the server. */
export const startTrialRequestSchema = z.object({ device_id: deviceIdSchema }).strict();
export type StartTrialRequest = z.infer<typeof startTrialRequestSchema>;
