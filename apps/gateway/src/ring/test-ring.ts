import {
  DEMO_AGENT_ID,
  TEST_RING_DELAY_MS,
  TEST_RINGS_PER_DAY,
  type ErrorCode,
  type ErrorResponse,
  type TestRingResponse,
} from '@twring/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import type { DailyLimits } from '../calls/daily-limits';
import { TEST_RING_AGENT_NAME } from '../calls/demo-line';

import { REFUSALS } from './routes';
import type { RingService } from './service';

/** What the lock screen and the missed-call line show for a test ring. */
export const TEST_RING_REASON = 'Twring test ring';

export interface TestRingOptions {
  ring: Pick<RingService, 'ring' | 'preflight'>;
  /** Test rings per account per UTC day (TEST_RINGS_PER_DAY). */
  limits: Pick<DailyLimits, 'admit'>;
  userFor?: UserResolver;
  delayMs?: number;
  /** Runs `run` after `ms`; returns a function that cancels it (default: an unref'd timer). */
  schedule?: (run: () => void, ms: number) => (() => void) | void;
  now?: () => Date;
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
 * `POST /v1/ring/test`: rings the caller's own phone in 5 seconds through the real push path, as
 * "Twring test", so they can lock the phone first. Answering is a 15 second demo-line call. The
 * ring itself goes through the ring service, so Do Not Disturb, a busy owner, a missing ring
 * phone, a pending ring and the hourly limit refuse it there; since it fires after the response,
 * a refusal is logged with its stable code (`test_ring_refused`).
 */
export function registerTestRingRoute(app: FastifyInstance, options: TestRingOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const delayMs = options.delayMs ?? TEST_RING_DELAY_MS;
  const now = options.now ?? (() => new Date());
  const schedule =
    options.schedule ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return () => {
        clearTimeout(timer);
      };
    });
  // Rings waiting for their delay; a closing app cancels them so none fires into it.
  const waiting = new Set<() => void>();
  app.addHook('onClose', () => {
    for (const cancel of waiting) cancel();
    waiting.clear();
  });

  app.post('/v1/ring/test', async (request, reply): Promise<TestRingResponse | FastifyReply> => {
    const userId = userFor(request);
    try {
      const refusal = await options.ring.preflight(userId, { testRing: true });
      if (refusal !== undefined) {
        const [status, message] = REFUSALS[refusal];
        return sendError(reply, status, refusal, message);
      }
    } catch {
      request.log.warn({ event: 'test_ring_preflight_failed' }, 'test ring check failed');
      return sendError(
        reply,
        503,
        'service_unavailable',
        'Test rings are unavailable right now. Try again in a minute.',
      );
    }
    let admitted: boolean;
    try {
      admitted = (await options.limits.admit(userId)).admitted;
    } catch {
      request.log.warn({ event: 'test_ring_limit_unavailable' }, 'test ring count unavailable');
      return sendError(
        reply,
        503,
        'service_unavailable',
        'Test rings are unavailable right now. Try again in a minute.',
      );
    }
    if (!admitted) {
      return sendError(
        reply,
        429,
        'rate_limited',
        `You've sent ${TEST_RINGS_PER_DAY} test rings today. Try again tomorrow.`,
      );
    }
    const log = request.log;
    const pending: { cancel?: () => void } = {};
    const fire = () => {
      if (pending.cancel !== undefined) waiting.delete(pending.cancel);
      void options.ring
        .ring({
          userId,
          agentId: DEMO_AGENT_ID,
          agentName: TEST_RING_AGENT_NAME,
          reason: TEST_RING_REASON,
          testRing: true,
        })
        .then((result) => {
          if ('refused' in result) log.warn({ event: 'test_ring_refused', reason: result.refused });
          else log.info({ event: 'test_ring_sent', invite_id: result.invite.id });
        })
        .catch((error: unknown) => {
          log.warn({
            event: 'test_ring_failed',
            error: error instanceof Error ? error.name : 'unknown',
          });
        });
    };
    const cancel = schedule(fire, delayMs);
    if (typeof cancel === 'function') {
      pending.cancel = cancel;
      waiting.add(cancel);
    }
    void reply.code(202);
    return { ring_at: new Date(now().getTime() + delayMs).toISOString() };
  });
}
