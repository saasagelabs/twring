import {
  normalizeUsername,
  usernameRequestSchema,
  type ErrorCode,
  type ErrorResponse,
  type IdentityResponse,
  type UsernameCheckResponse,
} from '@twring/contracts';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  HookHandlerDoneFunction,
} from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter, rateKey } from '../rate-limit';
import { toSafeError } from '../redact';

import type { Identity, IdentityStore } from './identity-store';
import type { UserDeletions } from './user-deletions';

const IDENTITY_ROUTES: ReadonlySet<string> = new Set([
  '/v1/me/identity',
  '/v1/me/username',
  '/v1/me/username/check',
]);

const CHECKS_PER_MINUTE = 20;
const CHECKS_PER_DAY = 200;
const CHANGES_PER_HOUR = 5;

/**
 * Keeps a request that overlaps a deletion from writing the person's row back. `hook` runs before
 * the places gate and before the body is read, so a deletion that starts at any later point is
 * seen by `stopped`; one that finished earlier has removed the place, and the gate refuses.
 */
export class IdentityDeletionGuard {
  private readonly since = new WeakMap<FastifyRequest, number>();

  constructor(
    private readonly deletions: UserDeletions,
    private readonly userFor: UserResolver,
  ) {}

  readonly hook = (
    request: FastifyRequest,
    _reply: FastifyReply,
    done: HookHandlerDoneFunction,
  ): void => {
    if (IDENTITY_ROUTES.has(request.routeOptions.url ?? '')) {
      const userId = this.userFor(request);
      const epoch = this.deletions.epoch(userId);
      if (!this.deletions.interrupted(userId, epoch)) this.since.set(request, epoch);
    }
    done();
  };

  stopped(request: FastifyRequest, userId: string): boolean {
    const since = this.since.get(request);
    return (
      since === undefined ||
      this.deletions.interrupted(userId, since) ||
      this.deletions.recentlyDeleted(userId)
    );
  }
}

export interface IdentityRoutesOptions {
  /** Undefined when identity.db could not be opened: every route answers 503. */
  store: IdentityStore | undefined;
  guard: IdentityDeletionGuard;
  userFor?: UserResolver;
  readRatePerMinute: number;
}

function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
  resetsAt?: Date,
): FastifyReply {
  const body: ErrorResponse = {
    error: {
      code,
      message,
      request_id: reply.request.id,
      ...(resetsAt !== undefined && { resets_at: resetsAt.toISOString() }),
    },
  };
  return reply.code(status).send(body);
}

const toResponse = (identity: Identity): IdentityResponse => ({
  twring_id: identity.twringId,
  username: identity.username,
  username_change_at: identity.changeAt?.toISOString() ?? null,
  username_correction_until: identity.correctionUntil?.toISOString() ?? null,
});

/**
 * The person's own Twring ID and username (ADR-066). A username is only ever in a request or
 * response body, never in a URL, and nothing here logs one, a Twring ID or a user id.
 */
export function registerIdentityRoutes(app: FastifyInstance, options: IdentityRoutesOptions): void {
  const { guard } = options;
  const userFor = options.userFor ?? devUserResolver;
  const readLimiter = new FixedWindowLimiter(options.readRatePerMinute, 60_000);
  const checkLimiter = new FixedWindowLimiter(CHECKS_PER_MINUTE, 60_000);
  const checkDayLimiter = new FixedWindowLimiter(CHECKS_PER_DAY, 24 * 60 * 60_000);
  const changeLimiter = new FixedWindowLimiter(CHANGES_PER_HOUR, 60 * 60_000);

  const rateLimited = (reply: FastifyReply, message: string): FastifyReply =>
    sendError(reply, 429, 'rate_limited', message);

  /** Runs one store step (synchronous, so a deletion cannot start inside it). */
  const withStore = <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    run: (store: IdentityStore, userId: string) => T,
  ): T | FastifyReply => {
    const userId = userFor(request);
    if (options.store !== undefined && !guard.stopped(request, userId)) {
      try {
        return run(options.store, userId);
      } catch (error) {
        request.log.error(
          { event: 'identity_store_failed', err: toSafeError(error) },
          'identity store failed',
        );
      }
    }
    return sendError(
      reply,
      503,
      'service_unavailable',
      'Your Twring ID and username are not available right now. Try again later.',
    );
  };

  app.get('/v1/me/identity', (request, reply): IdentityResponse | FastifyReply => {
    if (!readLimiter.tryAcquire(rateKey(request, userFor)))
      return rateLimited(reply, 'Too many requests. Wait a minute and try again.');
    return withStore(request, reply, (store, userId) => toResponse(store.ensure(userId)));
  });

  app.post(
    '/v1/me/username/check',
    { bodyLimit: 1024 },
    (request, reply): UsernameCheckResponse | FastifyReply => {
      const key = rateKey(request, userFor);
      if (!checkLimiter.tryAcquire(key))
        return rateLimited(reply, 'Too many requests. Wait a minute and try again.');
      if (!checkDayLimiter.tryAcquire(key))
        return rateLimited(reply, 'Too many names checked today. Try again tomorrow.');
      const parsed = usernameRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return sendError(reply, 400, 'invalid_request', 'Send the username to check.');
      const username = normalizeUsername(parsed.data.username);
      return withStore(request, reply, (store, userId): UsernameCheckResponse => {
        if (username === undefined) return { status: 'invalid' };
        if (store.isAvailable(userId, username)) return { status: 'available' };
        return { status: 'taken', suggestions: store.suggest(userId, username) };
      });
    },
  );

  app.put(
    '/v1/me/username',
    { bodyLimit: 1024 },
    (request, reply): IdentityResponse | FastifyReply => {
      if (!changeLimiter.tryAcquire(rateKey(request, userFor)))
        return rateLimited(reply, 'Too many tries. Wait an hour and try again.');
      const parsed = usernameRequestSchema.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, 'invalid_request', 'Send the username.');
      const username = normalizeUsername(parsed.data.username);
      if (username === undefined)
        return sendError(
          reply,
          400,
          'username_invalid',
          'Use 3 to 30 letters, numbers, dots or underscores.',
        );
      return withStore(request, reply, (store, userId) => {
        const result = store.claim(userId, username);
        if (result.ok) {
          request.log.info({ event: 'username_saved' }, 'username saved');
          return toResponse(result.identity);
        }
        switch (result.reason) {
          case 'taken':
            return sendError(reply, 409, 'username_taken', 'Someone already has that name.');
          case 'too_soon':
            return sendError(
              reply,
              429,
              'username_change_too_soon',
              'You can change your username once every 30 days.',
              result.changeAt,
            );
        }
      });
    },
  );
}
