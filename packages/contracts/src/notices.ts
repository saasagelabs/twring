import { z } from 'zod';

/** Most characters a service notice may have (one short banner line). */
export const SERVICE_NOTICE_MAX_TEXT = 280;

/** A notice id: also part of the app's SecureStore key, so letters, digits and dashes only. */
export const serviceNoticeIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);

/** https, twring.com or a subdomain, no user info or port, then an optional path, query or anchor. */
const TWRING_HTTPS_URL = /^https:\/\/([a-z0-9-]+\.)*twring\.com([/?#][^\s\\]*)?$/i;

/** A notice link must be https on twring.com, so a banner cannot send people elsewhere. */
export function isTwringHttpsUrl(value: string): boolean {
  return value.length <= 2048 && TWRING_HTTPS_URL.test(value);
}

export const serviceNoticeSchema = z
  .object({
    id: serviceNoticeIdSchema,
    text: z.string().trim().min(1).max(SERVICE_NOTICE_MAX_TEXT),
    url: z.string().refine(isTwringHttpsUrl, 'must be https on twring.com').optional(),
  })
  .strict();
export type ServiceNotice = z.infer<typeof serviceNoticeSchema>;

/** `GET /v1/me/notice`: the one banner for this person, or null for none. */
export const meNoticeSchema = z.object({ notice: serviceNoticeSchema.nullable() }).strict();
export type MeNoticeResponse = z.infer<typeof meNoticeSchema>;
