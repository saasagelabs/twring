import { z } from 'zod';

/** Opaque server-minted identifiers. Clients never construct them. */
export const callIdSchema = z.string().regex(/^call_[a-z0-9]{20}$/);
export type CallId = z.infer<typeof callIdSchema>;

export const sessionIdSchema = z.string().regex(/^sess_[a-z0-9]{20}$/);
export type SessionId = z.infer<typeof sessionIdSchema>;

/**
 * `POST /v1/calls`. With `agent_id`, the call talks to that saved agent in its voice. Without it,
 * the gateway's configured development audio mode is used.
 */
export const createCallRequestSchema = z
  .object({
    agent_id: z
      .string()
      .regex(/^agt_[a-z0-9]{20}$/)
      .optional(),
  })
  .strict();
export type CreateCallRequest = z.infer<typeof createCallRequestSchema>;

/** The built-in Twring demo line and test ring (redesign spec 5.4, 5.5). */
export const DEMO_AGENT_ID = 'agt_twringdemoline000000';
export const DEMO_CALL_MAX_S = 120;
/** The demo line when the Twring guide answers it (ADR-052). */
export const GUIDE_CALL_MAX_S = 600;
export const DEMO_CALLS_PER_DAY = 3;
/** Demo calls per UTC month once paid plans are enforced (ADR-057); counted from shadow on. */
export const DEMO_CALLS_PER_MONTH = 10;
export const TEST_RING_CALL_MAX_S = 15;
export const TEST_RINGS_PER_DAY = 5;
export const TEST_RING_DELAY_MS = 5_000;

export const createCallResponseSchema = z.object({
  call_id: callIdSchema,
  session_id: sessionIdSchema,
  livekit: z.object({
    url: z.url({ protocol: /^wss?$/ }),
    /** Short-lived, room-scoped caller token. Never logged. */
    token: z.string().min(1),
    room: z.string().min(1),
  }),
  expires_at: z.iso.datetime(),
});
export type CreateCallResponse = z.infer<typeof createCallResponseSchema>;

/** Durable call states (BACKEND_SPEC §9). Transient voice states are not persisted. */
export const callRecordStatusSchema = z.enum([
  'created',
  'connecting',
  'active',
  'ending',
  'ended',
  'failed',
]);
export type CallRecordStatus = z.infer<typeof callRecordStatusSchema>;

/** `GET /v1/calls/:callId` and `POST /v1/calls/:callId/end`. Safe metadata only. */
export const callSummarySchema = z.object({
  call_id: callIdSchema,
  status: callRecordStatusSchema,
  created_at: z.iso.datetime(),
  ended_at: z.iso.datetime().optional(),
});
export type CallSummary = z.infer<typeof callSummarySchema>;

export const callFeedbackIssueSchema = z.enum(['cut_off', 'misheard', 'slow']);
export const callFeedbackRequestSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    issues: z.array(callFeedbackIssueSchema).max(3).default([]),
    note: z.string().trim().max(280).optional(),
  })
  .refine(({ issues }) => new Set(issues).size === issues.length);
export type CallFeedbackRequest = z.input<typeof callFeedbackRequestSchema>;
export const callFeedbackResponseSchema = z.object({ ok: z.literal(true) });

/**
 * How long after a call ends its words stay in the gateway's memory, so the person can still send
 * that call's transcript to the chat from the call-ended screen (ADR-050). Never written to disk.
 */
export const CALL_TRANSCRIPT_HOLD_MS = 10 * 60_000;
/**
 * `POST /v1/calls/:callId/transcript` (no body): puts that call's transcript on its card in the
 * agent's chat. 404 `not_found` once the words are no longer held (or the call had none);
 * 409 `not_supported` for a private chat. Sending it again changes nothing.
 */
export const sendCallTranscriptResponseSchema = z.object({ sent: z.literal(true) });
export type SendCallTranscriptResponse = z.infer<typeof sendCallTranscriptResponseSchema>;

/** Longest note a person can send from Settings (Send feedback). */
export const MAX_APP_FEEDBACK_CHARS = 1000;
/** `POST /v1/me/feedback`: a note from Settings, at any time (not tied to a call). */
export const appFeedbackRequestSchema = z.object({
  note: z.string().trim().min(1).max(MAX_APP_FEEDBACK_CHARS),
});
export type AppFeedbackRequest = z.infer<typeof appFeedbackRequestSchema>;
export const appFeedbackResponseSchema = z.object({ ok: z.literal(true) });
