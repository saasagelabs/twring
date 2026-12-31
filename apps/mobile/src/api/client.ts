import {
  type SealedEnvelopeV1,
  agentListResponseSchema,
  accessResponseSchema,
  approvalDetailResponseSchema,
  agentSchema,
  createAgentResponseSchema,
  createCallResponseSchema,
  connectedAppListResponseSchema,
  ringAnswerResponseSchema,
  type ConnectedApp,
  callFeedbackRequestSchema,
  callFeedbackResponseSchema,
  sendCallTranscriptResponseSchema,
  appFeedbackRequestSchema,
  appFeedbackResponseSchema,
  type CallFeedbackRequest,
  connectionTestResponseSchema,
  connectorListResponseSchema,
  deleteCallHistoryResponseSchema,
  deleteMyDataResponseSchema,
  pairingResponseSchema,
  pairingStatusResponseSchema,
  linkApproveResponseSchema,
  linkRequestDetailsSchema,
  errorResponseSchema,
  speechKeyListResponseSchema,
  type SpeechKeyListResponse,
  type SpeechProvider,
  type ListeningProvider,
  gatewayEndReasonSchema,
  listeningProviderSchema,
  speechProviderSchema,
  voiceIdSchema,
  identityResponseSchema,
  meUsageResponseSchema,
  usernameCheckResponseSchema,
  meNoticeSchema,
  type ServiceNotice,
  memberCodeResponseSchema,
  peopleListResponseSchema,
  serverInfoSchema,
  voiceListResponseSchema,
  threadListResponseSchema,
  messagePageResponseSchema,
  mediaPageResponseSchema,
  type MediaPageResponse,
  starredPageResponseSchema,
  type StarredPageResponse,
  threadMessageSchema,
  newConversationResponseSchema,
  fileUploadResponseSchema,
  type Attachment,
  type Agent,
  type CallHistoryItem,
  type CreateCallResponse,
  type ConnectionTestResponse,
  type Connector,
  languageSettingsSchema,
  type LanguageSettings,
  type SpeakerLanguage,
  type PairingStatusResponse,
  type LinkApproveResponse,
  type LinkRequestDetails,
  type CreateAgentRequest,
  type CreateAgentResponse,
  type DeleteMyDataResponse,
  type ErrorCode,
  type IdentityResponse,
  type MeUsageResponse,
  type UsernameCheckResponse,
  type UsernameRequest,
  type TestRingResponse,
  testRingResponseSchema,
  type ServerInfo,
  type UpdateAgentRequest,
  type VoiceListResponse,
  type ThreadSummary,
  type ThreadMessage,
  deviceRegistrationResponseSchema,
  type DeviceRegistrationResponse,
  type AccessVia,
  type StartTrialRequest,
  taskListResponseSchema,
  type Task,
  agentCommandsResponseSchema,
  type AgentCommand,
  type ChoiceAnswer,
  plannedRingResponseSchema,
  planRingResponseSchema,
  type PlannedRing,
  type PlannedRingResponse,
} from '@twring/contracts';
import { z } from 'zod';

import type { AgentKey } from '../agents/agent-choice';
import { withAuth, type ApiAuth } from '../auth/controller';
import {
  historyResponseSchema,
  inviteListResponseSchema,
  inviteSchema,
  ringSettingsSchema,
  type DeclineRequest,
  type HistoryEntry,
  type Invite,
  type RegisterDeviceRequest,
  type RingSettings,
} from '../ring/protocol';
import { APP_FEATURES_HEADER } from './features';

/** A sealed upload answers with the stored row only: no name, type or Attachment. */
const sealedUploadResponseSchema = z.object({
  file: z.object({ id: z.string().min(1).max(64), size_bytes: z.number().int().nonnegative() }),
});

/** `POST /v1/me/trial` and `POST /v1/me/plan/refresh` answers (gateway billing/routes.ts). */
/**
 * A pairing answer with what this server offers for typing it in: the short address, the agents it
 * is good for, and mailing it. An older or your own server sends none of these, and a malformed one
 * counts as not sent, so pairing itself never fails over an extra.
 */
const appPairingSchema = pairingResponseSchema.extend({
  go_url: z.string().optional().catch(undefined),
  go_agents: z.array(z.string()).max(20).optional().catch(undefined),
  can_email: z.boolean().optional().catch(undefined),
});
export type AppPairing = z.infer<typeof appPairingSchema>;

const trialStartedSchema = z.object({ ends_at: z.string().datetime() });
const planRefreshedSchema = z.object({ refreshed: z.boolean() });

/**
 * Why a Twring API request failed. Carries only the stable code and request id, never server text:
 * user copy comes from `apiErrorCopy`.
 */
/** Longest server sentence shown to a person. */
export const SERVER_MESSAGE_MAX = 200;

export class ApiError extends Error {
  constructor(
    /** `file_missing`: a local file to upload could not be read; resending cannot help. */
    readonly kind:
      'network' | 'timeout' | 'cancelled' | 'http' | 'invalid_response' | 'file_missing',
    readonly code?: ErrorCode,
    readonly requestId?: string,
    /** With `daily_limit_reached`: when today's allowance renews. */
    readonly resetsAt?: Date,
    /** HTTP status of an `http` failure; tells apart codes this build does not know yet. */
    readonly status?: number,
    readonly currentMessage?: ThreadMessage,
    /** The server's own sentence, kept only for the codes in `keepsServerMessage`. */
    readonly serverMessage?: string,
  ) {
    super(`cord api ${kind}${code ? ` ${code}` : ''}`);
    this.name = 'ApiError';
  }
}

