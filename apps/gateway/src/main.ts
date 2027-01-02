import {
  agentSttKeyterms,
  cartesiaConfig,
  ConfigError,
  credentialKeys,
  deepgramConfig,
  liveKitConfig,
  serviceNoticeConfig,
  loadGatewayEnv,
  type GatewayEnv,
} from '@twring/config/gateway';
import {
  DEMO_CALLS_PER_DAY,
  TEST_RINGS_PER_DAY,
  AFTER_CALL_JOBS_FEATURE,
  APPROVAL_DETAIL_FEATURE,
  CHOICES_FEATURE,
  OFFICE_FILES_FEATURE,
  SEALED_CHAT_FEATURE,
  SEALED_FILES_FEATURE,
  SEALED_WORKING_FEATURE,
  WORK_LINE_FEATURE,
  type CallTranscript,
} from '@twring/contracts';

import { existsSync } from 'node:fs';
import { statfs, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { pino } from 'pino';

import { AddressWorkLists } from './agents/work-lines';
import { savedAgentResolver } from './agents/routes';
import { peopleSpace, sessionScopeKey, SharedAgents, threadAgentAccess } from './agents/shared';
import { VoiceSampleCache, createOwnKeySample, sampleSynthesizer } from './agents/voice-samples';
import { createTtsRouter } from './agents/tts-router';
import { voiceList } from './agents/voices';
import { buildApp, type ReadinessCheck } from './app';
import { createRequestAuth, selectAuthenticator, mcpAuthenticator } from './auth';
import { startAdminListener } from './selfhost/admin';
import type { FastifyInstance } from 'fastify';
import {
  buildAccountAdminServer,
  startAccountAdminSocket,
  type AccountAdminDeps,
} from './me/account-admin';
import { openIdentityStore } from './me/identity-store';
import { startUpdateCheck } from './selfhost/update-check';
import { buildSelfhost, ringPushWiring } from './selfhost/wiring';
import { ConnectorHub } from './connectors/hub';
import { E2eDeviceStore } from './e2e/devices-store';
import { privateChatAccess } from './e2e/flag';
import { PairingBook } from './connectors/pairing';
import { connectorCallStatus } from './connectors/routes';
import { agentFactoryFor } from './calls/agents';
import { DailyLimits, dailyUsageRowSchema, utcDay } from './calls/daily-limits';
import { LivekitMonth, livekitMonthRowSchema } from './calls/livekit-month';
import { systemScheduler } from './calls/scheduler';
import { createWorkReach } from './calls/work-reach';
import {
  createLiveKitCalls,
  disposeLiveKit,
  type CallAudioSource,
  type LiveKitCalls,
} from './livekit';
import { createLoggerOptions, setLogTap } from './logger';
import { createCallStt, type CallSttOptions, type SttFallback } from './voice/call-stt';
import { LanguageDetectGate } from './voice/detecting-stt';
import { SttHealth } from './voice/stt-health';
import { checkSpeechKey } from './voice/key-check';
import { createCartesiaTranscriber } from './voice/cartesia-prerecorded';
import { withPrerecordedFallback } from './voice/prerecorded-fallback';
import { createPrerecordedTranscriber } from './voice/deepgram-prerecorded';
import { createXaiTranscriber } from './voice/xai-rest';
import { createDeepgramTts } from './voice/deepgram-tts';
import {
  ownDeepgramKeyOnly,
  serverXaiCallVoice,
  serverXaiKey,
  serverXaiSampleRouter,
} from './voice/server-xai-voice';
import { createSpeechResolver, type ResolvedSpeech } from './voice/speech-resolver';
import { LanguageRepository, languageRecordSchema } from './language/store';
import { liveCallWords } from './agents/words';
import { toSafeError } from './redact';
import { AppleSignInRevoker } from './apple-signin';
import { RefusalCounter, refusalRowSchema } from './calls/refusal-counter';
import { watchConcurrency } from './notify/concurrency-watch';
import { watchDisk } from './notify/disk-watch';
import { DropWatch } from './notify/drop-watch';
import { EventAlerts, WAVE_ONE_RULES } from './notify/event-alerts';
import { watchEventLoopLag } from './notify/loop-lag';
import {
  FEEDBACK_DIGEST_EVERY_MS,
  FeedbackDigest,
  loadDigestMark,
  readFeedbackFile,
  readNotesFile,
  saveDigestMark,
} from './notify/feedback-digest';
import { gracefulShutdown, watchLiveCalls } from './shutdown';
import { createOwnerAlert } from './notify/owner-alert';
import {
  ApnsPushSender,
  FcmPushSender,
  loadApnsKey,
  loadServiceAccount,
  RoutedPushSender,
  type PushSender,
} from '@twring/push';
import { PlannedRings } from './ring/planned';
import { PlannedRingRepository, plannedRingRecordSchema } from './ring/planned-store';
import { RingService } from './ring/service';
import {
  DeviceRepository,
  deviceRecordSchema,
  InviteRepository,
  inviteRecordSchema,
  neverRang,
  RingSettingsRepository,
  ringSettingsRecordSchema,
  soonWaitRecordSchema,
  type RingStores,
} from './ring/store';
import { flushSentry, initSentry } from './sentry';
import { JsonFileCollection } from './store/collection';
import {
  BillingAccounts,
  billingAccountSchema,
  claimSchema,
  spentTopupSchema,
} from './billing/accounts';
import { DemoMonth, demoMonthRowSchema } from './billing/demo-month';
import { MinuteMeter, usageRowSchema } from './billing/meter';
import { fetchSubscriber, RevenueCatSync } from './billing/revenuecat';
import {
  revenueCatEventRowSchema,
  type RevenueCatWebhookOptions,
} from './billing/revenuecat-webhook';
import { BillingService } from './billing/service';
import { readEmailStops } from './email/email-stops';
import { createEmailSender } from './email/sender';
import { NoAgentReminder, noAgentReminderRecordSchema } from './email/no-agent-reminder';
import { bootstrapPlaces } from './places/legacy-import';
import { createPlaceService, placeRecordSchema } from './places/places';
import { createFileStores } from './store/repositories';
import { EncryptedSpeechKeyVault } from './store/speech-keys';
import { CredentialCipher, messageKeys } from './store/cipher';
import { ThreadService } from './threads/service';
import { PhoneSocketHub } from './threads/socket';
import { AfterCallJobs } from './threads/after-call-jobs';
import { SqliteThreadStore } from './threads/store';
import { AvatarStore } from './agents/avatars';
import { FileBlobStore } from './files/blobs';
import { FileService } from './files/service';
import { loadSileroModel } from './voice/silero-model';
import { createSpeechDetector, type SpeechModel } from './voice/speech-detector';

function loadEnvOrExit(): GatewayEnv {
  try {
    return loadGatewayEnv(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnvOrExit();
const storeLogger = pino(createLoggerOptions(env)).child({ component: 'store' });
const sentryEnabled = initSentry(env);

// The call stack logs through its own pino instance with the same options (redaction,
// serializers) as Fastify's, so it can exist before the app that serves its routes.
const livekit = liveKitConfig(env);
const deepgram = deepgramConfig(env);
const cartesia = cartesiaConfig(env);
const serviceNotice = serviceNoticeConfig(env);
const callsLogger = pino(createLoggerOptions(env)).child({ component: 'calls' });
// Hearing's fallback chain (ADR-056): Twring's Deepgram key, then the backup key, then Cartesia.
const sttHealth = new SttHealth(() => Date.now(), callsLogger);
const sttFallback: SttFallback = {
  ...(deepgram?.backupApiKey !== undefined && { deepgramBackupApiKey: deepgram.backupApiKey }),
  ...(env.STT_FALLBACK === 'cartesia' &&
    cartesia !== undefined && { cartesia: { apiKey: cartesia.apiKey } }),
  health: sttHealth,
  logger: callsLogger,
};
// The Indonesian trial's hearing (ADR-059): only while TRIAL_LANGUAGES offers it.
const sttIndonesian: CallSttOptions['indonesian'] = env.TRIAL_LANGUAGES.includes('id')
  ? {
      first: env.TRIAL_ID_STT,
      ...(cartesia !== undefined && { cartesia: { apiKey: cartesia.apiKey } }),
    }
  : undefined;
// Language detection (ADR-068): a second listener, shared limits for all calls. It only logs, unless
// `live` lets it switch the call (ADR-069).
const languageDetect: CallSttOptions['detect'] =
  env.LANGUAGE_DETECT === 'shadow' || env.LANGUAGE_DETECT === 'live'
    ? {
        live: env.LANGUAGE_DETECT === 'live',
        languages: env.LANGUAGE_SWITCH_TO,
        gate: new LanguageDetectGate(() => systemScheduler.now()),
        scheduler: systemScheduler,
        logger: callsLogger,
      }
    : undefined;
const tts =
  deepgram &&
  createTtsRouter({
    deepgram,
    cartesia,
    cartesiaDefaults: { ttsModel: env.CARTESIA_TTS_MODEL, ttsSpeed: env.CARTESIA_TTS_SPEED },
    logger: callsLogger,
    onCartesiaFallback: (voiceId) =>
      callsLogger.warn(
        { event: 'tts_voice_fallback', voice_id: voiceId },
        'CARTESIA_API_KEY not set: Cartesia voices fall back to the default Deepgram voice',
      ),
  });
// Self-hosted with only an xAI key: calls listen and speak on the server's xAI key, except where
// a person's own key (or the server's Cartesia key) speaks, as on hosted.
const xaiKey = serverXaiKey(env);
// The Deepgram settings without a server key: the empty key is never sent, since every use below
// asks for the person's own Deepgram key first (`serverXaiListensOnDeepgram`, `serverXaiTtsSide`,
// `createOwnKeySample`, `ownDeepgramKeyOnly`).
const sttSettings = deepgram ?? deepgramConfig({ ...env, DEEPGRAM_API_KEY: '' })!;
const xaiSttSettings = {
  endpointingMs: env.XAI_STT_ENDPOINTING_MS,
  ...(env.XAI_STT_SMART_TURN !== undefined && { smartTurn: env.XAI_STT_SMART_TURN }),
  ...(env.XAI_STT_SMART_TURN_TIMEOUT_MS !== undefined && {
    smartTurnTimeoutMs: env.XAI_STT_SMART_TURN_TIMEOUT_MS,
  }),
};
const xaiOwnKeyTts =
  xaiKey !== undefined
    ? createTtsRouter({
        deepgram: { apiKey: '', ttsModel: env.DEEPGRAM_TTS_MODEL },
        cartesia,
        cartesiaDefaults: { ttsModel: env.CARTESIA_TTS_MODEL, ttsSpeed: env.CARTESIA_TTS_SPEED },
      })
    : undefined;
const xaiCallVoice =
  xaiKey !== undefined && xaiOwnKeyTts !== undefined
    ? serverXaiCallVoice({
        apiKey: xaiKey,
        stt: xaiSttSettings,
        ownKeys: {
          stt: createCallStt({
            deepgram: sttSettings,
            xai: xaiSttSettings,
            fallback: sttFallback,
            ...(sttIndonesian && { indonesian: sttIndonesian }),
            keyterms: (agentTerms, agentName, account) =>
              agentSttKeyterms(sttSettings, agentTerms, agentName, account),
          }),
          tts: xaiOwnKeyTts,
        },
        logger: callsLogger,
      })
    : undefined;
// Voice samples on such a server: Grok voices on its xAI key; any other voice only on a person's
// own key.
const xaiSamples =
  xaiKey !== undefined && xaiOwnKeyTts !== undefined
    ? serverXaiSampleRouter(xaiKey, xaiOwnKeyTts)
    : undefined;
const createAgent = agentFactoryFor(env);
const keys = credentialKeys(env);
// Saved agents need the credentials key; config requires it outside development.
const stores = keys && createFileStores(env.CORD_DATA_DIR, keys);
// Created below the call registry so the history hook can refer to the finished service.
// eslint-disable-next-line prefer-const
let threadService: ThreadService | undefined;
let plannedRings: PlannedRings | undefined;
let afterCallJobs: AfterCallJobs | undefined;
// Every email goes through one sender for the configured provider (EMAIL_PROVIDER, ADR-053).
const emailLog = pino(createLoggerOptions(env)).child({ component: 'email' });
const sendEmail =
  env.EMAIL_API_KEY && env.EMAIL_FROM
    ? createEmailSender(env.EMAIL_PROVIDER, {
        apiKey: env.EMAIL_API_KEY,
        from: env.EMAIL_FROM,
        log: emailLog,
      })
    : undefined;
// Service alerts to the owner (wave 1): once per subject a day.
const ownerAlert =
  env.OWNER_ALERT_TO && sendEmail
    ? createOwnerAlert({
        send: sendEmail,
        to: env.OWNER_ALERT_TO,
        log: pino(createLoggerOptions(env)).child({ component: 'alerts' }),
      })
    : undefined;
// Failing calls, pushes and server errors reach the owner by email (wave 1, track 2.2): every log
// line is counted in 5-minute windows. Computers dropping is watched by DropWatch, below.
const eventAlerts =
  ownerAlert &&
  new EventAlerts({
    rules: WAVE_ONE_RULES,
    alert: (subject, text) => void ownerAlert(subject, text, { repeatAfterMs: 60 * 60_000 }),
  });
if (eventAlerts) setLogTap((level, fields) => eventAlerts.record(level, fields));
// A data file with a few rows that no longer match keeps working; the rows are set aside in
// `<file>.rejected` (review finding 3). The next save leaves them out of the live file, so the
// owner hears about it, not just the log.
EncryptedSpeechKeyVault.onSettingsUnreadable = () => {
  storeLogger.warn({ event: 'speech_settings_unreadable' }, 'speech settings unreadable');
};
JsonFileCollection.onRowsSkipped = (file, count) => {
  storeLogger.warn({ event: 'store_rows_skipped', file: basename(file), count }, 'rows set aside');
  void ownerAlert?.(
    `Twring: data rows set aside (${basename(file)})`,
    `${count} row(s) in ${basename(file)} could not be read and were moved to ` +
      `${basename(file)}.rejected in ${env.CORD_DATA_DIR}. The people they belong to may be ` +
      'missing an agent, a phone or a setting until the rows are repaired and put back.',
  );
};
// RevenueCat's webhook (Slice 3), set below only when billing is on and REVENUECAT_WEBHOOK_AUTH is.
let revenueCatWebhook: RevenueCatWebhookOptions | undefined;
// Paid plans (ADR-057): voice minutes per person. Absent while BILLING_MODE is off, so calls,
// limits and files are exactly as before. Config requires BILLING_HASH_KEY for shadow and on.
const billing = (() => {
  if (env.BILLING_MODE === 'off' || env.BILLING_HASH_KEY === undefined) return undefined;
  const now = () => new Date();
  const complimentary = new Set(env.BILLING_COMPLIMENTARY_USERS);
  const accounts = new BillingAccounts(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'billing-accounts.json'), billingAccountSchema),
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'billing-claims.json'), claimSchema),
    now,
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'billing-spent-topups.json'), spentTopupSchema),
  );
  const meter = new MinuteMeter(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'minute-usage.json'), usageRowSchema),
    accounts,
    now,
    { complimentary: (userId) => complimentary.has(userId) },
  );
  const logger = pino(createLoggerOptions(env)).child({ component: 'billing' });
  const previewUsers = new Set(env.BILLING_PREVIEW_USERS);
  const acceptSandbox = (userId: string) =>
    env.REVENUECAT_ACCEPT_SANDBOX === true || previewUsers.has(userId);
  const secretKey = env.REVENUECAT_SECRET_KEY;
  const revenueCat =
    secretKey === undefined
      ? undefined
      : new RevenueCatSync({
          accounts,
          fetchSubscriber: (userId) => fetchSubscriber(userId, { secretKey }),
          acceptSandbox,
          now,
          logger,
        });
  // Config requires the secret key with the webhook value.
  if (revenueCat !== undefined && env.REVENUECAT_WEBHOOK_AUTH !== undefined) {
    revenueCatWebhook = {
      authorization: env.REVENUECAT_WEBHOOK_AUTH,
      sync: revenueCat,
      events: new JsonFileCollection(
        join(env.CORD_DATA_DIR, 'revenuecat-events.json'),
        revenueCatEventRowSchema,
      ),
      acceptSandbox,
      now,
    };
  }
  return new BillingService({
    mode: env.BILLING_MODE,
    ...(env.BILLING_START_AT !== undefined && { startAt: env.BILLING_START_AT }),
    previewUsers,
    meter,
    accounts,
    hashKey: env.BILLING_HASH_KEY,
    now,
    logger,
    ...(revenueCat !== undefined && { revenueCat }),
  });
})();
// The lowest app builds that understand the plan error codes; older apps get the daily ones.
const planErrorMins = {
  ...(env.PLAN_ERRORS_MIN_BUILD_ANDROID !== undefined && {
    android: env.PLAN_ERRORS_MIN_BUILD_ANDROID,
  }),
  ...(env.PLAN_ERRORS_MIN_BUILD_IOS !== undefined && { ios: env.PLAN_ERRORS_MIN_BUILD_IOS }),
};
// Per-user daily allowance, counted in its own file (needs no credentials key), and the
// service-wide daily cap that guards cost (SERVICE_DAILY_CALL_SECONDS).
// The built-in demo line's own per-day count (redesign spec 5.4), shared by calls and usage.
const demoLimits = new DailyLimits(
  new JsonFileCollection(join(env.CORD_DATA_DIR, 'demo-usage.json'), dailyUsageRowSchema),
  { callSeconds: 0, calls: DEMO_CALLS_PER_DAY },
);
// The demo line's monthly count (paid plans): only while billing is present, so off adds no file.
const demoMonth =
  billing === undefined
    ? undefined
    : new DemoMonth(
        new JsonFileCollection(
          join(env.CORD_DATA_DIR, 'demo-month-usage.json'),
          demoMonthRowSchema,
        ),
      );
