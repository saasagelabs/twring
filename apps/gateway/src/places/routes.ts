import {
  accessResponseSchema,
  accessViaSchema,
  signupStatusResponseSchema,
  type AccessVia,
  type ErrorCode,
} from '@twring/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { PUBLIC_ROUTES, type ProfileResolver, type UserResolver } from '../auth';
import { emailWithin, ownAddress } from '../email/email-me';
import { getAppEmail } from '../email/first-hour-emails';
import type { EmailSender } from '../email/sender';
import { FixedWindowLimiter, ipKey } from '../rate-limit';
import { nextUtcMidnight, type PlaceService } from './places';

function error(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message, request_id: reply.request.id } });
}

const CORS_ROUTES: ReadonlySet<string> = new Set([
  '/v1/me/access',
  '/v1/signup/status',
  '/v1/me/app-link-email',
]);

/**
 * CORS for the join page on the routes it uses. An onRequest hook, registered before the
 * auth hook, so the headers ride on every answer including 401, 403 and 429: the page can then
 * read why it was refused. Only an exact listed origin is allowed, and never credentials.
 */
export function placeCors(siteOrigins: readonly string[]) {
  const origins = new Set(siteOrigins);
  return (request: FastifyRequest, reply: FastifyReply, done: () => void): void => {
    const route = request.routeOptions.url;
    if (route !== undefined && CORS_ROUTES.has(route)) {
      const existing = reply.getHeader('vary');
      const vary = Array.isArray(existing) ? existing.join(', ') : existing;
      void reply.header(
        'vary',
        vary === undefined || vary === '' || vary === 0 ? 'Origin' : `${String(vary)}, Origin`,
      );
      const origin = request.headers.origin;
      if (origin !== undefined && origins.has(origin)) {
        void reply.header('access-control-allow-origin', origin);
      }
    }
    done();
  };
}

