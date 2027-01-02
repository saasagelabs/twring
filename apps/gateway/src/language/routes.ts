import {
  speakerLanguageSchema,
  type ErrorCode,
  type ErrorResponse,
  type LanguageSettings,
  type SpeakerLanguage,
} from '@twring/contracts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { devUserResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter, rateKey } from '../rate-limit';

import type { LanguageRepository } from './store';

export interface LanguageRoutesOptions {
  store: LanguageRepository;
  userFor?: UserResolver;
  /** Writes per client per minute. */
  writeRatePerMinute: number;
  /** Reads per client per minute. Unlimited when unset. */
  readRatePerMinute?: number;
  /** What calls in English switch to by themselves (ADR-069). */
  switchesTo?: readonly SpeakerLanguage[];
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

/** The `PUT` body: the language only; `trial_languages` is the server's to say, never stored. */
const languageBodySchema = z.object({ language: speakerLanguageSchema });

/** `GET` / `PUT /v1/me/language`: the language the person speaks (ADR-036). */
export function registerLanguageRoutes(app: FastifyInstance, options: LanguageRoutesOptions): void {
  const userFor = options.userFor ?? devUserResolver;
  const writeLimiter = new FixedWindowLimiter(options.writeRatePerMinute, 60_000);
  const readLimiter =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);
  // The trial languages on offer ride along only when there are any (ADR-059).
  const { trialLanguages } = options.store;
  const { switchesTo = [] } = options;
  const settings = (language: SpeakerLanguage): LanguageSettings => ({
    language,
    ...(trialLanguages.length > 0 && { trial_languages: [...trialLanguages] }),
    ...(switchesTo.length > 0 && { switches_to: [...switchesTo] }),
  });
  const tooMany = (reply: FastifyReply) =>
    sendError(reply, 429, 'rate_limited', 'Too many requests. Wait a minute and try again.');

  app.get('/v1/me/language', async (request, reply): Promise<LanguageSettings | FastifyReply> => {
    if (readLimiter !== undefined && !readLimiter.tryAcquire(rateKey(request, userFor)))
      return tooMany(reply);
    return settings(await options.store.get(userFor(request)));
  });

  app.put('/v1/me/language', async (request, reply): Promise<LanguageSettings | FastifyReply> => {
    if (!writeLimiter.tryAcquire(rateKey(request, userFor))) return tooMany(reply);
    const parsed = languageBodySchema.safeParse(request.body);
    // A trial language this server does not offer is refused like an unknown one (ADR-059).
    if (!parsed.success || !options.store.offers(parsed.data.language)) {
      return sendError(reply, 400, 'bad_request', 'Choose one of the listed languages.');
    }
    return settings(await options.store.put(userFor(request), parsed.data.language));
  });
}
