import { FAKE_CREDENTIALS_KEY, FAKE_SENTRY_DSN, gatewayEnvFixture } from '@twring/test-fixtures';
import { describe, expect, it } from 'vitest';

import {
  INTERRUPTION_KEYTERMS,
  identityKeyterms,
  MAX_STT_KEYTERM_TOKENS,
  MAX_STT_KEYTERMS,
  agentSttKeyterms,
  ownerNameKeyterms,
  ConfigError,
  estimateKeytermTokens,
  mergeSttKeyterms,
  credentialKeys,
  deepgramConfig,
  liveKitConfig,
  loadGatewayEnv,
  nativeAgentConfig,
  restAgentConfig,
  serviceNoticeConfig,
} from './gateway';

const DEEPGRAM = { DEEPGRAM_API_KEY: 'fake-deepgram-key-for-tests' };

const LIVEKIT = {
  LIVEKIT_URL: 'wss://cord-test.livekit.invalid',
  LIVEKIT_API_KEY: 'APIfake',
  LIVEKIT_API_SECRET: 'fake-secret-value-for-tests',
};

describe('open sign-up settings', () => {
  it('reads the daily limit as off, a number, or an error', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).SIGNUP_DAILY_LIMIT).toBeNull();
    expect(
      loadGatewayEnv(gatewayEnvFixture({ SIGNUP_DAILY_LIMIT: 'off' })).SIGNUP_DAILY_LIMIT,
    ).toBeNull();
    expect(
      loadGatewayEnv(gatewayEnvFixture({ SIGNUP_DAILY_LIMIT: '200' })).SIGNUP_DAILY_LIMIT,
    ).toBe(200);
    expect(() => loadGatewayEnv(gatewayEnvFixture({ SIGNUP_DAILY_LIMIT: 'x' }))).toThrow(
      /SIGNUP_DAILY_LIMIT/,
    );
  });
  it('turns places off by default', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).PLACES_ENABLED).toBe(false);
    expect(loadGatewayEnv(gatewayEnvFixture({ PLACES_ENABLED: 'true' })).PLACES_ENABLED).toBe(true);
  });
  it('lets the site origins fall back to the waitlist origins', () => {
    const waitlist = 'https://a.example.com,https://b.example.com';
    expect(
      loadGatewayEnv(gatewayEnvFixture({ WAITLIST_ALLOWED_ORIGINS: waitlist }))
        .SITE_ALLOWED_ORIGINS,
    ).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(
      loadGatewayEnv(
        gatewayEnvFixture({
          WAITLIST_ALLOWED_ORIGINS: waitlist,
          SITE_ALLOWED_ORIGINS: 'https://c.example.com',
        }),
      ).SITE_ALLOWED_ORIGINS,
    ).toEqual(['https://c.example.com']);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ SITE_ALLOWED_ORIGINS: 'http://evil.example.com' })),
    ).toThrow(/SITE_ALLOWED_ORIGINS/);
  });
  it('lets the sender fall back to the waitlist sender', () => {
    expect(
      loadGatewayEnv(gatewayEnvFixture({ WAITLIST_NOTIFY_FROM: 'Twring <a@example.com>' }))
        .EMAIL_FROM,
    ).toBe('Twring <a@example.com>');
    expect(
      loadGatewayEnv(
        gatewayEnvFixture({
          WAITLIST_NOTIFY_FROM: 'Twring <a@example.com>',
          EMAIL_FROM: 'Twring <b@example.com>',
        }),
      ).EMAIL_FROM,
    ).toBe('Twring <b@example.com>');
  });
});

