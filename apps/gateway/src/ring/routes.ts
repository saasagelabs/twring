import { TEST_RING_TURN } from '@twring/agent-adapter';
import {
  answeredTurnText,
  CONNECTOR_APPROVAL_MAX_WAIT_S,
  connectorApprovalCreateSchema,
  connectorEndpointUrl,
  connectorTaskQuerySchema,
  connectorTaskUpsertSchema,
  DEMO_AGENT_ID,
  connectorMessageRequestSchema,
  connectorWordsRequestSchema,
  declineRequestSchema,
  deviceIdSchema,
  deviceRegistrationSchema,
  fileUploadResponseSchema,
  MAX_AGENT_KEYTERMS,
  CAN_SEAL_HEADER,
  DELIVERY_WHY_HEADER,
  messageUrgencySchema,
  URGENCY_HEADER,
  fileIdSchema,
  MAX_FILE_BYTES,
  MAX_OPEN_TASKS_PER_AGENT,
  MAX_TASK_NOTE_CHARS,
  MAX_TASK_TITLE_CHARS,
  MAX_SEALED_REPLY_TOTAL_CHARS,
  inviteIdSchema,
  localAgentIdSchema,
  sessionScopeSchema,
  RING_MAX_WAIT_S,
  ringAnswerRequestSchema,
  ringRequestSchema,
  ringSettingsSchema,
  sessionRefSchema,
  stripHangupMarkers,
  threadMessageIdSchema,
  type ConnectorApproval,
  type CreateCallResponse,
  type ConnectorMessageResponse,
  type ConnectorTaskList,
  type ConnectorTaskSaved,
  type ConnectorWordsResponse,
  type DeviceRegistrationResponse,
  type ErrorCode,
  type ErrorResponse,
  type Invite,
  type InviteListResponse,
  type SealedEnvelopeV1,
  type RingResponse,
  type RingSettings,
  type RingStatusResponse,
} from '@twring/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import type { CallStarter } from '../calls/routes';
import { hashConnectorToken } from '../connectors/pairing';
import type { ConnectorRecord } from '../connectors/store';
import { FixedWindowLimiter, ipKey, rateKey } from '../rate-limit';
import {
  parseUploadQuery,
  sealedSizeRefusal,
  sealedUploadBody,
  sendSealedBytes,
} from '../files/sealed';
import type { FileService } from '../files/service';
import { FileStoreError, newId } from '../threads/store';
import type { E2eDeviceStore } from '../e2e/devices-store';
import type { Stores } from '../store/repositories';
import { addAgentWords } from '../agents/words';
import type { SharedAgents } from '../agents/shared';

import { supportsPlanErrors } from '../billing/client-version';
import type { RingRefusal, RingService } from './service';
import { isQuietTurn } from './quiet-turn';
import { isHeld, type InviteRecord, type RingStores } from './store';
import type { DeliveredResult, ThreadService } from '../threads/service';
import { ThreadServiceError } from '../threads/service';

export interface RingRoutesOptions {
  /** Undefined when saved agents are not configured (development without a key): 503. */
  stores: Stores | undefined;
  /** Self-hosted only: results and files from someone's own session on a shared agent. */
  sharedAgents?: SharedAgents;
  ringStores: RingStores;
  service: RingService;
  /** `PUT/DELETE /v1/me/devices/:deviceId` (default on); off on a self-hosted server. */
  pushRegistration?: boolean;
  /**
   * A phone registered (paid plans, ADR-057): the first account on a phone holds its free minutes.
   * Not awaited and must not throw; the registration answers as before.
   */
  deviceRegistered?: (userId: string, deviceId: string) => void;
  threads?: ThreadService;
  files?: FileService;
  /** Paired devices: a sealed post must come from this connector's own computer (ADR-045). */
  e2eDevices?: Pick<E2eDeviceStore, 'list'>;
  /** Starts the answered call with every `POST /v1/calls` rule. Undefined: calling is off (503). */
  startCall: CallStarter | undefined;
  /** Words were added: the owner's live calls pick them up (ADR-042). */
  wordsAdded?: (ownerId: string) => void;
  /**
   * The answer an answered ring's call gave while its caller has not joined (CallRegistry
   * `unjoinedAnswer`), so the phone that answered can repeat a lost answer.
   */
  resumeAnswer?: (userId: string, callId: string) => CreateCallResponse | undefined;
  userFor?: UserResolver;
  /** Connector-token requests per IP per minute (bounds token guessing). */
  connectorRatePerMinute: number;
  /** Phone writes (devices, settings, decline) per client per minute. */
  writeRatePerMinute: number;
  /** Phone and long-poll reads per client per minute. Unlimited when unset. */
  readRatePerMinute?: number;
  now?: () => Date;
}

/**
 * One sealed post is one message: its envelopes share a sender and a seq, a single one carries no
 * chunk or chunk 0 as final, and several are chunks 0..n-1 with only the last final.
 */
/**
 * The answer to a computer's message; `delivery_why` only for a computer that sends
 * `DELIVERY_WHY_HEADER`, `ring` only for one that sent an urgency.
 */
function messageResponse(result: DeliveredResult, wantsWhy: boolean): ConnectorMessageResponse {
  return {
    message_id: result.messageId,
    delivery: result.delivery,
    ...(wantsWhy && result.why !== undefined && { delivery_why: result.why }),
    ...(result.ring !== undefined && { ring: result.ring }),
  };
}

