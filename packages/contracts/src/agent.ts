import { z } from 'zod';

import {
  choiceOptionsSchema,
  choiceQuestionSchema,
  MAX_CHOICE_EXPIRES_IN_S,
  MIN_CHOICE_EXPIRES_IN_S,
} from './choices';
import {
  fileIdSchema,
  fileMimeTypeSchema,
  MAX_FILE_NAME_CHARS,
  type TurnAttachment,
} from './files';

/**
 * Twring-normalized agent events (AGENT_ADAPTER_SPEC §7). Every adapter translates its agent's wire
 * format into these before anything else in Twring sees it. Approval events are part of this union.
 */

/** Longest single text delta accepted from an agent; larger deltas are protocol violations. */
export const MAX_AGENT_DELTA_CHARS = 4096;
/** Longest activity/tool label shown in the call UI. */
export const MAX_ACTIVITY_LABEL_CHARS = 80;
/** Shortest and longest wait an agent may state for its own approval request, in seconds. */
export const MIN_APPROVAL_EXPIRES_IN_S = 10;
export const MAX_APPROVAL_EXPIRES_IN_S = 600;
/**
 * A request too long for its card carries the whole text beside the short card (`detail`, ADR-065).
 * The phone app, the server and the computer each say they know this, or it is not used.
 */
export const APPROVAL_DETAIL_FEATURE = 'approval_detail';
/** Longest `detail`, in UTF-16 units, as the phone counts it. */
export const MAX_APPROVAL_DETAIL_CHARS = 20_000;
/** And in UTF-8 bytes, so that it fits one protocol frame. */
export const MAX_APPROVAL_DETAIL_BYTES = 48_000;
export const TEXT_TURN_TAG = '[Twring message]';

const id = z.string().min(1).max(128);
const base = {
  event_id: id,
  turn_id: id,
  seq: z.number().int().nonnegative().optional(),
};

export const approvalActionSchema = z.enum([
  'edit_files',
  'delete_files',
  'run_command',
  'read_files',
  'fetch_web',
  'other',
]);
export type ApprovalAction = z.infer<typeof approvalActionSchema>;
export const approvalTitleSchema = z
  .string()
  .min(1)
  .refine((title) => Array.from(title).length <= 80);

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}
/** Refused when too long, never cut: nobody may allow a command they could not read in full. */
export const approvalDetailSchema = z
  .string()
  // Not `.max`, which counts an emoji once: the phone's count, `detail_chars`, counts it twice.
  .refine((detail) => detail.length <= MAX_APPROVAL_DETAIL_CHARS, { message: 'detail too long' })
  .refine((detail) => /\S/.test(detail), { message: 'empty detail' })
  .refine((detail) => utf8Bytes(detail) <= MAX_APPROVAL_DETAIL_BYTES, {
    message: 'detail too large',
  });

export const agentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run.started'), ...base, new_session: z.literal(true).optional() }),
  z.object({ type: z.literal('text.start'), ...base, message_id: id }),
  z.object({
    type: z.literal('text.delta'),
    ...base,
    message_id: id,
    delta: z.string().max(MAX_AGENT_DELTA_CHARS),
  }),
  z.object({ type: z.literal('text.end'), ...base, message_id: id }),
  z.object({
    type: z.literal('activity'),
    ...base,
    label: z.string().min(1).max(MAX_ACTIVITY_LABEL_CHARS),
    kind: z.enum(['working', 'searching', 'waiting']).optional(),
  }),
  z.object({
    type: z.literal('tool.start'),
    ...base,
    tool_call_id: id,
    /** Diagnostics only; never shown in the primary call UI (UX_UI_SPEC §12). */
    tool_name: z.string().max(128),
    display_label: z.string().min(1).max(MAX_ACTIVITY_LABEL_CHARS).optional(),
  }),
  z.object({
    type: z.literal('tool.end'),
    ...base,
    tool_call_id: id,
    status: z.enum(['success', 'error', 'cancelled']),
  }),
  z.object({
    type: z.literal('approval.required'),
    ...base,
    approval_id: id,
    action: approvalActionSchema,
    title: approvalTitleSchema,
    description: z.string().max(200).optional(),
    /**
     * The whole text the owner must read before allowing, when it does not fit the card. Only in a
     * typed turn whose `user.turn` had `approval_detail` in `app_features`; anywhere else the
     * request is denied at once.
     */
    detail: approvalDetailSchema.optional(),
    /**
     * How long the agent itself waits for the answer, in seconds, so a chat card never offers Allow
     * for longer than that. Calls ignore it. Only a hint: a value out of range counts as absent
     * instead of failing the turn, as a server that does not know the field would treat it.
     */
    expires_in_s: z
      .number()
      .int()
      .min(MIN_APPROVAL_EXPIRES_IN_S)
      .max(MAX_APPROVAL_EXPIRES_IN_S)
      .optional()
      .catch(undefined),
  }),
  z.object({
    type: z.literal('approval.resolved'),
    ...base,
    approval_id: id,
    decision: z.enum(['approve', 'deny']),
    by: z.enum(['owner', 'timeout', 'cancelled']),
  }),
  /**
   * A question with fixed answers (ADR-074). Only in a typed turn whose `user.turn` had `choices` in
   * `app_features`; anywhere else Twring answers `choice.cancel`. The agent waits for the answer.
   */
  z.object({
    type: z.literal('choice.required'),
    ...base,
    choice_id: id,
    question: choiceQuestionSchema,
    options: choiceOptionsSchema,
    /** Several answers may be picked. */
    multiple: z.boolean().optional(),
    /** The person may answer in their own words. */
    other: z.boolean().optional(),
    /** How long the agent waits, in seconds. A value out of range counts as absent. */
    expires_in_s: z
      .number()
      .int()
      .min(MIN_CHOICE_EXPIRES_IN_S)
      .max(MAX_CHOICE_EXPIRES_IN_S)
      .optional()
      .catch(undefined),
  }),
  /** The agent stopped waiting for this question, with or without an answer. */
  z.object({
    type: z.literal('choice.resolved'),
    ...base,
    choice_id: id,
    outcome: z.enum(['answered', 'cancelled', 'expired']),
  }),
  z.object({
    type: z.literal('error'),
    ...base,
    code: z.string().max(64),
    retryable: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('done'),
    ...base,
    status: z.enum(['completed', 'cancelled', 'failed']),
  }),
  /**
   * A file for the owner, attached to this turn's reply. A server agent gives an
   * https `url` that Twring fetches once (SSRF guard, 10 MB, no redirects); the connector uploads
   * first and gives `file_id`. Exactly one of the two. Calls ignore it.
   */
  z
    .object({
      type: z.literal('file'),
      ...base,
      name: z.string().min(1).max(MAX_FILE_NAME_CHARS),
      mime_type: fileMimeTypeSchema,
      url: z
        .url({ protocol: /^https$/ })
        .max(2048)
        .optional(),
      file_id: fileIdSchema.optional(),
    })
    .refine((event) => (event.url === undefined) !== (event.file_id === undefined), {
      message: 'exactly one of url or file_id',
      path: ['url'],
    }),
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentEventType = AgentEvent['type'];