describe('loadGatewayEnv', () => {
  it('reads the reviewer password emails as a lower-case list, and none by default', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).PASSWORD_SIGNIN_EMAILS).toBeUndefined();
    expect(
      loadGatewayEnv(
        gatewayEnvFixture({ PASSWORD_SIGNIN_EMAILS: ' Reviewer@Example.com, ,second@example.com' }),
      ).PASSWORD_SIGNIN_EMAILS,
    ).toEqual(['reviewer@example.com', 'second@example.com']);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ PASSWORD_SIGNIN_EMAILS: 'not-an-email' })),
    ).toThrow(/PASSWORD_SIGNIN_EMAILS/);
  });

  it('keeps the MCP connector off by default and requires Supabase plus a public URL', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).CONNECTOR_MCP_ENABLED).toBe(false);
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CONNECTOR_MCP_ENABLED: 'true' }))).toThrow(
      /CONNECTOR_MCP_ENABLED/,
    );
    expect(
      loadGatewayEnv(
        gatewayEnvFixture({
          CONNECTOR_MCP_ENABLED: 'true',
          AUTH_MODE: 'supabase',
          SUPABASE_URL: 'https://project.supabase.co',
          CORD_PUBLIC_URL: 'https://api.twring.com',
        }),
      ).CONNECTOR_MCP_ENABLED,
    ).toBe(true);
  });
  it('PRIVATE_CHATS_ENABLED requires THREADS_ENABLED and is off by default', () => {
    expect(() => loadGatewayEnv({ PRIVATE_CHATS_ENABLED: 'true', PORT: '9001' })).toThrow(
      /PRIVATE_CHATS_ENABLED: requires THREADS_ENABLED=true/,
    );
    const off = loadGatewayEnv({ PORT: '9001' });
    expect(off.PRIVATE_CHATS_ENABLED).toBe(false);
    expect(off.PRIVATE_CHATS_USERS).toBeUndefined();
    const on = loadGatewayEnv({
      PRIVATE_CHATS_ENABLED: 'true',
      THREADS_ENABLED: 'true',
      PRIVATE_CHATS_USERS: ' owner , u2 ,',
      PORT: '9001',
    });
    expect(on.PRIVATE_CHATS_USERS).toEqual(['owner', 'u2']);
  });
  it('requires threads for files and a secure public URL outside development', () => {
    expect(() => loadGatewayEnv({ FILES_ENABLED: 'true' })).toThrow(
      /FILES_ENABLED: requires THREADS_ENABLED=true/,
    );
    expect(
      loadGatewayEnv({ FILES_ENABLED: 'true', THREADS_ENABLED: 'true', PORT: '9001' })
        .CORD_PUBLIC_URL,
    ).toBe('http://localhost:9001');
    const staging = gatewayEnvFixture({
      CORD_ENV: 'staging',
      ...LIVEKIT,
      ...DEEPGRAM,
      THREADS_ENABLED: 'true',
      FILES_ENABLED: 'true',
    });
    expect(() => loadGatewayEnv(staging)).toThrow(/CORD_PUBLIC_URL: is required/);
    expect(() => loadGatewayEnv({ ...staging, CORD_PUBLIC_URL: 'http://example.com' })).toThrow(
      /CORD_PUBLIC_URL: must use https/,
    );
    expect(
      loadGatewayEnv({ ...staging, CORD_PUBLIC_URL: 'https://example.com/' }).CORD_PUBLIC_URL,
    ).toBe('https://example.com');
  });
  it('accepts owner notification settings and treats blanks as unset', () => {
    const values = {
      RESEND_API_KEY: 'test-key',
      WAITLIST_NOTIFY_TO: 'support@twring.com',
      WAITLIST_NOTIFY_FROM: 'Twring alerts <alerts@saasage.in>',
    };
    expect(loadGatewayEnv(values)).toMatchObject(values);
    const blank = loadGatewayEnv({
      RESEND_API_KEY: ' ',
      WAITLIST_NOTIFY_TO: '',
      WAITLIST_NOTIFY_FROM: '',
    });
    expect(blank.RESEND_API_KEY).toBeUndefined();
    expect(blank.WAITLIST_NOTIFY_TO).toBeUndefined();
    expect(blank.WAITLIST_NOTIFY_FROM).toBeUndefined();
    expect(loadGatewayEnv({ RESEND_API_KEY: 'test-key' }).RESEND_API_KEY).toBe('test-key');
  });
  it('defaults EMAIL_PROVIDER to resend and keeps RESEND_API_KEY as its key', () => {
    const env = loadGatewayEnv({ RESEND_API_KEY: 'resend-key' });
    expect(env.EMAIL_PROVIDER).toBe('resend');
    expect(env.EMAIL_API_KEY).toBe('resend-key');
    expect(loadGatewayEnv({}).EMAIL_API_KEY).toBeUndefined();
    expect(
      loadGatewayEnv({ RESEND_API_KEY: 'resend-key', EMAIL_API_KEY: 'new-key' }).EMAIL_API_KEY,
    ).toBe('new-key');
  });
  it('zeptomail needs its own key: RESEND_API_KEY is never sent to ZeptoMail', () => {
    expect(() =>
      loadGatewayEnv({ EMAIL_PROVIDER: 'zeptomail', RESEND_API_KEY: 'resend-key' }),
    ).toThrow(/EMAIL_API_KEY: email_provider_key_missing/);
    const env = loadGatewayEnv({ EMAIL_PROVIDER: 'zeptomail', EMAIL_API_KEY: 'zepto-key' });
    expect(env.EMAIL_API_KEY).toBe('zepto-key');
    expect(() => loadGatewayEnv({ EMAIL_PROVIDER: 'ses' })).toThrow(/EMAIL_PROVIDER/);
  });
  it('strips a pasted Zoho-enczapikey prefix and whitespace from a ZeptoMail key', () => {
    const zepto = (key: string) =>
      loadGatewayEnv({ EMAIL_PROVIDER: 'zeptomail', EMAIL_API_KEY: key }).EMAIL_API_KEY;
    expect(zepto('Zoho-enczapikey abc123')).toBe('abc123');
    expect(zepto('  zoho-ENCZAPIKEY abc123\r\n')).toBe('abc123');
    expect(zepto('abc123\r')).toBe('abc123');
    expect(() => zepto('Zoho-enczapikey ')).toThrow(/email_provider_key_missing/);
    expect(loadGatewayEnv({ EMAIL_API_KEY: 'Zoho-enczapikey x' }).EMAIL_API_KEY).toBe(
      'Zoho-enczapikey x',
    );
  });
  it('accepts an optional beta members file path and treats an empty value as unset', () => {
    expect(loadGatewayEnv({}).BETA_MEMBERS_FILE).toBeUndefined();
    expect(loadGatewayEnv({ BETA_MEMBERS_FILE: '' }).BETA_MEMBERS_FILE).toBeUndefined();
    expect(
      loadGatewayEnv({ BETA_MEMBERS_FILE: '/var/lib/cord/beta-members.json' }).BETA_MEMBERS_FILE,
    ).toBe('/var/lib/cord/beta-members.json');
  });
  it('takes an optional https link for the operator and refuses anything else', () => {
    expect(loadGatewayEnv({}).CORD_OPERATOR_URL).toBeUndefined();
    expect(loadGatewayEnv({ CORD_OPERATOR_URL: '' }).CORD_OPERATOR_URL).toBeUndefined();
    expect(loadGatewayEnv({ CORD_OPERATOR_URL: 'https://x.com/rishflips' }).CORD_OPERATOR_URL).toBe(
      'https://x.com/rishflips',
    );
    for (const url of ['http://x.com/rishflips', 'javascript:alert(1)', 'x.com/rishflips']) {
      expect(() => loadGatewayEnv({ CORD_OPERATOR_URL: url }), url).toThrow(/CORD_OPERATOR_URL/);
    }
  });
  it('takes a service-wide daily cap and an owner alert address', () => {
    const env = loadGatewayEnv({
      SERVICE_DAILY_CALL_SECONDS: '180000',
      OWNER_ALERT_TO: 'owner@example.com',
      RESEND_API_KEY: 'test-key',
      WAITLIST_NOTIFY_FROM: 'Twring <alerts@example.com>',
    });
    expect(env).toMatchObject({
      SERVICE_DAILY_CALL_SECONDS: 180000,
      OWNER_ALERT_TO: 'owner@example.com',
    });
    expect(() => loadGatewayEnv({ SERVICE_DAILY_CALL_SECONDS: '-1' })).toThrow(
      /SERVICE_DAILY_CALL_SECONDS/,
    );
    expect(() => loadGatewayEnv({ OWNER_ALERT_TO: 'not an email' })).toThrow(/OWNER_ALERT_TO/);
  });

  it('takes the LiveKit monthly participant minutes and refuses bad ones', () => {
    expect(
      loadGatewayEnv({ LIVEKIT_MONTHLY_PARTICIPANT_MINUTES: '5000' })
        .LIVEKIT_MONTHLY_PARTICIPANT_MINUTES,
    ).toBe(5000);
    for (const bad of ['-1', '1.5', '10000001', 'lots']) {
      expect(() => loadGatewayEnv({ LIVEKIT_MONTHLY_PARTICIPANT_MINUTES: bad }), bad).toThrow(
        /LIVEKIT_MONTHLY_PARTICIPANT_MINUTES/,
      );
    }
  });

  it('takes per-person calling seconds as id=seconds pairs and refuses bad ones', () => {
    const env = loadGatewayEnv({
      DAILY_CALL_SECONDS_OVERRIDES: ' f72c8694-47fa-4aa4-b340-3a0eb3437171=10800, u_2=0 ',
    });
    expect(env.DAILY_CALL_SECONDS_OVERRIDES).toEqual({
      'f72c8694-47fa-4aa4-b340-3a0eb3437171': 10800,
      u_2: 0,
    });
    expect(loadGatewayEnv({ DAILY_CALL_SECONDS_OVERRIDES: '' }).DAILY_CALL_SECONDS_OVERRIDES).toBe(
      undefined,
    );
    for (const bad of ['u1', 'u1=abc', 'u1=-5', 'u1=90000', 'bad id=60', 'u1=60,u1=120']) {
      expect(() => loadGatewayEnv({ DAILY_CALL_SECONDS_OVERRIDES: bad })).toThrow(
        /DAILY_CALL_SECONDS_OVERRIDES/,
      );
    }
  });

  it('refuses an owner alert address that could never send (no Resend settings)', () => {
    expect(() => loadGatewayEnv({ OWNER_ALERT_TO: 'alerts@example.com' })).toThrow(
      /OWNER_ALERT_TO: needs EMAIL_API_KEY \(or RESEND_API_KEY\) and EMAIL_FROM/,
    );
    expect(
      loadGatewayEnv({
        OWNER_ALERT_TO: 'alerts@example.com',
        RESEND_API_KEY: 'test-key',
        WAITLIST_NOTIFY_FROM: 'Twring <alerts@example.com>',
      }).OWNER_ALERT_TO,
    ).toBe('alerts@example.com');
  });

  it('needs both ids with a Sign in with Apple key file', () => {
    const file = { APPLE_SIGNIN_KEY_FILE: '/etc/cord/apple-signin-key.p8' };
    expect(() => loadGatewayEnv(file)).toThrow(
      /needs APPLE_SIGNIN_KEY_ID and APPLE_SIGNIN_TEAM_ID/,
    );
    expect(() =>
      loadGatewayEnv({ ...file, APPLE_SIGNIN_KEY_ID: 'abc', APPLE_SIGNIN_TEAM_ID: 'ZMVQWM9XL2' }),
    ).toThrow(/APPLE_SIGNIN_KEY_ID/);
    expect(
      loadGatewayEnv({
        ...file,
        APPLE_SIGNIN_KEY_ID: '3J6W7994X5',
        APPLE_SIGNIN_TEAM_ID: 'ZMVQWM9XL2',
      }),
    ).toMatchObject({
      APPLE_SIGNIN_KEY_ID: '3J6W7994X5',
      APPLE_SIGNIN_CLIENT_ID: 'com.twring.app',
    });
  });
  it('applies defaults for an empty environment', () => {
    const env = loadGatewayEnv({});
    expect(env).toEqual({
      CORD_ENV: 'development',
      CORD_RELEASE: 'dev',
      HOST: '0.0.0.0',
      PORT: 8080,
      LOG_LEVEL: 'info',
      TRUST_PROXY: false,
      TWRING_MODE: 'hosted',
      TWRING_RELAY_URL: 'https://relay.twring.com',
      TWRING_SPACE_ID: 'default',
      TWRING_UPDATE_CHECK: 'on',
      WAITLIST_ALLOWED_ORIGINS: ['https://twring.com', 'https://www.twring.com'],
      AUTH_MODE: 'dev',
      CALLS_ENABLED: true,
      DEMO_LINE_ENABLED: true,
      EMAIL_PROVIDER: 'resend',
      TWRING_GUIDE_MODEL: 'claude-haiku-5-5',
      CALL_MAX_CONCURRENT: 4,
      CALL_MAX_DURATION_S: 1800,
      CALL_TOKEN_TTL_S: 600,
      CALL_CREATE_RATE_PER_MINUTE: 10,
      AGENT_TURN_MAX_S: 1800,
      PRESENCE_CUES: 'on',
      PRIVATE_CHATS_ENABLED: false,
      PLACES_ENABLED: false,
      SIGNUP_DAILY_LIMIT: null,
      SITE_ALLOWED_ORIGINS: ['https://twring.com', 'https://www.twring.com'],
      PRESENCE_ACK: 'on',
      PRESENCE_ACK_AFTER_MS: 5_000,
      PRESENCE_LONG_WAIT: 'on',
      HANG_UP_OFFER_ENABLED: false,
      CALL_LIMIT_WARNING: 'on',
      PRESENCE_HEARD: 'on',
      PRESENCE_GREETING: 'on',
      SPEAKER_QUIET_DB: 0,
      SPEAKER_HOLD: 'off',
      SPEAKER_HOLD_SECOND: 'off',
      SPEAKER_HOLD_LOUD: 'off',
      SPEAKER_HOLD_LINE: false,
      APPROVAL_SPOKEN_FACTS: false,
      VOICE_TRACE: false,
      MIC_PROFILES: new Map(),
      SHORT_TURN_HOLD_MS: 800,
      AGENT_TESTS_ENABLED: true,
      VOICE_SAMPLES_ENABLED: true,
      AGENT_WRITE_RATE_PER_MINUTE: 30,
      AGENT_TEST_RATE_PER_MINUTE: 6,
      API_READ_RATE_PER_MINUTE: 120,
      VOICE_SAMPLE_RATE_PER_MINUTE: 20,
      DATA_DELETE_RATE_PER_MINUTE: 3,
      DAILY_CALL_SECONDS_PER_USER: 3600,
      DAILY_CALLS_PER_USER: 50,
      LISTEN_DAILY_CHARS_PER_USER: 30_000,
      CORD_OPERATOR_NAME: '[OPERATOR NAME]',
      CORD_SUPPORT_EMAIL: 'support@twring.com',
      CONNECTOR_CLAIM_RATE_PER_MINUTE: 10,
      CONNECTOR_MCP_ENABLED: false,
      CONNECTOR_SOCKET_RATE_PER_MINUTE: 30,
      PHONE_SOCKET_RATE_PER_MINUTE: 20,
      THREADS_ENABLED: false,
      FILES_ENABLED: false,
      OFFICE_FILES_ENABLED: true,
      WORK_LINE_ENABLED: true,
      AFTER_CALL_JOBS_ENABLED: false,
      CHAT_CHOICES_ENABLED: true,
      PLANNED_RINGS_ENABLED: false,
      GO_LINK_AGENTS: ['claude-code', 'hermes'],
      GET_APP_EMAIL_ENABLED: false,
      EMAIL_ME_ENABLED: false,
      SPEECH_KEYS_ENABLED: false,
      SPEECH_KEYS_IGNORED: false,
      SPEECH_KEY_WRITE_RATE_PER_MINUTE: 5,
      STT_FALLBACK: 'off',
      TRIAL_LANGUAGES: [],
      TRIAL_ID_STT: 'cartesia',
      LANGUAGE_SWITCH_TO: ['ta'],
      CORD_PUBLIC_URL: 'http://localhost:8080',
      THREAD_WRITE_RATE_PER_MINUTE: 30,
      THREAD_READ_RATE_PER_MINUTE: 120,
      THREAD_MESSAGES_PER_DAY: 500,
      CORD_RATE_STT_PER_MIN: 0,
      CORD_RATE_TTS_PER_1K_CHARS: 0,
      CORD_RATE_ROOM_PER_MIN: 0,
      GATEWAY_AUDIO_TEST_MODE: 'echo',
      DEEPGRAM_STT_MODEL: 'flux-general-en',
      DEEPGRAM_TTS_MODEL: 'flux-haley-en',
      CARTESIA_TTS_MODEL: 'sonic-3.6',
      CARTESIA_TTS_SPEED: 1,
      XAI_STT_ENDPOINTING_MS: 400,
      APNS_BUNDLE_ID: 'com.twring.app',
      APNS_ENV: 'production',
      APPLE_SIGNIN_CLIENT_ID: 'com.twring.app',
      SERVICE_DAILY_CALL_SECONDS: 0,
      BILLING_MODE: 'off',
      IDENTITY_ENABLED: false,
      GUIDE_PRICING_PHASE: 'today',
      TESTER_MONTH_ENDS_AT: new Date('2027-03-02T23:59:59Z'),
      LIVEKIT_MONTHLY_PARTICIPANT_MINUTES: 0,
      CORD_DATA_DIR: './data',
      CORD_CREDENTIALS_KEY_VERSION: 1,
    });
  });

  it('takes only an https origin and known agents for the short line', () => {
    const on = loadGatewayEnv({
      GO_LINK_BASE: 'https://twring.com/',
      GO_LINK_AGENTS: 'codex, codex',
    });
    expect(on.GO_LINK_BASE).toBe('https://twring.com');
    expect(on.GO_LINK_AGENTS).toEqual(['codex']);
    expect(loadGatewayEnv({}).GO_LINK_BASE).toBeUndefined();
    for (const base of [
      'http://twring.com',
      'https://twring.com/x',
      'https://a@b.com',
      'https://a b',
    ])
      expect(() => loadGatewayEnv({ GO_LINK_BASE: base })).toThrow();
    expect(() => loadGatewayEnv({ GO_LINK_AGENTS: 'claude-code,gemini' })).toThrow();
  });

  it('defaults xAI listening settings and bounds them', () => {
    const env = loadGatewayEnv({});
    expect(env.XAI_STT_ENDPOINTING_MS).toBe(400);
    expect(env.XAI_STT_SMART_TURN).toBeUndefined();
    expect(env.XAI_STT_SMART_TURN_TIMEOUT_MS).toBeUndefined();
    expect(loadGatewayEnv({ XAI_STT_ENDPOINTING_MS: '0' }).XAI_STT_ENDPOINTING_MS).toBe(0);
    expect(() => loadGatewayEnv({ XAI_STT_ENDPOINTING_MS: '5001' })).toThrow();
    expect(loadGatewayEnv({ XAI_STT_SMART_TURN: '0.5' }).XAI_STT_SMART_TURN).toBe(0.5);
    expect(() => loadGatewayEnv({ XAI_STT_SMART_TURN: '1.5' })).toThrow();
    expect(
      loadGatewayEnv({ XAI_STT_SMART_TURN_TIMEOUT_MS: '1' }).XAI_STT_SMART_TURN_TIMEOUT_MS,
    ).toBe(1);
    expect(() => loadGatewayEnv({ XAI_STT_SMART_TURN_TIMEOUT_MS: '0' })).toThrow();
    expect(() => loadGatewayEnv({ XAI_STT_SMART_TURN_TIMEOUT_MS: '5001' })).toThrow();
  });

  it('never turns speech keys on for hosted Twring, and flags the ignored switch', () => {
    const unset = loadGatewayEnv({});
    expect(unset.SPEECH_KEYS_ENABLED).toBe(false);
    expect(unset.SPEECH_KEYS_IGNORED).toBe(false);
    const asked = loadGatewayEnv({ SPEECH_KEYS_ENABLED: 'true' });
    expect(asked.SPEECH_KEYS_ENABLED).toBe(false);
    expect(asked.SPEECH_KEYS_IGNORED).toBe(true);
    expect(loadGatewayEnv({ SPEECH_KEYS_ENABLED: 'false' }).SPEECH_KEYS_IGNORED).toBe(false);
  });

  it('requires Supabase auth and a public URL for the MCP connector', () => {
    expect(() => loadGatewayEnv({ CONNECTOR_MCP_ENABLED: 'true' })).toThrow();
    expect(() =>
      loadGatewayEnv({
        CONNECTOR_MCP_ENABLED: 'true',
        AUTH_MODE: 'supabase',
        SUPABASE_URL: 'https://example.supabase.co',
      }),
    ).toThrow();
    expect(
      loadGatewayEnv({
        CONNECTOR_MCP_ENABLED: 'true',
        AUTH_MODE: 'supabase',
        SUPABASE_URL: 'https://example.supabase.co',
        CORD_PUBLIC_URL: 'https://api.twring.com',
      }).CONNECTOR_MCP_ENABLED,
    ).toBe(true);
  });

  it('parses thread settings and optional database path', () => {
    const env = loadGatewayEnv({
      THREADS_ENABLED: '1',
      CORD_THREADS_DB: '/tmp/chat.db',
      THREAD_WRITE_RATE_PER_MINUTE: '4',
      THREAD_READ_RATE_PER_MINUTE: '9',
      THREAD_MESSAGES_PER_DAY: '12',
      PHONE_SOCKET_RATE_PER_MINUTE: '7',
    });
    expect([
      env.PHONE_SOCKET_RATE_PER_MINUTE,
      env.THREADS_ENABLED,
      env.CORD_THREADS_DB,
      env.THREAD_WRITE_RATE_PER_MINUTE,
      env.THREAD_READ_RATE_PER_MINUTE,
      env.THREAD_MESSAGES_PER_DAY,
    ]).toEqual([7, true, '/tmp/chat.db', 4, 9, 12]);
    expect(() => loadGatewayEnv({ THREAD_MESSAGES_PER_DAY: '0' })).toThrow(ConfigError);
  });

  it('reads an optional Sentry trace sample rate between 0 and 1', () => {
    expect(
      loadGatewayEnv(gatewayEnvFixture({ SENTRY_TRACES_SAMPLE_RATE: '0.2' }))
        .SENTRY_TRACES_SAMPLE_RATE,
    ).toBe(0.2);
    expect(
      loadGatewayEnv(gatewayEnvFixture({ SENTRY_TRACES_SAMPLE_RATE: '' }))
        .SENTRY_TRACES_SAMPLE_RATE,
    ).toBeUndefined();
    for (const bad of ['2', '-1', 'abc']) {
      expect(() => loadGatewayEnv(gatewayEnvFixture({ SENTRY_TRACES_SAMPLE_RATE: bad }))).toThrow(
        ConfigError,
      );
    }
  });

  it('coerces PORT and treats empty strings as unset', () => {
    const env = loadGatewayEnv(gatewayEnvFixture({ PORT: '9000', SENTRY_DSN: '' }));
    expect(env.PORT).toBe(9000);
    expect(env.SENTRY_DSN).toBeUndefined();
  });

  it('accepts exact HTTPS origins and development localhost with a port', () => {
    const env = loadGatewayEnv(
      gatewayEnvFixture({ WAITLIST_ALLOWED_ORIGINS: 'https://beta.example,http://localhost:3000' }),
    );
    expect(env.WAITLIST_ALLOWED_ORIGINS).toEqual(['https://beta.example', 'http://localhost:3000']);
  });

  it('rejects HTTP outside development and origins with paths', () => {
    expect(() =>
      loadGatewayEnv(
        gatewayEnvFixture({
          CORD_ENV: 'production',
          SENTRY_DSN: FAKE_SENTRY_DSN,
          ...LIVEKIT,
          ...DEEPGRAM,
          WAITLIST_ALLOWED_ORIGINS: 'http://twring.com',
        }),
      ),
    ).toThrow(ConfigError);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ WAITLIST_ALLOWED_ORIGINS: 'https://twring.com/path' })),
    ).toThrow(ConfigError);
  });

  it('rejects an out-of-range port', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ PORT: '70000' }))).toThrow(ConfigError);
  });

  it('requires SENTRY_DSN in production', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'production', ...LIVEKIT }))).toThrow(
      /SENTRY_DSN: is required when CORD_ENV=production/,
    );
    expect(
      loadGatewayEnv(
        gatewayEnvFixture({
          CORD_ENV: 'production',
          SENTRY_DSN: FAKE_SENTRY_DSN,
          ...LIVEKIT,
          ...DEEPGRAM,
        }),
      ).CORD_ENV,
    ).toBe('production');
  });

  it('never echoes variable values in the error', () => {
    const secretLooking = 'not-a-url-fake-secret-value';
    try {
      loadGatewayEnv(gatewayEnvFixture({ SENTRY_DSN: secretLooking }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).not.toContain(secretLooking);
      expect((error as ConfigError).issues[0]).toMatch(/^SENTRY_DSN:/);
    }
  });

  it('requires LiveKit outside development', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'staging' }))).toThrow(
      /LIVEKIT_URL: is required when CORD_ENV=staging/,
    );
    const env = loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'staging', ...LIVEKIT, ...DEEPGRAM }));
    expect(liveKitConfig(env)).toEqual({
      url: LIVEKIT.LIVEKIT_URL,
      apiKey: LIVEKIT.LIVEKIT_API_KEY,
      apiSecret: LIVEKIT.LIVEKIT_API_SECRET,
    });
  });

  it('allows development without LiveKit', () => {
    expect(liveKitConfig(loadGatewayEnv(gatewayEnvFixture()))).toBeUndefined();
  });

  it('rejects a partial LiveKit configuration without echoing the secret', () => {
    try {
      loadGatewayEnv(gatewayEnvFixture({ LIVEKIT_API_SECRET: LIVEKIT.LIVEKIT_API_SECRET }));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const { message, issues } = error as ConfigError;
      expect(issues).toEqual([
        'LIVEKIT_URL: is required with the other LIVEKIT_* values',
        'LIVEKIT_API_KEY: is required with the other LIVEKIT_* values',
      ]);
      expect(message).not.toContain(LIVEKIT.LIVEKIT_API_SECRET);
    }
  });

  it('requires wss:// LiveKit outside development but allows ws:// locally', () => {
    const insecure = { ...LIVEKIT, LIVEKIT_URL: 'ws://localhost:7880' };
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'staging', ...insecure }))).toThrow(
      /LIVEKIT_URL: must use wss:\/\/ when CORD_ENV=staging/,
    );
    expect(loadGatewayEnv(gatewayEnvFixture(insecure)).LIVEKIT_URL).toBe('ws://localhost:7880');
  });

  it('parses the kill switch and rejects ambiguous booleans', () => {
    expect(loadGatewayEnv(gatewayEnvFixture({ CALLS_ENABLED: 'false' })).CALLS_ENABLED).toBe(false);
    expect(loadGatewayEnv(gatewayEnvFixture({ CALLS_ENABLED: '1' })).CALLS_ENABLED).toBe(true);
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CALLS_ENABLED: 'yes' }))).toThrow(ConfigError);
  });

  it('keeps the demo line on by default and switches it off with false', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).DEMO_LINE_ENABLED).toBe(true);
    expect(
      loadGatewayEnv(gatewayEnvFixture({ DEMO_LINE_ENABLED: 'false' })).DEMO_LINE_ENABLED,
    ).toBe(false);
  });

  it('turns presence cues on by default and off only on request (ADR-028)', () => {
    expect(loadGatewayEnv(gatewayEnvFixture({})).PRESENCE_CUES).toBe('on');
    expect(loadGatewayEnv(gatewayEnvFixture({ PRESENCE_CUES: 'off' })).PRESENCE_CUES).toBe('off');
    expect(loadGatewayEnv(gatewayEnvFixture({ PRESENCE_CUES: '' })).PRESENCE_CUES).toBe('on');
    expect(() => loadGatewayEnv(gatewayEnvFixture({ PRESENCE_CUES: 'false' }))).toThrow(
      ConfigError,
    );
  });

  it('turns the greeting on by default and off only on request (ADR-077)', () => {
    const greeting = (value?: string) =>
      loadGatewayEnv(gatewayEnvFixture(value === undefined ? {} : { PRESENCE_GREETING: value }))
        .PRESENCE_GREETING;
    expect(greeting()).toBe('on');
    expect(greeting('')).toBe('on');
    expect(greeting('off')).toBe('off');
    expect(() => greeting('false')).toThrow(ConfigError);
  });

  it('the waiting lines and the limit warning can be switched back', () => {
    const load = (env: Record<string, string>) => loadGatewayEnv(gatewayEnvFixture(env));
    expect(load({ PRESENCE_ACK_AFTER_MS: '0' }).PRESENCE_ACK_AFTER_MS).toBe(0);
    expect(load({ PRESENCE_ACK_AFTER_MS: '4000' }).PRESENCE_ACK_AFTER_MS).toBe(4_000);
    expect(load({ PRESENCE_LONG_WAIT: 'off' }).PRESENCE_LONG_WAIT).toBe('off');
    expect(load({ CALL_LIMIT_WARNING: 'off' }).CALL_LIMIT_WARNING).toBe('off');
    for (const bad of ['-1', 'soon', '60000'])
      expect(() => load({ PRESENCE_ACK_AFTER_MS: bad })).toThrow(/PRESENCE_ACK_AFTER_MS/);
  });

  it('turns the heard-line on by default and off only on request (ADR-028)', () => {
    expect(loadGatewayEnv(gatewayEnvFixture({})).PRESENCE_HEARD).toBe('on');
    expect(loadGatewayEnv(gatewayEnvFixture({ PRESENCE_HEARD: 'off' })).PRESENCE_HEARD).toBe('off');
    expect(loadGatewayEnv(gatewayEnvFixture({ PRESENCE_HEARD: '' })).PRESENCE_HEARD).toBe('on');
    expect(() => loadGatewayEnv(gatewayEnvFixture({ PRESENCE_HEARD: 'false' }))).toThrow(
      ConfigError,
    );
  });

  it('leaves the loudspeaker level alone by default and takes 0 to 18 dB (ADR-015)', () => {
    const read = (text: string) =>
      loadGatewayEnv(gatewayEnvFixture({ SPEAKER_QUIET_DB: text })).SPEAKER_QUIET_DB;
    expect(read('')).toBe(0);
    expect(read('6')).toBe(6);
    for (const bad of ['-1', '19', 'loud']) expect(() => read(bad)).toThrow(ConfigError);
  });

  it.each(['SPEAKER_HOLD', 'SPEAKER_HOLD_SECOND', 'SPEAKER_HOLD_LOUD'] as const)(
    'leaves %s off by default and takes only off, shadow and on (ADR-015)',
    (name) => {
      const read = (text: string) => loadGatewayEnv(gatewayEnvFixture({ [name]: text }))[name];
      expect(read('')).toBe('off');
      for (const mode of ['off', 'shadow', 'on']) expect(read(mode)).toBe(mode);
      expect(() => read('true')).toThrow(ConfigError);
    },
  );

  it('takes an early end of turn that Flux accepts, never above the real one (ADR-080)', () => {
    const read = (extra: Record<string, string>) =>
      deepgramConfig(loadGatewayEnv(gatewayEnvFixture({ DEEPGRAM_API_KEY: 'k', ...extra })));
    const eager = (value: string) => ({ DEEPGRAM_STT_EAGER_EOT_THRESHOLD: value });
    expect(read({})).not.toHaveProperty('sttEagerEotThreshold');
    expect(read(eager('0.6'))).toMatchObject({ sttEagerEotThreshold: 0.6 });
    expect(() => read(eager('0.8'))).toThrow(ConfigError);
    expect(read({ ...eager('0.8'), DEEPGRAM_STT_EOT_THRESHOLD: '0.85' })).toBeDefined();
    expect(() => read(eager('0.2'))).toThrow(ConfigError);
  });

  it('says no "Yes?" in a hold unless asked (ADR-015)', () => {
    const read = (text: string) =>
      loadGatewayEnv(gatewayEnvFixture({ SPEAKER_HOLD_LINE: text })).SPEAKER_HOLD_LINE;
    expect(read('')).toBe(false);
    expect(read('true')).toBe(true);
    expect(() => read('loud')).toThrow(ConfigError);
  });

  it('reads the microphone setup per phone model and refuses an unknown one', () => {
    const read = (text: string) =>
      loadGatewayEnv(gatewayEnvFixture({ MIC_PROFILES: text })).MIC_PROFILES;
    expect([...read('moto g86 power 5G=vr; *=vc_nogain;')]).toEqual([
      ['moto g86 power 5G', 'vr'],
      ['*', 'vc_nogain'],
    ]);
    for (const bad of ['vr', '=vr', 'Pixel 7=loud']) expect(() => read(bad)).toThrow();
  });

  it('holds short normal turns for 800 ms by default, allows 0, and rejects over 3000 ms', () => {
    expect(loadGatewayEnv(gatewayEnvFixture({})).SHORT_TURN_HOLD_MS).toBe(800);
    expect(loadGatewayEnv(gatewayEnvFixture({ SHORT_TURN_HOLD_MS: '0' })).SHORT_TURN_HOLD_MS).toBe(
      0,
    );
    expect(() => loadGatewayEnv(gatewayEnvFixture({ SHORT_TURN_HOLD_MS: '3001' }))).toThrow(
      ConfigError,
    );
  });

  it('requires Deepgram outside development and keeps it out of error text', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'staging', ...LIVEKIT }))).toThrow(
      /DEEPGRAM_API_KEY: is required when CORD_ENV=staging/,
    );
    const env = loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM }));
    expect(deepgramConfig(env)).toEqual({
      apiKey: DEEPGRAM.DEEPGRAM_API_KEY,
      sttModel: 'flux-general-en',
      sttLanguageHints: [],
      sttKeyterms: [...INTERRUPTION_KEYTERMS, 'Twring'],
      sttEnvKeyterms: [],
      ttsModel: 'flux-haley-en',
    });
  });

  it('parses Flux end-of-turn settings within their ranges', () => {
    const env = loadGatewayEnv(
      gatewayEnvFixture({
        ...DEEPGRAM,
        DEEPGRAM_STT_EOT_THRESHOLD: '0.85',
        DEEPGRAM_STT_EOT_TIMEOUT_MS: '3000',
      }),
    );
    expect(deepgramConfig(env)).toMatchObject({ sttEotThreshold: 0.85, sttEotTimeoutMs: 3000 });
    for (const bad of ['0.4', '1.1', 'high']) {
      expect(() =>
        loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_EOT_THRESHOLD: bad })),
      ).toThrow(/DEEPGRAM_STT_EOT_THRESHOLD/);
    }
    for (const bad of ['499', '60001', '1000.5']) {
      expect(() =>
        loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_EOT_TIMEOUT_MS: bad })),
      ).toThrow(/DEEPGRAM_STT_EOT_TIMEOUT_MS/);
    }
  });

  it('parses keyterms and bounds their size', () => {
    const env = loadGatewayEnv(
      gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: ' Chennai, Mysore ,,' }),
    );
    expect(deepgramConfig(env)?.sttKeyterms).toEqual([
      'Chennai',
      'Mysore',
      ...INTERRUPTION_KEYTERMS,
      'Twring',
    ]);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'x'.repeat(51) })),
    ).toThrow(/DEEPGRAM_STT_KEYTERMS/);
  });

  it('appends the interruption keyterms deduped and within the 50-term cap', () => {
    const dup = loadGatewayEnv(
      gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Stop,Chennai,hold on' }),
    );
    expect(deepgramConfig(dup)?.sttKeyterms).toEqual([
      'Stop',
      'Chennai',
      'hold on',
      'wait',
      'hang on',
      'one second',
      'Twring',
    ]);
    const many = Array.from({ length: 48 }, (_, i) => `term${i}`);
    const full = loadGatewayEnv(
      gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: many.join(',') }),
    );
    expect(deepgramConfig(full)?.sttKeyterms).toEqual([...many, 'wait', 'stop']);
  });

  it('puts a saved agent’s keyterms first, then interruption words, then the env list', () => {
    const config = deepgramConfig(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Mysore,chennai' })),
    )!;
    expect(agentSttKeyterms(config, ['Chennai', 'Priya', ' STOP '])).toEqual([
      'Chennai',
      'Priya',
      'STOP',
      'wait',
      'hold on',
      'hang on',
      'one second',
      'Twring',
      'Mysore',
    ]);
  });

  it('caps merged keyterms by count and token budget, keeping earlier lists', () => {
    const many = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const merged = mergeSttKeyterms(many, ['late']);
    expect(merged).toHaveLength(MAX_STT_KEYTERMS);
    expect(merged).not.toContain('late');
    const long = Array.from({ length: 40 }, (_, i) => `${'x'.repeat(48)}${i}`);
    const budgeted = mergeSttKeyterms(long, ['wait']);
    const tokens = budgeted.reduce((sum, term) => sum + estimateKeytermTokens(term), 0);
    expect(tokens).toBeLessThanOrEqual(MAX_STT_KEYTERM_TOKENS);
    expect(budgeted[0]).toBe(long[0]);
    expect(budgeted.length).toBeLessThan(40);
  });

  it('lets long agent terms fill the budget but always keeps room for the interruption words', () => {
    const config = deepgramConfig(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Mysore' })),
    )!;
    // 40 agent terms at the 50-character limit cost 18 estimated tokens each. The interruption
    // words reserve 19 of the 450 tokens, so 23 agent terms fit.
    const agent = Array.from(
      { length: 40 },
      (_, i) => `${String(i).padStart(2, '0')}${'y'.repeat(48)}`,
    );
    const merged = agentSttKeyterms(config, agent);
    expect(merged).toEqual([...agent.slice(0, 23), ...INTERRUPTION_KEYTERMS, 'Twring', 'Mysore']);
    // A short agent term after an over-budget one still beats the env list for the leftover room.
    const mixed = agentSttKeyterms(config, [...agent.slice(0, 23), 'z'.repeat(54), 'Ooty']);
    expect(mixed).toEqual([
      ...agent.slice(0, 23),
      'Ooty',
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Mysore',
    ]);
  });

  it('estimates non-Latin keyterms at about a token per character', () => {
    expect(estimateKeytermTokens('Chennai')).toBe(4);
    expect(estimateKeytermTokens('சென்னை')).toBe(7);
    const tamil = Array.from({ length: 40 }, (_, i) => `${'த'.repeat(48)}${i}`);
    const merged = mergeSttKeyterms(tamil);
    const tokens = merged.reduce((sum, term) => sum + estimateKeytermTokens(term), 0);
    expect(tokens).toBeLessThanOrEqual(MAX_STT_KEYTERM_TOKENS);
    expect(merged.length).toBeLessThan(10);
  });

  it('keeps the agent’s spelling when it duplicates an interruption or env term, and drops blanks (m9 verifier)', () => {
    const config = deepgramConfig(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Wait,Chennai' })),
    )!;
    expect(agentSttKeyterms(config, ['WAIT', '   ', 'chennai'])).toEqual([
      'WAIT',
      'chennai',
      'stop',
      'hold on',
      'hang on',
      'one second',
      'Twring',
    ]);
    expect(agentSttKeyterms(config, [])).toEqual([
      'wait',
      'stop',
      'hold on',
      'hang on',
      'one second',
      'Twring',
      'Chennai',
    ]);
  });

  it('always listens for Twring and the agent’s name, after the owner’s terms', () => {
    const config = deepgramConfig(loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM })))!;
    expect(identityKeyterms()).toEqual(['Twring']);
    expect(identityKeyterms('  Hermes ')).toEqual(['Twring', 'Hermes']);
    expect(identityKeyterms('Hermes Agent of AI')).toEqual([
      'Twring',
      'Hermes Agent of AI',
      'Hermes',
      'Agent',
    ]);
    expect(agentSttKeyterms(config, ['Priya', 'twring'], 'Hermes')).toEqual([
      'Priya',
      'twring',
      ...INTERRUPTION_KEYTERMS,
      'Hermes',
    ]);
    // Duplicates collapse case-insensitively: a one-word name is not added twice.
    expect(agentSttKeyterms(config, [], 'Gemini CLI Bot')).toEqual([
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Gemini CLI Bot',
      'Gemini',
      'CLI',
      'Bot',
    ]);
    // Identity terms have reserved room (ADR-042): a full agent list gives way to them.
    const full = Array.from({ length: 50 }, (_, i) => `term${i}`);
    const merged = agentSttKeyterms(config, full, 'Hermes');
    expect(merged).toHaveLength(MAX_STT_KEYTERMS);
    expect(merged).toContain('Hermes');
    expect(merged).toContain('Twring');
    expect(merged.slice(0, 43)).toEqual(full.slice(0, 43));
    // Non-ASCII names count as tokens and still respect the budget.
    const tamilName = 'த'.repeat(40);
    const long = Array.from(
      { length: 23 },
      (_, i) => `${String(i).padStart(2, '0')}${'y'.repeat(48)}`,
    );
    const budgeted = agentSttKeyterms(config, long, tamilName);
    const tokens = budgeted.reduce((sum, term) => sum + estimateKeytermTokens(term), 0);
    expect(tokens).toBeLessThanOrEqual(MAX_STT_KEYTERM_TOKENS);
    expect(budgeted).toContain(tamilName);
    expect(budgeted).toContain('Twring');
    expect(identityKeyterms('Al Bo')).toEqual(['Twring', 'Al Bo']);
    expect(identityKeyterms('த்து AB')).toEqual(['Twring', 'த்து AB', 'த்து']);
  });

  it('identity keyterms: duplicates, long non-ASCII names, and the owner’s terms first (verifier)', () => {
    const config = deepgramConfig(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Chennai' })),
    )!;
    // "Cord"/"Twring"/"cord" collapse to one, keeping the earliest spelling.
    expect(agentSttKeyterms(config, [], 'Twring')).toEqual([
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Chennai',
    ]);
    expect(agentSttKeyterms(config, ['twring'], 'Twring Bot')).toEqual([
      'twring',
      ...INTERRUPTION_KEYTERMS,
      'Twring Bot',
      'Bot',
      'Chennai',
    ]);
    // A name made only of stop words adds nothing new.
    expect(agentSttKeyterms(config, [], 'Stop')).toEqual([
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Chennai',
    ]);
    // Long Tamil and Hindi names (up to the 60-character name cap) against a full owner list:
    // every owner term that fits is kept, the budget holds, and the name keeps its reserved room.
    const owner = Array.from({ length: 40 }, (_, i) => `ஊர்${i}${'அ'.repeat(8)}`);
    for (const name of [
      'முத்துக்கிருஷ்ணன் '.repeat(3).trim(),
      'राजेश्वरी देवी '.repeat(4).trim(),
    ]) {
      const terms = agentSttKeyterms(config, owner, name);
      const ownerKept = owner.filter((t) => terms.includes(t));
      expect(terms.slice(0, ownerKept.length)).toEqual(ownerKept);
      expect(ownerKept).toEqual(owner.slice(0, ownerKept.length));
      expect(terms).toEqual(expect.arrayContaining([...INTERRUPTION_KEYTERMS]));
      const tokens = terms.reduce((sum, t) => sum + estimateKeytermTokens(t), 0);
      expect(tokens).toBeLessThanOrEqual(MAX_STT_KEYTERM_TOKENS);
      expect(terms.length).toBeLessThanOrEqual(MAX_STT_KEYTERMS);
      expect(terms).toEqual(expect.arrayContaining(identityKeyterms(name)));
    }
    // Without owner terms a long Hindi name fits, word by word too.
    const hindi = 'राजेश्वरी देवी';
    expect(agentSttKeyterms(config, [], hindi)).toEqual([
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      hindi,
      'राजेश्वरी',
      'देवी',
      'Chennai',
    ]);
  });

  it('account words: owner name reserved, words from all agents after, deduped, capped', () => {
    const config = deepgramConfig(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_KEYTERMS: 'Chennai' })),
    )!;
    expect(ownerNameKeyterms('  Gowri   Shankar ')).toEqual(['Gowri', 'Shankar']);
    expect(ownerNameKeyterms(undefined)).toEqual([]);
    expect(
      agentSttKeyterms(config, ['Rishflips'], 'Claude', {
        ownerName: 'Ada Lovelace',
        words: ['SaaSage', 'rishflips', 'ada'],
      }),
    ).toEqual([
      'Rishflips',
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Claude',
      'Ada',
      'Lovelace',
      'SaaSage',
      'Chennai',
    ]);
    // No display name: nothing added for it, the rest unchanged.
    expect(agentSttKeyterms(config, [], 'Claude', { words: ['SaaSage'] })).toEqual([
      ...INTERRUPTION_KEYTERMS,
      'Twring',
      'Claude',
      'SaaSage',
      'Chennai',
    ]);
    // A full agent list cannot push out the owner's name or the agent's; account words give way.
    const full = Array.from({ length: 60 }, (_, i) => `term${i}`);
    const terms = agentSttKeyterms(config, full, 'Claude', {
      ownerName: 'Ada Lovelace',
      words: ['SaaSage'],
    });
    expect(terms).toHaveLength(MAX_STT_KEYTERMS);
    expect(terms).toEqual(expect.arrayContaining(['Twring', 'Claude', 'Ada', 'Lovelace']));
    expect(terms).not.toContain('SaaSage');
  });

  it('BUG: an agent name over the 50-character keyterm cap is not sent as one keyterm', () => {
    // Agent names may be 60 characters; every other keyterm path caps a term at 50.
    const name = `${'Bartholomew '.repeat(4)}Archibald Al`;
    expect(name.length).toBeGreaterThan(50);
    expect(name.length).toBeLessThanOrEqual(60);
    const terms = identityKeyterms(name);
    expect(terms.every((t) => t.length <= 50)).toBe(true);
    expect(new Set(terms)).toEqual(new Set(['Twring', 'Bartholomew', 'Archibald']));
  });

  it('accepts language hints only for the multilingual Flux model', () => {
    const multi = { ...DEEPGRAM, DEEPGRAM_STT_MODEL: 'flux-general-multi' };
    expect(
      deepgramConfig(
        loadGatewayEnv(gatewayEnvFixture({ ...multi, DEEPGRAM_STT_LANGUAGE_HINTS: 'en,hi' })),
      )?.sttLanguageHints,
    ).toEqual(['en', 'hi']);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_STT_LANGUAGE_HINTS: 'en' })),
    ).toThrow(/DEEPGRAM_STT_LANGUAGE_HINTS: needs DEEPGRAM_STT_MODEL=flux-general-multi/);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...multi, DEEPGRAM_STT_LANGUAGE_HINTS: 'english' })),
    ).toThrow(/DEEPGRAM_STT_LANGUAGE_HINTS/);
  });

  it('refuses audio capture outside development', () => {
    expect(
      loadGatewayEnv(gatewayEnvFixture({ DEBUG_AUDIO_CAPTURE_DIR: 'C:/tmp/cap' }))
        .DEBUG_AUDIO_CAPTURE_DIR,
    ).toBe('C:/tmp/cap');
    expect(() =>
      loadGatewayEnv(
        gatewayEnvFixture({
          CORD_ENV: 'staging',
          ...LIVEKIT,
          ...DEEPGRAM,
          DEBUG_AUDIO_CAPTURE_DIR: 'x',
        }),
      ),
    ).toThrow(/DEBUG_AUDIO_CAPTURE_DIR: is only allowed when CORD_ENV=development/);
  });

  it('defaults to the built-in agent with Deepgram and echo without it', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).GATEWAY_AUDIO_TEST_MODE).toBe('echo');
    expect(loadGatewayEnv(gatewayEnvFixture(DEEPGRAM)).GATEWAY_AUDIO_TEST_MODE).toBe('agent');
    expect(() => loadGatewayEnv(gatewayEnvFixture({ GATEWAY_AUDIO_TEST_MODE: 'agent' }))).toThrow(
      /GATEWAY_AUDIO_TEST_MODE: agent needs DEEPGRAM_API_KEY/,
    );
    expect(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, GATEWAY_AUDIO_TEST_MODE: 'tone' }))
        .GATEWAY_AUDIO_TEST_MODE,
    ).toBe('tone');
    expect(() => loadGatewayEnv(gatewayEnvFixture({ GATEWAY_AUDIO_TEST_MODE: 'repeat' }))).toThrow(
      /GATEWAY_AUDIO_TEST_MODE: repeat needs DEEPGRAM_API_KEY/,
    );
  });

  it('requires the native agent URL, token, and Deepgram in native mode', () => {
    const native = {
      GATEWAY_AUDIO_TEST_MODE: 'native',
      AGENT_NATIVE_URL: 'ws://127.0.0.1:8787',
      AGENT_NATIVE_TOKEN: 'dev-token',
    };
    const env = loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, ...native }));
    expect(env.GATEWAY_AUDIO_TEST_MODE).toBe('native');
    expect(nativeAgentConfig(env)).toEqual({ url: 'ws://127.0.0.1:8787', token: 'dev-token' });
    expect(nativeAgentConfig(loadGatewayEnv(gatewayEnvFixture()))).toBeUndefined();

    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, GATEWAY_AUDIO_TEST_MODE: 'native' })),
    ).toThrow(
      /AGENT_NATIVE_URL: is required when mode is native[\s\S]*AGENT_NATIVE_TOKEN: is required/,
    );
    expect(() => loadGatewayEnv(gatewayEnvFixture(native))).toThrow(
      /GATEWAY_AUDIO_TEST_MODE: native needs DEEPGRAM_API_KEY/,
    );
    expect(() =>
      loadGatewayEnv(
        gatewayEnvFixture({ ...DEEPGRAM, ...native, AGENT_NATIVE_URL: 'https://x.test' }),
      ),
    ).toThrow(/AGENT_NATIVE_URL/);
  });

  it('requires the REST agent URL, token, and Deepgram in rest mode', () => {
    const rest = {
      GATEWAY_AUDIO_TEST_MODE: 'rest',
      AGENT_REST_URL: 'http://127.0.0.1:8789/cord/turns',
      AGENT_REST_TOKEN: 'dev-token',
    };
    const env = loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, ...rest }));
    expect(restAgentConfig(env)).toEqual({
      url: 'http://127.0.0.1:8789/cord/turns',
      token: 'dev-token',
    });
    expect(restAgentConfig(loadGatewayEnv(gatewayEnvFixture()))).toBeUndefined();
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, GATEWAY_AUDIO_TEST_MODE: 'rest' })),
    ).toThrow(/AGENT_REST_URL: is required when mode is rest[\s\S]*AGENT_REST_TOKEN: is required/);
    expect(() => loadGatewayEnv(gatewayEnvFixture(rest))).toThrow(
      /GATEWAY_AUDIO_TEST_MODE: rest needs DEEPGRAM_API_KEY/,
    );
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, ...rest, AGENT_REST_URL: 'wss://x.test' })),
    ).toThrow(/AGENT_REST_URL/);
  });

  it('requires https and a long REST token outside development without echoing it', () => {
    const staging = {
      ...DEEPGRAM,
      ...LIVEKIT,
      CORD_ENV: 'staging',
      GATEWAY_AUDIO_TEST_MODE: 'rest',
      AGENT_REST_URL: 'https://agent.example.com/cord/turns',
    };
    let error: unknown;
    try {
      loadGatewayEnv(gatewayEnvFixture({ ...staging, AGENT_REST_TOKEN: 'short-secret' }));
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(/AGENT_REST_TOKEN: must be at least 16 characters/);
    expect(String(error)).not.toContain('short-secret');
    expect(() =>
      loadGatewayEnv(
        gatewayEnvFixture({
          ...staging,
          AGENT_REST_URL: 'http://agent.example.com/cord/turns',
          AGENT_REST_TOKEN: 'x'.repeat(16),
        }),
      ),
    ).toThrow(/AGENT_REST_URL: must use https:\/\//);
  });

  it('requires a long native agent token outside development without echoing it', () => {
    const staging = {
      ...DEEPGRAM,
      ...LIVEKIT,
      CORD_ENV: 'staging',
      GATEWAY_AUDIO_TEST_MODE: 'native',
      AGENT_NATIVE_URL: 'wss://agent.example.com',
    };
    let error: unknown;
    try {
      loadGatewayEnv(gatewayEnvFixture({ ...staging, AGENT_NATIVE_TOKEN: 'short-secret' }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect(String(error)).toMatch(/AGENT_NATIVE_TOKEN: must be at least 16 characters/);
    expect(String(error)).not.toContain('short-secret');
    expect(
      loadGatewayEnv(gatewayEnvFixture({ ...staging, AGENT_NATIVE_TOKEN: 'x'.repeat(16) }))
        .AGENT_NATIVE_TOKEN,
    ).toHaveLength(16);
  });

  it('requires a wss:// native agent URL outside development', () => {
    const staging = {
      ...DEEPGRAM,
      ...LIVEKIT,
      CORD_ENV: 'staging',
      GATEWAY_AUDIO_TEST_MODE: 'native',
      AGENT_NATIVE_TOKEN: 'x'.repeat(16),
    };
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...staging, AGENT_NATIVE_URL: 'ws://agent.example.com' })),
    ).toThrow(/AGENT_NATIVE_URL: must use wss:\/\/ when CORD_ENV=staging/);
    expect(
      loadGatewayEnv(gatewayEnvFixture({ ...staging, AGENT_NATIVE_URL: 'wss://agent.example.com' }))
        .AGENT_NATIVE_URL,
    ).toBe('wss://agent.example.com');
  });

  it('rejects non-Flux models', () => {
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_TTS_MODEL: 'aura-2-thalia-en' })),
    ).toThrow(/DEEPGRAM_TTS_MODEL: must be a Flux TTS voice/);
  });

  it('requires a data folder and credentials key outside development', () => {
    const base = { ...DEEPGRAM, ...LIVEKIT, CORD_ENV: 'staging' };
    expect(() =>
      loadGatewayEnv({ ...base, CORD_DATA_DIR: '/var/lib/cord', CORD_RELEASE: 'x' }),
    ).toThrow(/CORD_CREDENTIALS_KEY: is required when CORD_ENV=staging/);
    expect(() => loadGatewayEnv({ ...base, CORD_CREDENTIALS_KEY: FAKE_CREDENTIALS_KEY })).toThrow(
      /CORD_DATA_DIR: is required when CORD_ENV=staging/,
    );
  });

  it('accepts only 32-byte base64 credential keys and never echoes them', () => {
    const short = 'AQEBAQEBAQEBAQEBAQEBAQ==';
    let error: unknown;
    try {
      loadGatewayEnv(gatewayEnvFixture({ CORD_CREDENTIALS_KEY: short }));
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(/CORD_CREDENTIALS_KEY: must be 32 random bytes/);
    expect(String(error)).not.toContain(short);
    expect(loadGatewayEnv(gatewayEnvFixture()).CORD_CREDENTIALS_KEY).toBeUndefined();
  });

  it('collects the current and old credential keys by version', () => {
    const old = 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=';
    const env = loadGatewayEnv(
      gatewayEnvFixture({
        CORD_CREDENTIALS_KEY: FAKE_CREDENTIALS_KEY,
        CORD_CREDENTIALS_KEY_VERSION: '2',
        CORD_CREDENTIALS_OLD_KEYS: `1:${old}`,
      }),
    );
    expect(credentialKeys(env)).toEqual({
      currentVersion: 2,
      keys: new Map([
        [1, old],
        [2, FAKE_CREDENTIALS_KEY],
      ]),
    });
    expect(() =>
      loadGatewayEnv(
        gatewayEnvFixture({
          CORD_CREDENTIALS_KEY: FAKE_CREDENTIALS_KEY,
          CORD_CREDENTIALS_OLD_KEYS: `1:${old}`,
        }),
      ),
    ).toThrow(/must not reuse CORD_CREDENTIALS_KEY_VERSION/);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ CORD_CREDENTIALS_OLD_KEYS: 'nonsense' })),
    ).toThrow(/CORD_CREDENTIALS_OLD_KEYS/);
  });
});

