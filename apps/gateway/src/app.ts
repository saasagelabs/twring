import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import type { GatewayEnv } from '@twring/config/gateway';
import type {
  AccessVia,
  ErrorCode,
  ErrorResponse,
  HealthLiveResponse,
  HealthReadyResponse,
  ReadinessCheckStatus,
  SpeakerLanguage,
} from '@twring/contracts';
import { parseConnectorEndpoint } from '@twring/contracts';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { registerAgentRoutes, type AgentRoutesOptions } from './agents/routes';
import { defaultVoiceId } from './agents/voices';
import { visibleAgents, type SharedAgents } from './agents/shared';
import { registerVoiceSampleRoutes, type VoiceSampleRoutesOptions } from './agents/voice-samples';
import type { RequestAuth, UserResolver } from './auth';
import { devUserResolver } from './auth';
import type { PlanErrorsMinBuild } from './billing/client-version';
import {
  registerRevenueCatWebhook,
  type RevenueCatWebhookOptions,
} from './billing/revenuecat-webhook';
import { registerBillingRoutes } from './billing/routes';
import type { BillingService } from './billing/service';
import { registerCallRoutes, type CallRoutesOptions, type CallStarter } from './calls/routes';
import { FeedbackStore, feedbackRecordSchema } from './calls/feedback-store';
import { appNoteSchema, NoteStore } from './me/notes';
import type { ConnectorHub } from './connectors/hub';
import { LinkBook } from './connectors/link-requests';
import type { PairingBook } from './connectors/pairing';
import {
  registerConnectorRoutes,
  registerConnectorSocket,
  rejectUpgrade,
  revokeAllConnectors,
  type ConnectorRoutesOptions,
} from './connectors/routes';
import {
  createUserDataDeleter,
  registerMeRoutes,
  type MeRoutesOptions,
  type UserDataDeleter,
} from './me/routes';
import { checkSpeechKey } from './voice/key-check';
import { registerSpeechKeyRoutes } from './me/speech-key-routes';
import { IdentityDeletionGuard, registerIdentityRoutes } from './me/identity-routes';
import type { IdentityStore } from './me/identity-store';
import type { AccountAdminDeps } from './me/account-admin';
import { UserDeletions } from './me/user-deletions';
import { registerNoticeRoute, type NoticeRouteOptions } from './me/notice-route';
import { registerUsageRoutes, type UsageRoutesOptions } from './me/usage-routes';
import type { EmailSender } from './email/sender';
import { registerGoPage, type GoPageConfig } from './pages/go-page';
import { registerPublicPages, type PublicPagesConfig } from './pages/public-pages';
import { SafeMessageError, toSafeError } from './redact';
import { registerLanguageRoutes } from './language/routes';
import type { LanguageRepository } from './language/store';
import type { DailyLimits } from './calls/daily-limits';
import type { PlannedRings } from './ring/planned';
import { registerPlannedRingRoutes } from './ring/planned-routes';
import type { PlannedRingRepository } from './ring/planned-store';
import { registerRingRoutes } from './ring/routes';
import { registerTestRingRoute } from './ring/test-ring';
import { connectorReplacedNotifier } from './selfhost/connector-replaced';
import { registerSelfhostRoutes, type SelfhostRoutesOptions } from './selfhost/routes';
import { registerThreadRoutes } from './threads/routes';
import type { E2eDeviceStore } from './e2e/devices-store';
import { registerE2eRoutes } from './e2e/routes';
import { registerSealedKeyRoutes } from './e2e/rewrap-routes';
import { registerFileRoutes, type FileRoutesOptions } from './files/routes';
import { ListenAllowance } from './threads/listen-allowance';
import type { ThreadRoutesOptions } from './threads/routes';
import { registerMessageSpeechRoute, type MessageSpeechOptions } from './threads/speech';
import {
  SpeechUsageStore,
  speechUsageRecorder,
  speechUsageRowSchema,
} from './threads/speech-usage';
import type { ThreadService } from './threads/service';
import type { SqliteThreadStore } from './threads/store';
import { PHONE_SOCKET_PATH, PhoneSocketHub } from './threads/socket';
import type { RingService } from './ring/service';
import type { RingStores } from './ring/store';
import { MAX_HISTORY_PER_USER, type AgentRecord, type Stores } from './store/repositories';
import { captureError } from './sentry';
import {
  createPlaceService,
  placeRecordSchema,
  type PlaceRecord,
  type PlaceService,
} from './places/places';
import { placeCors, placesGate, registerPlaceRoutes } from './places/routes';
import { createSignupLimit } from './places/signup-limit';
import type { FixedWindowLimiter } from './rate-limit';
import { JsonFileCollection, type Collection } from './store/collection';
import { RecordLimitError } from './store/record-limits';
import { connectedAppBlockSchema, McpContacts } from './mcp/contacts';
import { registerConnectedAppRoutes, registerMcpMetadata, registerMcpRoutes } from './mcp/routes';
import type { McpIdentity } from './auth';
import type { FastifyRequest } from 'fastify';

