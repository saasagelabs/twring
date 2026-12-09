import { createHash, timingSafeEqual } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Collection } from '../store/collection';

import { revenueCatWebhookSchema, type RevenueCatSync } from './revenuecat';

/** One handled event id in `revenuecat-events.json`, kept 30 days so a repeat is answered at once. */
export const revenueCatEventRowSchema = z.object({
  id: z.string().min(1).max(200),
  at: z.iso.datetime(),
});
export type RevenueCatEventRow = z.infer<typeof revenueCatEventRowSchema>;

export const REVENUECAT_WEBHOOK_PATH = '/v1/billing/revenuecat';
const KEEP_EVENT_MS = 30 * 86_400_000;
const BODY_LIMIT_BYTES = 64 * 1024;

export interface RevenueCatWebhookOptions {
  /** REVENUECAT_WEBHOOK_AUTH: the exact Authorization header value. Never logged. */
  authorization: string;
  sync: Pick<RevenueCatSync, 'apply'>;
  events: Collection<RevenueCatEventRow>;
  /** REVENUECAT_ACCEPT_SANDBOX, or a store review login (BILLING_PREVIEW_USERS). */
  acceptSandbox: (userId: string) => boolean;
  now?: () => Date;
}

/** Constant-time: both sides are hashed to the same length first. */
function sameSecret(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * `POST /v1/billing/revenuecat` (ADR-057). Mounted only when REVENUECAT_WEBHOOK_AUTH is set, and
 * public to the sign-in hook: the Authorization header is the check. Only HTTP 200 counts as done
 * for RevenueCat, so a failed read answers 500 without recording the event and RevenueCat sends it
 * again. The body is never logged (store transaction ids, prices).
 */
export function registerRevenueCatWebhook(
  app: FastifyInstance,
  options: RevenueCatWebhookOptions,
): void {
  const now = options.now ?? (() => new Date());
  app.post(
    REVENUECAT_WEBHOOK_PATH,
    {
      bodyLimit: BODY_LIMIT_BYTES,
      // Before the body is read.
      onRequest: async (request, reply) => {
        if (!sameSecret(request.headers.authorization, options.authorization)) {
          request.log.warn({ event: 'revenuecat_unauthorized' }, 'revenuecat_unauthorized');
          return reply.code(401).send();
        }
      },
    },
    async (request, reply) => {
      const parsed = revenueCatWebhookSchema.safeParse(request.body);
      if (!parsed.success) {
        request.log.warn({ event: 'revenuecat_bad_body' }, 'revenuecat_bad_body');
        return reply.code(400).send();
      }
      const { event } = parsed.data;
      const people =
        event.type === 'TRANSFER'
          ? [...(event.transferred_to ?? []), ...(event.transferred_from ?? [])]
          : event.app_user_id === null || event.app_user_id === undefined
            ? []
            : [event.app_user_id];
      // TestFlight and licence-tester purchases against production never unlock anything, except
      // for store review logins.
      if (event.environment === 'SANDBOX' && !people.some((id) => options.acceptSandbox(id))) {
        request.log.info(
          { event: 'revenuecat_sandbox_ignored', type: event.type },
          'revenuecat_sandbox_ignored',
        );
        return reply.code(200).send();
      }
      if ((await options.events.read()).some((row) => row.id === event.id)) {
        return reply.code(200).send();
      }
      let outcome;
      try {
        outcome = await options.sync.apply(event);
      } catch (error) {
        const code =
          error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          typeof error.code === 'string'
            ? error.code
            : 'unknown';
        request.log.warn(
          { event: 'revenuecat_apply_failed', type: event.type, code },
          'revenuecat_apply_failed',
        );
        return reply.code(500).send();
      }
      if (outcome === 'unknown_user') {
        request.log.info(
          { event: 'revenuecat_unknown_user', type: event.type },
          'revenuecat_unknown_user',
        );
      }
      const at = now();
      const cutoff = at.getTime() - KEEP_EVENT_MS;
      await options.events.update((items) => ({
        items: [
          ...items.filter((row) => row.id !== event.id && Date.parse(row.at) > cutoff),
          { id: event.id, at: at.toISOString() },
        ],
        result: undefined,
      }));
      return reply.code(200).send();
    },
  );
}
