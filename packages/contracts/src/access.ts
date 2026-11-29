import { z } from 'zod';

export const accessViaSchema = z.enum(['site', 'app']);
export type AccessVia = z.infer<typeof accessViaSchema>;

export const accessResponseSchema = z.object({
  member: z.boolean(),
  email: z.string().optional(),
  /** Today's places for new people are taken; `opens_at` is the next 00:00 UTC. */
  full: z.boolean().optional(),
  opens_at: z.iso.datetime().optional(),
});
export type AccessResponse = z.infer<typeof accessResponseSchema>;

export const signupStatusResponseSchema = z
  .object({ full: z.boolean(), opens_at: z.iso.datetime().optional() })
  .strict();
export type SignupStatusResponse = z.infer<typeof signupStatusResponseSchema>;

export const inviteRedeemRequestSchema = z.object({ code: z.string().max(32) }).strict();
