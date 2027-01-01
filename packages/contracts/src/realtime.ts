import { z } from 'zod';

import {
  MAX_ACTIVITY_LABEL_CHARS,
  agentFailureReasonSchema,
  approvalActionSchema,
  approvalTitleSchema,
} from './agent';
import { speakerLanguageSchema } from './language';

/**
 * Media-plane signals between the gateway participant and the phone (ARCHITECTURE §6). They are
 * presentation hints tied to the live call, never durable state.
 */

/** LiveKit identity the gateway joins with. The phone treats only this participant as Twring. */
export const GATEWAY_IDENTITY = 'cord-gateway';

/**
 * Participant attribute the gateway sets on itself. Attributes are replayed to late joiners and
 * after reconnects, so readiness survives a transport blip; a one-shot data packet would not.
 */
export const GATEWAY_STATE_ATTRIBUTE = 'cord.gateway_state';

export const gatewayStateSchema = z.enum(['joining', 'ready', 'ending']);
export type GatewayState = z.infer<typeof gatewayStateSchema>;

/**
 * Participant attribute the gateway sets alongside `ending`: why it is leaving, so the phone can
 * tell the caller what happened (e.g. their agent could not be reached) instead of a generic error.
 */
export const GATEWAY_END_REASON_ATTRIBUTE = 'cord.end_reason';

export const gatewayEndReasonSchema = z.enum([
  'hangup',
  'caller_left',
  'max_duration',
  'shutdown',
  'gateway_failed',
  'voice_unavailable',
  'voice_failed',
  'agent_unavailable',
  /** The caller's calling allowance for the UTC day ran out during the call. */
  'daily_limit',
  /**
   * The caller's plan voice minutes ran out during the call (ADR-057). Sent only to app builds
   * that know it; older builds get `daily_limit`.
   */
  'minutes_used_up',
  /** The agent runs on the user's computer, and that computer is not connected (ADR-023). */
  'agent_offline',
  /** The user's computer is connected but no longer offers this agent (ADR-023). */
  'agent_not_on_computer',
  /** The agent ended the call with its hang-up marker and the owner stayed quiet (ADR-024). */
  'agent_hangup',
  /** The caller's own Deepgram key was refused during the call. */
  'deepgram_key_refused',
  /** The caller's own Cartesia key was refused during the call. */
  'cartesia_key_refused',
  /** The caller's own xAI key was refused during the call. */
  'xai_key_refused',
]);
export type GatewayEndReason = z.infer<typeof gatewayEndReasonSchema>;

/** Data-packet topic for gateway → phone status messages. */
export const STATUS_TOPIC = 'cord.status';

/**
 * Upper bound for a status packet; anything larger is dropped before parsing. Sized for a full
 * caption (1500 characters, up to 3 bytes each in UTF-8) plus envelope.
 */
export const MAX_STATUS_MESSAGE_BYTES = 6144;

/**
 * Proof that gateway ingress hears the caller: sent about once per second while the caller's
 * microphone track is subscribed. `peak_dbfs` is the loudest 20 ms frame in the window.
 */
export const audioStatsMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('audio_stats'),
  call_id: z.string(),
  window_ms: z.number().int().positive(),
  frames_received: z.number().int().nonnegative(),
  peak_dbfs: z.number().min(-200).max(0),
});
export type AudioStatsMessage = z.infer<typeof audioStatsMessageSchema>;

/**
 * Live caption of what the caller is saying. `final` marks the committed user turn; earlier
 * captions for the same `turn_index` are display-only and may change.
 */
export const captionMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('caption'),
  call_id: z.string(),
  turn_index: z.number().int().nonnegative(),
  text: z.string().max(1500),
  final: z.boolean(),
});
export type CaptionMessage = z.infer<typeof captionMessageSchema>;

/**
 * The gateway's conversational floor, sent on every change. It is the whole state, not a delta, so
 * a receiver only needs the highest `seq` it has seen (ADR-014). `turn_id` is set while the agent
 * has the floor; `activity` is a short safe label from the agent's own activity events.
 */
export const floorMessageSchema = z
  .object({
    v: z.literal(1),
    type: z.literal('floor'),
    call_id: z.string(),
    seq: z.number().int().nonnegative(),
    floor: z.enum(['listening', 'user_speaking', 'agent_working', 'agent_speaking']),
    turn_id: z.string().max(64).optional(),
    activity: z.string().max(MAX_ACTIVITY_LABEL_CHARS).optional(),
  })
  .refine(
    (message) =>
      message.turn_id !== undefined ||
      message.floor === 'listening' ||
      message.floor === 'user_speaking',
    { message: 'agent floors need turn_id' },
  );
export type FloorMessage = z.infer<typeof floorMessageSchema>;

/**
 * What the agent is saying for `turn_id`, as visible text: the whole reply so far (tail-clipped to
 * the display limit), not a delta. `final` once the agent finished the turn.
 */
export const agentTextMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('agent_text'),
  call_id: z.string(),
  turn_id: z.string().max(64),
  text: z.string().max(1500),
  final: z.boolean(),
});
export type AgentTextMessage = z.infer<typeof agentTextMessageSchema>;

/**
 * A line Twring itself says in the agent's voice ("One moment."), sent as it starts to play, so what
 * is heard is also read. Not the agent's words: of these only the greeting is in the transcript. Older apps drop it.
 */
export const agentLineMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('agent_line'),
  call_id: z.string(),
  line_id: z.string().max(64),
  text: z.string().max(400),
});
export type AgentLineMessage = z.infer<typeof agentLineMessageSchema>;