const dailyLimits = new DailyLimits(
  new JsonFileCollection(join(env.CORD_DATA_DIR, 'daily-usage.json'), dailyUsageRowSchema),
  {
    // Once plan minutes are enforced the plan decides calling time: no daily seconds and no
    // per-person overrides. Before then (and for store review logins) exactly as today.
    callSeconds: () => (billing?.enforcing() === true ? 0 : env.DAILY_CALL_SECONDS_PER_USER),
    calls: env.DAILY_CALLS_PER_USER,
    ...(env.DAILY_CALL_SECONDS_OVERRIDES && {
      callSecondsFor: () =>
        billing?.enforcing() === true ? undefined : env.DAILY_CALL_SECONDS_OVERRIDES,
    }),
  },
  () => new Date(),
  {
    callSeconds: env.SERVICE_DAILY_CALL_SECONDS,
    onThreshold: (used, cap) =>
      void ownerAlert?.(
        "Twring: 80% of today's call minutes used",
        `Calls today have used ${Math.round(used / 60)} of ${Math.round(cap / 60)} minutes ` +
          '(SERVICE_DAILY_CALL_SECONDS). At the cap, new calls are refused until midnight UTC. ' +
          'Raise the cap in /etc/cord/gateway.env and restart if this is expected growth.',
      ),
  },
);
// LiveKit participant minutes this UTC month against the plan (LIVEKIT_MONTHLY_PARTICIPANT_MINUTES).
// The free plan refuses new connections at its cap, so the owner hears at 70%, 90% and 100%.
const livekitMonth = new LivekitMonth({
  rows: new JsonFileCollection(
    join(env.CORD_DATA_DIR, 'livekit-month.json'),
    livekitMonthRowSchema,
  ),
  limitMinutes: env.LIVEKIT_MONTHLY_PARTICIPANT_MINUTES,
  onThreshold:
    ownerAlert &&
    ((share, used, limit) =>
      ownerAlert(
        `Twring: ${share}% of this month's LiveKit minutes used`,
        `On ${new Date().toISOString().slice(0, 10)}, calls have used about ${used} of ${limit} ` +
          'LiveKit participant minutes this month (LIVEKIT_MONTHLY_PARTICIPANT_MINUTES; each call ' +
          'minute counts as 2, the phone and the server). At 100% on the free plan, new calls fail ' +
          'until the 1st of next month (UTC). To keep calls working, upgrade the LiveKit plan to ' +
          'Ship, then raise the setting (or set it to 0 to turn this alert off) in ' +
          '/etc/cord/gateway.env and restart.',
      )),
});
// Computers paired with `cord-connect` dial in here (ADR-023); only with saved agents configured.
const connectorLogger = pino(createLoggerOptions(env)).child({ component: 'connectors' });
// Many people's computers dropping and staying offline reach the owner by email; drops that come
// back by themselves (route blips) only get a summary log line.
const dropWatch =
  ownerAlert &&
  new DropWatch({
    alert: (subject, text) => void ownerAlert(subject, text, { repeatAfterMs: 60 * 60_000 }),
    liveCount: () => connectorHub.liveCount(),
    logger: pino(createLoggerOptions(env)).child({ component: 'alerts' }),
  });