/**
 * Why the agent failed a turn, as far as Twring may tell the owner (ADR-032 amendment). A closed
 * list: only these values reach the phone or the voice, never an agent's own text.
 */
export const agentFailureReasonSchema = z.enum([
  'sign_in_expired',
  'usage_limit',
  'agent_not_running',
  'computer_offline',
  'provider_error',
]);
export type AgentFailureReason = z.infer<typeof agentFailureReasonSchema>;

/** Codes that mean the same from any agent. */
const FAILURE_REASONS: ReadonlyMap<string, AgentFailureReason> = new Map([
  ['agent_usage_limit', 'usage_limit'],
  ['agent_provider_error', 'provider_error'],
]);
/** Codes whose reason speaks of "your computer": true only when the agent runs on the listener's. */
const COMPUTER_FAILURE_REASONS: ReadonlyMap<string, AgentFailureReason> = new Map([
  ['agent_signed_out', 'sign_in_expired'],
  ['agent_unavailable', 'agent_not_running'],
  ['agent_offline', 'computer_offline'],
  ['connection_lost', 'computer_offline'],
  ['connection_failed', 'computer_offline'],
  ['not_connected', 'computer_offline'],
]);

/**
 * The reason behind a stable failure code (an `error` event's or an adapter's). Undefined for any
 * code that is unknown or could mean two things: then only "something went wrong" is true.
 * `onComputer`: the agent runs on the listener's own computer (`cord-connector`, not one shared with
 * them).
 */
export function agentFailureReason(
  code: string | undefined,
  onComputer: boolean,
): AgentFailureReason | undefined {
  if (code === undefined) return undefined;
  return FAILURE_REASONS.get(code) ?? (onComputer ? COMPUTER_FAILURE_REASONS.get(code) : undefined);
}

/** A committed user turn, sent to the agent exactly once (AGENT_ADAPTER_SPEC §6). */
export interface UserTurn {
  callId: string;
  sessionId: string;
  turnId: string;
  role: 'user';
  text: string;
  /**
   * What Twring tells the agent with this turn, never the person's words (the work list, ADR-084).
   * Only for agents behind a web address: an `openai-chat` one gets it as a system message, the
   * others after the text.
   */
  note?: string;
  /** Absent means a spoken call turn. */
  surface?: 'call' | 'text';
  /** A command sent while another turn of this chat runs (ADR-065); typed turns only. */
  delivery?: 'control';
  /** What the owner's app can show, for an agent that knows it too (`approval_detail`, `choices`). */
  appFeatures?: string[];
  /** Files the owner attached (typed turns only), as signed links. */
  attachments?: TurnAttachment[];
  /** ISO 8601. */
  startedAt: string;
  committedAt: string;
}

/** What an adapter really supports; the UI degrades to match and never pretends (§4). */
export interface AdapterCapabilities {
  streamingText: boolean;
  cancellation: boolean;
  resumableStream: boolean;
  activityEvents: boolean;
  toolEvents: boolean;
  approvals: boolean;
  conversationResume: boolean;
  serverInitiatedCalls: boolean;
}

export type TurnCancelReason = 'superseded' | 'barge_in' | 'call_ended' | 'timeout';