describe('loadGatewayEnv self-hosted mode', () => {
  const SELFHOST = {
    TWRING_MODE: 'selfhost',
    AUTH_MODE: 'pairing',
    TWRING_SERVER_KEY_FILE: '/data/server.pem',
    TWRING_ADMIN_TOKEN: 'a'.repeat(32),
    TWRING_RELAY_KEY_FILE: '/data/relay.key',
    TWRING_AUDIO: 'own',
    ...DEEPGRAM,
    ...LIVEKIT,
  };
  const NO_LIVEKIT = {
    LIVEKIT_URL: undefined,
    LIVEKIT_API_KEY: undefined,
    LIVEKIT_API_SECRET: undefined,
  };
  const selfhost = (overrides: Record<string, string | undefined> = {}) =>
    loadGatewayEnv(gatewayEnvFixture({ ...SELFHOST, ...overrides }));

  it('defaults to hosted with the self-host settings at their defaults', () => {
    const env = loadGatewayEnv(gatewayEnvFixture());
    expect(env.TWRING_MODE).toBe('hosted');
    expect(env.TWRING_RELAY_URL).toBe('https://relay.twring.com');
    expect(env.TWRING_SPACE_ID).toBe('default');
    expect(env.SPEECH_KEYS_ENABLED).toBe(false);
  });
  it('hosted: ACCOUNT_ADMIN_SOCKET is optional and must be an absolute socket path', () => {
    expect(loadGatewayEnv(gatewayEnvFixture()).ACCOUNT_ADMIN_SOCKET).toBeUndefined();
    const path = '/run/twring/account.sock';
    expect(
      loadGatewayEnv(gatewayEnvFixture({ ACCOUNT_ADMIN_SOCKET: path })).ACCOUNT_ADMIN_SOCKET,
    ).toBe(path);
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ACCOUNT_ADMIN_SOCKET: 'run/account.sock' })),
    ).toThrow(/ACCOUNT_ADMIN_SOCKET/);
  });
  it('accepts a complete self-hosted setup and turns speech keys on', () => {
    const env = selfhost();
    expect(env.TWRING_MODE).toBe('selfhost');
    expect(env.AUTH_MODE).toBe('pairing');
    expect(env.SPEECH_KEYS_ENABLED).toBe(true);
    expect(env.SPEECH_KEYS_IGNORED).toBe(false);
    expect(selfhost({ SPEECH_KEYS_ENABLED: 'false' }).SPEECH_KEYS_ENABLED).toBe(false);
    expect(selfhost({ SPEECH_KEYS_ENABLED: 'true' }).SPEECH_KEYS_ENABLED).toBe(true);
  });
  it.each([
    'TWRING_SERVER_KEY_FILE',
    'TWRING_ADMIN_TOKEN',
    'TWRING_RELAY_KEY_FILE',
    'TWRING_AUDIO',
  ])('requires %s', (key) => {
    expect(() => selfhost({ [key]: undefined })).toThrow(new RegExp(key));
  });
  it('checks for updates unless turned off, and an odd value never stops the server', () => {
    expect(selfhost().TWRING_UPDATE_CHECK).toBe('on');
    for (const off of ['off', ' OFF ', 'false', 'no', '0'])
      expect(selfhost({ TWRING_UPDATE_CHECK: off }).TWRING_UPDATE_CHECK, off).toBe('off');
    for (const on of ['on', '', 'maybe'])
      expect(selfhost({ TWRING_UPDATE_CHECK: on }).TWRING_UPDATE_CHECK, on).toBe('on');
  });
  it('requires AUTH_MODE=pairing', () => {
    expect(() => selfhost({ AUTH_MODE: 'dev' })).toThrow(/AUTH_MODE/);
  });
  it('rejects a short admin token', () => {
    expect(() => selfhost({ TWRING_ADMIN_TOKEN: 'short' })).toThrow(/TWRING_ADMIN_TOKEN/);
  });
  it.each([
    ['SUPABASE_URL', 'https://p.supabase.invalid'],
    ['APPLE_SIGNIN_KEY_FILE', '/k.p8'],
    ['FCM_SERVICE_ACCOUNT_FILE', '/f.json'],
    ['APNS_KEY_FILE', '/a.p8'],
    ['RESEND_API_KEY', 're_fake'],
    ['EMAIL_PROVIDER', 'resend'],
    ['EMAIL_API_KEY', 'fake-key'],
    ['WAITLIST_NOTIFY_TO', 'o@example.com'],
    ['WAITLIST_NOTIFY_FROM', 'Twring <w@example.com>'],
    ['ACCOUNT_ADMIN_SOCKET', '/run/twring/account.sock'],
  ])('forbids %s and names it', (key, value) => {
    expect(() => selfhost({ [key]: value })).toThrow(new RegExp(`${key}: .*self-hosted`));
  });
  it('needs a speech key, from Deepgram or xAI', () => {
    expect(() => selfhost({ DEEPGRAM_API_KEY: undefined })).toThrow(/DEEPGRAM_API_KEY/);
    const env = selfhost({ DEEPGRAM_API_KEY: undefined, XAI_API_KEY: 'xai-fake-key' });
    expect(env.XAI_API_KEY).toBe('xai-fake-key');
  });
  it('own audio needs LiveKit, twring audio forbids it', () => {
    expect(() => selfhost(NO_LIVEKIT)).toThrow(/LIVEKIT_URL/);
    expect(() => selfhost({ TWRING_AUDIO: 'twring' })).toThrow(/LIVEKIT_URL/);
    expect(selfhost({ TWRING_AUDIO: 'twring', ...NO_LIVEKIT }).TWRING_AUDIO).toBe('twring');
  });
  it('twring audio caps a call at 2 hours', () => {
    const twring = { TWRING_AUDIO: 'twring', ...NO_LIVEKIT };
    expect(() => selfhost({ ...twring, CALL_MAX_DURATION_S: '7201' })).toThrow(
      /CALL_MAX_DURATION_S/,
    );
    expect(selfhost({ ...twring, CALL_MAX_DURATION_S: '7200' }).CALL_MAX_DURATION_S).toBe(7200);
  });
  it('validates in production for both audio modes', () => {
    const prod = {
      CORD_ENV: 'production',
      SENTRY_DSN: FAKE_SENTRY_DSN,
      SUPABASE_URL: undefined,
      CORD_PUBLIC_URL: 'https://home.example.com',
    };
    expect(selfhost(prod).TWRING_AUDIO).toBe('own');
    expect(selfhost({ ...prod, LIVEKIT_URL: 'wss://lk.example.com' }).TWRING_AUDIO).toBe('own');
    expect(selfhost({ ...prod, TWRING_AUDIO: 'twring', ...NO_LIVEKIT }).TWRING_AUDIO).toBe(
      'twring',
    );
    expect(() => selfhost({ ...prod, ...NO_LIVEKIT })).toThrow(/LIVEKIT_URL/);
  });
  it('runs in production without SENTRY_DSN (the installer never sets one)', () => {
    const prod = {
      CORD_ENV: 'production',
      SENTRY_DSN: undefined,
      SUPABASE_URL: undefined,
      CORD_PUBLIC_URL: 'https://home.example.com',
    };
    expect(selfhost(prod).SENTRY_DSN).toBeUndefined();
    expect(() =>
      selfhost({ ...prod, SENTRY_DSN: 'http://key@o0.ingest.sentry.invalid/0' }),
    ).toThrow(/SENTRY_DSN: must use https/);
  });
  it('needs an explicit https CORD_PUBLIC_URL in production', () => {
    const prod = { CORD_ENV: 'production', SENTRY_DSN: FAKE_SENTRY_DSN, SUPABASE_URL: undefined };
    expect(() => selfhost(prod)).toThrow(/CORD_PUBLIC_URL/);
    expect(() => selfhost({ ...prod, CORD_PUBLIC_URL: 'http://home.example.com' })).toThrow(
      /CORD_PUBLIC_URL/,
    );
  });
  it('an xAI-only server runs the agent, not the echo line', () => {
    const env = selfhost({ DEEPGRAM_API_KEY: undefined, XAI_API_KEY: 'xai-fake-key' });
    expect(env.GATEWAY_AUDIO_TEST_MODE).toBe('agent');
  });
  it('rejects pairing outside self-hosted mode', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ AUTH_MODE: 'pairing' }))).toThrow(
      /AUTH_MODE: .*TWRING_MODE=selfhost/,
    );
  });
  it('still demands Deepgram outside development when hosted', () => {
    expect(() => loadGatewayEnv(gatewayEnvFixture({ CORD_ENV: 'staging' }))).toThrow(
      /DEEPGRAM_API_KEY/,
    );
  });
  it('never sells or limits anything: billing stays off (ADR-057)', () => {
    expect(selfhost().BILLING_MODE).toBe('off');
    expect(selfhost({ BILLING_MODE: 'off' }).BILLING_MODE).toBe('off');
    for (const mode of ['shadow', 'on']) {
      expect(() => selfhost({ BILLING_MODE: mode })).toThrow(/BILLING_MODE: .*self-hosted/);
    }
  });
  it('has no Twring IDs or usernames (ADR-066)', () => {
    expect(selfhost().IDENTITY_ENABLED).toBe(false);
    expect(selfhost({ IDENTITY_ENABLED: 'false' }).IDENTITY_ENABLED).toBe(false);
    expect(() => selfhost({ IDENTITY_ENABLED: 'true' })).toThrow(/IDENTITY_ENABLED: .*self-hosted/);
  });
  it.each([
    ['BILLING_START_AT', '2027-02-01T00:00:00Z'],
    ['BILLING_HASH_KEY', 'k'.repeat(32)],
    ['BILLING_COMPLIMENTARY_USERS', 'owner-1'],
    ['BILLING_PREVIEW_USERS', 'review-1'],
    ['PLAN_ERRORS_MIN_BUILD_ANDROID', '60'],
    ['PLAN_ERRORS_MIN_BUILD_IOS', '60'],
    ['REVENUECAT_WEBHOOK_AUTH', 'w'.repeat(32)],
    ['REVENUECAT_SECRET_KEY', 'sk_test'],
    ['REVENUECAT_ACCEPT_SANDBOX', 'false'],
    ['VOICE_ISOLATION', 'on'],
    ['LANGUAGE_DETECT', 'shadow'],
    ['LANGUAGE_DETECT', 'live'],
  ])('forbids the hosted setting %s and names it', (key, value) => {
    expect(() => selfhost({ [key]: value })).toThrow(new RegExp(`${key}: .*self-hosted`));
  });
});

