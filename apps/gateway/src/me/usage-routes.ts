import { DEMO_CALLS_PER_DAY, type ErrorResponse, type MeUsageResponse } from '@twring/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import type { DailyLimits } from '../calls/daily-limits';
import { toSafeError } from '../redact';
import { FixedWindowLimiter, rateKey } from '../rate-limit';

export interface UsageRoutesOptions {
  dailyLimits: DailyLimits;
  /** The built-in demo line, when this server has one; its counts go in the `demo` block. */
  demoLine?: { enabled: boolean; limits: Pick<DailyLimits, 'usage'> };
  userFor?: UserResolver;
  readRatePerMinute?: number;
}

/** `GET /v1/me/usage`: today's calling (UTC day) against the daily allowance. */
export function registerUsageRoutes(app: FastifyInstance, options: UsageRoutesOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const limiter =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);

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
    const usage = await options.dailyLimits.usage(userId);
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
