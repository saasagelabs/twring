import type { ErrorResponse, MeNoticeResponse, ServiceNotice } from '@twring/contracts';
import { createHash } from 'node:crypto';

import type { FastifyInstance, FastifyReply } from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import type { BillingService } from '../billing/service';
import { toSafeError } from '../redact';
import { FixedWindowLimiter, rateKey } from '../rate-limit';

export interface NoticeRouteOptions {
  /** The service-wide banner (SERVICE_NOTICE_*); absent: none. */
  notice?: ServiceNotice;
  /** Voice minutes (ADR-057); absent while BILLING_MODE is off, and then no tester reminder. */
  billing?: Pick<BillingService, 'enforcing' | 'account'>;
  /** Self-hosted only: "a newer Twring is out", for the server's admins and nobody else. */
  update?: {
    notice: () => ServiceNotice | undefined;
    isAdmin: (userId: string) => Promise<boolean>;
  };
  userFor?: UserResolver;
  readRatePerMinute?: number;
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Whole UTC days from `now` to `end` (same day: 0). */
function utcDaysUntil(now: Date, end: Date): number {
  const day = (at: Date) => Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  return Math.round((day(end) - day(now)) / DAY_MS);
}

/**
 * The testers' month reminder (pricing sheet): 7 days before its end, then again 1 day before,
 * each with its own id so a dismissed first reminder does not hide the second. The id ends in a
 * short hash of the account, because the app remembers dismissals per phone: without it, one
 * tester dismissing the reminder would hide it for the next account signed in on that phone.
 */
export function testerReminder(
  testerUntil: Date,
  now: Date,
  userId: string,
): ServiceNotice | undefined {
  if (testerUntil.getTime() <= now.getTime()) return undefined;
  const days = utcDaysUntil(now, testerUntil);
  if (days > 7) return undefined;
  const date = `${testerUntil.getUTCDate()} ${MONTHS[testerUntil.getUTCMonth()]}`;
  return {
    id: `${days <= 1 ? 'tester-end-1' : 'tester-end-7'}-${accountTag(userId)}`,
    text: `Your free tester month ends on ${date}. After that you're on Free, or choose a plan.`,
  };
}

/** Ten hex characters of the account id's SHA-256: stable per account, never the id itself. */
function accountTag(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 10);
}

/** `GET /v1/me/notice`: the one banner for this person; a per-account reminder wins, then an update. */
export function registerNoticeRoute(app: FastifyInstance, options: NoticeRouteOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const now = options.now ?? (() => new Date());
  const limiter =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);

  app.get('/v1/me/notice', async (request, reply): Promise<MeNoticeResponse | FastifyReply> => {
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
    const billing = options.billing;
    if (billing !== undefined && billing.enforcing(userId)) {
      try {
        const until = (await billing.account(userId))?.tester_until;
        const reminder =
          until === undefined ? undefined : testerReminder(new Date(until), now(), userId);
        if (reminder !== undefined) return { notice: reminder };
      } catch (error) {
        // A billing read failure only loses the reminder; the service notice still shows.
        request.log.warn(
          { event: 'billing_notice_unavailable', err: toSafeError(error) },
          'tester reminder unavailable',
        );
      }
    }
    const update = options.update?.notice();
    if (update !== undefined) {
      try {
        // Before the service notice: on a self-hosted server the admin wrote that one themselves.
        if (await options.update?.isAdmin(userId)) return { notice: update };
      } catch (error) {
        request.log.warn(
          { event: 'update_notice_unavailable', err: toSafeError(error) },
          'update notice unavailable',
        );
      }
    }
    return { notice: options.notice ?? null };
  });
}