describe('paid plans settings (ADR-057)', () => {
  const NOW = '2027-02-01T00:00:00Z';
  const HASH_KEY = { BILLING_HASH_KEY: 'k'.repeat(32) };
  const load = (overrides: Record<string, string | undefined> = {}) =>
    loadGatewayEnv(gatewayEnvFixture(overrides));

  it('is off by default with nothing else set', () => {
    const env = load();
    expect(env.BILLING_MODE).toBe('off');
    expect(env.BILLING_START_AT).toBeUndefined();
    expect(env.BILLING_HASH_KEY).toBeUndefined();
    expect(env.BILLING_COMPLIMENTARY_USERS).toBeUndefined();
    expect(env.BILLING_PREVIEW_USERS).toBeUndefined();
    expect(env.PLAN_ERRORS_MIN_BUILD_ANDROID).toBeUndefined();
    expect(env.PLAN_ERRORS_MIN_BUILD_IOS).toBeUndefined();
    expect(env.TESTER_MONTH_ENDS_AT).toEqual(new Date('2027-03-02T23:59:59Z'));
    expect(env.GUIDE_PRICING_PHASE).toBe('today');
  });
  it('reads the guide pricing phase and refuses anything else', () => {
    expect(load({ GUIDE_PRICING_PHASE: 'announced' }).GUIDE_PRICING_PHASE).toBe('announced');
    expect(() => load({ GUIDE_PRICING_PHASE: 'soon' })).toThrow(/GUIDE_PRICING_PHASE/);
  });
  it('reads every billing setting', () => {
    const env = load({
      ...HASH_KEY,
      BILLING_MODE: 'on',
      BILLING_START_AT: NOW,
      BILLING_COMPLIMENTARY_USERS: ' owner-1 , ',
      BILLING_PREVIEW_USERS: 'review-1,review-2',
      PLAN_ERRORS_MIN_BUILD_ANDROID: '60',
      PLAN_ERRORS_MIN_BUILD_IOS: '61',
      TESTER_MONTH_ENDS_AT: '2027-03-05T23:59:59Z',
    });
    expect(env.BILLING_MODE).toBe('on');
    expect(env.BILLING_START_AT).toEqual(new Date(NOW));
    expect(env.BILLING_HASH_KEY).toBe('k'.repeat(32));
    expect(env.BILLING_COMPLIMENTARY_USERS).toEqual(['owner-1']);
    expect(env.BILLING_PREVIEW_USERS).toEqual(['review-1', 'review-2']);
    expect(env.PLAN_ERRORS_MIN_BUILD_ANDROID).toBe(60);
    expect(env.PLAN_ERRORS_MIN_BUILD_IOS).toBe(61);
    expect(env.TESTER_MONTH_ENDS_AT).toEqual(new Date('2027-03-05T23:59:59Z'));
  });
  it('reads the RevenueCat settings and refuses a short webhook value or a non-secret key', () => {
    const env = load({
      REVENUECAT_WEBHOOK_AUTH: 'w'.repeat(32),
      REVENUECAT_SECRET_KEY: 'sk_abc',
      REVENUECAT_ACCEPT_SANDBOX: 'true',
    });
    expect(env.REVENUECAT_WEBHOOK_AUTH).toBe('w'.repeat(32));
    expect(env.REVENUECAT_SECRET_KEY).toBe('sk_abc');
    expect(env.REVENUECAT_ACCEPT_SANDBOX).toBe(true);
    expect(load().REVENUECAT_ACCEPT_SANDBOX).toBeUndefined();
    expect(() => load({ REVENUECAT_WEBHOOK_AUTH: 'short' })).toThrow(/REVENUECAT_WEBHOOK_AUTH/);
    expect(() => load({ REVENUECAT_SECRET_KEY: 'goog_public' })).toThrow(/REVENUECAT_SECRET_KEY/);
    expect(() => load({ REVENUECAT_WEBHOOK_AUTH: 'w'.repeat(32) })).toThrow(
      /REVENUECAT_SECRET_KEY/,
    );
  });
  it('treats an empty user list as unset', () => {
    expect(load({ BILLING_PREVIEW_USERS: ' , ' }).BILLING_PREVIEW_USERS).toBeUndefined();
  });
  it('rejects an unknown mode, a bad start time and a zero build', () => {
    expect(() => load({ BILLING_MODE: 'yes' })).toThrow(/BILLING_MODE/);
    expect(() => load({ BILLING_START_AT: '1 February' })).toThrow(/BILLING_START_AT/);
    expect(() => load({ PLAN_ERRORS_MIN_BUILD_IOS: '0' })).toThrow(/PLAN_ERRORS_MIN_BUILD_IOS/);
  });
  it('shadow and on need a hash key of 32 or more characters', () => {
    expect(() => load({ BILLING_MODE: 'shadow' })).toThrow(/BILLING_HASH_KEY/);
    expect(() => load({ BILLING_MODE: 'on', BILLING_START_AT: NOW })).toThrow(/BILLING_HASH_KEY/);
    expect(() => load({ BILLING_MODE: 'shadow', BILLING_HASH_KEY: 'short' })).toThrow(
      /BILLING_HASH_KEY/,
    );
    expect(load({ BILLING_MODE: 'shadow', ...HASH_KEY }).BILLING_MODE).toBe('shadow');
  });
  it('on needs BILLING_START_AT', () => {
    expect(() => load({ BILLING_MODE: 'on', ...HASH_KEY })).toThrow(/BILLING_START_AT/);
  });
  it('never echoes the hash key in an error', () => {
    const secret = 'secret-hash-key-value-that-is-long-enough';
    let message = '';
    try {
      load({ BILLING_MODE: 'on', BILLING_HASH_KEY: secret });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/BILLING_START_AT/);
    expect(message).not.toContain(secret);
  });
});

