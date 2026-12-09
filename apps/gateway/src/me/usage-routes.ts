import { DEMO_CALLS_PER_DAY, type ErrorResponse, type MeUsageResponse } from '@twring/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { devUserResolver, type ProfileResolver, type UserResolver } from '../auth';
import type { BillingService } from '../billing/service';
import { planBlock } from '../billing/usage-block';
import type { DailyLimits } from '../calls/daily-limits';
import { toSafeError } from '../redact';
import { FixedWindowLimiter, rateKey } from '../rate-limit';

export interface UsageRoutesOptions {
  dailyLimits: DailyLimits;
  /** The built-in demo line, when this server has one; its counts go in the `demo` block. */
  demoLine?: { enabled: boolean; limits: Pick<DailyLimits, 'usage'> };
  /** Voice minutes (ADR-057); absent while BILLING_MODE is off, and then no `plan` block. */
  billing?: Pick<BillingService, 'enforcing' | 'standing' | 'account' | 'trialAvailable'>;
  userFor?: UserResolver;
  /** The signed-in email, so a first sight keeps its keyed hash. */
  profileFor?: ProfileResolver;
  readRatePerMinute?: number;
}

/** `GET /v1/me/usage`: today's calling (UTC day) against the daily allowance. */
export function registerUsageRoutes(app: FastifyInstance, options: UsageRoutesOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const limiter =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);

  /** Adds the plan block while billing is not off; a billing failure leaves it out, logged. */
  const withPlan = async (
    usage: MeUsageResponse,
    userId: string,
    request: FastifyRequest,
  ): Promise<MeUsageResponse> => {
    const billing = options.billing;
    if (billing === undefined) return usage;
    try {
      const email = options.profileFor?.(request).email;
      const standing = await billing.standing(userId, email);
      const account = await billing.account(userId);
      const entitlement = account?.entitlement;
      const store =
        entitlement !== undefined && entitlement.plan === standing.plan.id
          ? entitlement.store
          : undefined;
      return {
        ...usage,
        plan: planBlock(billing.enforcing(userId) ? 'on' : 'shadow', standing, {
          founding: account?.founding ?? false,
          // Only while enforcing for this person (shadow reads false); the app then starts it.
          trialAvailable: await billing.trialAvailable(userId, email),
          ...(store !== undefined && { store }),
        }),
      };
    } catch (error) {
      request.log.warn(
        { event: 'billing_usage_unavailable', err: toSafeError(error) },
        'plan unavailable for usage',
      );
      return usage;
    }
  };

  app.get('/v1/me/usage', async (request, reply): Promise<MeUsageResponse | FastifyReply> => {
    if (limiter !== undefined && !limiter.tryAcquire(rateKey(request, userFor))) {
      const body: ErrorResponse = {
        error: {
          code: 'rate_limited',
          message: 'Too many requests. Wait a minute and try again.',
          request_id: request.id,
        },
      };
      return reply.code(429).send(body);
    }
    const userId = userFor(request);
    const daily = await options.dailyLimits.usage(userId);
    const usage = await withPlan(daily, userId, request);
    const line = options.demoLine;
    if (line === undefined) return usage;
    let demo: MeUsageResponse;
    try {
      demo = await line.limits.usage(userId);
    } catch (error) {
      // A broken demo counter must not hide the person's own usage: logged, block left out.
      request.log.warn(
        { event: 'demo_usage_unavailable', err: toSafeError(error) },
        'demo count unavailable',
      );
      return usage;
    }
    return {
      ...usage,
      demo: {
        enabled: line.enabled,
        calls_used: demo.calls_used,
        // The demo counter always has a calls cap (DEMO_CALLS_PER_DAY).
        calls_allowed: demo.calls_allowed ?? DEMO_CALLS_PER_DAY,
        resets_at: demo.resets_at,
      },
    };
  });
}
