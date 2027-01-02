import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import type { ProfileResolver } from '../auth';
import type { FixedWindowLimiter } from '../rate-limit';
import type { EmailSender, OutgoingEmail, SendResult } from './sender';

/** Emails a person asks for themselves (ADR-083): only ever to the address they signed in with. */

/** The address in the request's verified token, or undefined when it has no usable one. */
export function ownAddress(
  profileFor: ProfileResolver | undefined,
  request: FastifyRequest,
): string | undefined {
  const parsed = z.email().safeParse(profileFor?.(request).email?.trim().toLowerCase());
  return parsed.success ? parsed.data : undefined;
}

type Limit = readonly [limiter: FixedWindowLimiter, key: string];

/**
 * Sends within the limits. `sent` counts emails that went or may have gone: one that was
 * definitely not delivered gives its place back. `tries` counts every attempt, so failures
 * cannot be repeated without end.
 */
export async function emailWithin(
  send: EmailSender,
  email: OutgoingEmail,
  limits: { sent: readonly Limit[]; tries: readonly Limit[] },
): Promise<SendResult | 'limited'> {
  const all = [...limits.sent, ...limits.tries];
  // No await between the look and the count: two taps at once cannot share the last place.
  if (!all.every(([limiter, key]) => limiter.hasRoom(key))) return 'limited';
  for (const [limiter, key] of all) limiter.tryAcquire(key);
  const result = await send(email);
  if (result === 'retry' || result === 'rejected') {
    for (const [limiter, key] of limits.sent) limiter.release(key);
  }
  return result;
}
