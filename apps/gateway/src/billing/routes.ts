import { startTrialRequestSchema, type ErrorCode, type ErrorResponse } from '@twring/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { devUserResolver, type ProfileResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter, rateKey } from '../rate-limit';

import { trialRefusedMessage } from './copy';
import type { BillingService } from './service';

export interface BillingRoutesOptions {
  billing: Pick<BillingService, 'startTrial'>;
  userFor?: UserResolver;
  /** The signed-in email, hashed so one person gets one trial. */
  profileFor?: ProfileResolver;
  /** Writes per client per minute. */
  writeRatePerMinute: number;
}

/** `POST /v1/me/trial` answer. */
export interface StartTrialResponse {
  ends_at: string;
}

function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
): FastifyReply {
  const body: ErrorResponse = { error: { code, message, request_id: reply.request.id } };
  return reply.code(status).send(body);
}

/**
 * `POST /v1/me/trial` (ADR-057): starts the one 7-day trial. Mounted only while billing is not off.
 * The phone's free-minutes claim rides on the ring device registration, so there is no device route.
 */
export function registerBillingRoutes(app: FastifyInstance, options: BillingRoutesOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const writeLimiter = new FixedWindowLimiter(options.writeRatePerMinute, 60_000);

  app.post('/v1/me/trial', async (request, reply): Promise<StartTrialResponse | FastifyReply> => {
    if (!writeLimiter.tryAcquire(rateKey(request, userFor))) {
      return sendError(
        reply,
        429,
        'rate_limited',
        'Too many requests. Wait a minute and try again.',
      );
    }
    const parsed = startTrialRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'bad_request', 'The trial request is not valid.');
    }
    const email = options.profileFor?.(request).email;
    const result = await options.billing.startTrial(userFor(request), email, parsed.data.device_id);
    if (!result.started) {
      return sendError(
        reply,
        409,
        'trial_unavailable',
        trialRefusedMessage(
          result.reason,
          result.plan === undefined
            ? undefined
            : { plan: result.plan, freeBlocked: result.freeBlocked },
        ),
      );
    }
    return { ends_at: result.endsAt.toISOString() };
  });
}