/** A dependency probe for /health/ready. Must resolve or reject within `timeoutMs`. */
export interface ReadinessCheck {
  name: string;
  check(signal: AbortSignal): Promise<void>;
}

export interface BuildAppOptions {
  env: GatewayEnv;
  logger?: FastifyServerOptions['logger'];
  readinessChecks?: readonly ReadinessCheck[];
  readinessTimeoutMs?: number;
  /** Mounts the /v1/calls API when provided. */
  calls?: CallRoutesOptions;
  /** An agent added words (add_words): live calls of that owner pick them up. */
  wordsAdded?: (ownerId: string) => void;
  /** Mounts /v1/agents, /v1/voices, and /v1/calls/history when provided. */
  agents?: AgentRoutesOptions;
  threads?: {
    service: ThreadService;
    store: SqliteThreadStore;
    writeRatePerMinute: number;
    readRatePerMinute: number;
    messagesPerDay: number;
    transcribeVoiceNote?: ThreadRoutesOptions['transcribeVoiceNote'];
    wordsFor?: ThreadRoutesOptions['wordsFor'];
    socketHub?: PhoneSocketHub;
  };
  files?: FileRoutesOptions;
  messageSpeech?: Pick<
    MessageSpeechOptions,
    'deepgram' | 'cartesia' | 'cartesiaDefaults' | 'speech' | 'fetch'
  >;
  /** Mounts GET /v1/voices/:id/sample when provided (needs the voice provider). */
  voiceSamples?: VoiceSampleRoutesOptions;
  /** Mounts DELETE /v1/me/data when provided (with `agents`, whose stores it clears). */
  me?: {
    deleteRatePerMinute: number;
    appleRevoker?: MeRoutesOptions['appleRevoker'];
    /**
     * Hosted Twring with ACCOUNT_ADMIN_SOCKET (ADR-058): receives the Delete account sequence and
     * what it needs, so the operator socket deletes exactly as the app does.
     */
    accountAdmin?: (deps: AccountAdminDeps) => void;
  };
  /** Mounts /v1/me/speech-keys when provided (with `agents`, whose stores keep the keys). */
  speechKeys?: { enabled: boolean; writeRatePerMinute: number; check?: typeof checkSpeechKey };
  /**
   * Twring ID and username (ADR-066). `enabled` mounts the routes and the operator lookup; `store`
   * is undefined when identity.db could not be opened. With the flag off, a store left from when
   * it was on is still passed, so Delete account removes the person from it; `leftUnread` says
   * there is such a file but it is not open, so Delete account fails rather than leave them in it.
   */
  identity?: {
    enabled: boolean;
    store: IdentityStore | undefined;
    leftUnread?: boolean;
    readRatePerMinute: number;
  };
  /** Mounts GET /v1/me/usage when provided. */
  usage?: Omit<UsageRoutesOptions, 'userFor'>;
  /** Mounts GET /v1/me/notice (the Agents screen banner) when provided. */
  notice?: Omit<NoticeRouteOptions, 'userFor' | 'billing'>;
  /**
   * Daily voice note and Listen counters (pricing). Tests pass their own; the server keeps them in
   * speech-usage.json in CORD_DATA_DIR.
   */
  speechUsage?: SpeechUsageStore;
  /**
   * Voice minutes (ADR-057) for Listen, voice notes, files, usage and Delete my data. Absent while
   * BILLING_MODE is off: every route behaves as before. Calls get theirs through `calls`.
   */
  billing?: {
    service: BillingService;
    planErrorMins?: PlanErrorsMinBuild;
    /** RevenueCat's purchase webhook; present only when REVENUECAT_WEBHOOK_AUTH is set. */
    revenueCatWebhook?: RevenueCatWebhookOptions;
  };
  /** Mounts the public GET /privacy and GET /account-deletion pages when provided. */
  publicPages?: PublicPagesConfig;
  /** The page an agent is sent to (`/go/:code`, ADR-082); hosted Twring only. */
  goPage?: GoPageConfig;
  /**
   * Hosted Twring only (PLACES_ENABLED): where places are kept and the live daily limit is read.
   * Tests pass their own; the server uses places.json and signup-limit.json in CORD_DATA_DIR.
   */
  places?: {
    places: Collection<PlaceRecord>;
    limitFile?: string;
    statusLimiter?: FixedWindowLimiter;
  };
  /**
   * The emails to get the app and to connect an agent (email/no-agent-reminder.ts): told of each
   * person who joins or opens the app, and forgets a person on Delete my data.
   */
  agentReminder?: {
    seen(
      userId: string,
      email: string | undefined,
      stillWanted?: () => boolean,
      from?: { via: AccessVia; joined: boolean },
    ): Promise<void>;
    /** The person had the app's link mailed to them: the automatic email is not needed. */
    asked?(userId: string): Promise<void>;
    deleteAllForUser(userId: string): Promise<number>;
  };
  /** "Email me the link" on the join page (ADR-083); with places only. */
  appLinkEmail?: { send: EmailSender; replyTo?: string };
  /**
   * Mounts /v1/connectors and the relay socket when provided (with `agents`, whose store keeps
   * the paired computers). ADR-023.
   */
  connectors?: {
    hub: ConnectorHub;
    pairings: PairingBook;
    writeRatePerMinute: number;
    claimRatePerMinute: number;
    socketRatePerMinute: number;
    /** The short line to an agent (ADR-082), and mailing the line (ADR-083). Hosted only. */
    goLink?: ConnectorRoutesOptions['goLink'];
    emailLine?: ConnectorRoutesOptions['emailLine'];
    /** Computer-first link requests (ADR-025). */
    links?: LinkBook;
    linkCreatePerHour?: number;
    linkGuessesPerHour?: number;
  };
  /**
   * Private chats (ADR-044): device keys and pairing. Mounted only with `PRIVATE_CHATS_ENABLED`
   * (and `connectors`); each route also checks the account against `PRIVATE_CHATS_USERS`.
   */
  e2e?: {
    devices: E2eDeviceStore;
    claimRatePerMinute?: number;
    lookupRatePerMinute?: number;
    writeRatePerMinute: number;
  };
  /** Mounts rings, devices, ring settings, and invites when provided (ADR-024). */
  ring?: {
    stores: RingStores;
    service: RingService;
    connectorRatePerMinute: number;
    writeRatePerMinute: number;
    /** `POST /v1/ring/test` (redesign spec 5.5); off when absent. */
    testRings?: Pick<DailyLimits, 'admit'>;
    /** Rings at a time the person picks (ADR-081), with `PLANNED_RINGS_ENABLED`. */
    planned?: PlannedRings;
    /** With the feature off: what was planned while it was on still goes with its owner's data. */
    plannedLeft?: Pick<PlannedRingRepository, 'removeFor'>;
  };
  /** Mounts `GET/PUT /v1/me/language`, the language each person speaks (ADR-036). */
  language?: {
    store: LanguageRepository;
    writeRatePerMinute: number;
    switchesTo?: readonly SpeakerLanguage[];
  };
  /**
   * Authenticates every `/v1` route (ADR-021) and supplies the acting user. Main always passes one;
   * tests may leave it out and use `userFor` directly.
   */
  auth?: RequestAuth;
  mcp?: { authenticate(request: FastifyRequest): Promise<McpIdentity> };
  /** Self-hosted only (`TWRING_MODE=selfhost`): server identity, pairing, people and phones. */
  selfhost?: Omit<SelfhostRoutesOptions, 'userFor'>;
  /**
   * Self-hosted only: server agents shared with everyone in the space, each person in their own
   * session. The same instance the call resolver and the chats use.
   */
  sharedAgents?: SharedAgents;
  /** Resolves the acting user when `auth` is absent; defaults to the single development user. */
  userFor?: UserResolver;
  /** Receives an already-sanitized Error (redact.ts), never the raw thrown value. */
  onError?: (error: Error, context: { requestId: string }) => void;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function errorBody(code: ErrorCode, message: string, requestId: string): ErrorResponse {
  return { error: { code, message, request_id: requestId } };
}

async function runCheck(check: ReadinessCheck, timeoutMs: number): Promise<ReadinessCheckStatus> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await Promise.race([
      check.check(signal),
      new Promise<never>((_, reject) => {
        signal.addEventListener(
          'abort',
          () => reject(new Error(`readiness check timed out after ${timeoutMs}ms`)),
          {
            once: true,
          },
        );
      }),
    ]);
    return 'ok';
  } catch {
    return 'failing';
  }
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const {
    env,
    logger = false,
    readinessChecks = [],
    readinessTimeoutMs = 2000,
    onError = captureError,
    calls,
    agents,
    voiceSamples,
    me,
    speechKeys,
    usage,
    notice,
    speechUsage = new SpeechUsageStore(
      new JsonFileCollection(join(env.CORD_DATA_DIR, 'speech-usage.json'), speechUsageRowSchema),
    ),
    publicPages,
    goPage,
    places,
    auth,
    connectors,
    ring,
    language,
    agentReminder,
    appLinkEmail,
    threads,
    messageSpeech,
    files,
    selfhost,
    e2e,
    billing,
    identity,
  } = options;
  const planErrors = billing?.planErrorMins !== undefined && {
    planErrorMins: billing.planErrorMins,
  };
  const userFor = auth?.userFor ?? options.userFor;
  const profileFor = auth?.profileFor;
  // One book for the routes and for deleting a user's data.
  const links = connectors === undefined ? undefined : (connectors.links ?? new LinkBook());

  // Delete my data runs, shared by the deleter and the routes that write a person's data.
  const deletions = new UserDeletions();
  // Set while the agent routes are mounted; a self-hosted person removal reuses them.
  let agentStores: Stores | undefined;
  let purgePerson: UserDataDeleter | undefined;
  const app = Fastify({
    logger,
    requestIdHeader: false,
    // Honour a well-formed upstream correlation ID; otherwise mint one.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : randomUUID();
    },
    bodyLimit: 64 * 1024,
    // A deploy must not wait out open long-polls (up to 25 s); their clients poll again.
    forceCloseConnections: true,
    // Only behind a proxy we control; otherwise X-Forwarded-For would let clients dodge rate limits.
    trustProxy: env.TRUST_PROXY,
  });
  type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  const upgrades = new Map<string, UpgradeHandler>();
  const registerUpgrade = (path: string, handler: UpgradeHandler) => upgrades.set(path, handler);
  const onUpgrade: UpgradeHandler = (request, socket, head) => {
    socket.on('error', () => undefined);
    let path: string;
    try {
      path = new URL(request.url ?? '/', 'http://gateway.invalid').pathname;
    } catch {
      path = '';
    }
    const handler = upgrades.get(path);
    if (handler === undefined) rejectUpgrade(socket, 404, 'Not Found');
    else handler(request, socket, head);
  };
  app.server.on('upgrade', onUpgrade);
  app.addHook('onClose', (_instance, done) => {
    app.server.off('upgrade', onUpgrade);
    done();
  });
  const phoneHub =
    threads === undefined
      ? undefined
      : (threads.socketHub ??
        new PhoneSocketHub({
          auth: auth ?? {
            authenticateHeaders: () => Promise.reject(new Error('Authentication unavailable')),
          },
          ratePerMinute: env.PHONE_SOCKET_RATE_PER_MINUTE,
          trustProxy: env.TRUST_PROXY,
          log: app.log,
        }));
  if (phoneHub) {
    registerUpgrade(PHONE_SOCKET_PATH, phoneHub.upgrade);
    // Before the HTTP server closes, which waits for every upgraded socket: phones still connected
    // would hold a restart until their ping gave up. The app reconnects on its own.
    app.addHook('preClose', (done) => {
      phoneHub.closeAll();
      done();
    });
  }
  const placesEnabled = env.PLACES_ENABLED && selfhost === undefined;
  // One instance for the place service and the operator socket: one cache, one write lock.
  const placesCollection = placesEnabled
    ? (places?.places ??
      new JsonFileCollection(join(env.CORD_DATA_DIR, 'places.json'), placeRecordSchema))
    : undefined;
  const placeService: PlaceService | undefined = placesCollection
    ? createPlaceService({
        places: placesCollection,
        ...(env.PASSWORD_SIGNIN_EMAILS !== undefined && { alwaysIn: env.PASSWORD_SIGNIN_EMAILS }),
        limit: createSignupLimit({
          path: places?.limitFile ?? join(env.CORD_DATA_DIR, 'signup-limit.json'),
          fallback: env.SIGNUP_DAILY_LIMIT,
          onInvalid: () =>
            app.log.warn({ event: 'signup_limit_invalid' }, 'signup-limit.json is invalid'),
        }),
      })
    : undefined;

  app.addHook('onRequest', (request, reply, done) => {
    void reply.header('x-request-id', request.id);
    done();
  });
  // CORS first, so the join page can read a 401 from the auth hook below.
  if (auth !== undefined && placeService !== undefined)
    app.addHook('onRequest', placeCors(env.SITE_ALLOWED_ORIGINS ?? []));
  // Before any route is registered, so every /v1 route is covered; runs before the body is read.
  if (auth !== undefined)
    app.addHook('onRequest', async (request, reply) => {
      if (
        request.routeOptions.url !== '/v1/connectors/messages' &&
        request.routeOptions.url !== '/v1/connectors/files' &&
        request.routeOptions.url !== '/v1/connectors/files/:fileId' &&
        request.routeOptions.url !== '/v1/files/:fileId'
      )
        await auth.hook(request, reply);
    });
  // After sign-in, which names the person, and before the places gate (see the guard).
  const identityGuard =
    identity?.enabled === true
      ? new IdentityDeletionGuard(deletions, userFor ?? devUserResolver)
      : undefined;
  if (identityGuard !== undefined) app.addHook('onRequest', identityGuard.hook);
  if (auth !== undefined && placeService !== undefined)
    app.addHook(
      'onRequest',
      placesGate({ service: placeService, profileFor: auth.profileFor, userFor: auth.userFor }),
    );

  app.get('/health/live', (): HealthLiveResponse => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply): Promise<HealthReadyResponse> => {
    const results = await Promise.all(
      readinessChecks.map(
        async (check) => [check.name, await runCheck(check, readinessTimeoutMs)] as const,
      ),
    );
    const checks = Object.fromEntries(results);
    const ready = results.every(([, status]) => status === 'ok');
    void reply.code(ready ? 200 : 503);
    return {
      status: ready ? 'ready' : 'not_ready',
      environment: env.CORD_ENV,
      release: env.CORD_RELEASE,
      checks,
    };
  });

  const liveCalls = calls?.registry;
  const recordUsage = speechUsageRecorder(speechUsage, app.log);
  const notes = new NoteStore(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'app-notes.json'), appNoteSchema),
  );
  const feedback = new FeedbackStore(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'call-feedback.json'), feedbackRecordSchema),
  );
  const mcpContacts =
    agents?.stores === undefined
      ? undefined
      : new McpContacts(
          agents.stores.agents,
          new JsonFileCollection(
            join(env.CORD_DATA_DIR, 'connected-app-blocks.json'),
            connectedAppBlockSchema,
          ),
        );
  if (
    env.CONNECTOR_MCP_ENABLED &&
    options.mcp &&
    mcpContacts &&
    threads &&
    ring &&
    env.SUPABASE_URL
  ) {
    registerMcpRoutes(app, {
      publicUrl: env.CORD_PUBLIC_URL,
      supabaseUrl: env.SUPABASE_URL,
      authenticate: (request) => options.mcp!.authenticate(request),
      recentlyDeleted: (userId) => deletions.recentlyDeleted(userId),
      contacts: mcpContacts,
      agents: agents!.stores!.agents,
      threads: threads.service,
      threadStore: threads.store,
      ring: ring.service,
      workList: env.WORK_LINE_ENABLED,
      ...(files && env.FILES_ENABLED && { files: files.service }),
      fileFetchEnv: env.CORD_ENV,
      ...(options.wordsAdded !== undefined && { wordsAdded: options.wordsAdded }),
    });
  } else if (env.CONNECTOR_MCP_ENABLED && env.SUPABASE_URL) {
    registerMcpMetadata(app, env.CORD_PUBLIC_URL, env.SUPABASE_URL);
  }
  let startCall: CallStarter | undefined;
  /** Ends a person's planned rings, with one agent or all, before what they are about is deleted. */
  const forgetPlannedRings = async (userId: string, agentId?: string): Promise<void> => {
    if (ring?.planned !== undefined)
      await ring.planned.cancel(userId, agentId, agentId ? 'agent_deleted' : 'data_deleted');
    else await ring?.plannedLeft?.removeFor(userId, agentId);
  };
  const sharedAgents = selfhost === undefined ? undefined : options.sharedAgents;
  if (agents !== undefined) {
    registerAgentRoutes(app, {
      onError,
      ...agents,
      ...(sharedAgents !== undefined && { shared: sharedAgents }),
      ...(liveCalls !== undefined && { liveCalls }),
      ...(userFor !== undefined && { userFor }),
      ...(threads !== undefined && {
        noteNewSession: (userId: string, agentId: string) =>
          threads.service.noteNewSession(userId, agentId),
        onAgentDeleted: async (userId: string, agentId: string) => {
          await forgetPlannedRings(userId, agentId);
          await threads.service.deleteAgent(userId, agentId);
        },
      }),
      ...(mcpContacts !== undefined && {
        onMcpAppDeleted: (userId: string, clientId: string, name: string) =>
          mcpContacts.block(userId, clientId, () => Promise.resolve(), name),
      }),
    });
    const stores = agents.stores;
    agentStores = stores;
    if (speechKeys !== undefined && stores !== undefined) {
      registerSpeechKeyRoutes(app, {
        vault: stores.speechKeys,
        enabled: speechKeys.enabled,
        writeRatePerMinute: speechKeys.writeRatePerMinute,
        check: speechKeys.check ?? checkSpeechKey,
        deletions,
        ...(userFor !== undefined && { userFor }),
      });
    }
    if (me !== undefined) {
      const meOptions: MeRoutesOptions = {
        stores,
        deletions,
        ...(agents.avatars !== undefined && { avatars: agents.avatars }),
        deleteRatePerMinute: me.deleteRatePerMinute,
        ...(placeService !== undefined && { places: placeService }),
        ...(identity !== undefined && {
          identity: {
            forget: (userId: string) => {
              if (identity.store !== undefined) return identity.store.forget(userId);
              if (!identity.enabled && identity.leftUnread !== true) return 0;
              throw new SafeMessageError('identity_unavailable', 'identity.db is not open.');
            },
          },
        }),
        ...(me.appleRevoker !== undefined && { appleRevoker: me.appleRevoker }),
        ...(e2e !== undefined && { e2eDevices: e2e.devices }),
        ...(selfhost !== undefined && {
          selfhost: {
            deletePerson: async (userId: string) => {
              await selfhost.stores.devices.deleteAllFor(userId);
              await selfhost.stores.people.delete(userId);
            },
          },
        }),
        feedback,
        notes,
        speechUsage,
        ...(billing !== undefined && { billing: billing.service }),
        ...(profileFor !== undefined && { profileFor }),
        ...(mcpContacts && { connectedApps: mcpContacts }),
        ...(liveCalls !== undefined && { liveCalls }),
        ...(userFor !== undefined && { userFor }),
        ...(threads !== undefined && {
          threads: {
            deleteAllForUser: (userId: string) => threads.service.deleteAllForUser(userId),
            closeUser: (userId: string) => phoneHub?.closeUser(userId),
          },
        }),
        ...(ring !== undefined && {
          ring: {
            deleteAllForUser: async (userId: string) => {
              // First: one about to ring would leave a new invite behind.
              await forgetPlannedRings(userId);
              return {
                ringInvites: await ring.service.deleteAllForUser(userId),
                devices: await ring.stores.devices.deleteAllForUser(userId),
                settings: await ring.stores.settings.deleteAllForUser(userId),
              };
            },
          },
        }),
        ...(language !== undefined && { language: language.store }),
        ...(agentReminder !== undefined && { agentReminder }),
        ...(connectors !== undefined &&
          stores !== undefined && {
            connectors: {
              revokeAllForUser: (userId: string) =>
                revokeAllConnectors(stores, connectors.hub, connectors.pairings, userId, links),
            },
          }),
      };
      registerMeRoutes(app, meOptions);
      // A self-hosted admin purging a person runs this same Delete my data sequence.
      if (stores !== undefined) purgePerson = createUserDataDeleter({ ...meOptions, stores });
      if (me.accountAdmin !== undefined && stores !== undefined && placesCollection) {
        me.accountAdmin({
          places: placesCollection,
          deleter: createUserDataDeleter({ ...meOptions, stores }),
          deletions,
          ...(liveCalls !== undefined && { liveCalls }),
          ...(identity?.enabled === true &&
            identity.store !== undefined && { identity: identity.store }),
          counts: async (userId) => ({
            agents: (await stores.agents.list(userId)).length,
            call_history: (await stores.history.list(userId, MAX_HISTORY_PER_USER)).length,
            connectors: (await stores.connectors.list(userId)).length,
            ...(ring !== undefined && {
              devices: (await ring.stores.devices.list(userId)).length,
            }),
            ...(threads !== undefined && {
              chats: (await threads.store.listThreads(userId)).length,
            }),
          }),
        });
      }
    }
    if (threads !== undefined && stores !== undefined) {
      if (mcpContacts)
        registerConnectedAppRoutes(app, {
          contacts: mcpContacts,
          userFor: userFor ?? (() => 'dev-user'),
          threads: threads.service,
        });
      registerThreadRoutes(app, {
        onError,
        recordUsage,
        ...threads,
        ...(billing !== undefined && { billing: billing.service, ...planErrors }),
        filesEnabled: env.FILES_ENABLED,
        agents: visibleAgents(stores.agents, sharedAgents),
        recentlyDeleted: (userId) => deletions.recentlyDeleted(userId),
        ...(sharedAgents !== undefined && {
          linkOutdated: (userId: string, record: AgentRecord) =>
            sharedAgents.linkOutdated(userId, record),
        }),
        ...(userFor !== undefined && { userFor }),
      });
      if (files !== undefined && env.FILES_ENABLED)
        registerFileRoutes(app, {
          ...files,
          agents: visibleAgents(files.agents, sharedAgents),
          ...(userFor !== undefined && { userFor }),
        });
      if (messageSpeech !== undefined)
        registerMessageSpeechRoute(app, {
          onError,
          store: threads.store,
          agents: visibleAgents(stores.agents, sharedAgents),
          recordUsage,
          // A self-hosted server speaks on its owner's own keys: no limit of ours there.
          ...(env.TWRING_MODE !== 'selfhost' && {
            allowance: new ListenAllowance({
              charsPerDay: env.LISTEN_DAILY_CHARS_PER_USER,
              usedOn: (userId, day) => speechUsage.listenChars(userId, day),
            }),
          }),
          ...messageSpeech,
          ...(billing !== undefined && { billing: billing.service, ...planErrors }),
          ...(userFor !== undefined && { userFor }),
        });
    }
    if (connectors !== undefined && stores !== undefined && e2e && env.PRIVATE_CHATS_ENABLED) {
      registerE2eRoutes(app, {
        env,
        devices: e2e.devices,
        connectors: stores.connectors,
        connectorRatePerMinute: connectors.writeRatePerMinute,
        writeRatePerMinute: e2e.writeRatePerMinute,
        ...(threads !== undefined && {
          onDeviceRemoved: (userId: string, deviceId: string) => {
            const removed = threads.store.deleteRewrapsForDevice(userId, deviceId);
            app.log.info({ event: 'e2e_rewraps_removed', count: removed }, 'rewraps removed');
          },
        }),
        onDevicesChanged: (userId) => {
          const told = connectors.hub.notifyDevicesChanged(userId);
          app.log.info({ event: 'e2e_devices_changed_sent', computers: told }, 'devices changed');
        },
        ...(e2e.claimRatePerMinute !== undefined && {
          claimRatePerMinute: e2e.claimRatePerMinute,
        }),
        ...(e2e.lookupRatePerMinute !== undefined && {
          lookupRatePerMinute: e2e.lookupRatePerMinute,
        }),
        ...(userFor !== undefined && { userFor }),
      });
    }
    if (
      connectors !== undefined &&
      stores !== undefined &&
      e2e &&
      threads !== undefined &&
      env.PRIVATE_CHATS_ENABLED
    )
      registerSealedKeyRoutes(app, {
        env,
        devices: e2e.devices,
        store: threads.store,
        agents: visibleAgents(stores.agents, sharedAgents),
        writeRatePerMinute: e2e.writeRatePerMinute,
        readRatePerMinute: threads.readRatePerMinute,
        ...(userFor !== undefined && { userFor }),
      });
    if (connectors !== undefined) {
      registerConnectorRoutes(app, {
        stores,
        hub: connectors.hub,
        pairings: connectors.pairings,
        writeRatePerMinute: connectors.writeRatePerMinute,
        ...(liveCalls !== undefined && { liveCalls }),
        ...(sharedAgents !== undefined && {
          mayShare: (userId: string) => sharedAgents.isAdmin(userId),
        }),
        defaultVoiceId: defaultVoiceId({
          cartesia: agents?.cartesiaVoices ?? false,
          ...(agents?.serverXaiVoices === true && { xaiServer: true }),
        }),
        claimRatePerMinute: connectors.claimRatePerMinute,
        socketRatePerMinute: connectors.socketRatePerMinute,
        ...(connectors.goLink !== undefined && { goLink: connectors.goLink }),
        ...(connectors.emailLine !== undefined && { emailLine: connectors.emailLine }),
        ...(links !== undefined && { links }),
        ...(profileFor !== undefined && { profileFor }),
        ...(connectors.linkCreatePerHour !== undefined && {
          linkCreatePerHour: connectors.linkCreatePerHour,
        }),
        ...(connectors.linkGuessesPerHour !== undefined && {
          linkGuessesPerHour: connectors.linkGuessesPerHour,
        }),
        ...(agents.readRatePerMinute !== undefined && {
          readRatePerMinute: agents.readRatePerMinute,
        }),
        ...(userFor !== undefined && { userFor }),
      });
      registerConnectorSocket(app, {
        registerUpgrade,
        stores,
        hub: connectors.hub,
        socketRatePerMinute: connectors.socketRatePerMinute,
        trustProxy: env.TRUST_PROXY,
      });
    }
  }
  if (calls !== undefined) {
    startCall = registerCallRoutes(app, {
      ...(userFor !== undefined && { userFor }),
      ...(profileFor !== undefined && { profileFor }),
      ...calls,
      onError,
      feedback,
      ...(agents?.stores !== undefined && { history: agents.stores.history }),
      ...(threads && { transcripts: threads.service }),
    });
  }
  if (ring !== undefined) {
    registerRingRoutes(app, {
      stores: agents?.stores,
      ...(sharedAgents !== undefined && { sharedAgents }),
      ringStores: ring.stores,
      service: ring.service,
      // Self-hosted phones register for rings with the relay, never here (404).
      pushRegistration: selfhost === undefined,
      ...(billing !== undefined && {
        deviceRegistered: (userId: string, deviceId: string) => {
          void billing.service.registerDevice(userId, deviceId);
        },
      }),
      ...(threads && { threads: threads.service }),
      ...(env.FILES_ENABLED && files && { files: files.service }),
      ...(e2e !== undefined && { e2eDevices: e2e.devices }),
      startCall,
      ...(liveCalls !== undefined && {
        resumeAnswer: (userId: string, callId: string) => liveCalls.unjoinedAnswer(userId, callId),
      }),
      connectorRatePerMinute: ring.connectorRatePerMinute,
      ...(options.wordsAdded !== undefined && { wordsAdded: options.wordsAdded }),
      writeRatePerMinute: ring.writeRatePerMinute,
      ...(agents?.readRatePerMinute !== undefined && {
        readRatePerMinute: agents.readRatePerMinute,
      }),
      ...(userFor !== undefined && { userFor }),
    });
    if (ring.planned !== undefined && agents?.stores !== undefined) {
      registerPlannedRingRoutes(app, {
        planned: ring.planned,
        agents: visibleAgents(agents.stores.agents, sharedAgents),
        writeRatePerMinute: ring.writeRatePerMinute,
        ...(agents.readRatePerMinute !== undefined && {
          readRatePerMinute: agents.readRatePerMinute,
        }),
        ...(userFor !== undefined && { userFor }),
      });
    }
    if (ring.testRings !== undefined) {
      registerTestRingRoute(app, {
        ring: ring.service,
        limits: ring.testRings,
        ...(userFor !== undefined && { userFor }),
      });
    }
  }
  if (billing?.revenueCatWebhook !== undefined) {
    registerRevenueCatWebhook(app, billing.revenueCatWebhook);
  }
  if (billing !== undefined && ring !== undefined) {
    registerBillingRoutes(app, {
      billing: billing.service,
      writeRatePerMinute: ring.writeRatePerMinute,
      ...(userFor !== undefined && { userFor }),
      ...(profileFor !== undefined && { profileFor }),
    });
  }
  if (identity !== undefined && identityGuard !== undefined) {
    registerIdentityRoutes(app, {
      store: identity.store,
      guard: identityGuard,
      readRatePerMinute: identity.readRatePerMinute,
      ...(userFor !== undefined && { userFor }),
    });
  }
  if (language !== undefined) {
    registerLanguageRoutes(app, {
      store: language.store,
      writeRatePerMinute: language.writeRatePerMinute,
      ...(language.switchesTo !== undefined && { switchesTo: language.switchesTo }),
      ...(agents?.readRatePerMinute !== undefined && {
        readRatePerMinute: agents.readRatePerMinute,
      }),
      ...(userFor !== undefined && { userFor }),
    });
  }
  if (voiceSamples !== undefined)
    registerVoiceSampleRoutes(app, {
      onError,
      ...voiceSamples,
      ...(userFor !== undefined && { userFor }),
    });
  if (usage !== undefined) {
    registerUsageRoutes(app, {
      ...(userFor !== undefined && { userFor }),
      ...(profileFor !== undefined && { profileFor }),
      ...usage,
      ...(billing !== undefined && { billing: billing.service }),
    });
  }
  if (notice !== undefined) {
    registerNoticeRoute(app, {
      ...(userFor !== undefined && { userFor }),
      ...notice,
      ...(billing !== undefined && { billing: billing.service }),
    });
  }
  if (selfhost !== undefined) {
    // Removing a person shuts their computers, ring phones, calls and phone socket out at once
    // (as Delete my data does).
    const removalStores = agentStores;
    selfhost.remover.attach({
      revokeAccess: async (personId) => {
        if (connectors !== undefined && removalStores !== undefined) {
          await revokeAllConnectors(
            removalStores,
            connectors.hub,
            connectors.pairings,
            personId,
            links,
          );
        }
        await threads?.service.endMessageRings(personId);
        await forgetPlannedRings(personId);
        await ring?.stores.devices.deleteAllForUser(personId);
        // Like Delete my data: their live calls end and their phone socket closes now.
        await liveCalls?.endCallsForUser(personId);
        phoneHub?.closeUser(personId);
      },
      ...(purgePerson !== undefined && { purge: purgePerson }),
      phoneRemoved: async (personId) => {
        phoneHub?.closeUser(personId, 'check');
        await liveCalls?.endCallsForUser(personId);
      },
    });
    // A computer link opened from another address: always logged (connector_replaced) in
    // selfhost, and with chats on the owner also hears it in that computer's chat.
    if (connectors !== undefined) {
      const threadService = threads?.service;
      const notifyReplaced =
        threadService !== undefined && removalStores !== undefined
          ? connectorReplacedNotifier({
              deliver: async (userId, connectorId, text) => {
                const agent = (await removalStores.agents.list(userId)).find(
                  (a) => parseConnectorEndpoint(a.endpoint_url)?.connectorId === connectorId,
                );
                if (agent === undefined) return;
                await threadService.deliverResult(userId, agent.id, {
                  text,
                  origin: 'agent',
                  idempotencyKey: `connector-replaced-${connectorId}-${Date.now()}`,
                  target: { connectorId, agentName: agent.name },
                });
              },
            })
          : undefined;
      connectors.hub.setReplacedListener((identity) => void notifyReplaced?.(identity));
    }
    registerSelfhostRoutes(app, { ...selfhost, userFor: userFor ?? devUserResolver });
  }
  if (publicPages !== undefined) registerPublicPages(app, publicPages);
  if (goPage !== undefined) registerGoPage(app, goPage);
  // Places are hosted Twring's; a self-hosted server never mounts them.
  if (auth !== undefined && placeService !== undefined)
    registerPlaceRoutes(app, {
      service: placeService,
      profileFor: auth.profileFor,
      userFor: auth.userFor,
      ...(places?.statusLimiter !== undefined && { statusLimiter: places.statusLimiter }),
      recentlyDeleted: (userId: string) => deletions.recentlyDeleted(userId),
      ...(agentReminder !== undefined && {
        onMemberSeen: (
          userId: string,
          email: string | undefined,
          from: { via: AccessVia; joined: boolean },
        ) => {
          // Opened while Delete my data runs: note nothing. One that starts later stops the write.
          const since = deletions.epoch(userId);
          if (deletions.interrupted(userId, since)) return Promise.resolve();
          return agentReminder.seen(
            userId,
            email,
            () => !deletions.interrupted(userId, since),
            from,
          );
        },
      }),
      ...(appLinkEmail !== undefined && {
        appLinkEmail: {
          ...appLinkEmail,
          onSent: (userId: string) => agentReminder?.asked?.(userId) ?? Promise.resolve(),
        },
      }),
    });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send(errorBody('not_found', 'No such endpoint.', request.id)),
  );

  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? Number(error.statusCode)
        : 500;
    if (error instanceof RecordLimitError)
      return reply.code(409).send(errorBody(error.code, error.message, request.id));
    if (statusCode >= 400 && statusCode < 500) {
      if (statusCode === 413 && request.routeOptions.url === '/v1/agents/:agentId/files')
        return reply
          .code(413)
          .send(errorBody('file_too_large', 'The file is too large.', request.id));
      if (statusCode === 413 && request.routeOptions.url === '/v1/agents/:agentId/messages')
        return reply
          .code(400)
          .send(errorBody('bad_request', 'The message is too large.', request.id));
      return reply
        .code(statusCode)
        .send(errorBody('bad_request', 'The request was not valid.', request.id));
    }
    // Sanitize at the boundary so no sink (logger, Sentry, custom onError) sees raw error text.
    const safeError = toSafeError(error);
    request.log.error({ err: safeError }, 'unhandled error');
    onError(safeError, { requestId: request.id });
    return reply
      .code(500)
      .send(errorBody('internal_error', 'Something went wrong on our side.', request.id));
  });

  return app;
}