function sealedPostShapeOk(sealed: SealedEnvelopeV1[]): boolean {
  const first = sealed[0];
  if (first === undefined) return false;
  if (sealed.length === 1)
    return first.chunk === undefined || (first.chunk.index === 0 && first.chunk.final);
  const total = sealed.reduce((sum, e) => sum + e.body.length, 0);
  return (
    total <= MAX_SEALED_REPLY_TOTAL_CHARS &&
    sealed.every(
      (e, index) =>
        e.sender_device === first.sender_device &&
        e.sender_seq === first.sender_seq &&
        e.chunk?.index === index &&
        e.chunk.final === (index === sealed.length - 1),
    )
  );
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

/** What the connector prints for each refusal. */
export const REFUSALS: Record<RingRefusal, [number, string]> = {
  agent_not_saved: [
    404,
    "This agent isn't saved in your Twring app yet. In the app choose Add agent, then On my computer, and pick it.",
  ],
  owner_unavailable: [409, "Do Not Disturb or quiet hours is on, so your phone won't ring."],
  owner_busy: [409, "You're on another call right now, so your phone won't ring."],
  no_ring_phone: [409, "Your phone can't ring yet: open Twring on your phone and sign in."],
  no_minutes: [
    409,
    "You have no voice minutes left, so your phone won't ring. Minutes come back with a new month, a plan or a top-up in the Twring app.",
  ],
  ring_pending: [409, 'Your phone is already ringing for another call.'],
  ring_rate_limited: [409, 'This agent has rung 6 times in the last hour. Try again later.'],
};

/** `owner_busy` when the ring is held for after the call (ADR-063). */
const HELD_MESSAGE =
  "You're on another call, so your phone isn't ringing now. Twring will ring it once when that call ends. Don't ring again for this.";
/** `owner_busy` for a ring that is not held: the owner is already with this agent. */
const SAME_AGENT_MESSAGE = "You're on a call with this agent right now, so your phone won't ring.";

const INVITE_NOT_FOUND = 'No such call invite.';
const INVITE_EXPIRED = 'This call already stopped ringing.';
const INVITE_HANDLED = 'This call was already answered or declined.';

const COMPUTER_OFFLINE_NOTE = "Couldn't connect: computer offline";
const REFUSED_NOTES: Partial<Record<ErrorCode, string>> = {
  agent_offline: COMPUTER_OFFLINE_NOTE,
  agent_not_on_computer: COMPUTER_OFFLINE_NOTE,
  daily_limit_reached: "Couldn't connect: daily calling used",
  service_busy: "Couldn't connect: Twring busy today",
  capacity_exceeded: "Couldn't connect: all lines busy",
  call_in_progress: "Couldn't connect: already on a call",
  no_minutes: "Couldn't ring: no voice minutes left",
  // Minutes ran out between the ring and the answer: the call route refuses with this code.
  minutes_used_up: "Couldn't connect: no voice minutes left",
};

/** What the agent hears when its owner answered but the call could not start. */
export function refusedNote(code: ErrorCode): string {
  return REFUSED_NOTES[code] ?? "Couldn't connect the call";
}

/** A connector token: `cct_` + 43 base64url characters (same as the relay socket). */
const CONNECTOR_BEARER = /^Bearer +(cct_[A-Za-z0-9_-]{43})$/i;

/**
 * Rings (ADR-024). The connector side authenticates with the connector token and can only reach
 * its own user's agents and invites; the phone side is signed in and owner-scoped, so another
 * user's invite is the same 404 as an unknown one.
 */
export function registerRingRoutes(app: FastifyInstance, options: RingRoutesOptions): void {
  const { stores, ringStores, service } = options;
  const userFor = options.userFor ?? devUserResolver;
  const now = options.now ?? (() => new Date());
  const connectorLimiter = new FixedWindowLimiter(options.connectorRatePerMinute, 60_000);
  const writeLimiter = new FixedWindowLimiter(options.writeRatePerMinute, 60_000);
  const readLimiter =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);
  const tooMany = (reply: FastifyReply) =>
    sendError(reply, 429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
  const unavailable = (reply: FastifyReply) =>
    sendError(reply, 503, 'service_unavailable', 'Saved agents are not configured on this server.');

  /**
   * The connector a request's token belongs to, or undefined once a 401/429/503 was sent. A sent
   * reply is never returned from this async helper: FastifyReply is a thenable, so awaiting it
   * resolves to undefined and the caller would throw after the response went out.
   */
  const connectorFor = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<ConnectorRecord | undefined> => {
    if (stores === undefined) {
      unavailable(reply);
      return undefined;
    }
    if (!connectorLimiter.tryAcquire(ipKey(request.ip))) {
      tooMany(reply);
      return undefined;
    }
    const header = request.headers.authorization;
    const token =
      typeof header === 'string' && header.length < 256
        ? CONNECTOR_BEARER.exec(header.trim())?.[1]
        : undefined;
    const record =
      token === undefined
        ? undefined
        : await stores.connectors.findByTokenHash(hashConnectorToken(token));
    if (record === undefined) {
      void reply.header('www-authenticate', 'Bearer');
      sendError(
        reply,
        401,
        'connector_invalid',
        'This computer is not paired any more. Pair it again from the Twring app.',
      );
      return undefined;
    }
    return record;
  };

  const statusOf = (invite: InviteRecord): RingStatusResponse => ({
    // A ring held for after the owner's call has not ended: the agent can still cancel it.
    status: isHeld(invite) ? 'pending' : invite.status,
    ...(invite.note !== undefined && { note: invite.note }),
  });

  // Phone: devices

  if (options.pushRegistration !== false) {
    app.put<{ Params: { deviceId: string } }>(
      '/v1/me/devices/:deviceId',
      async (request, reply): Promise<FastifyReply> => {
        if (!writeLimiter.tryAcquire(rateKey(request, userFor))) return tooMany(reply);
        const deviceId = deviceIdSchema.safeParse(request.params.deviceId);
        const body = deviceRegistrationSchema.safeParse(request.body);
        if (!deviceId.success || !body.success) {
          return sendError(reply, 400, 'bad_request', 'The device details are not valid.');
        }
        const serverKey = await ringStores.devices.upsert({
          ...body.data,
          user_id: userFor(request),
          device_id: deviceId.data,
          updated_at: now().toISOString(),
        });
        options.deviceRegistered?.(userFor(request), deviceId.data);
        // A phone that sent a seal key gets this server's key for it (ADR-043 Phase B).
        if (body.data.seal_public_key === undefined) return reply.code(204).send();
        const answer: DeviceRegistrationResponse =
          serverKey === undefined ? {} : { seal_server_public_key: serverKey };
        return reply.code(200).send(answer);
      },
    );

    app.delete<{ Params: { deviceId: string } }>(
      '/v1/me/devices/:deviceId',
      async (request, reply): Promise<FastifyReply> => {
        if (!writeLimiter.tryAcquire(rateKey(request, userFor))) return tooMany(reply);
        if (!deviceIdSchema.safeParse(request.params.deviceId).success) {
          return sendError(reply, 404, 'not_found', 'No such device.');
        }
        const userId = userFor(request);
        const mine = await ringStores.devices.list(userId);
        // Signed out of their last phone, or notifications are off: no message rings any more.
        if (mine.length === 1 && mine[0]!.device_id === request.params.deviceId)
          await options.threads?.endMessageRings(userId);
        const deleted = await ringStores.devices.delete(userId, request.params.deviceId);
        return deleted
          ? reply.code(204).send()
          : sendError(reply, 404, 'not_found', 'No such device.');
      },
    );
  }

  // Phone: ring settings

  app.get('/v1/me/ring-settings', async (request, reply): Promise<RingSettings | FastifyReply> => {
    if (readLimiter !== undefined && !readLimiter.tryAcquire(rateKey(request, userFor)))
      return tooMany(reply);
    return ringStores.settings.get(userFor(request));
  });

  app.put('/v1/me/ring-settings', async (request, reply): Promise<RingSettings | FastifyReply> => {
    if (!writeLimiter.tryAcquire(rateKey(request, userFor))) return tooMany(reply);
    const parsed = ringSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'bad_request', 'The ring settings are not valid.');
    }
    return ringStores.settings.put(userFor(request), parsed.data);
  });

  // Connector: ring, wait, cancel

  const messageLimiter = new FixedWindowLimiter(30, 60_000);
  /**
   * Who a result or file from this computer is for: its owner, or, with a `session_scope` from a
   * shared computer, the person in the owner's space whose session made it. Undefined: refuse (a
   * scope that matches nobody, any scope on a computer that is not shared, or hosted Twring).
   */
  const recipientFor = async (
    connector: ConnectorRecord,
    scope: unknown,
  ): Promise<string | undefined> => {
    if (scope === undefined) return connector.user_id;
    const parsed = sessionScopeSchema.safeParse(scope);
    if (!parsed.success || connector.shared !== true || options.sharedAgents === undefined)
      return undefined;
    return options.sharedAgents.personForScope(connector.user_id, parsed.data);
  };
  const SCOPE_REFUSED = 'That session is not known here.';
  /**
   * True when an unscoped ring or result names a session known to be a team member's: it would
   * reach (and let the owner resume) someone else's conversation.
   */
  const memberSessionUnscoped = (
    connector: ConnectorRecord,
    scope: string | undefined,
    sessionRef: string | undefined,
  ): boolean =>
    scope === undefined &&
    sessionRef !== undefined &&
    connector.scoped_refs?.some((s) => s.ref === sessionRef) === true;
  /** True when a scoped ring or result names a session known to be another member's. */
  const otherMemberSession = (
    connector: ConnectorRecord,
    scope: string | undefined,
    sessionRef: string | undefined,
  ): boolean =>
    scope !== undefined &&
    sessionRef !== undefined &&
    connector.scoped_refs?.some((s) => s.ref === sessionRef && s.scope !== scope) === true;
  /** Remembers which member a scoped session belongs to. */
  const noteScoped = async (
    connector: ConnectorRecord,
    scope: string | undefined,
    sessionRef: string | undefined,
  ): Promise<void> => {
    if (scope === undefined || sessionRef === undefined || stores === undefined) return;
    await stores.connectors.noteScopedRef(connector.id, sessionRef, scope);
  };
  const fileLimiter = new FixedWindowLimiter(30, 60_000);
  // Reads are cheap and bursty (up to 5 files per message, many queued messages on reconnect).
  const fileReadLimiter = new FixedWindowLimiter(120, 60_000);
  if (options.files)
    app.register((filesApp, _opts, done) => {
      filesApp.removeAllContentTypeParsers();
      filesApp.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, next) =>
        next(null, body),
      );
      filesApp.addHook('onRequest', (request, _reply, next) => {
        if (request.headers['content-type']?.trim() === '')
          request.headers['content-type'] = 'application/octet-stream';
        next();
      });
      // The token is checked before the body (up to 10 MB) is read, so a stranger cannot make the
      // gateway buffer files.
      const authenticated = new WeakMap<FastifyRequest, ConnectorRecord>();
      filesApp.addHook('onRequest', async (request, reply) => {
        const found = await connectorFor(request, reply);
        if (!found) return reply;
        authenticated.set(request, found);
        return undefined;
      });
      filesApp.post<{ Querystring: Record<string, unknown> }>(
        '/v1/connectors/files',
        { bodyLimit: MAX_FILE_BYTES + 1024 },
        async (request, reply) => {
          const connector = authenticated.get(request);
          if (!connector) return sendError(reply, 401, 'connector_invalid', 'Pair again.');
          const localAgent = request.query.local_agent;
          const query = parseUploadQuery({
            client_id: request.query.client_id,
            name: request.query.name,
            ...(request.query.sealed !== undefined && { sealed: request.query.sealed }),
          });
          if (!query || !localAgentIdSchema.safeParse(localAgent).success)
            return sendError(reply, 400, 'bad_request', 'Invalid file request.');
          const url = connectorEndpointUrl(connector.id, localAgent as string);
          const agent = (await stores!.agents.list(connector.user_id)).find(
            (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
          );
          if (!agent) return sendError(reply, 404, 'not_found', 'No such saved agent.');
          const recipient = await recipientFor(connector, request.query.session_scope);
          if (recipient === undefined) return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
          const privateChat = await options.files!.store.isPrivate(recipient, agent.id);
          if (query.sealed && !privateChat)
            return sendError(reply, 409, 'not_private', 'This chat is not private.');
          // A computer that can seal must not leave plain bytes in a private chat: it seals the
          // file and uploads it again (ADR-045). Older connectors send no mark and are served.
          if (!query.sealed && privateChat && request.headers[CAN_SEAL_HEADER] === '1')
            return sendError(reply, 409, 'seal_required', 'This chat is private: seal the file.');
          if (!fileLimiter.tryAcquire(connector.id)) return tooMany(reply);
          const refusal = query.sealed ? sealedSizeRefusal(request.body) : undefined;
          if (refusal) return sendError(reply, refusal.status, refusal.code, refusal.message);
          if (!Buffer.isBuffer(request.body) || request.body.length === 0)
            return sendError(reply, 400, 'bad_request', 'File is empty.');
          if (!query.sealed && request.body.length > MAX_FILE_BYTES)
            return sendError(reply, 413, 'file_too_large', 'The file is too large.');
          const checked = query.sealed
            ? undefined
            : options.files!.check(request.body, request.headers['content-type'], query.name);
          if (checked?.refusal !== undefined)
            return sendError(reply, 415, 'unsupported_file_type', checked.refusal);
          const type = checked?.type;
          try {
            const result = await options.files!.upload({
              userId: recipient,
              agentId: agent.id,
              clientId: query.client_id,
              name: query.name,
              bytes: request.body,
              direction: 'agent',
              ...(type
                ? {
                    mimeType: type.mimeType,
                    ...('width' in type && { width: type.width }),
                    ...('height' in type && { height: type.height }),
                  }
                : { sealed: true as const }),
            });
            return reply.code(result.created ? 201 : 200).send(
              query.sealed
                ? sealedUploadBody(result.file)
                : fileUploadResponseSchema.parse({
                    file: options.files!.store.attachment(result.file),
                  }),
            );
          } catch (cause) {
            if (cause instanceof FileStoreError)
              return cause.code === 'storage_full'
                ? sendError(reply, 507, 'storage_full', 'Storage is full.')
                : cause.code === 'bad_attachment'
                  ? sendError(reply, 400, 'bad_request', 'Invalid file request.')
                  : sendError(reply, 429, 'files_daily_limit', 'Daily file limit reached.');
            throw cause;
          }
        },
      );
      // The computer reads a phone's sealed blob for its own agent (ADR-045): only one attached to
      // a sealed message in that agent's private chat, sent by the phone.
      filesApp.get<{ Params: { fileId: string }; Querystring: Record<string, unknown> }>(
        '/v1/connectors/files/:fileId',
        async (request, reply) => {
          const connector = authenticated.get(request);
          if (!connector) return sendError(reply, 401, 'connector_invalid', 'Pair again.');
          const localAgent = request.query.local_agent;
          if (
            !fileIdSchema.safeParse(request.params.fileId).success ||
            !localAgentIdSchema.safeParse(localAgent).success
          )
            return sendError(reply, 400, 'bad_request', 'Invalid file request.');
          const url = connectorEndpointUrl(connector.id, localAgent as string);
          const agent = (await stores!.agents.list(connector.user_id)).find(
            (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
          );
          const recipient = await recipientFor(connector, request.query.session_scope);
          if (!agent || recipient === undefined)
            return sendError(reply, 404, 'not_found', 'File not found.');
          if (!fileReadLimiter.tryAcquire(connector.id)) return tooMany(reply);
          const file = options.files!.store.findReadableSealedFile(
            recipient,
            agent.id,
            request.params.fileId,
            'owner',
          );
          if (!file) return sendError(reply, 404, 'not_found', 'File not found.');
          try {
            return sendSealedBytes(reply, await options.files!.bytes(file));
          } catch {
            return sendError(reply, 404, 'not_found', 'File not found.');
          }
        },
      );
      done();
    });
  app.post(
    '/v1/connectors/messages',
    async (request, reply): Promise<ConnectorMessageResponse | FastifyReply> => {
      const connector = await connectorFor(request, reply);
      if (connector === undefined) return reply;
      if (options.threads === undefined)
        return sendError(reply, 404, 'not_found', 'Messages are unavailable.');
      if (!messageLimiter.tryAcquire(connector.id)) return tooMany(reply);
      const parsed = connectorMessageRequestSchema.safeParse(request.body);
      const key = request.headers['idempotency-key'];
      if (!parsed.success || typeof key !== 'string' || !/^[\x20-\x7e]{1,128}$/.test(key))
        return sendError(reply, 400, 'bad_request', 'The message or Idempotency-Key is invalid.');
      const url = connectorEndpointUrl(connector.id, parsed.data.local_agent);
      const agent = (await stores!.agents.list(connector.user_id)).find(
        (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
      );
      if (agent === undefined) return sendError(reply, 404, 'not_found', 'No such saved agent.');
      const recipient = await recipientFor(connector, parsed.data.session_scope);
      if (recipient === undefined) return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
      if (
        memberSessionUnscoped(connector, parsed.data.session_scope, parsed.data.session_ref) ||
        otherMemberSession(connector, parsed.data.session_scope, parsed.data.session_ref)
      )
        return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
      // Accepted, so the computer does not send it again, and kept nowhere.
      if (isQuietTurn(parsed.data.turn_id)) {
        request.log.info({ event: 'quiet_result_dropped', connector_id: connector.id });
        return messageResponse(
          { messageId: newId('msg'), delivery: 'none', created: false },
          false,
        );
      }
      const target = {
        connectorId: connector.id,
        localAgent: parsed.data.local_agent,
        agentName: agent.name,
      };
      // A word this server does not know is no urgency at all: the message is a plain one.
      const urgency = messageUrgencySchema.safeParse(request.headers[URGENCY_HEADER]).data;
      if (parsed.data.file_ids && !options.files)
        return sendError(reply, 400, 'bad_request', 'Files are unavailable.');
      // A private chat's message from a computer that can seal must arrive sealed (ADR-045). The
      // refusal comes before anything is stored or noted. Older connectors send no mark.
      const privateChat = await options.threads.isPrivate(recipient, agent.id);
      if (parsed.data.sealed === undefined) {
        if (privateChat && request.headers[CAN_SEAL_HEADER] === '1')
          return sendError(reply, 409, 'seal_required', 'This chat is private: seal the message.');
      } else {
        if (!privateChat) return sendError(reply, 409, 'not_private', 'This chat is not private.');
        const computers = new Set(
          (options.e2eDevices?.list(recipient) ?? [])
            .filter((d) => d.kind === 'computer' && d.connector_id === connector.id)
            .map((d) => d.id),
        );
        if (!parsed.data.sealed.every((e) => computers.has(e.sender_device)))
          return sendError(reply, 403, 'wrong_device', 'This message is not from this computer.');
        if (!sealedPostShapeOk(parsed.data.sealed))
          return sendError(reply, 400, 'bad_request', 'The message is invalid.');
      }
      await noteScoped(connector, parsed.data.session_scope, parsed.data.session_ref);
      if (parsed.data.sealed !== undefined) {
        let sealedResult;
        try {
          sealedResult = await options.threads.deliverSealedResult(recipient, agent.id, {
            sealed: parsed.data.sealed,
            ...(parsed.data.file_ids && { fileIds: parsed.data.file_ids }),
            origin: parsed.data.origin,
            ...(parsed.data.session_ref !== undefined && { sessionRef: parsed.data.session_ref }),
            idempotencyKey: key,
            ring: parsed.data.origin === 'call_turn',
            ...(urgency !== undefined && { urgency }),
            target,
          });
        } catch (cause) {
          if (cause instanceof FileStoreError && cause.code === 'bad_attachment')
            return sendError(reply, 400, 'bad_request', 'Invalid file attachment.');
          throw cause;
        }
        void reply.code(sealedResult.created ? 201 : 200);
        return messageResponse(sealedResult, request.headers[DELIVERY_WHY_HEADER] === '1');
      }
      // A call reply can end with the agent's hang-up marker; it is never shown.
      const text = stripHangupMarkers(parsed.data.text ?? '');
      if (text === '' && !parsed.data.file_ids?.length)
        return sendError(reply, 400, 'bad_request', 'The message is empty.');
      let result;
      try {
        result = await options.threads.deliverResult(recipient, agent.id, {
          text,
          ...(parsed.data.file_ids && { fileIds: parsed.data.file_ids }),
          origin: parsed.data.origin,
          ...(parsed.data.turn_id !== undefined && { turnId: parsed.data.turn_id }),
          ...(parsed.data.session_ref !== undefined && { sessionRef: parsed.data.session_ref }),
          idempotencyKey: key,
          ...(urgency !== undefined && { urgency }),
          target,
        });
      } catch (cause) {
        if (cause instanceof FileStoreError && cause.code === 'bad_attachment')
          return sendError(reply, 400, 'bad_request', 'Invalid file attachment.');
        throw cause;
      }
      void reply.code(result.created ? 201 : 200);
      return messageResponse(result, request.headers[DELIVERY_WHY_HEADER] === '1');
    },
  );

  app.post('/v1/connectors/ring', async (request, reply): Promise<RingResponse | FastifyReply> => {
    const connector = await connectorFor(request, reply);
    if (connector === undefined) return reply;
    if (stores === undefined) return unavailable(reply);
    const parsed = ringRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'bad_request',
        'The ring is not valid. The reason must be 1 to 140 characters.',
      );
    }
    // A team member's session rings that person, never the owner.
    const recipient = await recipientFor(connector, parsed.data.session_scope);
    if (recipient === undefined) return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
    if (
      memberSessionUnscoped(connector, parsed.data.session_scope, parsed.data.session_ref) ||
      otherMemberSession(connector, parsed.data.session_scope, parsed.data.session_ref)
    )
      return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
    await noteScoped(connector, parsed.data.session_scope, parsed.data.session_ref);
    const url = connectorEndpointUrl(connector.id, parsed.data.local_agent);
    const agent = (await stores.agents.list(connector.user_id)).find(
      (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
    );
    const result =
      agent === undefined
        ? { refused: 'agent_not_saved' as const }
        : await service.ring({
            userId: recipient,
            connectorId: connector.id,
            localAgent: parsed.data.local_agent,
            agentId: agent.id,
            agentName: agent.name,
            reason: parsed.data.reason,
            ...(parsed.data.session_ref !== undefined && { sessionRef: parsed.data.session_ref }),
            hold: true,
          });
    if ('refused' in result) {
      if ('held' in result && result.held !== undefined) {
        // Installed connectors and the Hermes plugin take any 2xx as "ringing" and know no other
        // code, so a held ring stays the 409 they already handle.
        const body: ErrorResponse = {
          error: {
            code: 'owner_busy',
            message: HELD_MESSAGE,
            request_id: request.id,
            held_invite_id: result.held.id,
          },
        };
        return reply.code(409).send(body);
      }
      if (result.refused === 'owner_busy') {
        return sendError(reply, 409, 'owner_busy', SAME_AGENT_MESSAGE);
      }
      const [status, message] = REFUSALS[result.refused];
      // Old connectors know no `no_minutes` and would print only "HTTP 409": they get the
      // owner_unavailable code with the no-minutes message (ADR-057).
      const code =
        result.refused === 'no_minutes' && !supportsPlanErrors(request, {})
          ? 'owner_unavailable'
          : result.refused;
      return sendError(reply, status, code, message);
    }
    void reply.code(201);
    return { invite_id: result.invite.id, expires_at: result.invite.expires_at };
  });

  // An agent teaches its calls words to hear right (names, projects, places): added after the
  // owner's own on the Words page, once each, up to the list's limit.
  app.post(
    '/v1/connectors/words',
    async (request, reply): Promise<ConnectorWordsResponse | FastifyReply> => {
      const connector = await connectorFor(request, reply);
      if (connector === undefined) return reply;
      if (stores === undefined) return unavailable(reply);
      const parsed = connectorWordsRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(
          reply,
          400,
          'bad_request',
          `Send 1 to ${MAX_AGENT_KEYTERMS} words or short phrases, each at most 50 characters.`,
        );
      }
      const recipient = await recipientFor(connector, parsed.data.session_scope);
      if (recipient === undefined) return sendError(reply, 400, 'bad_request', SCOPE_REFUSED);
      const url = connectorEndpointUrl(connector.id, parsed.data.local_agent);
      const added = await addAgentWords(
        stores.agents,
        connector.user_id,
        async () =>
          (await stores.agents.list(connector.user_id)).find(
            (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
          ),
        parsed.data.words,
        now(),
        // A team member's session teaches that person's own list.
        recipient === connector.user_id ? undefined : recipient,
      );
      if (added.ok) {
        options.wordsAdded?.(connector.user_id);
        return { words: added.words, not_added: added.notAdded };
      }
      if (added.reason === 'not_found') {
        const [status, message] = REFUSALS.agent_not_saved;
        return sendError(reply, status, 'agent_not_saved', message);
      }
      return sendError(
        reply,
        503,
        'service_unavailable',
        'The word list is changing right now. Try again.',
      );
    },
  );

  app.get<{
    Params: { inviteId: string };
    Querystring: { wait?: string; session_scope?: string };
  }>(
    '/v1/connectors/ring/:inviteId',
    async (request, reply): Promise<RingStatusResponse | FastifyReply> => {
      // Listen before any await: a client that leaves during auth must not hold a waiter.
      const gone = new AbortController();
      const onClose = () => gone.abort();
      reply.raw.once('close', onClose);
      try {
        const connector = await connectorFor(request, reply);
        if (connector === undefined) return reply;
        if (!inviteIdSchema.safeParse(request.params.inviteId).success) {
          return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
        }
        const requested = Number.parseInt(request.query.wait ?? '0', 10);
        const waitS = Number.isFinite(requested)
          ? Math.min(Math.max(requested, 0), RING_MAX_WAIT_S)
          : 0;
        // A team member's ring is theirs: looked up under them.
        const recipient = await recipientFor(connector, request.query.session_scope);
        if (recipient === undefined) return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
        const invite = await service.waitForOutcome(
          recipient,
          request.params.inviteId,
          waitS * 1000,
          gone.signal,
        );
        return invite === undefined
          ? sendError(reply, 404, 'not_found', INVITE_NOT_FOUND)
          : statusOf(invite);
      } finally {
        reply.raw.off('close', onClose);
      }
    },
  );

  app.delete<{ Params: { inviteId: string }; Querystring: { session_scope?: string } }>(
    '/v1/connectors/ring/:inviteId',
    async (request, reply): Promise<RingStatusResponse | FastifyReply> => {
      const connector = await connectorFor(request, reply);
      if (connector === undefined) return reply;
      const recipient = await recipientFor(connector, request.query.session_scope);
      const invite =
        recipient !== undefined && inviteIdSchema.safeParse(request.params.inviteId).success
          ? await service.cancel(recipient, request.params.inviteId)
          : undefined;
      return invite === undefined
        ? sendError(reply, 404, 'not_found', INVITE_NOT_FOUND)
        : statusOf(invite);
    },
  );

  /** The owner's own (not shared) computer, or undefined once a refusal was sent. */
  const ownComputer =
    (limiter: FixedWindowLimiter, words: { unavailable: string; shared: string }) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<ConnectorRecord | undefined> => {
      const connector = await connectorFor(request, reply);
      if (connector === undefined) return undefined;
      if (options.threads === undefined) {
        sendError(reply, 404, 'not_found', words.unavailable);
        return undefined;
      }
      if (!limiter.tryAcquire(connector.id)) {
        tooMany(reply);
        return undefined;
      }
      if (connector.shared === true) {
        sendError(reply, 403, 'session_scoped', words.shared);
        return undefined;
      }
      return connector;
    };

  // Connector: approvals outside a call (ADR-047). The owner's own computers only.

  const APPROVAL_NOT_FOUND = 'No such approval.';
  /** Room for the longest `detail`, whose JSON may write every character as a `\\u` escape. */
  const APPROVAL_BODY_LIMIT = 128 * 1024;
  const approvalComputer = ownComputer(new FixedWindowLimiter(30, 60_000), {
    unavailable: 'Approvals are unavailable.',
    shared: "A shared computer can't ask for approvals.",
  });

  app.post(
    '/v1/connectors/approvals',
    { bodyLimit: APPROVAL_BODY_LIMIT },
    async (request, reply): Promise<ConnectorApproval | FastifyReply> => {
      const connector = await approvalComputer(request, reply);
      if (connector === undefined) return reply;
      const parsed = connectorApprovalCreateSchema.safeParse(request.body);
      const key = request.headers['idempotency-key'];
      if (!parsed.success || key !== parsed.data.request_id)
        return sendError(reply, 400, 'bad_request', 'The approval or Idempotency-Key is invalid.');
      const url = connectorEndpointUrl(connector.id, parsed.data.local_agent);
      const agent = (await stores!.agents.list(connector.user_id)).find(
        (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
      );
      if (agent === undefined) {
        const [status, message] = REFUSALS.agent_not_saved;
        return sendError(reply, status, 'agent_not_saved', message);
      }
      try {
        const result = await options.threads!.createConnectorApproval(connector.user_id, agent.id, {
          connectorId: connector.id,
          agentName: agent.name,
          requestId: parsed.data.request_id,
          title: parsed.data.title,
          description: parsed.data.description,
          ...(parsed.data.detail !== undefined && { detail: parsed.data.detail }),
          ...(parsed.data.origin_label !== undefined && { originLabel: parsed.data.origin_label }),
          expiresInS: parsed.data.expires_in_s,
        });
        void reply.code(result.created ? 201 : 200);
        return result.approval;
      } catch (cause) {
        if (cause instanceof ThreadServiceError && cause.code === 'private_thread')
          return sendError(
            reply,
            409,
            'approval_private_chat',
            'This chat is private, so approvals stay on the computer.',
          );
        if (cause instanceof ThreadServiceError && cause.code === 'app_update_needed')
          return sendError(
            reply,
            409,
            'approval_needs_app_update',
            "The owner's app can't show a request this long. Ask on the computer.",
          );
        if (cause instanceof ThreadServiceError && cause.code === 'approvals_full')
          return sendError(reply, 409, 'approvals_full', 'Three approvals are already waiting.');
        if (cause instanceof ThreadServiceError && cause.code === 'idempotency_conflict')
          return sendError(
            reply,
            409,
            'invalid_request',
            'This request_id was already used for a different approval.',
          );
        throw cause;
      }
    },
  );

  app.get<{ Params: { approvalId: string }; Querystring: { wait?: string } }>(
    '/v1/connectors/approvals/:approvalId',
    async (request, reply): Promise<ConnectorApproval | FastifyReply> => {
      // Listen before any await: a client that leaves during auth must not hold a waiter.
      const gone = new AbortController();
      const onClose = () => gone.abort();
      reply.raw.once('close', onClose);
      try {
        const connector = await approvalComputer(request, reply);
        if (connector === undefined) return reply;
        if (!threadMessageIdSchema.safeParse(request.params.approvalId).success)
          return sendError(reply, 404, 'not_found', APPROVAL_NOT_FOUND);
        const requested = Number.parseInt(request.query.wait ?? '0', 10);
        const waitS = Number.isFinite(requested)
          ? Math.min(Math.max(requested, 0), CONNECTOR_APPROVAL_MAX_WAIT_S)
          : 0;
        const approval = await options.threads!.getConnectorApproval(
          connector.user_id,
          connector.id,
          request.params.approvalId,
          waitS * 1000,
          gone.signal,
        );
        return approval ?? sendError(reply, 404, 'not_found', APPROVAL_NOT_FOUND);
      } finally {
        reply.raw.off('close', onClose);
      }
    },
  );

  app.delete<{ Params: { approvalId: string } }>(
    '/v1/connectors/approvals/:approvalId',
    async (request, reply): Promise<FastifyReply> => {
      const connector = await approvalComputer(request, reply);
      if (connector === undefined) return reply;
      const approval = threadMessageIdSchema.safeParse(request.params.approvalId).success
        ? await options.threads!.cancelConnectorApproval(
            connector.user_id,
            connector.id,
            request.params.approvalId,
          )
        : undefined;
      return approval === undefined
        ? sendError(reply, 404, 'not_found', APPROVAL_NOT_FOUND)
        : reply.code(204).send();
    },
  );

  // Connector: the agent's work list (ADR-064). The owner's own computers only.

  const taskComputer = ownComputer(new FixedWindowLimiter(30, 60_000), {
    unavailable: 'The work list is unavailable.',
    shared: "A shared computer can't keep a work list.",
  });
  /** The saved agent a computer's local agent is, or undefined once the refusal was sent. */
  const taskAgent = async (connector: ConnectorRecord, localAgent: string, reply: FastifyReply) => {
    const url = connectorEndpointUrl(connector.id, localAgent);
    const agent = (await stores!.agents.list(connector.user_id)).find(
      (a) => a.protocol === 'cord-connector' && a.endpoint_url === url,
    );
    if (agent === undefined) {
      const [status, message] = REFUSALS.agent_not_saved;
      sendError(reply, status, 'agent_not_saved', message);
    }
    return agent;
  };
  const taskFailure = (reply: FastifyReply, cause: unknown): FastifyReply => {
    if (cause instanceof ThreadServiceError) {
      if (cause.code === 'private_thread')
        return sendError(
          reply,
          409,
          'private_chat',
          'This chat is private, so its work list stays on the computer.',
        );
      if (cause.code === 'tasks_full')
        return sendError(
          reply,
          409,
          'tasks_full',
          `${MAX_OPEN_TASKS_PER_AGENT} tasks are already open. Mark finished ones done or stopped first.`,
        );
      if (cause.code === 'agent_not_found') {
        const [status, message] = REFUSALS.agent_not_saved;
        return sendError(reply, status, 'agent_not_saved', message);
      }
      if (cause.code === 'task_not_found')
        return sendError(
          reply,
          404,
          'task_not_found',
          'No task with this key is on the list. Send a title to add it.',
        );
    }
    throw cause;
  };

  app.post(
    '/v1/connectors/tasks',
    { bodyLimit: 32 * 1024 },
    async (request, reply): Promise<ConnectorTaskSaved | FastifyReply> => {
      const connector = await taskComputer(request, reply);
      if (connector === undefined) return reply;
      const parsed = connectorTaskUpsertSchema.safeParse(request.body);
      if (!parsed.success)
        return sendError(
          reply,
          400,
          'bad_request',
          // The field's name helps whoever writes the agent; its value may be the owner's words.
          `The task is not valid (${parsed.error.issues[0]?.path.join('.') || 'unknown field or no object'}). The title is 1 to ${MAX_TASK_TITLE_CHARS} characters and the note at most ${MAX_TASK_NOTE_CHARS}.`,
        );
      const { local_agent: localAgent, ...task } = parsed.data;
      const agent = await taskAgent(connector, localAgent, reply);
      if (agent === undefined) return reply;
      try {
        const saved = await options.threads!.saveTask(connector.user_id, agent.id, task);
        void reply.code(saved.created ? 201 : 200);
        return saved;
      } catch (cause) {
        return taskFailure(reply, cause);
      }
    },
  );

  app.get(
    '/v1/connectors/tasks',
    async (request, reply): Promise<ConnectorTaskList | FastifyReply> => {
      const connector = await taskComputer(request, reply);
      if (connector === undefined) return reply;
      const query = connectorTaskQuerySchema.safeParse(request.query);
      if (!query.success) return sendError(reply, 400, 'bad_request', 'Name one local agent.');
      const agent = await taskAgent(connector, query.data.local_agent, reply);
      if (agent === undefined) return reply;
      try {
        return await options.threads!.openTasks(connector.user_id, agent.id);
      } catch (cause) {
        return taskFailure(reply, cause);
      }
    },
  );

  // Phone: invites

  app.get<{ Querystring: { status?: string } }>(
    '/v1/invites',
    async (request, reply): Promise<InviteListResponse | FastifyReply> => {
      if (readLimiter !== undefined && !readLimiter.tryAcquire(rateKey(request, userFor)))
        return tooMany(reply);
      if (request.query.status !== undefined && request.query.status !== 'pending') {
        return sendError(reply, 400, 'bad_request', 'Only status=pending is supported.');
      }
      const invites = await service.listPending(userFor(request));
      return { invites: invites.map((invite) => service.toInvite(invite)) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/invites/:id',
    async (request, reply): Promise<Invite | FastifyReply> => {
      if (readLimiter !== undefined && !readLimiter.tryAcquire(rateKey(request, userFor)))
        return tooMany(reply);
      const invite = inviteIdSchema.safeParse(request.params.id).success
        ? await service.get(userFor(request), request.params.id)
        : undefined;
      // A held ring is not on any phone yet.
      return invite === undefined || isHeld(invite)
        ? sendError(reply, 404, 'not_found', INVITE_NOT_FOUND)
        : service.toInvite(invite);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/invites/:id/answer',
    async (
      request,
      reply,
    ): Promise<
      (CreateCallResponse & { mode: 'call' }) | { mode: 'chat'; agent_id: string } | FastifyReply
    > => {
      if (options.startCall === undefined) {
        const invite = await service.get(userFor(request), request.params.id);
        if (invite?.connector_id !== undefined) {
          return sendError(
            reply,
            503,
            'service_unavailable',
            'Calling is not configured on this server.',
          );
        }
      }
      if (!inviteIdSchema.safeParse(request.params.id).success) {
        return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
      }
      const body = ringAnswerRequestSchema.safeParse(request.body ?? {});
      if (!body.success) return sendError(reply, 400, 'bad_request', 'Invalid answer.');
      const deviceId = body.data.device_id;
      const userId = userFor(request);
      const claim = await service.claimAnswer(userId, request.params.id, deviceId);
      switch (claim.kind) {
        case 'not_found':
          return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
        case 'expired':
          return sendError(reply, 410, 'invite_expired', INVITE_EXPIRED);
        case 'handled':
          return sendError(reply, 409, 'invite_already_handled', INVITE_HANDLED);
        case 'repeat': {
          // The same phone answered again: its first response was lost. Until the caller joins,
          // it gets the same call; after that the answer was handled.
          const answer = options.resumeAnswer?.(userId, claim.callId);
          if (answer === undefined)
            return sendError(reply, 409, 'invite_already_handled', INVITE_HANDLED);
          request.log.info({ event: 'ring_answer_repeated', invite_id: claim.invite.id });
          return { ...answer, mode: 'call' };
        }
        case 'repeat_chat':
          request.log.info({ event: 'ring_answer_repeated', invite_id: claim.invite.id });
          return { mode: 'chat', agent_id: claim.invite.agent_id };
        case 'claimed':
          break;
      }
      const { invite } = claim;
      // A test ring (POST /v1/ring/test) is answered as a call to the demo line, not a chat. Only
      // that route can create an invite for the demo line (RingService refuses it for any agent).
      const testRing = invite.agent_id === DEMO_AGENT_ID;
      if (invite.connector_id === undefined && !testRing) {
        let answered = false;
        try {
          if (options.threads === undefined)
            return sendError(reply, 503, 'service_unavailable', 'Chat is unavailable.');
          // A reason that is only the hang-up marker would be an empty message.
          if (invite.message_id === undefined && stripHangupMarkers(invite.reason) !== '') {
            await options.threads.deliverResult(invite.user_id, invite.agent_id, {
              text: invite.reason,
              origin: 'agent',
              idempotencyKey: `ring:${invite.id}`,
              target: { agentName: invite.agent_name },
            });
          }
          answered = true;
          return { mode: 'chat', agent_id: invite.agent_id };
        } finally {
          // Recording the phone lets it repeat a lost answer and get the same chat response.
          await claim.release(
            answered,
            undefined,
            deviceId === undefined ? undefined : { deviceId },
          );
        }
      }
      if (options.startCall === undefined)
        return sendError(
          reply,
          503,
          'service_unavailable',
          'Calling is not configured on this server.',
        );
      const openingLine = invite.reason.trim();
      let answered = false;
      let refused: string | undefined;
      let callId: string | undefined;
      try {
        const result = await options.startCall(
          request,
          reply,
          invite.agent_id,
          testRing
            ? { openingTurn: TEST_RING_TURN }
            : {
                openingTurn: answeredTurnText(invite.reason, { spoken: openingLine !== '' }),
                ...(openingLine !== '' && { openingLine }),
                ...(invite.session_ref !== undefined &&
                  sessionRefSchema.safeParse(invite.session_ref).success && {
                    resumeRef: invite.session_ref,
                  }),
              },
          (code) => {
            refused = refusedNote(code);
          },
        );
        answered = result !== undefined;
        callId = result?.call_id;
        return result ? { ...result, mode: 'call' } : reply;
      } finally {
        await claim.release(
          answered,
          refused,
          deviceId === undefined
            ? undefined
            : { deviceId, ...(callId !== undefined && { callId }) },
        );
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/invites/:id/decline',
    async (request, reply): Promise<RingStatusResponse | FastifyReply> => {
      if (!writeLimiter.tryAcquire(rateKey(request, userFor))) return tooMany(reply);
      const parsed = declineRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) return sendError(reply, 400, 'bad_request', 'The note is too long.');
      if (!inviteIdSchema.safeParse(request.params.id).success) {
        return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
      }
      const result = await service.decline(userFor(request), request.params.id, parsed.data.note);
      if ('invite' in result) return statusOf(result.invite);
      switch (result.error) {
        case 'not_found':
          return sendError(reply, 404, 'not_found', INVITE_NOT_FOUND);
        case 'expired':
          return sendError(reply, 410, 'invite_expired', INVITE_EXPIRED);
        case 'handled':
          return sendError(reply, 409, 'invite_already_handled', INVITE_HANDLED);
      }
    },
  );
}