/** Something the caller should know that isn't a call failure, e.g. the agent didn't answer. */
export const noticeMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('notice'),
  call_id: z.string(),
  code: z.enum(['agent_failed', 'agent_timeout', 'agent_not_streaming', 'agent_unreachable']),
  /** Why, when it is known. Older apps drop it; a value this build does not know counts as absent. */
  reason: agentFailureReasonSchema.optional().catch(undefined),
});
export type NoticeMessage = z.infer<typeof noticeMessageSchema>;

export const approvalMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('approval'),
  call_id: z.string(),
  approval_id: z.string().min(1).max(128),
  agent_name: z.string(),
  action: approvalActionSchema,
  title: approvalTitleSchema,
  description: z.string().max(200).optional(),
  expires_at: z.iso.datetime(),
  /** No spoken answer counts in the call's language: the card asks for a tap. */
  tap_only: z.boolean().optional(),
});
export const approvalResolvedMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('approval_resolved'),
  call_id: z.string(),
  approval_id: z.string().min(1).max(128),
  decision: z.enum(['approve', 'deny']),
  by: z.enum(['voice', 'tap', 'timeout', 'call_end', 'stop']),
});

/** How an Android phone opens the microphone for a call (ADR-075); `default` is the app's own choice. */
export const micProfileSchema = z.enum(['default', 'vc', 'vc_nogain', 'vr', 'mic', 'raw']);
export type MicProfile = z.infer<typeof micProfileSchema>;

/** The microphone setup for this phone's model, kept on the phone and used from its next start. */
export const micProfileMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('mic_profile'),
  call_id: z.string(),
  profile: micProfileSchema,
});

/**
 * The call changed by itself to the language it hears (ADR-069), or back. The phone shows it with a
 * way to say that it is wrong (`wrongLanguageMessageSchema`). Older apps drop it.
 */
export const languageMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('language'),
  call_id: z.string(),
  language: speakerLanguageSchema,
  /** False once the call is back in the language it began in. */
  switched: z.boolean(),
});
export type LanguageMessage = z.infer<typeof languageMessageSchema>;

export const statusMessageSchema = z.discriminatedUnion('type', [
  audioStatsMessageSchema,
  captionMessageSchema,
  floorMessageSchema,
  agentTextMessageSchema,
  agentLineMessageSchema,
  noticeMessageSchema,
  approvalMessageSchema,
  approvalResolvedMessageSchema,
  micProfileMessageSchema,
  languageMessageSchema,
]);
export type StatusMessage = z.infer<typeof statusMessageSchema>;

/**
 * Parses an untrusted, already-decoded status packet. Callers drop payloads larger than
 * MAX_STATUS_MESSAGE_BYTES before decoding; this re-checks the decoded length as a backstop.
 * Returns undefined for anything oversized or malformed.
 */
export function parseStatusMessage(text: string): StatusMessage | undefined {
  if (text.length > MAX_STATUS_MESSAGE_BYTES) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = statusMessageSchema.safeParse(json);
  return result.success ? result.data : undefined;
}

/** Data-packet topic for phone → gateway messages. Older apps never send on it. */
export const PHONE_TOPIC = 'cord.phone';

/** Upper bound for a phone packet; anything larger is dropped before parsing. */
export const MAX_PHONE_MESSAGE_BYTES = 1024;

export const audioRouteSchema = z.enum(['earpiece', 'speaker', 'bluetooth', 'headset', 'unknown']);
export type AudioRoute = z.infer<typeof audioRouteSchema>;

/**
 * A short identifier-like field: an unexpected value is dropped, not the whole message. The
 * charset (letters, digits and a few separators, no newlines or quotes) and the space limit keep
 * sentences and injected log text out: a model name is a few tokens, never words.
 */
const shortText = (max: number, maxSpaces = 0) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9 ._,()+-]+$/)
    .refine((text) => text.split(' ').length - 1 <= maxSpaces)
    .optional()
    .catch(undefined);

/**
 * What the phone reports about itself and where call audio is playing: sent when the call
 * connects and again on each audio route change. Metadata only, never words or audio (approved
 * for "it misheard me" diagnosis). Every field but `route` is optional, and an unknown value in
 * one field is dropped without rejecting the rest.
 */
export const deviceInfoMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('device_info'),
  route: audioRouteSchema.catch('unknown'),
  platform: z.enum(['android', 'ios']).optional().catch(undefined),
  os: shortText(32),
  model: shortText(64, 4),
  app_build: shortText(32),
});
export type DeviceInfoMessage = z.infer<typeof deviceInfoMessageSchema>;

/** The caller says that the language the call changed to is wrong (ADR-069). Older gateways ignore it. */
export const wrongLanguageMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal('wrong_language'),
  /** The one shown, so a late tap never undoes another change. */
  language: speakerLanguageSchema,
});
export type WrongLanguageMessage = z.infer<typeof wrongLanguageMessageSchema>;

export const phoneMessageSchema = z.discriminatedUnion('type', [
  deviceInfoMessageSchema,
  wrongLanguageMessageSchema,
]);
export type PhoneMessage = z.infer<typeof phoneMessageSchema>;

/** Parses an untrusted phone packet; undefined for anything oversized or malformed. */
export function parsePhoneMessage(text: string): PhoneMessage | undefined {
  if (text.length > MAX_PHONE_MESSAGE_BYTES) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = phoneMessageSchema.safeParse(json);
  return result.success ? result.data : undefined;
}