describe('hearing fallback settings (ADR-056)', () => {
  const CARTESIA = { CARTESIA_API_KEY: 'fake-cartesia-key-for-tests' };
  it('reads the backup Deepgram key into the Deepgram settings', () => {
    const env = loadGatewayEnv(
      gatewayEnvFixture({ ...DEEPGRAM, DEEPGRAM_BACKUP_API_KEY: 'fake-backup-key' }),
    );
    expect(deepgramConfig(env)?.backupApiKey).toBe('fake-backup-key');
    expect(deepgramConfig(loadGatewayEnv(gatewayEnvFixture(DEEPGRAM)))?.backupApiKey).toBe(
      undefined,
    );
  });
  it('turns the Cartesia fallback on for hosted servers with a Cartesia key only', () => {
    expect(loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, ...CARTESIA })).STT_FALLBACK).toBe(
      'cartesia',
    );
    expect(loadGatewayEnv(gatewayEnvFixture(DEEPGRAM)).STT_FALLBACK).toBe('off');
    expect(
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, ...CARTESIA, STT_FALLBACK: 'off' }))
        .STT_FALLBACK,
    ).toBe('off');
  });
  it('refuses an explicit Cartesia fallback without a Cartesia key', () => {
    expect(() =>
      loadGatewayEnv(gatewayEnvFixture({ ...DEEPGRAM, STT_FALLBACK: 'cartesia' })),
    ).toThrow(/STT_FALLBACK/);
  });
});