export function registerPlaceRoutes(
  app: FastifyInstance,
  options: {
    service: PlaceService;
    profileFor: ProfileResolver;
    userFor: UserResolver;
    /** `joined`: this very ask made their place. */
    onMemberSeen?: (
      userId: string,
      email: string | undefined,
      from: { via: AccessVia; joined: boolean },
    ) => Promise<void>;
    /** "Email me the link" on the join page (ADR-083). Unset: no route, and nothing offers it. */
    appLinkEmail?: {
      send: EmailSender;
      replyTo?: string;
      /** It was sent, or may have been. */
      onSent?: (userId: string) => Promise<void>;
    };
    /** Deleted by the operator within the tombstone (ADR-058): never given a place again. */
    recentlyDeleted?: (userId: string) => boolean;
    userLimiter?: FixedWindowLimiter;
    ipLimiter?: FixedWindowLimiter;
    statusLimiter?: FixedWindowLimiter;
  },
): void {
  const userLimiter = options.userLimiter ?? new FixedWindowLimiter(30, 60 * 60_000);
  const ipLimiter = options.ipLimiter ?? new FixedWindowLimiter(60, 60 * 60_000);
  const statusLimiter = options.statusLimiter ?? new FixedWindowLimiter(60, 60_000);

  const preflightFor = (method: string) => (_request: FastifyRequest, reply: FastifyReply) => {
    void reply.header('access-control-allow-methods', method);
    void reply.header('access-control-allow-headers', 'authorization');
    void reply.header('access-control-max-age', '600');
    return reply.code(204).send();
  };
  app.options('/v1/me/access', preflightFor('GET'));
  app.options('/v1/signup/status', preflightFor('GET'));

  const { appLinkEmail } = options;
  if (appLinkEmail !== undefined) {
    const perDay = new FixedWindowLimiter(2, 24 * 60 * 60_000);
    // Every try counts here, so an address that keeps failing is not tried without end.
    const triesPerHour = new FixedWindowLimiter(6, 60 * 60_000);
    const triesPerIp = new FixedWindowLimiter(10, 60 * 60_000);
    app.options('/v1/me/app-link-email', preflightFor('POST'));
    app.post('/v1/me/app-link-email', async (request, reply) => {
      const userId = options.userFor(request);
      const to = ownAddress(options.profileFor, request);
      if (to === undefined || options.recentlyDeleted?.(userId)) {
        return error(reply, 404, 'not_found', 'There is no address to send to.');
      }
      const outcome = await emailWithin(
        appLinkEmail.send,
        {
          to,
          ...(appLinkEmail.replyTo !== undefined && { replyTo: appLinkEmail.replyTo }),
          ...getAppEmail(),
        },
        {
          sent: [[perDay, userId]],
          tries: [
            [triesPerHour, userId],
            [triesPerIp, ipKey(request.ip)],
          ],
        },
      );
      request.log.info({ event: 'app_link_email', outcome }, 'app link email');
      if (outcome === 'limited') {
        return error(reply, 429, 'rate_limited', 'Too many emails. Try again later.');
      }
      if (outcome === 'sent' || outcome === 'unknown') {
        await appLinkEmail
          .onSent?.(userId)
          .catch(() =>
            request.log.warn({ event: 'agent_reminder_asked_failed' }, 'could not note the email'),
          );
      }
      if (outcome !== 'sent') {
        return error(reply, 503, 'service_unavailable', "We couldn't send the email.");
      }
      return reply.code(204).send();
    });
  }

  app.get('/v1/me/access', async (request, reply) => {
    const userId = options.userFor(request);
    if (!userLimiter.tryAcquire(userId) || !ipLimiter.tryAcquire(ipKey(request.ip))) {
      return error(reply, 429, 'rate_limited', 'Too many requests. Try again later.');
    }
    const email = options.profileFor(request).email?.trim().toLowerCase();
    const viaParsed = accessViaSchema.safeParse((request.query as { via?: unknown }).via);
    const via = viaParsed.success ? viaParsed.data : 'app';
    // A token from before an operator deletion: the answer the apps already show as places full.
    const result = options.recentlyDeleted?.(userId)
      ? { status: 'full' as const, opensAt: nextUtcMidnight(new Date()) }
      : await options.service.ask(userId, email, via);
    if (result.status === 'full') {
      request.log.info({ event: 'places_full' });
      return reply.send(
        accessResponseSchema.parse({
          member: false,
          ...(email && { email }),
          full: true,
          opens_at: result.opensAt,
        }),
      );
    }
    if (result.status === 'joined') request.log.info({ event: 'places_joined', via });
    if (options.onMemberSeen !== undefined) {
      options
        .onMemberSeen(userId, email, { via, joined: result.status === 'joined' })
        .catch(() =>
          request.log.warn({ event: 'agent_reminder_seen_failed' }, 'could not note member'),
        );
    }
    return reply.send(
      accessResponseSchema.parse({
        member: true,
        ...(email && { email }),
        ...(via === 'site' &&
          appLinkEmail !== undefined &&
          ownAddress(options.profileFor, request) !== undefined && { can_email_app_link: true }),
      }),
    );
  });

  app.get('/v1/signup/status', async (request, reply) => {
    if (!statusLimiter.tryAcquire(ipKey(request.ip))) {
      return error(reply, 429, 'rate_limited', 'Too many requests. Try again later.');
    }
    const status = await options.service.status();
    return reply.send(
      signupStatusResponseSchema.parse({
        full: status.full,
        ...(status.opensAt && { opens_at: status.opensAt }),
      }),
    );
  });

  app.post('/v1/me/invite', async (_request, reply) =>
    error(reply, 410, 'invites_ended', 'Invite codes have ended. Close and reopen Twring to join.'),
  );
}

const OPEN_ROUTES: ReadonlySet<string> = new Set([
  '/v1/connectors/messages',
  '/v1/connectors/files',
  '/v1/connectors/files/:fileId',
  '/v1/files/:fileId',
  '/v1/me/access',
  '/v1/me/invite',
]);

/** Only people with a place use /v1 (ADR-051). Account deletion stays open to everyone signed in. */
export function placesGate(options: {
  service: PlaceService;
  profileFor: ProfileResolver;
  userFor: UserResolver;
}) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const route = request.routeOptions.url;
    if (request.method === 'OPTIONS') return;
    if (
      route === undefined ||
      !route.startsWith('/v1/') ||
      PUBLIC_ROUTES.has(route) ||
      OPEN_ROUTES.has(route)
    ) {
      return;
    }
    if (
      request.method === 'DELETE' &&
      (route === '/v1/me/data' || route === '/v1/me/devices/:deviceId')
    ) {
      return;
    }
    if (request.method === 'POST' && route === '/v1/me/apple-revoke') return;
    if (await options.service.isIn(options.userFor(request), options.profileFor(request).email)) {
      return;
    }
    request.log.info({ event: 'places_access_denied' }, 'no place');
    return reply.code(403).send({
      error: {
        code: 'not_invited',
        message: "You haven't joined Twring yet. Open the app to join.",
        request_id: request.id,
      },
    });
  };
}
