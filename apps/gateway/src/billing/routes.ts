import { startTrialRequestSchema, type ErrorCode, type ErrorResponse } from '@twring/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { devUserResolver, type ProfileResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter, rateKey } from '../rate-limit';
import { toSafeError } from '../redact';

import { trialRefusedMessage } from './copy';
import type { BillingService } from './service';

export interface BillingRoutesOptions {
  billing: Pick<BillingService, 'startTrial' | 'refreshPlan' | 'registerDevice'>;
  userFor?: UserResolver;
  /** The signed-in email, hashed so one person gets one trial. */
  profileFor?: ProfileResolver;
  /** Writes per client per minute. */
  writeRatePerMinute: number;
}

/** Plan refreshes per person per minute (`POST /v1/me/plan/refresh`). */
export const PLAN_REFRESH_PER_MINUTE = 6;

/** `POST /v1/me/plan/refresh` answer: false when the server does not read RevenueCat. */
export interface PlanRefreshResponse {
  refreshed: boolean;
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
 * `POST /v1/me/plan/refresh` re-reads the plan from RevenueCat (a no-op answer without the key).
 * `POST /v1/me/trial` (ADR-057): starts the one 7-day trial. Mounted only while billing is not off.
 * `POST /v1/me/device`: the app sends its install id at every sign-in, so one phone holds one free
 * account even when push (and its device registration) is off. Answers 204 whatever the claim says.
 */
export function registerBillingRoutes(app: FastifyInstance, options: BillingRoutesOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const writeLimiter = new FixedWindowLimiter(options.writeRatePerMinute, 60_000);
  const refreshLimiter = new FixedWindowLimiter(PLAN_REFRESH_PER_MINUTE, 60_000);

  // After a purchase the app asks for its plan at once instead of waiting for the webhook.
  app.post(
    '/v1/me/plan/refresh',
    async (request, reply): Promise<PlanRefreshResponse | FastifyReply> => {
      if (!refreshLimiter.tryAcquire(rateKey(request, userFor))) {
        return sendError(
          reply,
          429,
          'rate_limited',
          'Too many requests. Wait a minute and try again.',
        );
      }
      const email = options.profileFor?.(request).email;
      try {
        return { refreshed: await options.billing.refreshPlan(userFor(request), email) };
      } catch (error) {
        request.log.warn(
          { event: 'plan_refresh_failed', err: toSafeError(error) },
          'plan_refresh_failed',
        );
        return sendError(
          reply,
          503,
          'service_unavailable',
          'Your plan could not be checked just now. Try again in a minute.',
        );
      }
    },
  );

  app.post('/v1/me/device', async (request, reply): Promise<FastifyReply> => {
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
      return sendError(reply, 400, 'bad_request', 'The device is not valid.');
    }
    // Never throws (a failure is logged), and the answer never says whether the phone was taken.
    await options.billing.registerDevice(userFor(request), parsed.data.device_id);
    return reply.code(204).send();
  });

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