describe('trial languages (ADR-059)', () => {
  const load = (overrides: Record<string, string | undefined> = {}) =>
    loadGatewayEnv(gatewayEnvFixture(overrides));
  it('offers no trial language and hears Indonesian on Cartesia first by default', () => {
    expect(load().TRIAL_LANGUAGES).toEqual([]);
    expect(load({ TRIAL_LANGUAGES: '' }).TRIAL_LANGUAGES).toEqual([]);
    expect(load().TRIAL_ID_STT).toBe('cartesia');
  });
  it('reads a comma list of known trial codes', () => {
    expect(load({ TRIAL_LANGUAGES: 'id' }).TRIAL_LANGUAGES).toEqual(['id']);
    expect(load({ TRIAL_LANGUAGES: ' id , id' }).TRIAL_LANGUAGES).toEqual(['id']);
  });
  it('offers Tamil only where Deepgram can hear it and Cartesia speak it (ADR-069)', () => {
    const keys = { DEEPGRAM_API_KEY: 'dg', CARTESIA_API_KEY: 'ct' };
    expect(load({ ...keys, TRIAL_LANGUAGES: 'id,ta' }).TRIAL_LANGUAGES).toEqual(['id', 'ta']);
    for (const missing of Object.keys(keys))
      expect(() => load({ ...keys, [missing]: undefined, TRIAL_LANGUAGES: 'ta' })).toThrow(
        /TRIAL_LANGUAGES/,
      );
  });
  it('reads the hearing service', () => {
    expect(load({ TRIAL_ID_STT: 'deepgram' }).TRIAL_ID_STT).toBe('deepgram');
  });
  it('refuses an open language, an unknown code or an unknown hearing service', () => {
    for (const value of ['en', 'te', 'id,xx'])
      expect(() => load({ TRIAL_LANGUAGES: value })).toThrow(/TRIAL_LANGUAGES/);
    expect(() => load({ TRIAL_ID_STT: 'xai' })).toThrow(/TRIAL_ID_STT/);
  });
});