// A stalled event loop misses pongs and looks like a network drop; this says which it was.
const stopLoopLag = watchEventLoopLag({
  logger: pino(createLoggerOptions(env)).child({ component: 'gateway' }),
});
const connectorHub = new ConnectorHub({
  ...(env.THREADS_ENABLED &&
    keys &&
    stores && {
      // Computers learn the server relays private chats (ADR-044); each account is still checked.
      // They also learn that a long permission request may carry its full text.
      features: [
        'messages',
        APPROVAL_DETAIL_FEATURE,
        ...(env.FILES_ENABLED && env.OFFICE_FILES_ENABLED ? [OFFICE_FILES_FEATURE] : []),
        ...(env.CHAT_CHOICES_ENABLED ? [CHOICES_FEATURE] : []),
        ...(env.WORK_LINE_ENABLED ? [WORK_LINE_FEATURE] : []),
        ...(env.AFTER_CALL_JOBS_ENABLED ? [AFTER_CALL_JOBS_FEATURE] : []),
        ...(env.PRIVATE_CHATS_ENABLED
          ? [SEALED_CHAT_FEATURE, SEALED_WORKING_FEATURE, SEALED_FILES_FEATURE]
          : []),
      ],
    }),
  logger: connectorLogger,
  onConnectorChange: (change) => dropWatch?.record(change),
  onHello: async (connectorId, agents) =>
    stores !== undefined &&
    (await stores.connectors.touch(connectorId, agents, new Date())) !== undefined,
});
const pairings = new PairingBook();
// Self-hosted only (TWRING_MODE=selfhost): people, paired phones and pairing codes. Hosted Twring
// gets undefined, so its routes, auth and listeners stay as they were. A bad server key is a
// configuration error: reported plainly, then exit.
async function loadSelfhostOrExit() {
  try {
    return await buildSelfhost(env, {
      keys,
      warn: (line) => connectorLogger.warn({ event: 'relay_unregistered' }, line),
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}
`);
      process.exit(1);
    }
    throw error;
  }
}
const selfhost = await loadSelfhostOrExit();
// Tells a self-hosted server's admins when a newer Twring is out; it never updates anything.
const updateCheck = selfhost && startUpdateCheck(env);
// Agents behind a web address keep the same work list as those on a computer (ADR-084).
const workLists =
  env.WORK_LINE_ENABLED && env.THREADS_ENABLED && keys
    ? new AddressWorkLists({
        keys,
        afterCall: env.AFTER_CALL_JOBS_ENABLED,
        threads: () => threadService,
        log: pino(createLoggerOptions(env)).child({ component: 'work_list' }),
      })
    : undefined;
const endpointPolicy = {
  env: env.CORD_ENV,
  connectors: connectorHub,
  ...(workLists && { workLists }),
};
// Self-hosted only: server agents shared with the space, each person in their own session.
const sharedAgents =
  selfhost && stores && keys
    ? new SharedAgents(
        stores,
        peopleSpace(selfhost.stores.people),
        sessionScopeKey(keys),
        connectorHub,
      )
    : undefined;
// Whose speech keys each person's calls, voice notes, Listen and samples use (BYOK).
// The language each person speaks (ADR-036); absent or unreadable means English.
const languages = new LanguageRepository(
  new JsonFileCollection(join(env.CORD_DATA_DIR, 'languages.json'), languageRecordSchema),
  env.TRIAL_LANGUAGES,
);
if (env.SPEECH_KEYS_IGNORED) {
  storeLogger.warn(
    { event: 'speech_keys_ignored_hosted' },
    'SPEECH_KEYS_ENABLED ignored: own speech keys are self-host only',
  );
}
// The hearing fallback keys (ADR-056), checked once at startup: ok, refused or unavailable, never
// the key. The Cartesia check lists voices, so it proves the key, not that it may use STT.
if (sttFallback.deepgramBackupApiKey !== undefined || sttFallback.cartesia !== undefined) {
  const backupKey = sttFallback.deepgramBackupApiKey;
  const cartesiaKey = sttFallback.cartesia?.apiKey;
  void Promise.all([
    backupKey === undefined ? undefined : checkSpeechKey('deepgram', backupKey),
    cartesiaKey === undefined ? undefined : checkSpeechKey('cartesia', cartesiaKey),
  ]).then(([deepgramBackup, cartesiaStt]) =>
    callsLogger.info(
      {
        event: 'stt_keys_checked',
        deepgram_backup: deepgramBackup ?? 'unset',
        cartesia: cartesiaStt ?? 'unset',
      },
      'hearing fallback keys checked',
    ),
  );
}
const speechResolver = createSpeechResolver({
  enabled: env.SPEECH_KEYS_ENABLED,
  languageFor: (userId) => languages.get(userId),
  ...(languageDetect && {
    mayDetectLanguage: (userId: string) => languages.mayDetect(userId),
  }),
  ...(stores && { vault: stores.speechKeys }),
  ...(deepgram && { deepgram }),
  ...(cartesia && { cartesia }),
  ...(xaiKey !== undefined && { xai: { apiKey: xaiKey } }),
});
// With the switch off nothing below takes a resolver, so every path behaves as before BYOK, except
// on a server on its own xAI key, whose voice notes, Listen and voices need the resolver for it.
const ownSpeech =
  (env.SPEECH_KEYS_ENABLED && stores !== undefined) || xaiKey !== undefined
    ? speechResolver
    : undefined;
// Call audio: the server's own LiveKit (hosted, and self-hosted `own`), or Twring's through the
// relay (self-hosted `twring`). Chosen here once; the server never switches by itself.
const callAudioSource: CallAudioSource | undefined =
  selfhost !== undefined && env.TWRING_AUDIO === 'twring'
    ? { kind: 'twring', relay: selfhost.relay }
    : livekit && { kind: 'own', config: livekit, selfhost: selfhost !== undefined };
// The voice pause's speech gate (ADR-015): loaded in the background, never blocking startup. Calls
// placed before it loads, or with no model, keep the level-only rule. VOICE_SPEECH_GATE=off disables it.
let speechModel: SpeechModel | undefined;
if (process.env.VOICE_SPEECH_GATE !== 'off') {
  void loadSileroModel({ logger: callsLogger }).then((model) => {
    speechModel = model;
  });
}
const calls: LiveKitCalls | undefined =
  callAudioSource &&
  createLiveKitCalls(callAudioSource, {
    env,
    scheduler: systemScheduler,
    logger: callsLogger,
    speechDetector: ({ onError }) => speechModel && createSpeechDetector(speechModel, { onError }),
    ...(createAgent && { createAgent }),
    ...(deepgram &&
      tts && {
        voice: {
          // The default hearing (no agent) gets the same fallback chain as agent calls.
          stt: createCallStt({
            deepgram,
            xai: xaiSttSettings,
            fallback: sttFallback,
            ...(sttIndonesian && { indonesian: sttIndonesian }),
            keyterms: () => [...deepgram.sttKeyterms],
          })([]),
          tts: createDeepgramTts({ apiKey: deepgram.apiKey, model: deepgram.ttsModel }),
        },
        sttForKeyterms: createCallStt({
          deepgram,
          fallback: sttFallback,
          ...(sttIndonesian && { indonesian: sttIndonesian }),
          ...(languageDetect && { detect: languageDetect }),
          xai: {
            endpointingMs: env.XAI_STT_ENDPOINTING_MS,
            ...(env.XAI_STT_SMART_TURN !== undefined && { smartTurn: env.XAI_STT_SMART_TURN }),
            ...(env.XAI_STT_SMART_TURN_TIMEOUT_MS !== undefined && {
              smartTurnTimeoutMs: env.XAI_STT_SMART_TURN_TIMEOUT_MS,
            }),
          },
          keyterms: (agentTerms, agentName, account) =>
            agentSttKeyterms(deepgram, agentTerms, agentName, account),
        }),
        ttsForVoice: (voiceId: string, speech?: ResolvedSpeech, options?: { noBackup?: boolean }) =>
          tts.forCall(voiceId, speech, options),
      }),
    ...xaiCallVoice,
    ...(stores && {
      history: {
        record: async (
          userId: string,
          item: Parameters<typeof stores.history.record>[1],
          transcript?: CallTranscript,
        ) => {
          await stores.history.record(userId, item);
          if (threadService) await threadService.recordCall(userId, item, transcript);
        },
        list: (userId: string, limit: number) => stores.history.list(userId, limit),
        usageRollup: (userId: string, sinceDay?: string) =>
          stores.history.usageRollup(userId, sinceDay),
        delete: (userId: string, id: string) => stores.history.delete(userId, id),
        deleteAllForUser: (userId: string) => stores.history.deleteAllForUser(userId),
      },
    }),
    onCallFinished: ({ ownerId, startedAt, durationS }) =>
      dailyLimits.addCallSeconds(ownerId, utcDay(startedAt), durationS),
    onRoomUsage: (gatewayConnectedS) => livekitMonth.addCall(gatewayConnectedS),
    // Whoever calls an agent needs no ring about its messages (ADR-073), nor the one they planned
    // with it for right now (ADR-081).
    onCallStarted: ({ ownerId, agentId }) => {
      threadService?.callStarted(ownerId, agentId);
      plannedRings?.callStarted(ownerId, agentId);
    },
    // The jobs this call left open (ADR-084), and a ring held for after it (ADR-063).
    onCallOver: (call) => {
      ringService.callEnded(call.ownerId, call.agentId);
      afterCallJobs?.callOver(call);
    },
    ...(stores && {
      workReach: createWorkReach({
        ...threadAgentAccess(stores, endpointPolicy, connectorHub, sharedAgents),
        // Not the ones a server's owner shares: only a person's own agents.
        agents: stores.agents,
        // Both are created below.
        threads: () => threadService,
        ring: () => ringService,
      }),
    }),
  });
// The owner hears when live calls near CALL_MAX_CONCURRENT: time to plan a bigger server.
if (calls !== undefined && ownerAlert !== undefined) {
  watchConcurrency({
    count: () => calls.registry.activeCount,
    limit: env.CALL_MAX_CONCURRENT,
    alert: (live, limit) =>
      void ownerAlert(
        'Twring: calls near the limit',
        `${live} calls were live at once (limit ${limit}, CALL_MAX_CONCURRENT). New calls are ` +
          'refused at the limit. Plan a bigger server, or measure it again with scripts/load-test.ts.',
      ),
  });
}

// The owner hears when the data disk runs low: a full disk stops every save and upload.
if (ownerAlert !== undefined) {
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  watchDisk({
    path: env.CORD_DATA_DIR,
    statfs: (path) => statfs(path),
    alert: ({ freeBytes, totalBytes }) =>
      void ownerAlert(
        'Twring: disk space low',
        `The data disk (${env.CORD_DATA_DIR}) has ${gb(freeBytes)} GB free of ${gb(totalBytes)} GB. ` +
          'When it fills, saves and uploads fail. Free space (old backups in /var/backups/cord) ' +
          'or grow the disk.',
      ),
    onError: (error) =>
      storeLogger.warn(
        { event: 'disk_check_failed', err: toSafeError(error) },
        'disk check failed',
      ),
  });
}

// The agent rings its owner (ADR-024). Invites survive a restart; push is optional.
const ringLogger = pino(createLoggerOptions(env)).child({ component: 'ring' });
const ringStores: RingStores = {
  devices: new DeviceRepository(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'devices.json'), deviceRecordSchema),
    // Seals message pushes for phones that sent a key (ADR-043 Phase B); none without store keys.
    keys ? new CredentialCipher(keys) : undefined,
  ),
  settings: new RingSettingsRepository(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'ring-settings.json'), ringSettingsRecordSchema),
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'ring-soon-wait.json'), soonWaitRecordSchema),
  ),
  invites: new InviteRepository(
    new JsonFileCollection(join(env.CORD_DATA_DIR, 'ring-invites.json'), inviteRecordSchema),
  ),
};
let androidPush: PushSender | undefined;
if (env.FCM_SERVICE_ACCOUNT_FILE !== undefined) {
  try {
    androidPush = new FcmPushSender({
      account: await loadServiceAccount(env.FCM_SERVICE_ACCOUNT_FILE),
    });
  } catch (error) {
    ringLogger.warn({ event: 'push_unconfigured', err: toSafeError(error) }, 'FCM not loaded');
  }
} else {
  ringLogger.warn(
    { event: 'push_unconfigured' },
    'FCM_SERVICE_ACCOUNT_FILE not set: rings are not pushed',
  );
}
// iPhones: APNs straight from the gateway.
let iosPush: ApnsPushSender | undefined;
if (env.APNS_KEY_FILE !== undefined && env.APNS_KEY_ID && env.APNS_TEAM_ID) {
  try {
    iosPush = new ApnsPushSender({
      keyPem: await loadApnsKey(env.APNS_KEY_FILE),
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
      bundleId: env.APNS_BUNDLE_ID,
      environment: env.APNS_ENV,
    });
  } catch (error) {
    ringLogger.warn({ event: 'apns_unconfigured', err: toSafeError(error) }, 'APNs not loaded');
  }
}
const routedPush =
  androidPush !== undefined || iosPush !== undefined
    ? new RoutedPushSender({
        ...(androidPush !== undefined && { android: androidPush }),
        ...(iosPush !== undefined && { ios: iosPush }),
      })
    : undefined;
// Self-hosted servers ring through Twring's relay, sealed; hosted Twring uses FCM/APNs as before.
const ringPush = ringPushWiring(selfhost, routedPush);
// Sign in with Apple: ends an Apple account's sign-in when it is deleted (app-store-sign-in.md).
let appleRevoker: AppleSignInRevoker | undefined;
if (
  env.APPLE_SIGNIN_KEY_FILE !== undefined &&
  env.APPLE_SIGNIN_KEY_ID &&
  env.APPLE_SIGNIN_TEAM_ID
) {
  try {
    appleRevoker = new AppleSignInRevoker({
      keyPem: await loadApnsKey(env.APPLE_SIGNIN_KEY_FILE),
      keyId: env.APPLE_SIGNIN_KEY_ID,
      teamId: env.APPLE_SIGNIN_TEAM_ID,
      clientId: env.APPLE_SIGNIN_CLIENT_ID,
    });
  } catch (error) {
    ringLogger.warn(
      { event: 'apple_signin_unconfigured', err: toSafeError(error) },
      'Sign in with Apple key not loaded',
    );
  }
}
const ringService = new RingService({
  stores: ringStores,
  ...(stores && { history: stores.history }),
  ...ringPush,
  // With push on, a ring nobody could receive is refused so the agent messages instead.
  requireRingPhone: true,
  // Paid plans: no minutes, no rings (only while billing enforces for this person).
  ...(billing !== undefined && { noMinutes: (userId: string) => billing.noMinutes(userId) }),
  inCall: (userId) => calls?.registry.hasCallInUse(userId) ?? false,
  hasLiveCall: (userId) => calls?.registry.hasLiveCall(userId) ?? false,
  inCallWith: (userId, agentId) => calls?.registry.hasLiveCallToAgent(userId, agentId) ?? false,
  scheduler: systemScheduler,
  logger: ringLogger,
  // Private chats (ADR-044): rings carry fixed words. The store is created below.
  privateChat: (userId, agentId) =>
    threadStore ? threadStore.isPrivate(userId, agentId) : Promise.resolve(false),
  // A message's ring is over once it is seen (ADR-073). The store is created below.
  messageWaits: (userId, agentId, messageId) =>
    threadStore?.awaitsOwner(userId, agentId, messageId) ?? true,
  onSettled: async (invite) => {
    try {
      if (threadService && invite.status !== 'pending') {
        const cardId = await threadService.recordRing({ ...invite, status: invite.status });
        if (invite.status === 'missed' && neverRang(invite))
          await threadService.pushMissedRing(invite, cardId);
        await threadService.pushSettledResult(invite);
      }
    } finally {
      await plannedRings?.ringSettled(invite);
    }
  },
});

const threadDbPath = env.CORD_THREADS_DB ?? join(env.CORD_DATA_DIR, 'threads.db');
// Every /v1 route and phone upgrade uses the same verified user (ADR-021).
const auth = createRequestAuth(
  selectAuthenticator(env, selfhost && { authenticator: selfhost.authenticator }),
  selfhost?.publicRoutes,
);
const threadStore =
  env.THREADS_ENABLED && keys && stores
    ? new SqliteThreadStore(threadDbPath, new CredentialCipher(messageKeys(keys)))
    : undefined;
// Private chats (ADR-044): device keys and pairing offers. Only with the flag, so no file appears
// on a server that has not turned them on.
const e2eDevices =
  env.PRIVATE_CHATS_ENABLED && threadStore
    ? new E2eDeviceStore(join(env.CORD_DATA_DIR, 'e2e.db'))
    : undefined;
// Twring ID and username (ADR-066). Config requires BILLING_HASH_KEY with the flag. With the flag
// off, a file left from when it was on is still opened, so Delete account clears it too. A file
// that cannot be opened never stops startup: the routes answer 503, and Delete account fails, with
// the flag on or off, rather than leave the person in the file.
const identityDbPath = join(env.CORD_DATA_DIR, 'identity.db');
const identityUnavailable = (error: unknown) => {
  storeLogger.error(
    { event: 'identity_store_unavailable', err: toSafeError(error) },
    'identity.db could not be opened',
  );
  void ownerAlert?.(
    'Twring: Twring IDs and usernames are off',
    `identity.db in ${env.CORD_DATA_DIR} could not be opened. Calls and chats work, but Settings ` +
      'cannot show the Twring ID or username, and Delete account fails until the file opens. ' +
      'Check BILLING_HASH_KEY is set, repair or restore the file, and restart.',
  );
};
const identityStore =
  env.BILLING_HASH_KEY !== undefined && (env.IDENTITY_ENABLED || existsSync(identityDbPath))
    ? openIdentityStore(identityDbPath, { hashKey: env.BILLING_HASH_KEY }, identityUnavailable)
    : undefined;
const identityLeftUnread = identityStore === undefined && existsSync(identityDbPath);
if (identityLeftUnread && env.BILLING_HASH_KEY === undefined)
  identityUnavailable(new Error('BILLING_HASH_KEY is not set'));
const fileService =
  env.FILES_ENABLED && threadStore && keys
    ? new FileService(
        threadStore,
        new FileBlobStore(join(env.CORD_DATA_DIR, 'files')),
        keys,
        env.CORD_PUBLIC_URL,
        pino(createLoggerOptions(env)).child({ component: 'files' }),
        {
          officeFiles: env.OFFICE_FILES_ENABLED,
          // A plan's storage applies only while it is enforced; otherwise today's quota (ADR-057).
          ...(billing !== undefined && {
            quotaBytesFor: (userId: string) => billing.storageBytes(userId),
          }),
        },
      )
    : undefined;
const phoneSocketHub = threadStore
  ? new PhoneSocketHub({
      auth,
      ratePerMinute: env.PHONE_SOCKET_RATE_PER_MINUTE,
      trustProxy: env.TRUST_PROXY,
      onFocus: (userId, agentId) => threadService?.focusProgress(userId, agentId),
      log: pino(createLoggerOptions(env)).child({ component: 'phone_socket' }),
    })
  : undefined;
threadService =
  threadStore && stores
    ? new ThreadService({
        store: threadStore,
        ...(fileService && { files: fileService }),
        fileFetchEnv: env.CORD_ENV,
        ...threadAgentAccess(stores, endpointPolicy, connectorHub, sharedAgents),
        choices: env.CHAT_CHOICES_ENABLED,
        hasLiveCallToAgent: (userId, agentId) =>
          calls?.registry.hasLiveCallToAgent(userId, agentId) ?? false,
        callAgent: (userId, callId) => calls?.registry.callAgent(userId, callId),
        ring: ringService,
        isFocused: (userId, agentId) => phoneSocketHub?.isFocused(userId, agentId) ?? false,
        confirmFocused: (userId, agentId) =>
          phoneSocketHub?.confirmFocused(userId, agentId) ?? Promise.resolve(false),
        chatGone: (userId, agentId) => afterCallJobs?.forget(userId, agentId),
        notify: (userId, frame, feature) => phoneSocketHub?.publish(userId, frame, feature),
        ...(env.PRIVATE_CHATS_ENABLED && {
          privateChats: privateChatAccess(env, connectorHub),
        }),
        log: pino(createLoggerOptions(env)).child({ component: 'threads' }),
      })
    : undefined;
if (threadService) await threadService.start();
// Private chats (ADR-044): computers' sealed replies reach the chats only with the flag on.
if (threadService && env.PRIVATE_CHATS_ENABLED) {
  const service = threadService;
  connectorHub.setSealedReplyListener(
    (from, frame) =>
      void service
        .receiveSealed(from, frame)
        .catch((error: unknown) =>
          connectorLogger.warn(
            { event: 'e2e_reply_failed', error: error instanceof Error ? error.name : 'unknown' },
            'e2e_reply_failed',
          ),
        ),
  );
}
if (fileService) await fileService.sweep();
const fileSweepTimer =
  fileService &&
  setInterval(
    () =>
      void fileService
        .sweep()
        .catch((error: unknown) =>
          callsLogger.warn(
            { event: 'file_sweep_failed', error: error instanceof Error ? error.name : 'unknown' },
            'file_sweep_failed',
          ),
        ),
    6 * 60 * 60_000,
  );
fileSweepTimer?.unref();
// Missed RevenueCat webhooks (Slice 3): hourly, at most 50 reads; nothing without the secret key.
if (billing !== undefined && env.REVENUECAT_SECRET_KEY !== undefined) {
  setInterval(
    () =>
      void billing.recheckStale(24 * 60 * 60_000).catch((error: unknown) =>
        callsLogger.warn(
          {
            event: 'revenuecat_recheck_failed',
            error: error instanceof Error ? error.name : 'unknown',
          },
          'revenuecat_recheck_failed',
        ),
      ),
    60 * 60_000,
  ).unref();
}
await ringService.recover();
// "Ring me tomorrow" (ADR-081): what was planned before a restart is taken up here.
const plannedRingStore = new PlannedRingRepository(
  new JsonFileCollection(join(env.CORD_DATA_DIR, 'planned-rings.json'), plannedRingRecordSchema),
);
if (env.PLANNED_RINGS_ENABLED && threadService && stores) {
  const threads = threadService;
  const access = threadAgentAccess(stores, endpointPolicy, connectorHub, sharedAgents);
  plannedRings = new PlannedRings({
    ...access,
    store: plannedRingStore,
    ring: ringService,
    invites: ringStores.invites,
    // Not the ones a server's owner shares: only a person's own agents.
    agents: stores.agents,
    computerLinked: async (userId, connectorId) =>
      (await stores.connectors.get(userId, connectorId)) !== undefined,
    hasLiveCallToAgent: (userId, agentId) =>
      calls?.registry.hasLiveCallToAgent(userId, agentId) ?? false,
    isPrivate: (userId, agentId) => threads.isPrivate(userId, agentId),
    recordUnrung: (userId, agentId, agentName, text) =>
      threads.recordUnrungCall(userId, agentId, agentName, text),
    deliverRest: async (userId, agentId, agentName, text, idempotencyKey) => {
      await threads.deliverResult(userId, agentId, {
        text,
        origin: 'agent',
        urgency: 'normal',
        idempotencyKey,
        target: { agentName },
      });
    },
    scheduler: systemScheduler,
    logger: ringLogger,
  });
  await plannedRings.recover();
}
// The jobs a call left open (ADR-084): calls that ended shortly before a restart are taken up here.
if (env.AFTER_CALL_JOBS_ENABLED && threadService && stores) {
  afterCallJobs = new AfterCallJobs({
    ...threadAgentAccess(stores, endpointPolicy, connectorHub, sharedAgents),
    threads: threadService,
    // Not the ones a server's owner shares: only a person's own agents.
    agents: stores.agents,
    ...(sharedAgents && { isShared: (record) => sharedAgents.isShared(record) }),
    hasLiveCallToAgent: (userId, agentId) =>
      calls?.registry.hasLiveCallToAgent(userId, agentId) ?? false,
    scheduler: systemScheduler,
    logger: pino(createLoggerOptions(env)).child({ component: 'threads' }),
  });
  afterCallJobs.recover();
}

const readinessChecks: ReadinessCheck[] = [];
const ownRooms = calls?.rooms;
if (ownRooms !== undefined) readinessChecks.push({ name: 'livekit', check: () => ownRooms.ping() });

const notifyVars = ['EMAIL_API_KEY', 'WAITLIST_NOTIFY_TO', 'EMAIL_FROM'] as const;
const missingNotifyVars = notifyVars.filter((key) => env[key] === undefined);
const notifyLog = pino(createLoggerOptions(env));
if (missingNotifyVars.length > 0 && missingNotifyVars.length < notifyVars.length) {
  notifyLog.warn(
    { event: 'email_notify_incomplete', missing: missingNotifyVars },
    'email to people and the owner is not configured',
  );
}
// Hosted Twring keeps places for new people (ADR-051); a self-hosted server has none.
const placesEnabled = env.PLACES_ENABLED && selfhost === undefined;
if (
  !placesEnabled &&
  selfhost === undefined &&
  env.AUTH_MODE === 'supabase' &&
  env.CORD_ENV === 'production'
) {
  notifyLog.warn(
    { event: 'places_disabled_in_production' },
    'PLACES_ENABLED is off: every signed-in person can use this hosted server',
  );
}
const placesCollection = new JsonFileCollection(
  join(env.CORD_DATA_DIR, 'places.json'),
  placeRecordSchema,
);
// One email an hour after joining on the website without the app (ADR-083), and one reminder to
// connect an agent, 24 h after a member first opens the app with none (owner decision 2026-11-18).
// Hosted Twring only: they need places and saved agents.
const AGENT_REMINDER_EVERY_MS = 10 * 60_000;
const agentReminder =
  sendEmail && env.WAITLIST_NOTIFY_TO && placesEnabled && stores
    ? new NoAgentReminder({
        records: new JsonFileCollection(
          join(env.CORD_DATA_DIR, 'no-agent-reminders.json'),
          noAgentReminderRecordSchema,
        ),
        hasAgent: async (userId) => (await stores.agents.list(userId)).length > 0,
        hasCalled: async (userId) => (await stores.history.list(userId, 1)).length > 0,
        hasPhone: async (userId) => (await ringStores.devices.list(userId)).length > 0,
        getApp: env.GET_APP_EMAIL_ENABLED,
        stops: () =>
          readEmailStops(join(env.CORD_DATA_DIR, 'email-stops.json'), () =>
            notifyLog.error(
              { event: 'email_stops_invalid' },
              'email-stops.json is not a list of account ids: no automatic email is sent',
            ),
          ),
        onGetApp: (outcome) => notifyLog.info({ event: 'get_app_email', outcome }, 'get_app_email'),
        send: sendEmail,
        replyTo: env.WAITLIST_NOTIFY_TO,
      })
    : undefined;
// What people can have mailed to themselves (ADR-083); hosted Twring only.
const emailMe =
  env.EMAIL_ME_ENABLED && sendEmail && selfhost === undefined
    ? {
        send: sendEmail,
        ...(env.WAITLIST_NOTIFY_TO !== undefined && { replyTo: env.WAITLIST_NOTIFY_TO }),
      }
    : undefined;
if (agentReminder !== undefined) {
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    agentReminder
      .run()
      .catch((error: unknown) =>
        notifyLog.warn(
          { event: 'agent_reminder_failed', err: toSafeError(error) },
          'agent_reminder_failed',
        ),
      )
      .finally(() => (busy = false));
  }, AGENT_REMINDER_EVERY_MS).unref();
}
// Post-call notes and ratings of 3 stars or fewer reach the owner every hour.
if (sendEmail && env.WAITLIST_NOTIFY_TO) {
  const markFile = join(env.CORD_DATA_DIR, 'feedback-digest.json');
  const feedbackDigest = new FeedbackDigest({
    to: env.WAITLIST_NOTIFY_TO,
    readRows: () => readFeedbackFile(join(env.CORD_DATA_DIR, 'call-feedback.json')),
    readNotes: () => readNotesFile(join(env.CORD_DATA_DIR, 'app-notes.json')),
    loadMark: () => loadDigestMark(markFile),
    saveMark: (at) => saveDigestMark(markFile, at),
    send: sendEmail,
    agentName: async (userId, agentId) => (await stores?.agents.get(userId, agentId))?.name,
    onReadError: (source, error) =>
      notifyLog.warn(
        { event: 'feedback_digest_read_failed', source, err: toSafeError(error) },
        'feedback_digest_read_failed',
      ),
  });
  let digestBusy = false;
  const runDigest = () => {
    if (digestBusy) return;
    digestBusy = true;
    feedbackDigest
      .run()
      .catch((error: unknown) =>
        notifyLog.warn(
          { event: 'feedback_digest_failed', err: toSafeError(error) },
          'feedback_digest_failed',
        ),
      )
      .finally(() => (digestBusy = false));
  };
  runDigest();
  setInterval(runDigest, FEEDBACK_DIGEST_EVERY_MS).unref();
}

// Deepgram voice notes: on the server key, or on a server with none (its own xAI key) only on a
// person's own Deepgram key.
const deepgramNotes =
  deepgram || xaiKey !== undefined
    ? createPrerecordedTranscriber(
        deepgram?.apiKey ?? '',
        fetch,
        undefined,
        (status) =>
          notifyLog.warn(
            { event: 'voice_note_keyterms_refused', status },
            'voice note words refused by the provider; transcribed without them',
          ),
        (heard) =>
          notifyLog.info(
            {
              event: 'voice_note_heard_again',
              language: heard.first,
              first_empty: heard.firstEmpty,
              used: heard.used,
              confidence: heard.confidence,
            },
            'voice note heard again in other languages',
          ),
      )
    : undefined;
// Voice notes on Twring's key fall back like calls (ADR-056): backup key, then Cartesia batch.
const voiceNotes =
  deepgramNotes &&
  (deepgram
    ? withPrerecordedFallback({
        primary: deepgramNotes,
        serverKey: deepgram.apiKey,
        ...(deepgram.backupApiKey !== undefined && { backupKey: deepgram.backupApiKey }),
        ...(sttFallback.cartesia !== undefined && {
          cartesia: createCartesiaTranscriber(sttFallback.cartesia.apiKey),
        }),
        health: sttHealth,
        onFailover: (from, to, reason) =>
          notifyLog.warn(
            {
              event: 'stt_failover',
              scope: 'voice_note',
              from,
              to,
              reason_code: reason,
              own_key: false,
            },
            'hearing provider failover',
          ),
      })
    : ownDeepgramKeyOnly(deepgramNotes));
/**
 * add_words during a call (ADR-042): the owner's live calls rebuild their word list and push it to
 * Flux with Configure. Counts only in the log, never the words.
 */
const wordsAdded =
  stores === undefined
    ? undefined
    : (ownerId: string): void => {
        const registry = calls?.registry;
        if (registry === undefined) return;
        void registry
          .refreshKeyterms(ownerId, async (agent) => {
            const { agentTerms, account } = liveCallWords(await stores.agents.list(ownerId), agent);
            return agentSttKeyterms(sttSettings, agentTerms, agent.agentName, account);
          })
          .catch((error: unknown) =>
            callsLogger.warn({ event: 'stt_keyterms_refresh_failed', err: toSafeError(error) }),
          );
      };

// Hosted Twring's operator account deletion socket (ADR-058); set by buildApp when configured.
let accountAdminDeps: AccountAdminDeps | undefined;
let accountAdminServer: FastifyInstance | undefined;
const app = buildApp({
  ...(wordsAdded !== undefined && { wordsAdded }),
  env,
  places: { places: placesCollection },
  ...(agentReminder && { agentReminder }),
  ...(emailMe && { appLinkEmail: emailMe }),
  logger: createLoggerOptions(env),
  readinessChecks,
  auth,
  ...(selfhost && { selfhost: selfhost.routes }),
  ...(sharedAgents && { sharedAgents }),
  ...(env.CONNECTOR_MCP_ENABLED &&
    env.SUPABASE_URL && {
      mcp: {
        authenticate: mcpAuthenticator({
          supabaseUrl: env.SUPABASE_URL,
          ...(env.PASSWORD_SIGNIN_EMAILS !== undefined && {
            passwordEmails: env.PASSWORD_SIGNIN_EMAILS,
          }),
        }),
      },
    }),
  calls: {
    registry: calls?.registry,
    createRatePerMinute: env.CALL_CREATE_RATE_PER_MINUTE,
    readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
    // Production calls always go to a saved agent; the test line is for development and staging.
    allowTestLine: env.CORD_ENV !== 'production',
    dailyLimits,
    ...(billing !== undefined && { billing }),
    planErrorMins,
    // The built-in demo line every account can call (redesign spec 5.4), counted in its own file.
    demoLine: {
      enabled: env.DEMO_LINE_ENABLED,
      limits: demoLimits,
      ...(demoMonth !== undefined && { month: demoMonth }),
      // Store reviewers (ADR-051) are never stopped by the demo line's daily or monthly count.
      ...(env.PASSWORD_SIGNIN_EMAILS !== undefined && { uncounted: env.PASSWORD_SIGNIN_EMAILS }),
      // With an Anthropic key the line is the Twring guide (ADR-052). The key stays here.
      ...(env.ANTHROPIC_API_KEY !== undefined && {
        guide: {
          apiKey: env.ANTHROPIC_API_KEY,
          model: env.TWRING_GUIDE_MODEL,
          cartesia: cartesia !== undefined,
          // Live once billing is enforced (BILLING_START_AT), else GUIDE_PRICING_PHASE.
          pricingPhase: () => (billing?.enforcing() === true ? 'live' : env.GUIDE_PRICING_PHASE),
        },
      }),
    },
    refusals: new RefusalCounter(
      new JsonFileCollection(join(env.CORD_DATA_DIR, 'call-refusals.json'), refusalRowSchema),
    ),
    ...(stores && {
      resolveAgent: savedAgentResolver(
        stores,
        endpointPolicy,
        auth.userFor,
        sharedAgents,
        auth.profileFor,
        env.TRIAL_LANGUAGES,
      ),
      connectorStatus: connectorCallStatus(stores.connectors, connectorHub),
    }),
    speech: speechResolver,
  },
  agents: {
    stores,
    policy: endpointPolicy,
    writeRatePerMinute: env.AGENT_WRITE_RATE_PER_MINUTE,
    testRatePerMinute: env.AGENT_TEST_RATE_PER_MINUTE,
    readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
    testsEnabled: env.AGENT_TESTS_ENABLED,
    cartesiaVoices: cartesia !== undefined,
    ...(xaiKey !== undefined && { serverXaiVoices: true }),
    ...(ownSpeech && { speech: ownSpeech }),
    ...(env.TRIAL_LANGUAGES.length > 0 && {
      trialLanguages: env.TRIAL_LANGUAGES,
      languageFor: (userId: string) => languages.get(userId),
    }),
    ...(keys && { avatars: new AvatarStore(env.CORD_DATA_DIR, keys) }),
  },
  ...(threadService &&
    threadStore && {
      threads: {
        service: threadService,
        ...(phoneSocketHub && { socketHub: phoneSocketHub }),
        store: threadStore,
        writeRatePerMinute: env.THREAD_WRITE_RATE_PER_MINUTE,
        readRatePerMinute: env.THREAD_READ_RATE_PER_MINUTE,
        messagesPerDay: env.THREAD_MESSAGES_PER_DAY,
        ...(voiceNotes && { transcribeVoiceNote: voiceNotes }),
        ...(!ownSpeech && { languageFor: (userId: string) => languages.get(userId) }),
        // A person's own keys (BYOK), including xAI listening on their own xAI key, and the
        // server's own xAI key on a self-hosted server without Deepgram.
        ...(ownSpeech && {
          speech: ownSpeech,
          transcribeWithXai: createXaiTranscriber(fetch, undefined, (status) =>
            notifyLog.warn(
              { event: 'voice_note_keyterms_refused', provider: 'xai', status },
              'voice note words refused by the provider; transcribed without them',
            ),
          ),
        }),
        // Voice notes hear the agent's words (owner's and agent-added) and name, as its calls do.
        ...(stores && {
          wordsFor: async (userId: string, agentId: string) => {
            // Only the keyterm settings are read here, never the API key: hosted Twring passes
            // its real Deepgram config (`deepgram` is set), and a server without Deepgram gets
            // the same keyterm defaults from the keyless config above.
            const agent = await stores.agents.get(userId, agentId);
            return agentSttKeyterms(sttSettings, agent?.keyterms ?? [], agent?.name);
          },
        }),
      },
    }),
  ...(fileService &&
    stores && {
      files: {
        service: fileService,
        agents: stores.agents,
        readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
      },
    }),
  ...(threadService &&
    threadStore && {
      messageSpeech: {
        ...(deepgram && { deepgram: { apiKey: deepgram.apiKey } }),
        ...(cartesia && { cartesia }),
        cartesiaDefaults: { ttsModel: env.CARTESIA_TTS_MODEL, ttsSpeed: env.CARTESIA_TTS_SPEED },
        ...(ownSpeech && { speech: ownSpeech }),
      },
    }),
  // Listen, voice notes, usage and Delete my data; absent (BILLING_MODE off): all as before.
  ...(billing !== undefined && {
    billing: {
      service: billing,
      planErrorMins,
      ...(revenueCatWebhook !== undefined && { revenueCatWebhook }),
    },
  }),
  me: {
    deleteRatePerMinute: env.DATA_DELETE_RATE_PER_MINUTE,
    ...(appleRevoker !== undefined && { appleRevoker }),
    ...(env.ACCOUNT_ADMIN_SOCKET !== undefined && {
      accountAdmin: (deps: AccountAdminDeps) => {
        accountAdminDeps = deps;
      },
    }),
  },
  speechKeys: {
    enabled: env.SPEECH_KEYS_ENABLED,
    writeRatePerMinute: env.SPEECH_KEY_WRITE_RATE_PER_MINUTE,
  },
  identity: {
    enabled: env.IDENTITY_ENABLED,
    store: identityStore,
    leftUnread: identityLeftUnread,
    readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
  },
  usage: {
    dailyLimits,
    demoLine: { enabled: env.DEMO_LINE_ENABLED, limits: demoLimits },
    readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
  },
  notice: {
    ...(serviceNotice !== undefined && { notice: serviceNotice }),
    ...(selfhost !== undefined &&
      updateCheck !== undefined && {
        update: {
          notice: () => updateCheck.notice(),
          isAdmin: (userId: string) => selfhost.stores.people.isAdmin(userId),
        },
      }),
    readRatePerMinute: env.API_READ_RATE_PER_MINUTE,
  },
  ...(selfhost === undefined &&
    env.CORD_PUBLIC_URL !== undefined && { goPage: { server: env.CORD_PUBLIC_URL } }),
  publicPages: {
    operatorName: env.CORD_OPERATOR_NAME,
    ...(env.CORD_OPERATOR_URL !== undefined && { operatorUrl: env.CORD_OPERATOR_URL }),
    supportEmail: env.CORD_SUPPORT_EMAIL,
  },
  ...(e2eDevices && {
    e2e: { devices: e2eDevices, writeRatePerMinute: env.THREAD_WRITE_RATE_PER_MINUTE },
  }),
  connectors: {
    hub: connectorHub,
    pairings,
    writeRatePerMinute: env.AGENT_WRITE_RATE_PER_MINUTE,
    claimRatePerMinute: env.CONNECTOR_CLAIM_RATE_PER_MINUTE,
    socketRatePerMinute: env.CONNECTOR_SOCKET_RATE_PER_MINUTE,
    // The page the line names is the one mounted above.
    ...(selfhost === undefined &&
      env.GO_LINK_BASE !== undefined && {
        goLink: { base: env.GO_LINK_BASE, agents: env.GO_LINK_AGENTS },
      }),
    ...(emailMe && { emailLine: { ...emailMe, server: env.CORD_PUBLIC_URL } }),
  },
  language: {
    store: languages,
    writeRatePerMinute: env.AGENT_WRITE_RATE_PER_MINUTE,
    ...(env.LANGUAGE_DETECT === 'live' &&
      cartesia !== undefined && { switchesTo: env.LANGUAGE_SWITCH_TO }),
  },
  ring: {
    stores: ringStores,
    service: ringService,
    connectorRatePerMinute: env.CONNECTOR_SOCKET_RATE_PER_MINUTE,
    writeRatePerMinute: env.AGENT_WRITE_RATE_PER_MINUTE,
    testRings: new DailyLimits(
      new JsonFileCollection(join(env.CORD_DATA_DIR, 'test-rings.json'), dailyUsageRowSchema),
      { callSeconds: 0, calls: TEST_RINGS_PER_DAY },
    ),
    ...(plannedRings !== undefined && { planned: plannedRings }),
    plannedLeft: plannedRingStore,
  },
  ...((tts ?? xaiSamples) && {
    voiceSamples: {
      samples: new VoiceSampleCache(
        join(env.CORD_DATA_DIR, 'voice-samples'),
        sampleSynthesizer((tts ?? xaiSamples)!),
      ),
      ratePerMinute: env.VOICE_SAMPLE_RATE_PER_MINUTE,
      enabled: env.VOICE_SAMPLES_ENABLED,
      // The Indonesian voices only while the trial is on (ADR-059).
      offered: (voiceId) =>
        voiceList({
          cartesia: cartesia !== undefined,
          ...(xaiKey !== undefined && { xaiServer: true }),
          ...(env.TRIAL_LANGUAGES.includes('id') && { language: 'id' as const }),
        }).voices.some((v) => v.id === voiceId),
      // A voice the server cannot make is sampled with the person's own key, never cached.
      ...(ownSpeech && {
        ownKeySample: createOwnKeySample(ownSpeech, (tts ?? xaiSamples)!),
      }),
    },
  }),
});
if (stores === undefined) {
  app.log.warn(
    'CORD_CREDENTIALS_KEY not set: /v1/agents will answer 503 (development only; see docs/DEVELOPMENT.md)',
  );
}
if (calls === undefined) {
  app.log.warn('LIVEKIT_* not set: /v1/calls will answer 503 (development only)');
}

// The deploy script waits for this to read 0 before restarting.
if (calls !== undefined) {
  const liveCallsFile = join(env.CORD_DATA_DIR, 'live-calls');
  watchLiveCalls({
    count: () => calls.registry.activeCount,
    write: (text) => writeFile(liveCallsFile, text),
  });
}

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  try {
    // New calls are refused first ("Twring is updating"), live calls are ended cleanly (rooms
    // closed, history saved), and only then does the HTTP server stop.
    await gracefulShutdown({
      drain: () => {
        // Our own shutdown disconnects every computer: not something to alert about.
        eventAlerts?.stop();
        dropWatch?.stop();
        updateCheck?.stop();
        stopLoopLag();
        calls?.registry.drain();
        ringService.drain();
        plannedRings?.close();
        afterCallJobs?.close();
      },
      liveCalls: () => calls?.registry.activeCount ?? 0,
      endCalls: async () => {
        if (calls === undefined) return;
        await calls.registry.shutdown();
        await disposeLiveKit();
      },
      closeServer: () => app.close(),
      closeRest: async () => {
        // Its last writes need the chats and the rings.
        await plannedRings?.idle();
        await afterCallJobs?.idle();
        threadService?.stop();
        if (fileSweepTimer) clearInterval(fileSweepTimer);
        await threadStore?.close();
        e2eDevices?.close();
        identityStore?.close();
        ringService.close();
        if (adminServer) await adminServer.close();
        if (accountAdminServer) await accountAdminServer.close();
        await flushSentry();
      },
    });
  } finally {
    process.exit(0);
  }
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));

// The `twring` command's admin listener: loopback only, self-hosted only.
const adminServer = selfhost?.adminServer(pairings);

try {
  // Before the server listens, so no request is gated before the old members have places. A
  // corrupt old file stops startup rather than silently locking people out.
  // placesCollection is shared with buildApp on purpose: one instance, one write lock.
  if (placesEnabled) {
    await bootstrapPlaces({
      placesFile: join(env.CORD_DATA_DIR, 'places.json'),
      dataDir: env.CORD_DATA_DIR,
      ...(env.BETA_MEMBERS_FILE && { betaMembersFile: env.BETA_MEMBERS_FILE }),
      service: createPlaceService({
        places: placesCollection,
        limit: { read: () => Promise.resolve(null) },
      }),
      log: notifyLog,
    });
  }
  await app.listen({ host: env.HOST, port: env.PORT });
  if (adminServer) await startAdminListener(adminServer);
  if (env.ACCOUNT_ADMIN_SOCKET !== undefined && accountAdminDeps !== undefined) {
    const server = buildAccountAdminServer(accountAdminDeps, app.log);
    // Never stops startup: a socket that cannot open is logged and the gateway keeps serving.
    if (await startAccountAdminSocket(server, env.ACCOUNT_ADMIN_SOCKET, app.log)) {
      accountAdminServer = server;
    }
  } else if (env.ACCOUNT_ADMIN_SOCKET !== undefined) {
    app.log.error(
      { event: 'account_admin_unavailable' },
      'ACCOUNT_ADMIN_SOCKET needs PLACES_ENABLED and saved agents; not opened',
    );
  }
  if (threadService) app.log.info({ db: basename(threadDbPath) }, 'threads enabled');
  app.log.info(
    { sentry: sentryEnabled, calls: calls !== undefined, auth: env.AUTH_MODE },
    'gateway ready',
  );
} catch (error) {
  app.log.fatal({ err: error }, 'failed to start');
  await flushSentry();
  process.exit(1);
}