export interface TwringApi {
  listConnectedApps(signal?: AbortSignal): Promise<ConnectedApp[]>;
  blockConnectedApp(clientId: string, signal?: AbortSignal): Promise<void>;
  allowConnectedApp(clientId: string, signal?: AbortSignal): Promise<void>;
  agentAvatarUrl(agentId: string): Promise<{ uri: string; headers: Record<string, string> }>;
  setAgentAvatar(agentId: string, fileUri: string, signal?: AbortSignal): Promise<Agent>;
  removeAgentAvatar(agentId: string, signal?: AbortSignal): Promise<Agent>;
  getAccess?(
    signal?: AbortSignal,
    via?: AccessVia,
  ): Promise<{ member: boolean; email?: string; full?: boolean; opensAt?: string }>;
  messageSpeechUrl(
    agentId: string,
    messageId: string,
  ): Promise<{ uri: string; headers: Record<string, string> }>;
  fileSource?(
    agentId: string,
    fileId: string,
  ): Promise<{ uri: string; headers: Record<string, string> }>;
  uploadFile?(
    agentId: string,
    file: { clientId: string; uri: string; name: string; mimeType: string },
    signal?: AbortSignal,
  ): Promise<Attachment>;
  /** A private chat's file (ADR-045): already sealed, sent as raw bytes; the server sees no name or type. */
  uploadSealedFile?(
    agentId: string,
    file: { clientId: string; bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<{ id: string }>;
  listThreads(signal?: AbortSignal): Promise<{
    threads: ThreadSummary[];
    files: boolean;
    /** Only from a server that keeps stars (ADR-076). */
    stars?: true;
  }>;
  listMessages(
    agentId: string,
    options?: { beforeSeq?: number; afterRev?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ messages: ThreadMessage[]; hasMore: boolean }>;
  sendMessage(
    agentId: string,
    message: { clientId: string; text: string; attachmentIds?: string[]; replyTo?: string },
    signal?: AbortSignal,
  ): Promise<ThreadMessage>;
  /** A private chat's message (ADR-044): only the sealed body goes out, never the text. */
  sendSealedMessage?(
    agentId: string,
    message: {
      clientId: string;
      sealed: SealedEnvelopeV1;
      attachmentIds?: string[];
      replyTo?: string;
    },
    signal?: AbortSignal,
  ): Promise<ThreadMessage>;
  /** `PUT /v1/agents/:agentId/private { on: true }`; refusals keep their machine code. */
  setPrivate?(agentId: string, signal?: AbortSignal): Promise<void>;
  /**
   * Whether private chats are on for this account, from `GET /v1/e2e/devices`: 200 is on, any 404
   * is off, anything else (network, 5xx, 429) is unknown and worth asking again later.
   */
  privateChatsStatus?(signal?: AbortSignal): Promise<'on' | 'off' | 'unknown'>;
  /** `GET /v1/e2e/devices`, raw: `e2e/devices.ts` validates it. */
  privateDevices?(signal?: AbortSignal): Promise<unknown>;
  /** `DELETE /v1/e2e/devices/:id`; a device already gone counts as removed. */
  removePrivateDevice?(deviceId: string, signal?: AbortSignal): Promise<void>;
  sendVoiceNote(
    agentId: string,
    clientId: string,
    durationMs: number,
    fileUri: string,
    signal?: AbortSignal,
    replyTo?: string,
    /** The person chose "Send anyway" in a private chat: the server may read this voice note. */
    serverReadable?: boolean,
  ): Promise<ThreadMessage>;
  /** Deletes one message from Twring (the agent may still remember it). Idempotent. */
  deleteMessage?(agentId: string, messageId: string, signal?: AbortSignal): Promise<void>;
  /** Stars (ADR-076): both are safe to repeat, and answer with the message as it then is. */
  starMessage?(agentId: string, messageId: string, signal?: AbortSignal): Promise<ThreadMessage>;
  unstarMessage?(agentId: string, messageId: string, signal?: AbortSignal): Promise<ThreadMessage>;
  /** Starred messages with this agent, the newest star first. */
  listStarred?(
    agentId: string,
    options?: { cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<StarredPageResponse>;
  /** The agent's work list (ADR-064), newest update first; 404 on a server from before it. */
  listTasks?(agentId: string, signal?: AbortSignal): Promise<Task[]>;
  /** Takes one task off the list; one already gone is a success too. */
  deleteTask?(agentId: string, taskId: string, signal?: AbortSignal): Promise<void>;
  /** The ring planned with this agent (ADR-081); undefined when the server has none (404). */
  plannedRing?(agentId: string, signal?: AbortSignal): Promise<PlannedRingResponse | undefined>;
  /** Plans it, or moves the one there is; safe to repeat. */
  planRing?(agentId: string, due: Date, signal?: AbortSignal): Promise<PlannedRing>;
  /** Safe to repeat: nothing planned is a success too. */
  cancelPlannedRing?(agentId: string, signal?: AbortSignal): Promise<void>;
  /** Files sent and received with this agent, newest first. */
  listMedia?(
    agentId: string,
    options?: { cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<MediaPageResponse>;
  stopMessage(agentId: string, messageId: string, signal?: AbortSignal): Promise<ThreadMessage>;
  decideChatApproval(
    agentId: string,
    messageId: string,
    decision: 'approve' | 'deny',
    signal?: AbortSignal,
    /** This phone showed the full text. Only for a card with `detail_chars`. */
    read?: boolean,
  ): Promise<ThreadMessage>;
  /** The full text of a long request (ADR-065), only while its card waits. Never kept. */
  approvalDetail?(agentId: string, messageId: string, signal?: AbortSignal): Promise<string>;
  /** Answers a question with fixed answers (ADR-074); 409 with the card as it is once it ended. */
  answerChoice?(
    agentId: string,
    messageId: string,
    answer: ChoiceAnswer,
    signal?: AbortSignal,
  ): Promise<ThreadMessage>;
  /** The agent's own commands (ADR-074); 404 on a server from before them. */
  listCommands?(agentId: string, signal?: AbortSignal): Promise<AgentCommand[]>;
  /** A private chat's approval (C3 #11): the answer goes sealed, the server only relays it. */
  decideSealedApproval(
    agentId: string,
    messageId: string,
    sealed: SealedEnvelopeV1,
    signal?: AbortSignal,
  ): Promise<ThreadMessage>;
  markRead(agentId: string, seq: number, signal?: AbortSignal): Promise<void>;
  clearChat(agentId: string, signal?: AbortSignal): Promise<{ deleted: number }>;
  newConversation(agentId: string, signal?: AbortSignal): Promise<{ ok: true }>;
  listVoices(signal?: AbortSignal): Promise<VoiceListResponse>;
  listAgents(signal?: AbortSignal): Promise<Agent[]>;
  getAgent(id: string, signal?: AbortSignal): Promise<Agent>;
  createAgent(request: CreateAgentRequest, signal?: AbortSignal): Promise<CreateAgentResponse>;
  updateAgent(id: string, request: UpdateAgentRequest, signal?: AbortSignal): Promise<Agent>;
  deleteAgent(id: string, signal?: AbortSignal): Promise<void>;
  testAgent(id: string, signal?: AbortSignal): Promise<ConnectionTestResponse>;
  /** Completed and failed calls only (what an agent's page lists). */
  callHistory(signal?: AbortSignal): Promise<CallHistoryItem[]>;
  sendCallFeedback(callId: string, body: CallFeedbackRequest, signal?: AbortSignal): Promise<void>;
  /**
   * Puts this call's transcript on its card in the agent's chat (ADR-050). `gone` once the call's
   * words are no longer kept, `private` for a private chat (no transcripts there).
   */
  sendCallTranscript(callId: string, signal?: AbortSignal): Promise<CallTranscriptResult>;
  /** A note from Settings (Send feedback), at any time. */
  sendAppFeedback(note: string, signal?: AbortSignal): Promise<void>;
  /** Calls and missed rings, newest first. */
  history(signal?: AbortSignal): Promise<HistoryEntry[]>;
  /** Removes one Recents entry (a call or a missed ring) by its id. */
  deleteHistoryItem(id: string, signal?: AbortSignal): Promise<void>;
  /** Removes every Recents entry; chats, rings and daily limits are kept. */
  clearHistory(signal?: AbortSignal): Promise<{ deleted: number }>;
  /**
   * Deletes everything Twring keeps for this user and ends their live calls. `account: true` is
   * Delete account: the server also removes the person's place (sign-up record).
   */
  deleteMyData(
    signal?: AbortSignal,
    options?: { account?: boolean },
  ): Promise<DeleteMyDataResponse>;
  /** Ends Sign in with Apple before an Apple account is deleted, with a fresh code from Apple. */
  revokeAppleSignIn?(authorizationCode: string, signal?: AbortSignal): Promise<void>;
  /** Today's calling (UTC day) against the daily allowance. */
  usage(signal?: AbortSignal): Promise<MeUsageResponse>;
  /** The Twring ID and username (ADR-066); servers without them answer 404. */
  identity?(signal?: AbortSignal): Promise<IdentityResponse>;
  checkUsername?(username: string, signal?: AbortSignal): Promise<UsernameCheckResponse>;
  setUsername?(username: string, signal?: AbortSignal): Promise<IdentityResponse>;
  /** The one service banner for the Agents screen, or null; old servers answer 404. */
  notice?(signal?: AbortSignal): Promise<ServiceNotice | null>;
  /** Sends this phone's install id so one phone holds one free account (204; 404 while billing is off). */
  claimDevice(deviceId: string, signal?: AbortSignal): Promise<void>;
  /** Starts the one 7-day trial; 409 trial_unavailable with the reason otherwise. */
  startTrial(deviceId: string, signal?: AbortSignal): Promise<{ ends_at: string }>;
  /** Asks the server to re-read the plan from the store after a purchase. */
  refreshPlan(signal?: AbortSignal): Promise<{ refreshed: boolean }>;
  /** Rings this phone in 5 seconds as "Twring test" (5 a day). */
  requestTestRing(signal?: AbortSignal): Promise<TestRingResponse>;
  /** Self-hosted: this server's name, audio and ring service state. */
  serverInfo(signal?: AbortSignal): Promise<ServerInfo>;
  /** Self-hosted: everyone on the server for an admin, only the caller for a member. */
  listPeople(signal?: AbortSignal): Promise<PeopleList>;
  /** Self-hosted, admins: a one-time code a teammate pairs with. */
  createMemberCode(signal?: AbortSignal): Promise<MemberCode>;
  /** Self-hosted, admins: removes a person (409 `last_admin` for the last admin). */
  removePerson(personId: string, signal?: AbortSignal): Promise<void>;
  /** A one-time code for pairing a computer with `cord-connect` (ADR-023). */
  createPairing(signal?: AbortSignal, agent?: AgentKey): Promise<AppPairing>;
  /** Mails the person their own setup line or message; the address comes from their sign-in. */
  emailPairing(
    pairingId: string,
    request: { line: 'short' | 'long'; agent?: AgentKey },
    signal?: AbortSignal,
  ): Promise<void>;
  getPairing(pairingId: string, signal?: AbortSignal): Promise<PairingStatusResponse>;
  /** A computer asking to be linked, by the code it shows (ADR-025). */
  getLinkRequest(code: string, signal?: AbortSignal): Promise<LinkRequestDetails>;
  approveLink(code: string, signal?: AbortSignal): Promise<LinkApproveResponse>;
  rejectLink(code: string, signal?: AbortSignal): Promise<void>;
  listConnectors(signal?: AbortSignal): Promise<Connector[]>;
  // Incoming agent calls
  registerDevice(
    deviceId: string,
    request: RegisterDeviceRequest,
    signal?: AbortSignal,
  ): Promise<DeviceRegistrationResponse | undefined>;
  unregisterDevice(deviceId: string, signal?: AbortSignal): Promise<void>;
  /** Both providers, each with its saved key's last four characters or null. A 404 means off. */
  listSpeechKeys(signal?: AbortSignal): Promise<SpeechKeyListResponse['providers']>;
  saveSpeechKey(provider: SpeechProvider, key: string, signal?: AbortSignal): Promise<void>;
  removeSpeechKey(provider: SpeechProvider, signal?: AbortSignal): Promise<void>;
  /** The providers plus who listens and whether the person can choose (both keys saved). */
  speechKeyState(signal?: AbortSignal): Promise<SpeechKeyListResponse>;
  /** 400 if that provider has no saved key. */
  setListeningProvider(provider: ListeningProvider, signal?: AbortSignal): Promise<void>;
  ringSettings(signal?: AbortSignal): Promise<RingSettings>;
  /** The language the person speaks; undefined when the server does not have the setting (404). */
  getLanguage?(signal?: AbortSignal): Promise<LanguageSettings | undefined>;
  setLanguage?(language: SpeakerLanguage, signal?: AbortSignal): Promise<LanguageSettings>;
  updateRingSettings(settings: RingSettings, signal?: AbortSignal): Promise<RingSettings>;
  getInvite(inviteId: string, signal?: AbortSignal): Promise<Invite>;
  pendingInvites(signal?: AbortSignal): Promise<Invite[]>;
  /** Same body as `POST /v1/calls`: the call to join. */
  /**
   * `deviceId` is this phone's ring registration id (PUT /v1/me/devices/:deviceId), so the server
   * knows which phone answered. A lost response is retried once with the same body.
   */
  answerInvite(
    inviteId: string,
    options?: { deviceId?: string; signal?: AbortSignal },
  ): Promise<InviteAnswer>;
  declineInvite(inviteId: string, request: DeclineRequest, signal?: AbortSignal): Promise<void>;
  decideApproval(
    callId: string,
    approvalId: string,
    decision: 'approve' | 'deny',
    signal?: AbortSignal,
  ): Promise<void>;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type PeopleList = z.infer<typeof peopleListResponseSchema>['people'];
export type MemberCode = z.infer<typeof memberCodeResponseSchema>;

/** What sending a call's transcript to its chat did. */
export type CallTranscriptResult = 'sent' | 'gone' | 'private';

export type InviteAnswer =
  { mode: 'call'; session: CreateCallResponse } | { mode: 'chat'; agentId: string };

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TwringApiOptions {
  baseUrl: string;
  /** Sent as `x-app-version` ("0.1.0 (12) android"), so ratings and notes name their build. */
  appVersion?: string;
  fetch?: Fetch;
  timers?: TimerApi;
  /** Ordinary requests. */
  timeoutMs?: number;
  /** The connection test runs up to ~20 s on the server. */
  testTimeoutMs?: number;
  /** Signed-in token hooks (ADR-021); absent when sign-in is off (AUTH_MODE=dev gateway). */
  auth?: ApiAuth;
  /** An answered invite's LiveKit URL must be wss:// outside development (like `POST /v1/calls`). */
  requireSecureMedia?: boolean;
  /** A person's own server: requests carrying its token follow no redirect. */
  rejectRedirects?: boolean;
}

export const API_TIMEOUT_MS = 15_000;
export const TEST_TIMEOUT_MS = 30_000;

const systemTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * An older server sends no listening fields: its Deepgram listens and there is no choice. A newer
 * server may list a provider, or a listener, this app does not know: drop that row, and read an
 * unknown listener as Deepgram with no choice, so the screen still works for the known ones.
 */
function withListeningDefaults(body: unknown): unknown {
  if (!isRecord(body)) return body;
  const providers = Array.isArray(body.providers)
    ? body.providers.filter(
        (row: unknown) =>
          !isRecord(row) ||
          typeof row.provider !== 'string' ||
          speechProviderSchema.safeParse(row.provider).success,
      )
    : body.providers;
  const known =
    !('listening' in body) ||
    typeof body.listening !== 'string' ||
    listeningProviderSchema.safeParse(body.listening).success;
  return {
    listening: 'deepgram',
    listening_choice: false,
    ...body,
    providers,
    ...(known ? {} : { listening: 'deepgram', listening_choice: false }),
  };
}

/**
 * Stands in for a saved voice id with a prefix this app does not know (a newer server's voice). It
 * is never offered, so the agent shows "Default voice" and the picker asks for another.
 */
const UNKNOWN_VOICE_ID = 'flux-unavailable-en';

const unknownVoiceId = (id: unknown): boolean =>
  typeof id === 'string' && !voiceIdSchema.safeParse(id).success;

function withKnownVoice(agent: unknown): unknown {
  if (!isRecord(agent) || !unknownVoiceId(agent.voice_id)) return agent;
  return { ...agent, voice_id: UNKNOWN_VOICE_ID };
}

/** A newer server's voices this app cannot use are left out of the offered list. */
function withKnownVoices(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.voices)) return body;
  return {
    ...body,
    voices: body.voices.filter((voice: unknown) => !isRecord(voice) || !unknownVoiceId(voice.id)),
    ...(unknownVoiceId(body.default_voice_id) ? { default_voice_id: UNKNOWN_VOICE_ID } : {}),
  };
}

export function withKnownAgentVoices(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.agents)) return body;
  return { ...body, agents: body.agents.map(withKnownVoice) };
}

/**
 * A newer server can end calls for reasons this app has never heard of (a future voice account).
 * Drop such an `end_reason` so the row still shows, with the generic ended copy, instead of the
 * whole history failing to parse.
 */
function withoutUnknownEndReasons(body: unknown): unknown {
  if (typeof body !== 'object' || body === null) return body;
  const calls = (body as { calls?: unknown }).calls;
  if (!Array.isArray(calls)) return body;
  return {
    ...body,
    calls: calls.map((call: unknown) => {
      if (typeof call !== 'object' || call === null || !('end_reason' in call)) return call;
      if (gatewayEndReasonSchema.safeParse(call.end_reason).success) return call;
      const rest: Record<string, unknown> = { ...call };
      delete rest.end_reason;
      return rest;
    }),
  };
}

/** The auth failure a request ended with, for the refresh-and-retry-once rule. */
/** Server text is kept for the speech key codes (it names the provider) and a self-hosted sign-out. */
/** Plan refusals (ADR-057): the server's sentence says when minutes come back, or why. */
const PLAN_CODES: ReadonlySet<string> = new Set([
  'minutes_used_up',
  'no_minutes',
  'trial_unavailable',
]);

function keepsServerMessage(code: string): boolean {
  return (
    code.startsWith('speech_key_') ||
    code === 'device_removed' ||
    code === 'auth_required' ||
    code === 'unsupported_file_type' ||
    code === 'demo_limit_reached' || // read for which limit it was, never shown
    PLAN_CODES.has(code)
  );
}

function authCodeOf(
  error: unknown,
): 'auth_invalid' | 'auth_required' | 'device_removed' | undefined {
  if (!(error instanceof ApiError) || error.kind !== 'http') return undefined;
  return error.code === 'auth_invalid' ||
    error.code === 'auth_required' ||
    error.code === 'device_removed'
    ? error.code
    : undefined;
}

let onNotInvited: (() => void) | undefined;
export function setNotInvitedHandler(handler: () => void): void {
  onNotInvited = handler;
}

/**
 * "?a=1&b=2", or "" for no parameters. Reads the string, not `size`: the URLSearchParams on
 * phones has no `size`, and checking it dropped every page query.
 */
function queryString(query: URLSearchParams): string {
  const text = query.toString();
  return text ? `?${text}` : '';
}

export function createTwringApi(options: TwringApiOptions): TwringApi {
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timers = options.timers ?? systemTimers;
  const base = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? API_TIMEOUT_MS;
  const testTimeoutMs = options.testTimeoutMs ?? TEST_TIMEOUT_MS;
  const requireSecureMedia = options.requireSecureMedia ?? true;

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  type RequestInit = {
    body?: object;
    rawBody?: Blob | Uint8Array;
    contentType?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Chat calls say what this app can show (see APP_FEATURES_HEADER). */
    features?: boolean;
  };

  function request(method: Method, path: string, init: RequestInit = {}): Promise<unknown> {
    return withAuth(options.auth, (headers) => send(method, path, init, headers), authCodeOf);
  }

  async function send(
    method: Method,
    path: string,
    init: RequestInit,
    authHeaders: Record<string, string>,
  ): Promise<unknown> {
    // One abort for both the caller's cancel and our own deadline, told apart afterwards.
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    if (init.signal?.aborted) throw new ApiError('cancelled');
    init.signal?.addEventListener('abort', onAbort);
    const timer = timers.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, init.timeoutMs ?? timeoutMs);
    const failure = (): ApiError => new ApiError(timedOut ? 'timeout' : 'cancelled');

    try {
      let response: Response;
      try {
        response = await doFetch(`${base}${path}`, {
          method,
          headers: {
            accept: 'application/json',
            ...(options.appVersion !== undefined && { 'x-app-version': options.appVersion }),
            ...(init.features === true && APP_FEATURES_HEADER),
            ...authHeaders,
            ...(init.body !== undefined && { 'content-type': 'application/json' }),
            ...(init.contentType && { 'content-type': init.contentType }),
          },
          ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
          // React Native's fetch sends a typed array as is; the DOM typings only know Blob.
          ...(init.rawBody !== undefined && { body: init.rawBody as Blob }),
          ...(options.rejectRedirects === true && { redirect: 'error' as const }),
          signal: controller.signal,
        });
      } catch {
        throw controller.signal.aborted ? failure() : new ApiError('network');
      }
      if (response.status === 204) return undefined;
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        if (controller.signal.aborted) throw failure();
        throw new ApiError(
          response.ok ? 'invalid_response' : 'http',
          undefined,
          undefined,
          undefined,
          response.ok ? undefined : response.status,
        );
      }
      if (!response.ok) {
        const parsed = errorResponseSchema.safeParse(body);
        if (parsed.success && parsed.data.error.code === 'not_invited') onNotInvited?.();
        throw new ApiError(
          'http',
          parsed.success ? parsed.data.error.code : undefined,
          parsed.success ? parsed.data.error.request_id : undefined,
          parsed.success && parsed.data.error.resets_at !== undefined
            ? new Date(parsed.data.error.resets_at)
            : undefined,
          response.status,
          response.status === 409
            ? z.object({ message: threadMessageSchema }).safeParse(body).data?.message
            : undefined,
          parsed.success && keepsServerMessage(parsed.data.error.code)
            ? parsed.data.error.message.slice(0, SERVER_MESSAGE_MAX)
            : undefined,
        );
      }
      return body;
    } finally {
      timers.clearTimeout(timer);
      init.signal?.removeEventListener('abort', onAbort);
    }
  }

  function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ApiError('invalid_response');
    return parsed.data;
  }

  const agentPath = (id: string) => `/v1/agents/${encodeURIComponent(id)}`;
  const devicePath = (id: string) => `/v1/me/devices/${encodeURIComponent(id)}`;
  const invitePath = (id: string) => `/v1/invites/${encodeURIComponent(id)}`;
  const connectedAppPath = (id: string) => `/v1/me/connected-apps/${encodeURIComponent(id)}`;

  async function star(
    method: 'PUT' | 'DELETE',
    agentId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<ThreadMessage> {
    const path = `${agentPath(agentId)}/messages/${encodeURIComponent(messageId)}/star`;
    return parse(
      z.object({ message: threadMessageSchema }),
      await request(method, path, { signal, features: true }),
    ).message;
  }

  async function history(signal?: AbortSignal): Promise<HistoryEntry[]> {
    const body = await request('GET', '/v1/calls/history', { signal });
    return parse(historyResponseSchema, withoutUnknownEndReasons(body)).calls;
  }

  return {
    async listConnectedApps(signal) {
      return parse(
        connectedAppListResponseSchema,
        await request('GET', '/v1/me/connected-apps', { signal }),
      ).apps;
    },
    async blockConnectedApp(clientId, signal) {
      await request('POST', `${connectedAppPath(clientId)}/block`, { body: {}, signal });
    },
    async allowConnectedApp(clientId, signal) {
      await request('POST', `${connectedAppPath(clientId)}/allow`, { body: {}, signal });
    },
    agentAvatarUrl(agentId) {
      return withAuth(
        options.auth,
        (headers) => Promise.resolve({ uri: `${base}${agentPath(agentId)}/avatar`, headers }),
        authCodeOf,
      );
    },
    async setAgentAvatar(agentId, fileUri, signal) {
      let rawBody: Blob;
      try {
        const response = await doFetch(fileUri, { method: 'GET', signal });
        if (!response.ok) throw new ApiError('network');
        rawBody = new Blob([await response.blob()], { type: 'image/jpeg' });
      } catch {
        throw new ApiError(signal?.aborted ? 'cancelled' : 'file_missing');
      }
      return parse(
        agentSchema,
        withKnownVoice(
          await request('PUT', `${agentPath(agentId)}/avatar`, {
            rawBody,
            contentType: 'image/jpeg',
            signal,
          }),
        ),
      );
    },
    async sendCallFeedback(callId, body, signal) {
      parse(
        callFeedbackResponseSchema,
        await request('POST', `/v1/calls/${encodeURIComponent(callId)}/feedback`, {
          body: callFeedbackRequestSchema.parse(body),
          signal,
        }),
      );
    },
    async sendCallTranscript(callId, signal) {
      try {
        parse(
          sendCallTranscriptResponseSchema,
          await request('POST', `/v1/calls/${encodeURIComponent(callId)}/transcript`, {
            signal,
          }),
        );
        return 'sent';
      } catch (error) {
        if (error instanceof ApiError && error.kind === 'http') {
          if (error.status === 404) return 'gone';
          if (error.status === 409) return 'private';
        }
        throw error;
      }
    },
    async sendAppFeedback(note, signal) {
      parse(
        appFeedbackResponseSchema,
        await request('POST', '/v1/me/feedback', {
          body: appFeedbackRequestSchema.parse({ note }),
          signal,
        }),
      );
    },
    async removeAgentAvatar(agentId, signal) {
      return parse(
        agentSchema,
        withKnownVoice(await request('DELETE', `${agentPath(agentId)}/avatar`, { signal })),
      );
    },
    async getAccess(signal, via = 'app') {
      try {
        const { opens_at: opensAt, ...access } = parse(
          accessResponseSchema,
          await request('GET', `/v1/me/access?via=${via}`, { signal }),
        );
        return { ...access, ...(opensAt !== undefined && { opensAt }) };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === 'not_found') {
          return { member: true };
        }
        throw error;
      }
    },
    messageSpeechUrl(agentId, messageId) {
      return withAuth(
        options.auth,
        (headers) =>
          Promise.resolve({
            uri: `${base}${agentPath(agentId)}/messages/${encodeURIComponent(messageId)}/speech`,
            headers,
          }),
        authCodeOf,
      );
    },
    fileSource(agentId, fileId) {
      return withAuth(
        options.auth,
        (headers) =>
          Promise.resolve({
            uri: `${base}${agentPath(agentId)}/files/${encodeURIComponent(fileId)}`,
            headers,
          }),
        authCodeOf,
      );
    },
    async uploadFile(agentId, file, signal) {
      let rawBody: Blob;
      try {
        const fileResponse = await doFetch(file.uri, { method: 'GET', signal });
        if (!fileResponse.ok) throw new ApiError('network');
        rawBody = new Blob([await fileResponse.blob()], { type: file.mimeType });
      } catch {
        // A file on this phone that cannot be read is not a network failure.
        throw new ApiError(signal?.aborted ? 'cancelled' : 'file_missing');
      }
      const query = new URLSearchParams({ client_id: file.clientId, name: file.name });
      return parse(
        fileUploadResponseSchema,
        await request('POST', `${agentPath(agentId)}/files?${query}`, {
          rawBody,
          contentType: file.mimeType,
          signal,
          timeoutMs: 60_000,
          features: true,
        }),
      ).file;
    },
    async uploadSealedFile(agentId, file, signal) {
      const query = new URLSearchParams({ client_id: file.clientId, sealed: '1' });
      const result = parse(
        sealedUploadResponseSchema,
        await request('POST', `${agentPath(agentId)}/files?${query}`, {
          rawBody: file.bytes,
          contentType: 'application/octet-stream',
          signal,
          timeoutMs: 60_000,
        }),
      );
      return { id: result.file.id };
    },
    async listThreads(signal) {
      const result = parse(
        threadListResponseSchema,
        await request('GET', '/v1/threads', { signal, features: true }),
      );
      return {
        threads: result.threads,
        files: result.files === true,
        ...(result.stars && { stars: true }),
      };
    },
    async listMessages(agentId, options = {}, signal) {
      const query = new URLSearchParams();
      if (options.beforeSeq !== undefined) query.set('before_seq', String(options.beforeSeq));
      if (options.afterRev !== undefined) query.set('after_rev', String(options.afterRev));
      if (options.limit !== undefined) query.set('limit', String(options.limit));
      const suffix = queryString(query);
      const page = parse(
        messagePageResponseSchema,
        await request('GET', `${agentPath(agentId)}/messages${suffix}`, {
          signal,
          features: true,
        }),
      );
      return { messages: page.messages, hasMore: page.has_more };
    },
    async sendMessage(agentId, message, signal) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/messages`, {
          body: {
            client_id: message.clientId,
            text: message.text,
            ...(message.attachmentIds?.length && { attachment_ids: message.attachmentIds }),
            ...(message.replyTo !== undefined && { reply_to: message.replyTo }),
          },
          signal,
          features: true,
        }),
      ).message;
    },
    async sendSealedMessage(agentId, message, signal) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/messages`, {
          body: {
            client_id: message.clientId,
            sealed: message.sealed,
            ...(message.attachmentIds?.length && { attachment_ids: message.attachmentIds }),
            ...(message.replyTo !== undefined && { reply_to: message.replyTo }),
          },
          signal,
          features: true,
        }),
      ).message;
    },
    async setPrivate(agentId, signal) {
      await request('PUT', `${agentPath(agentId)}/private`, {
        body: { on: true },
        signal,
        features: true,
      });
    },
    async privateChatsStatus(signal) {
      try {
        await request('GET', '/v1/e2e/devices', { signal });
        return 'on';
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return 'off';
        return 'unknown';
      }
    },
    async privateDevices(signal) {
      // `notes=1`: each approved phone's trust note too (C3 #11, Task 27).
      return request('GET', '/v1/e2e/devices?notes=1', { signal });
    },
    async removePrivateDevice(deviceId, signal) {
      try {
        await request('DELETE', `/v1/e2e/devices/${encodeURIComponent(deviceId)}`, { signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return;
        throw error;
      }
    },
    async sendVoiceNote(agentId, clientId, durationMs, fileUri, signal, replyTo, serverReadable) {
      let rawBody: Blob;
      try {
        const fileResponse = await doFetch(fileUri, { method: 'GET', signal });
        if (!fileResponse.ok) throw new ApiError('network');
        // Android sends a Blob with its own type and ignores the content-type header, so the
        // type goes on the Blob itself.
        rawBody = new Blob([await fileResponse.blob()], { type: 'audio/mp4' });
      } catch {
        // A file on this phone that cannot be read is not a network failure.
        throw new ApiError(signal?.aborted ? 'cancelled' : 'file_missing');
      }
      const query = new URLSearchParams({ client_id: clientId, duration_ms: String(durationMs) });
      if (replyTo !== undefined) query.set('reply_to', replyTo);
      if (serverReadable === true) query.set('server_readable', '1');
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/voice-notes?${query}`, {
          rawBody,
          contentType: 'audio/mp4',
          signal,
          timeoutMs: 45_000,
          features: true,
        }),
      ).message;
    },
    async stopMessage(agentId, messageId, signal) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request(
          'POST',
          `${agentPath(agentId)}/messages/${encodeURIComponent(messageId)}/stop`,
          { body: {}, signal, features: true },
        ),
      ).message;
    },
    async deleteMessage(agentId, messageId, signal) {
      await request('DELETE', `${agentPath(agentId)}/messages/${encodeURIComponent(messageId)}`, {
        signal,
      });
    },
    async listTasks(agentId, signal) {
      return parse(
        taskListResponseSchema,
        await request('GET', `${agentPath(agentId)}/tasks`, { signal }),
      ).tasks;
    },
    async deleteTask(agentId, taskId, signal) {
      await request('DELETE', `${agentPath(agentId)}/tasks/${encodeURIComponent(taskId)}`, {
        signal,
      });
    },
    async plannedRing(agentId, signal) {
      try {
        return parse(
          plannedRingResponseSchema,
          await request('GET', `${agentPath(agentId)}/planned-ring`, { signal }),
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    async planRing(agentId, due, signal) {
      return parse(
        planRingResponseSchema,
        await request('PUT', `${agentPath(agentId)}/planned-ring`, {
          body: { due_at: due.toISOString() },
          signal,
        }),
      ).planned;
    },
    async cancelPlannedRing(agentId, signal) {
      await request('DELETE', `${agentPath(agentId)}/planned-ring`, { signal });
    },
    starMessage: (agentId, messageId, signal) => star('PUT', agentId, messageId, signal),
    unstarMessage: (agentId, messageId, signal) => star('DELETE', agentId, messageId, signal),
    async listStarred(agentId, options = {}, signal) {
      const query = new URLSearchParams();
      if (options.cursor !== undefined) query.set('cursor', options.cursor);
      if (options.limit !== undefined) query.set('limit', String(options.limit));
      return parse(
        starredPageResponseSchema,
        await request('GET', `${agentPath(agentId)}/starred${queryString(query)}`, {
          signal,
          features: true,
        }),
      );
    },
    async listMedia(agentId, options = {}, signal) {
      const query = new URLSearchParams();
      if (options.cursor !== undefined) query.set('cursor', options.cursor);
      if (options.limit !== undefined) query.set('limit', String(options.limit));
      const suffix = queryString(query);
      return parse(
        mediaPageResponseSchema,
        await request('GET', `${agentPath(agentId)}/media${suffix}`, { signal, features: true }),
      );
    },
    async decideChatApproval(agentId, messageId, decision, signal, read) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/approvals/${encodeURIComponent(messageId)}`, {
          // An older server refuses `read`: it goes only where a card says there is more to read.
          body: { decision, ...(read === true && decision === 'approve' && { read }) },
          signal,
          features: true,
        }),
      ).message;
    },
    async approvalDetail(agentId, messageId, signal) {
      return parse(
        approvalDetailResponseSchema,
        await request(
          'GET',
          `${agentPath(agentId)}/approvals/${encodeURIComponent(messageId)}/detail`,
          { signal, features: true },
        ),
      ).detail;
    },
    async answerChoice(agentId, messageId, answer, signal) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/choices/${encodeURIComponent(messageId)}`, {
          body: answer,
          signal,
          features: true,
        }),
      ).message;
    },
    async listCommands(agentId, signal) {
      return parse(
        agentCommandsResponseSchema,
        await request('GET', `${agentPath(agentId)}/commands`, { signal }),
      ).commands;
    },
    async decideSealedApproval(agentId, messageId, sealed, signal) {
      return parse(
        z.object({ message: threadMessageSchema }),
        await request('POST', `${agentPath(agentId)}/approvals/${encodeURIComponent(messageId)}`, {
          body: { sealed },
          signal,
          features: true,
        }),
      ).message;
    },
    async markRead(agentId, seq, signal) {
      await request('PUT', `${agentPath(agentId)}/read`, { body: { seq }, signal });
    },
    async clearChat(agentId, signal) {
      return parse(
        z.object({ deleted: z.number().int().nonnegative() }),
        await request('DELETE', `${agentPath(agentId)}/messages`, { signal }),
      );
    },
    async newConversation(agentId, signal) {
      return parse(
        newConversationResponseSchema,
        await request('POST', `${agentPath(agentId)}/new-conversation`, { signal }),
      );
    },
    async listVoices(signal) {
      return parse(
        voiceListResponseSchema,
        withKnownVoices(await request('GET', '/v1/voices', { signal })),
      );
    },
    async listAgents(signal) {
      return parse(
        agentListResponseSchema,
        withKnownAgentVoices(await request('GET', '/v1/agents', { signal })),
      ).agents;
    },
    async getAgent(id, signal) {
      return parse(agentSchema, withKnownVoice(await request('GET', agentPath(id), { signal })));
    },
    async createAgent(body, signal) {
      return parse(
        createAgentResponseSchema,
        await request('POST', '/v1/agents', { body, signal }),
      );
    },
    async updateAgent(id, body, signal) {
      return parse(
        agentSchema,
        withKnownVoice(await request('PATCH', agentPath(id), { body, signal })),
      );
    },
    async deleteAgent(id, signal) {
      await request('DELETE', agentPath(id), { signal });
    },
    async testAgent(id, signal) {
      return parse(
        connectionTestResponseSchema,
        await request('POST', `${agentPath(id)}/test`, {
          body: {},
          signal,
          timeoutMs: testTimeoutMs,
        }),
      );
    },
    async callHistory(signal) {
      const entries = await history(signal);
      return entries.flatMap((entry) => (entry.kind === 'missed_invite' ? [] : [entry]));
    },
    history,
    async deleteHistoryItem(id, signal) {
      await request('DELETE', `/v1/calls/history/${encodeURIComponent(id)}`, { signal });
    },
    async clearHistory(signal) {
      return parse(
        deleteCallHistoryResponseSchema,
        await request('DELETE', '/v1/calls/history', { signal }),
      );
    },
    async createPairing(signal, agent) {
      return parse(
        appPairingSchema,
        await request('POST', '/v1/connectors/pairings', {
          body: agent === undefined ? {} : { agent },
          signal,
        }),
      );
    },
    async emailPairing(pairingId, body, signal) {
      await request('POST', `/v1/connectors/pairings/${encodeURIComponent(pairingId)}/email`, {
        body,
        signal,
      });
    },
    async getPairing(pairingId, signal) {
      return parse(
        pairingStatusResponseSchema,
        await request('GET', `/v1/connectors/pairings/${encodeURIComponent(pairingId)}`, {
          signal,
        }),
      );
    },
    async getLinkRequest(code, signal) {
      return parse(
        linkRequestDetailsSchema,
        await request('GET', `/v1/link-requests/${encodeURIComponent(code)}`, { signal }),
      );
    },
    async approveLink(code, signal) {
      return parse(
        linkApproveResponseSchema,
        await request('POST', `/v1/link-requests/${encodeURIComponent(code)}/approve`, {
          body: {},
          signal,
        }),
      );
    },
    async rejectLink(code, signal) {
      await request('POST', `/v1/link-requests/${encodeURIComponent(code)}/reject`, {
        body: {},
        signal,
      });
    },
    async listConnectors(signal) {
      return parse(connectorListResponseSchema, await request('GET', '/v1/connectors', { signal }))
        .connectors;
    },
    async deleteMyData(signal, options) {
      const path = options?.account === true ? '/v1/me/data?scope=account' : '/v1/me/data';
      return parse(deleteMyDataResponseSchema, await request('DELETE', path, { signal }));
    },
    async revokeAppleSignIn(authorizationCode, signal) {
      await request('POST', '/v1/me/apple-revoke', {
        body: { authorization_code: authorizationCode },
        signal,
      });
    },
    async usage(signal) {
      return parse(meUsageResponseSchema, await request('GET', '/v1/me/usage', { signal }));
    },
    async identity(signal) {
      return parse(identityResponseSchema, await request('GET', '/v1/me/identity', { signal }));
    },
    async checkUsername(username, signal) {
      const body: UsernameRequest = { username };
      return parse(
        usernameCheckResponseSchema,
        await request('POST', '/v1/me/username/check', { body, signal }),
      );
    },
    async setUsername(username, signal) {
      const body: UsernameRequest = { username };
      return parse(
        identityResponseSchema,
        await request('PUT', '/v1/me/username', { body, signal }),
      );
    },
    async claimDevice(deviceId, signal) {
      const body: StartTrialRequest = { device_id: deviceId };
      await request('POST', '/v1/me/device', { body, signal });
    },
    async startTrial(deviceId, signal) {
      const body: StartTrialRequest = { device_id: deviceId };
      return parse(trialStartedSchema, await request('POST', '/v1/me/trial', { body, signal }));
    },
    async refreshPlan(signal) {
      return parse(
        planRefreshedSchema,
        await request('POST', '/v1/me/plan/refresh', { body: {}, signal }),
      );
    },
    async notice(signal) {
      return parse(meNoticeSchema, await request('GET', '/v1/me/notice', { signal })).notice;
    },

    async requestTestRing(signal) {
      return parse(
        testRingResponseSchema,
        await request('POST', '/v1/ring/test', { body: {}, signal }),
      );
    },
    async serverInfo(signal) {
      return parse(serverInfoSchema, await request('GET', '/v1/server', { signal }));
    },
    async listPeople(signal) {
      return parse(peopleListResponseSchema, await request('GET', '/v1/people', { signal })).people;
    },
    async createMemberCode(signal) {
      return parse(
        memberCodeResponseSchema,
        await request('POST', '/v1/people/codes', { body: {}, signal }),
      );
    },
    async removePerson(personId, signal) {
      await request('DELETE', `/v1/people/${encodeURIComponent(personId)}`, { signal });
    },
    async registerDevice(deviceId, body, signal) {
      // 204 (no seal key sent, or an older server): nothing to read.
      const answer = await request('PUT', devicePath(deviceId), { body, signal });
      return answer === undefined ? undefined : parse(deviceRegistrationResponseSchema, answer);
    },
    async unregisterDevice(deviceId, signal) {
      await request('DELETE', devicePath(deviceId), { signal });
    },
    async listSpeechKeys(signal) {
      return parse(
        speechKeyListResponseSchema,
        withListeningDefaults(await request('GET', '/v1/me/speech-keys', { signal })),
      ).providers;
    },
    async saveSpeechKey(provider, key, signal) {
      await request('PUT', `/v1/me/speech-keys/${provider}`, { body: { key }, signal });
    },
    async removeSpeechKey(provider, signal) {
      await request('DELETE', `/v1/me/speech-keys/${provider}`, { signal });
    },
    async speechKeyState(signal) {
      return parse(
        speechKeyListResponseSchema,
        withListeningDefaults(await request('GET', '/v1/me/speech-keys', { signal })),
      );
    },
    async setListeningProvider(provider, signal) {
      await request('PUT', '/v1/me/speech-keys/listening', { body: { provider }, signal });
    },
    async ringSettings(signal) {
      return parse(ringSettingsSchema, await request('GET', '/v1/me/ring-settings', { signal }));
    },
    async getLanguage(signal) {
      try {
        return parse(languageSettingsSchema, await request('GET', '/v1/me/language', { signal }));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    async setLanguage(language, signal) {
      const body = languageSettingsSchema.parse({ language });
      return parse(
        languageSettingsSchema,
        await request('PUT', '/v1/me/language', { body, signal }),
      );
    },
    async updateRingSettings(body, signal) {
      return parse(
        ringSettingsSchema,
        await request('PUT', '/v1/me/ring-settings', { body, signal }),
      );
    },
    async getInvite(inviteId, signal) {
      return parse(inviteSchema, await request('GET', invitePath(inviteId), { signal }));
    },
    async pendingInvites(signal) {
      return parse(
        inviteListResponseSchema,
        await request('GET', '/v1/invites?status=pending', { signal }),
      ).invites;
    },
    async answerInvite(inviteId, options = {}) {
      const { deviceId, signal } = options;
      const body = deviceId !== undefined ? { device_id: deviceId } : {};
      const send = () => request('POST', `${invitePath(inviteId)}/answer`, { body, signal });
      let raw;
      try {
        raw = await send();
      } catch (error) {
        // The answer may have reached the server; the same device_id makes the retry safe.
        const lost =
          error instanceof ApiError && (error.kind === 'network' || error.kind === 'timeout');
        if (!lost || signal?.aborted === true) throw error;
        raw = await send();
      }
      const session = parse(ringAnswerResponseSchema, raw);
      if (
        session.mode === 'call' &&
        requireSecureMedia &&
        !session.livekit.url.startsWith('wss://')
      ) {
        throw new ApiError('invalid_response');
      }
      if (session.mode === 'chat') return { mode: 'chat', agentId: session.agent_id };
      return { mode: 'call', session: createCallResponseSchema.parse(session) };
    },
    async declineInvite(inviteId, body, signal) {
      await request('POST', `${invitePath(inviteId)}/decline`, { body, signal });
    },
    async decideApproval(callId, approvalId, decision, signal) {
      await request(
        'POST',
        `/v1/calls/${encodeURIComponent(callId)}/approvals/${encodeURIComponent(approvalId)}`,
        { body: { decision }, signal },
      );
    },
  };
}