describe('paid plans settings at the edges (ADR-057)', () => {
  const HASH_KEY = { BILLING_HASH_KEY: 'k'.repeat(32) };
  const load = (overrides: Record<string, string | undefined> = {}) =>
    loadGatewayEnv(gatewayEnvFixture(overrides));

  it('reads an offset start time as the same instant in UTC', () => {
    expect(load({ BILLING_START_AT: '2027-02-01T05:30:00+05:30' }).BILLING_START_AT).toEqual(
      new Date('2027-02-01T00:00:00Z'),
    );
  });
  it.each(['2027-02-01', '2027-02-01T00:00:00', '2027-02-30T00:00:00Z', '2027-13-01T00:00:00Z'])(
    'refuses the ambiguous or impossible start time %s',
    (value) => {
      expect(() => load({ BILLING_START_AT: value })).toThrow(/BILLING_START_AT/);
      expect(() => load({ TESTER_MONTH_ENDS_AT: value })).toThrow(/TESTER_MONTH_ENDS_AT/);
    },
  );
  it('the hash key needs 32 characters exactly at the boundary', () => {
    expect(() => load({ BILLING_MODE: 'shadow', BILLING_HASH_KEY: 'k'.repeat(31) })).toThrow(
      /BILLING_HASH_KEY/,
    );
    expect(
      load({ BILLING_MODE: 'shadow', BILLING_HASH_KEY: 'k'.repeat(32) }).BILLING_HASH_KEY,
    ).toBe('k'.repeat(32));
  });
  it('an empty hash key counts as unset, so shadow still refuses to start', () => {
    expect(() => load({ BILLING_MODE: 'shadow', BILLING_HASH_KEY: '' })).toThrow(
      /BILLING_HASH_KEY/,
    );
  });
  it('never echoes a too-short hash key in the error', () => {
    const secret = 'short-secret-xyz';
    let message = '';
    try {
      load({ BILLING_MODE: 'shadow', BILLING_HASH_KEY: secret });
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/BILLING_HASH_KEY/);
    expect(message).not.toContain(secret);
  });
  it.each(['-1', '60.5', 'abc'])('refuses the build number %s', (value) => {
    expect(() => load({ PLAN_ERRORS_MIN_BUILD_ANDROID: value })).toThrow(
      /PLAN_ERRORS_MIN_BUILD_ANDROID/,
    );
  });
  it('off with every other billing setting present still starts and stays off', () => {
    const env = load({
      ...HASH_KEY,
      BILLING_START_AT: '2027-02-01T00:00:00Z',
      BILLING_COMPLIMENTARY_USERS: 'owner-1',
    });
    expect(env.BILLING_MODE).toBe('off');
  });
  it('shadow does not need a start time', () => {
    expect(load({ BILLING_MODE: 'shadow', ...HASH_KEY }).BILLING_START_AT).toBeUndefined();
  });
  it('reports both missing settings for on at once', () => {
    expect(() => load({ BILLING_MODE: 'on' })).toThrow(/BILLING_HASH_KEY[\s\S]*BILLING_START_AT/);
  });
});

describe('Twring ID and username (ADR-066)', () => {
  const load = (overrides: Record<string, string | undefined> = {}) =>
    loadGatewayEnv(gatewayEnvFixture(overrides));

  it('is off by default and needs the hash key when on', () => {
    expect(load().IDENTITY_ENABLED).toBe(false);
    expect(() => load({ IDENTITY_ENABLED: 'true' })).toThrow(/BILLING_HASH_KEY/);
    expect(() => load({ IDENTITY_ENABLED: 'true', BILLING_HASH_KEY: '' })).toThrow(
      /BILLING_HASH_KEY/,
    );
    const env = load({ IDENTITY_ENABLED: 'true', BILLING_HASH_KEY: 'k'.repeat(32) });
    expect(env.IDENTITY_ENABLED).toBe(true);
    // Paid plans stay as they were.
    expect(env.BILLING_MODE).toBe('off');
  });
});

describe('voice isolation (ADR-067)', () => {
  it('is unset (off) by default, and only off or on', () => {
    const load = (overrides: Record<string, string> = {}) =>
      loadGatewayEnv(gatewayEnvFixture(overrides));
    expect(load().VOICE_ISOLATION).toBeUndefined();
    expect(load({ VOICE_ISOLATION: 'on' }).VOICE_ISOLATION).toBe('on');
    expect(() => load({ VOICE_ISOLATION: 'shadow' })).toThrow(/VOICE_ISOLATION/);
  });
});

describe('language detection (ADR-068)', () => {
  it('is unset (off) by default, and only off or shadow', () => {
    const load = (overrides: Record<string, string> = {}) =>
      loadGatewayEnv(gatewayEnvFixture(overrides));
    expect(load().LANGUAGE_DETECT).toBeUndefined();
    expect(load({ LANGUAGE_DETECT: 'off' }).LANGUAGE_DETECT).toBe('off');
    expect(load({ LANGUAGE_DETECT: 'shadow' }).LANGUAGE_DETECT).toBe('shadow');
    expect(load({ LANGUAGE_DETECT: 'live' }).LANGUAGE_DETECT).toBe('live');
    expect(() => load({ LANGUAGE_DETECT: 'on' })).toThrow(/LANGUAGE_DETECT/);
    expect(load().LANGUAGE_SWITCH_TO).toEqual(['ta']);
    expect(load({ LANGUAGE_SWITCH_TO: 'ta, hi,ru,hi' }).LANGUAGE_SWITCH_TO).toEqual([
      'ta',
      'hi',
      'ru',
    ]);
    expect(() => load({ LANGUAGE_SWITCH_TO: 'ta,de' })).toThrow(/LANGUAGE_SWITCH_TO/);
  });
});

describe('service notice settings', () => {
  const base = { PORT: '9001' };

  it('nothing set: no notice', () => {
    expect(serviceNoticeConfig(loadGatewayEnv(base))).toBeUndefined();
  });

  it('id, text and a twring.com link make the notice', () => {
    const env = loadGatewayEnv({
      ...base,
      SERVICE_NOTICE_ID: 'plans-2027',
      SERVICE_NOTICE_TEXT: 'Paid plans start on 1 February.',
      SERVICE_NOTICE_URL: 'https://twring.com/pricing',
    });
    expect(serviceNoticeConfig(env)).toEqual({
      id: 'plans-2027',
      text: 'Paid plans start on 1 February.',
      url: 'https://twring.com/pricing',
    });
  });

  it('refuses text over 280 characters, a link off twring.com or not https, and half a notice', () => {
    const notice = { ...base, SERVICE_NOTICE_ID: 'n1', SERVICE_NOTICE_TEXT: 'Hello.' };
    expect(() => loadGatewayEnv({ ...notice, SERVICE_NOTICE_TEXT: 'a'.repeat(281) })).toThrow(
      ConfigError,
    );
    expect(() =>
      loadGatewayEnv({ ...notice, SERVICE_NOTICE_URL: 'http://twring.com/pricing' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadGatewayEnv({ ...notice, SERVICE_NOTICE_URL: 'https://twring.com.evil.example/' }),
    ).toThrow(ConfigError);
    expect(() => loadGatewayEnv({ ...notice, SERVICE_NOTICE_ID: 'Has Space' })).toThrow(
      ConfigError,
    );
    expect(() => loadGatewayEnv({ ...base, SERVICE_NOTICE_ID: 'n1' })).toThrow(ConfigError);
    expect(() =>
      loadGatewayEnv({ ...base, SERVICE_NOTICE_URL: 'https://twring.com/pricing' }),
    ).toThrow(ConfigError);
    expect(
      serviceNoticeConfig(loadGatewayEnv({ ...notice, SERVICE_NOTICE_TEXT: 'a'.repeat(280) })),
    ).toBeDefined();
  });
});
