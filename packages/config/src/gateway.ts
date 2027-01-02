import {
  isTwringHttpsUrl,
  SERVICE_NOTICE_MAX_TEXT,
  serviceNoticeIdSchema,
  SWITCH_LANGUAGES,
  TRIAL_LANGUAGES,
  twringEnvironmentSchema,
  type ServiceNotice,
  micProfileSchema,
  type MicProfile,
} from '@twring/contracts';
import { z } from 'zod';

import { parseDailyLimit } from './daily-limit';
import { parseEnv, type EnvSource } from './parse';

export { ConfigError } from './parse';

/** Agents that follow the short line when GO_LINK_AGENTS is unset: the ones it was tested with. */
const DEFAULT_GO_LINK_AGENTS = 'claude-code,hermes';
const goLinkAgentSchema = z.enum(['claude-code', 'codex', 'hermes', 'ai-app', 'other']);
/** Env booleans are strings; accept only unambiguous spellings. */
const envBoolean = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

/** Upper bound for credential key versions (current and old keys alike). */
const MAX_KEY_VERSION = 1_000_000;

/** True for base64 that decodes to exactly 32 bytes (an AES-256 key). */
function isKey(value: string): boolean {
  return /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value);
}

const credentialsKey = z
  .string()
  .refine(isKey, 'must be 32 random bytes, base64 (see docs/DEVELOPMENT.md)');

/**
 * Keys that are published (test fixtures, examples) and so protect nothing. Production refuses
 * them, and any key with too few distinct bytes to have come from a random generator.
 */
const PUBLISHED_KEYS = new Set(['BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=']);

/** True for a key production must not use: published, or visibly not random. */
export function isWeakCredentialsKey(value: string): boolean {
  if (PUBLISHED_KEYS.has(value)) return true;
  // 32 random bytes almost always hold 25+ distinct values; 16 leaves a wide margin.
  return new Set(base64Bytes(value)).size < 16;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes standard base64 (already validated) without Node or DOM globals. */
function base64Bytes(value: string): number[] {
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const char of value.replace(/=+$/, '')) {
    buffer = (buffer << 6) | BASE64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  return bytes;
}

const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** A textual IPv6 address (compressed, full, or with a trailing dotted IPv4 part). */
function isIPv6(address: string): boolean {
  let text = address;
  let wanted = 8;
  const dotted = /^(.*:)([^:]+\.[^:]+)$/.exec(text);
  if (dotted) {
    if (!IPV4.test(dotted[2]!)) return false;
    text = dotted[1]!.endsWith('::') ? dotted[1]! : dotted[1]!.slice(0, -1);
    wanted = 6;
  }
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === '' ? [] : half.split(':')));
  if (!groups.every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return false;
  return halves.length === 2 ? groups.length < wanted : groups.length === wanted;
}

/** An IPv4 or IPv6 address, optionally with a CIDR prefix that fits its family. */
function isProxyAddress(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/');
  if (rest.length > 0) return false;
  const bits = IPV4.test(address) ? 32 : isIPv6(address) ? 128 : 0;
  if (bits === 0) return false;
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= bits);
}

/** Comma-separated account ids; an empty list is unset. */
const userIdList = z
  .string()
  .optional()
  .transform((value) => {
    const ids = (value ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '');
    return ids.length === 0 ? undefined : ids;
  });

/** `true`/`false`, or the proxy addresses to trust (comma-separated IPs or CIDRs). */
const trustProxy = z.string().transform((value, ctx): boolean | string[] => {
  const text = value.trim();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0' || text === '') return false;
  const entries = text.split(',').map((entry) => entry.trim());
  // Checked here, not left to Fastify: an entry it cannot parse would otherwise crash the server
  // while the app is built, instead of failing with the other configuration issues.
  if (!entries.every(isProxyAddress)) {
    ctx.addIssue({
      code: 'custom',
      message: 'must be true, false, or proxy addresses like 127.0.0.1,10.0.0.0/8',
    });
    return z.NEVER;
  }
  return entries;
});

/** Per-client requests per minute. */
const ratePerMinute = (fallback: number) =>
  z.coerce.number().int().min(1).max(10_000).default(fallback);

const LIVEKIT_KEYS = ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'] as const;

/** Settings a self-hosted server cannot use: they belong to Twring's own hosted service. */
const SELFHOST_FORBIDDEN = [
  'SUPABASE_URL',
  'ACCOUNT_ADMIN_SOCKET',
  'APPLE_SIGNIN_KEY_FILE',
  'FCM_SERVICE_ACCOUNT_FILE',
  'APNS_KEY_FILE',
  'RESEND_API_KEY',
  'EMAIL_PROVIDER',
  'EMAIL_API_KEY',
  'WAITLIST_NOTIFY_TO',
  'WAITLIST_NOTIFY_FROM',
  // Paid plans (ADR-057): a self-hosted server never sells or limits anything.
  'BILLING_START_AT',
  'BILLING_HASH_KEY',
  'BILLING_COMPLIMENTARY_USERS',
  'BILLING_PREVIEW_USERS',
  'PLAN_ERRORS_MIN_BUILD_ANDROID',
  'PLAN_ERRORS_MIN_BUILD_IOS',
  'REVENUECAT_WEBHOOK_AUTH',
  'REVENUECAT_SECRET_KEY',
  'REVENUECAT_ACCEPT_SANDBOX',
  // Voice isolation (ADR-067) works only with Twring's LiveKit Cloud, and its package is not ours.
  'VOICE_ISOLATION',
  // Language detection (ADR-068, ADR-069) runs on hosted Twring's own Deepgram key only.
  'LANGUAGE_DETECT',
] as const;

const SELFHOST_REQUIRED = [
  'TWRING_SERVER_KEY_FILE',
  'TWRING_ADMIN_TOKEN',
  'TWRING_RELAY_KEY_FILE',
  'TWRING_AUDIO',
] as const;

/**
 * The chosen provider's key, trimmed (a pasted key often ends in CR). With `zeptomail`, a leading
 * `Zoho-enczapikey ` copied from Zoho's console is dropped, since the sender adds it. With
 * `resend` (the default), RESEND_API_KEY still works as the key.
 */
function emailApiKey(env: {
  EMAIL_PROVIDER?: 'resend' | 'zeptomail' | undefined;
  EMAIL_API_KEY?: string | undefined;
  RESEND_API_KEY?: string | undefined;
}): string | undefined {
  const provider = env.EMAIL_PROVIDER ?? 'resend';
  let key = env.EMAIL_API_KEY?.trim();
  if (key !== undefined && provider === 'zeptomail') {
    key = key.replace(/^zoho-enczapikey(?:\s+|$)/i, '').trim();
  }
  if (key === undefined || key === '') {
    return provider === 'resend' ? env.RESEND_API_KEY : undefined;
  }
  return key;
}

/** The cross-field rules of `TWRING_MODE=selfhost`; `env` is the parsed object. */
function validateSelfhost(
  env: Partial<Record<(typeof SELFHOST_FORBIDDEN)[number], unknown>> &
    Partial<
      Record<
        | (typeof SELFHOST_REQUIRED)[number]
        | (typeof LIVEKIT_KEYS)[number]
        | 'AUTH_MODE'
        | 'CORD_ENV'
        | 'CORD_PUBLIC_URL'
        | 'DEEPGRAM_API_KEY'
        | 'XAI_API_KEY',
        string
      >
    > & { CALL_MAX_DURATION_S?: number; BILLING_MODE?: string; IDENTITY_ENABLED?: boolean },
  ctx: z.RefinementCtx,
): void {
  const issue = (key: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [key], message });
  if (env.AUTH_MODE !== 'pairing') issue('AUTH_MODE', 'must be pairing when TWRING_MODE=selfhost');
  for (const key of SELFHOST_REQUIRED) {
    if (env[key] === undefined) issue(key, 'is required when TWRING_MODE=selfhost');
  }
  for (const key of SELFHOST_FORBIDDEN) {
    if (env[key] !== undefined)
      issue(key, 'is a hosted setting and is not allowed on a self-hosted server');
  }
  if (env.BILLING_MODE !== undefined && env.BILLING_MODE !== 'off')
    issue(
      'BILLING_MODE',
      'must be off: paid plans are a hosted setting, not for a self-hosted server',
    );
  if (env.IDENTITY_ENABLED === true)
    issue(
      'IDENTITY_ENABLED',
      'must be off: Twring IDs are a hosted setting, not for a self-hosted server',
    );
  if (env.DEEPGRAM_API_KEY === undefined && env.XAI_API_KEY === undefined) {
    issue('DEEPGRAM_API_KEY', 'or XAI_API_KEY is required when TWRING_MODE=selfhost');
  }
  if (env.CORD_ENV !== 'development' && env.CORD_PUBLIC_URL === undefined) {
    issue('CORD_PUBLIC_URL', 'is required when TWRING_MODE=selfhost outside development');
  }
  if (env.TWRING_AUDIO === 'own') {
    for (const key of LIVEKIT_KEYS) {
      if (env[key] === undefined) issue(key, 'is required when TWRING_AUDIO=own');
    }
  } else if (env.TWRING_AUDIO === 'twring') {
    for (const key of LIVEKIT_KEYS) {
      if (env[key] !== undefined) issue(key, 'is not allowed when TWRING_AUDIO=twring');
    }
    // Twring-run audio sessions last at most 2 hours at the relay.
    if (env.CALL_MAX_DURATION_S !== undefined && env.CALL_MAX_DURATION_S > 7200) {
      issue('CALL_MAX_DURATION_S', 'must be at most 7200 when TWRING_AUDIO=twring');
    }
  }
}

/**
 * Server-side gateway configuration. Provider secrets (LiveKit, Deepgram) are added here
 * by the milestone that first uses them, never in the mobile schema.
 */
export const gatewayEnvSchema = z
  .object({
    CORD_ENV: twringEnvironmentSchema.default('development'),
    CORD_RELEASE: z.string().default('dev'),
    /** The old member list, read once to give those people places (ADR-051). Deleted in Part F. */
    BETA_MEMBERS_FILE: z.string().min(1).optional(),
    TWRING_DOWNLOAD_URL: z.url().optional(),
    /** The public TestFlight link sent in iPhone invites (wave 1). */
    TWRING_TESTFLIGHT_URL: z.url().optional(),
    /** New people per UTC day when signup-limit.json is missing or invalid: off or a number (ADR-051). */
    SIGNUP_DAILY_LIMIT: z
      .string()
      .optional()
      .transform((value, ctx) => {
        try {
          return parseDailyLimit(value) ?? null;
        } catch (error) {
          ctx.addIssue({ code: 'custom', message: (error as Error).message });
          return z.NEVER;
        }
      }),
    /** Hosted Twring: only people with a place may use /v1 (places.json). Self-hosted leaves it off. */
    PLACES_ENABLED: envBoolean.default(false),
    /**
     * Hosted Twring: the operator's account deletion socket (ADR-058), a Unix socket path. Unset:
     * nothing listens. A self-hosted server has its own admin listener instead.
     */
    ACCOUNT_ADMIN_SOCKET: z
      .string()
      .max(200)
      .refine((path) => path.startsWith('/') || path.startsWith('\\\\.\\pipe\\'), {
        message: 'must be an absolute socket path',
      })
      .optional(),
    /**
     * Sender of every email Twring sends: alerts, the no-agent reminder and the feedback digest
     * (default WAITLIST_NOTIFY_FROM).
     */
    EMAIL_FROM: z.string().min(3).max(200).optional(),
    /**
     * Who delivers that email. `resend` until the switch to Zoho ZeptoMail (ADR-053). Defaults
     * to `resend` below, so a self-hosted server that never set it is not refused.
     */
    EMAIL_PROVIDER: z.enum(['resend', 'zeptomail']).optional(),
    /**
     * Server secret: the chosen provider's API key (a ZeptoMail "Send Mail" token for
     * `zeptomail`). With `resend`, RESEND_API_KEY still works as the key.
     */
    EMAIL_API_KEY: z.string().min(1).optional(),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65535).default(8080),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    SENTRY_DSN: z.url().optional(),
    /**
     * Share of HTTP requests sent to Sentry as scrubbed performance traces (0 to 1). Unset or 0
     * keeps tracing off: errors only.
     */
    SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).optional(),
    /**
     * Only `production` changes behaviour here: with NODE_ENV=production, CORD_ENV must be set to a
     * deployed environment so a production build never runs with development defaults.
     */
    NODE_ENV: z.string().optional(),
    /**
     * Honour X-Forwarded-For. Enable only behind a proxy you control, or rate limits are spoofable.
     * `true` trusts any hop (staging); production must list the proxy addresses instead.
     */
    TRUST_PROXY: trustProxy.default(false),
    /** Exact browser origins allowed to submit the beta waitlist form. */
    WAITLIST_ALLOWED_ORIGINS: z
      .string()
      .default('https://twring.com,https://www.twring.com')
      .transform((value) => value.split(',').map((entry) => entry.trim())),
    /** Exact browser origins allowed to call the site endpoints (default WAITLIST_ALLOWED_ORIGINS). */
    SITE_ALLOWED_ORIGINS: z
      .string()
      .optional()
      .transform((value) => value?.split(',').map((entry) => entry.trim())),
    /** Optional owner notification for new beta requests. All three values enable it. */
    RESEND_API_KEY: z.string().min(1).optional(),
    WAITLIST_NOTIFY_TO: z.email().optional(),
    WAITLIST_NOTIFY_FROM: z.string().min(3).max(200).optional(),

    /**
     * How /v1 requests are authenticated (ADR-021). `supabase` verifies Supabase Auth access tokens
     * (Google sign-in) and needs SUPABASE_URL; `dev` treats every request as the single local
     * `dev-user`. Defaults to `dev` in development; staging and production must set `supabase`.
     */
    AUTH_MODE: z.enum(['dev', 'supabase', 'pairing']).optional(),
    /**
     * `selfhost` runs one person's own server: phones pair with a code (AUTH_MODE=pairing) and
     * rings go through the Twring relay. `hosted` is Twring's own service and the default.
     */
    TWRING_MODE: z.enum(['hosted', 'selfhost']).default('hosted'),
    /** Self-hosted: Ed25519 PKCS8 PEM that is this server's identity. */
    TWRING_SERVER_KEY_FILE: z.string().min(1).optional(),
    /** Self-hosted: authenticates the admin command line on the local admin listener. */
    TWRING_ADMIN_TOKEN: z.string().min(32).optional(),
    /** Self-hosted: where the Twring relay is reached (staging and tests override it). */
    TWRING_RELAY_URL: z.url({ protocol: /^https$/ }).default('https://relay.twring.com'),
    /** Self-hosted: file holding the relay key this install registered with. */
    TWRING_RELAY_KEY_FILE: z.string().min(1).optional(),
    /** Self-hosted: call audio on the server's own LiveKit, or on Twring's. */
    TWRING_AUDIO: z.enum(['own', 'twring']).optional(),
    /** Self-hosted: the one space every person on this server belongs to. */
    TWRING_SPACE_ID: z.string().min(1).max(64).default('default'),
    /**
     * Self-hosted: ask twring.com once a day whether a newer Twring is out, and tell the admins
     * (ADR-071). On unless clearly turned off; an odd value never stops the server. Ignored on
     * hosted Twring.
     */
    TWRING_UPDATE_CHECK: z
      .string()
      .default('on')
      .transform((value) =>
        ['off', 'false', 'no', '0'].includes(value.trim().toLowerCase())
          ? ('off' as const)
          : ('on' as const),
      ),
    CONNECTOR_MCP_ENABLED: envBoolean.default(false),
    /** Supabase project URL, e.g. https://<ref>.supabase.co. Public; its JWKS verifies tokens. */
    SUPABASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    /**
     * Comma-separated emails of the only accounts allowed to sign in with an email and password:
     * store and directory reviewers, who can't get past Google's new-device checks. Everyone else
     * signs in with Google or Apple; any other password account is refused. Unset: none.
     */
    PASSWORD_SIGNIN_EMAILS: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((entry) => entry.trim().toLowerCase())
          .filter((entry) => entry !== ''),
      )
      .pipe(z.array(z.email()).max(10))
      .optional(),

    // LiveKit (Milestone 1). All three or none; required outside development.
    LIVEKIT_URL: z.url({ protocol: /^wss?$/ }).optional(),
    LIVEKIT_API_KEY: z.string().min(1).optional(),
    LIVEKIT_API_SECRET: z.string().min(1).optional(),

    /** Kill switch: false makes POST /v1/calls refuse new calls. Active calls are unaffected. */
    CALLS_ENABLED: envBoolean.default(true),
    /** The built-in demo line. Off refuses demo calls (404 demo_unavailable); the test ring still works. */
    DEMO_LINE_ENABLED: envBoolean.default(true),
    /** Set: the demo line is the Twring guide (ADR-052), on this server-side key. Never logged. */
    ANTHROPIC_API_KEY: z.string().min(1).optional(),
    /** The guide's model. */
    TWRING_GUIDE_MODEL: z.string().min(1).default('claude-haiku-5-5'),
    CALL_MAX_CONCURRENT: z.coerce.number().int().min(1).max(1000).default(4),
    CALL_MAX_DURATION_S: z.coerce
      .number()
      .int()
      .min(60)
      .max(4 * 3600)
      .default(1800),
    /** Lifetime of the caller's join token. LiveKit refreshes it for connected participants. */
    CALL_TOKEN_TTL_S: z.coerce.number().int().min(60).max(3600).default(600),
    CALL_CREATE_RATE_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(10),
    /**
     * Hard cap on one agent turn, in seconds. An agent that keeps working quietly (a long tool
     * run, kept alive by its connector's activity) still ends here, so a hung agent cannot hold
     * the turn forever.
     */
    AGENT_TURN_MAX_S: z.coerce.number().int().min(30).max(3600).default(1800),
    /**
     * Kill switch for presence cues while an agent works (ADR-028): the "heard you" tone and the
     * spoken "Still working…" lines. `off` disables both.
     */
    PRESENCE_CUES: z.enum(['on', 'off']).default('on'),
    /**
     * Kill switch for the short spoken acknowledgement ("Okay, one moment.") when the agent is
     * still silent a few seconds after the owner's turn (ADR-032). Also off when PRESENCE_CUES is off.
     */
    PRESENCE_ACK: z.enum(['on', 'off']).default('on'),
    /**
     * When that line comes. A short line of Twring's that is heard already then also ends before the
     * answer starts (ADR-032, 2027-01-01). 0 is the earlier rule: 1.5 s or 2.5 s, or not at all,
     * from the call's last answers, and the answer cuts the line.
     */
    PRESENCE_ACK_AFTER_MS: z.coerce.number().int().min(0).max(15_000).default(5_000),
    /**
     * Kill switch for "Still working on it." coming back, at growing gaps, for as long as an agent
     * works in silence (ADR-028, 2027-01-01). `off` says it once. Also off when PRESENCE_CUES is off.
     */
    PRESENCE_LONG_WAIT: z.enum(['on', 'off']).default('on'),
    /**
     * The second "Still working on it." of a long wait also says that the person can hang up, and
     * that the agent rings (or messages) them when it is done (ADR-028, 2027-01-02). Said once a call,
     * in English, and only when that is true. Off: the plain line. Needs PRESENCE_LONG_WAIT.
     */
    HANG_UP_OFFER_ENABLED: envBoolean.default(false),
    /**
     * Kill switch for "About one minute left." before the call's or the day's limit ends a call. The
     * line before the plan's minutes end stays.
     */
    CALL_LIMIT_WARNING: z.enum(['on', 'off']).default('on'),
    /**
     * Kill switch for "Got it, still working on it." when the caller's words wait behind a working
     * turn (ADR-028), and the progress lines after it. Also off when PRESENCE_CUES is off.
     */
    PRESENCE_HEARD: z.enum(['on', 'off']).default('on'),
    /**
     * Kill switch for the line a call opens with ("Hey Gowri, it's Hermes. What's up?", ADR-077).
     * Also off when PRESENCE_CUES is off.
     */
    PRESENCE_GREETING: z.enum(['on', 'off']).default('on'),
    /**
     * How many dB quieter the agent is while an Android phone plays it on the loudspeaker (ADR-015):
     * a loud agent makes the phone's echo canceller cut the caller's words short. 0 turns it off.
     */
    SPEAKER_QUIET_DB: z.coerce.number().min(0).max(18).default(0),
    /**
     * One short word silences the agent on an Android loudspeaker, and it listens for 3 s before it
     * goes on (ADR-015). `shadow` only logs when it would have.
     */
    SPEAKER_HOLD: z.enum(['off', 'shadow', 'on']).default('off'),
    /**
     * In such a hold, words only the second listener of language detection heard become the caller's
     * turn when the call's own hearing gave none (ADR-015). Needs SPEAKER_HOLD=on and
     * LANGUAGE_DETECT=live. `shadow` only logs when it would have.
     */
    SPEAKER_HOLD_SECOND: z.enum(['off', 'shadow', 'on']).default('off'),
    /**
     * Loud scraps of a voice, which is all some phones let through while the agent talks, start such
     * a hold too; it ends after 1.5 s when no speech follows (ADR-015). Needs SPEAKER_HOLD=on.
     * `shadow` only logs when it would have.
     */
    SPEAKER_HOLD_LOUD: z.enum(['off', 'shadow', 'on']).default('off'),
    /**
     * In such a hold, a short soft "Yes?" in the agent's voice when the caller surely spoke but no
     * words came: they hear that it is their turn (ADR-015). Needs SPEAKER_HOLD=on.
     */
    SPEAKER_HOLD_LINE: envBoolean.default(false),
    /**
     * Logs the loudness and speech score of each 20 ms of an Android loudspeaker call, numbers only
     * (ADR-015), to replay it through the echo bar. For a test server, never for people's calls.
     */
    VOICE_TRACE: envBoolean.default(false),
    /** In calls, a permission question also says what a command can do (ADR-029), in fixed words. */
    APPROVAL_SPOKEN_FACTS: envBoolean.default(false),
    /**
     * The microphone setup per Android model (ADR-075): `moto g86 power 5G=vr;*=vc_nogain`, names as
     * in `call_route`, `*` for every other phone. A phone uses it from its next start.
     */
    MIC_PROFILES: z
      .string()
      .optional()
      .transform((text, ctx) => {
        const profiles = new Map<string, MicProfile>();
        for (const entry of (text ?? '').split(';')) {
          if (entry.trim() === '') continue;
          const at = entry.lastIndexOf('=');
          const profile = micProfileSchema.safeParse(entry.slice(at + 1).trim());
          const model = entry.slice(0, Math.max(at, 0)).trim();
          if (model === '' || !profile.success) {
            ctx.addIssue({ code: 'custom', message: 'must be model=profile, split by ;' });
            return z.NEVER;
          }
          profiles.set(model, profile.data);
        }
        return profiles;
      }),
    /** Grace for a one- or two-word normal turn; 0 sends it immediately. */
    SHORT_TURN_HOLD_MS: z.coerce.number().int().min(0).max(3000).default(800),
    /**
     * Voice isolation (ADR-067): other voices removed from the caller's audio, on LiveKit Cloud only.
     * Unset is off.
     */
    VOICE_ISOLATION: z.enum(['off', 'on']).optional(),
    /**
     * Language detection (ADR-068): `shadow` lets a second listener hear callers with no language or
     * English chosen and logs what it would do; `live` also moves the call to Tamil when it hears one
     * clear Tamil sentence (ADR-069). Unset is off.
     */
    LANGUAGE_DETECT: z.enum(['off', 'shadow', 'live']).optional(),
    /**
     * What a call switches to by itself under LANGUAGE_DETECT=live (ADR-069), comma-separated, of
     * `ta`, `hi` and `ru`.
     */
    LANGUAGE_SWITCH_TO: z
      .string()
      .default('ta')
      .transform((value) =>
        value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== ''),
      )
      .pipe(z.array(z.enum(SWITCH_LANGUAGES)))
      .transform((codes) => [...new Set(codes)]),

    /** Kill switch: false makes agent connection tests (outbound requests) answer 503. */
    AGENT_TESTS_ENABLED: envBoolean.default(true),
    /** Kill switch: false makes voice previews (TTS synthesis) answer 503. */
    VOICE_SAMPLES_ENABLED: envBoolean.default(true),

    // Per-client rate limits (requests per minute; clients are told 429 `rate_limited`).
    /** Agent creates, edits, and deletes. */
    AGENT_WRITE_RATE_PER_MINUTE: ratePerMinute(30),
    /** Connection tests: each one makes outbound requests, so this stays tight. */
    AGENT_TEST_RATE_PER_MINUTE: ratePerMinute(6),
    /** Reads: agent list and details, voices, call history, call status. */
    API_READ_RATE_PER_MINUTE: ratePerMinute(120),
    /** Voice previews (cached answers are cheap; a first synthesis is not). */
    VOICE_SAMPLE_RATE_PER_MINUTE: ratePerMinute(20),
    /** `DELETE /v1/me/data`. */
    DATA_DELETE_RATE_PER_MINUTE: ratePerMinute(3),
    /** `POST /v1/connectors/claim` per IP: the brute-force bound on pairing codes (ADR-023). */
    CONNECTOR_CLAIM_RATE_PER_MINUTE: ratePerMinute(10),
    /** Connector relay socket upgrades per IP: the bound on connector token guessing. */
    CONNECTOR_SOCKET_RATE_PER_MINUTE: ratePerMinute(30),
    PHONE_SOCKET_RATE_PER_MINUTE: ratePerMinute(20),
    THREADS_ENABLED: envBoolean.default(false),
    FILES_ENABLED: envBoolean.default(false),
    /** Word and Excel files in chats (ADR-072). Off: refused; those already stored stay readable. */
    OFFICE_FILES_ENABLED: envBoolean.default(true),
    /** Questions with answers to tap, and the `/` menu, in chats (ADR-074). */
    CHAT_CHOICES_ENABLED: envBoolean.default(true),
    /** Agents write their jobs in a line of their reply, which the connector takes out (ADR-084). */
    WORK_LINE_ENABLED: envBoolean.default(true),
    /**
     * Jobs still open when a call ends are given to the agent once, as a message in the chat
     * (ADR-084). Off: they stay on the list and nothing is sent.
     */
    AFTER_CALL_JOBS_ENABLED: envBoolean.default(false),
    /** "Ring me tomorrow" (ADR-081). Off: no routes, and what is planned waits in its file. */
    PLANNED_RINGS_ENABLED: envBoolean.default(false),
    /**
     * The short line people type to their agent (ADR-082): `<GO_LINK_BASE>/go/<code>`, an https
     * origin whose web server passes /go/ to this server. Unset: the app shows the long message.
     */
    GO_LINK_BASE: z
      .string()
      .regex(/^https:\/\/[A-Za-z0-9.-]+(?::[1-9]\d{0,4})?\/?$/, 'must be an https origin')
      .transform((value) => value.replace(/\/$/, ''))
      .optional(),
    /** Comma-separated agents that get the short line; every other one gets the long message. */
    GO_LINK_AGENTS: z
      .string()
      .default(DEFAULT_GO_LINK_AGENTS)
      .transform((value, ctx) => {
        const agents = z.array(goLinkAgentSchema).safeParse(
          value
            .split(',')
            .map((agent) => agent.trim())
            .filter(Boolean),
        );
        if (agents.success) return [...new Set(agents.data)];
        ctx.addIssue({ code: 'custom', message: 'must list known agents, split by commas' });
        return z.NEVER;
      }),
    /** One email an hour after joining on the website to people without the app (ADR-083). */
    GET_APP_EMAIL_ENABLED: envBoolean.default(false),
    /** "Email it to me" in the app and "Email me the link" on the join page (ADR-083). */
    EMAIL_ME_ENABLED: envBoolean.default(false),
    /** Private chats with computer agents (ADR-044): sealed messages relayed as opaque blobs. */
    PRIVATE_CHATS_ENABLED: envBoolean.default(false),
    /** Account ids allowed private chats, comma-separated; unset means everyone once enabled. */
    PRIVATE_CHATS_USERS: z
      .string()
      .optional()
      .transform((value) => {
        const ids = (value ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean);
        return ids.length === 0 ? undefined : ids;
      }),
    /**
     * People can save their own voice account keys (BYOK phase 1). Self-host only: on by default
     * there, and always off on hosted Twring whatever this says (see SPEECH_KEYS_IGNORED).
     */
    SPEECH_KEYS_ENABLED: envBoolean.optional(),
    SPEECH_KEY_WRITE_RATE_PER_MINUTE: ratePerMinute(5),
    CORD_PUBLIC_URL: z.url({ protocol: /^https?$/ }).optional(),
    THREAD_WRITE_RATE_PER_MINUTE: ratePerMinute(30),
    THREAD_READ_RATE_PER_MINUTE: ratePerMinute(120),
    THREAD_MESSAGES_PER_DAY: z.coerce.number().int().min(1).max(100_000).default(500),

    /**
     * Per-user allowance for each UTC day (0 = unlimited). Seconds of calling: a call that would
     * run past it is ended with a notice. Calls: new calls are refused once it is reached.
     */
    DAILY_CALL_SECONDS_PER_USER: z.coerce
      .number()
      .int()
      .min(0)
      .max(24 * 3600)
      .default(3600),
    DAILY_CALLS_PER_USER: z.coerce.number().int().min(0).max(100_000).default(50),
    /**
     * Characters of replies a person may have read aloud (Listen) on Twring's key each UTC day
     * (0 = no limit). 30,000 is about 33 minutes of speech. Hosted Twring only.
     */
    LISTEN_DAILY_CHARS_PER_USER: z.coerce.number().int().min(0).max(10_000_000).default(30_000),
    /**
     * Calling seconds a day for named people, replacing DAILY_CALL_SECONDS_PER_USER for them:
     * `userId=seconds` pairs separated by commas (0 = unlimited). Owner-granted exceptions.
     */
    DAILY_CALL_SECONDS_OVERRIDES: z
      .string()
      .optional()
      .transform((value, ctx) => {
        const pairs = (value ?? '')
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean);
        if (pairs.length === 0) return undefined;
        const out: Record<string, number> = {};
        for (const pair of pairs) {
          const match = /^([A-Za-z0-9_-]{1,64})=(\d{1,5})$/.exec(pair);
          const seconds = match ? Number(match[2]) : NaN;
          if (!match || seconds > 24 * 3600 || Object.hasOwn(out, match[1]!)) {
            ctx.addIssue({ code: 'custom', message: 'expected unique userId=seconds pairs' });
            return z.NEVER;
          }
          out[match[1]!] = seconds;
        }
        return out;
      }),
    /**
     * Service-wide calling seconds each UTC day (0 = no cap; wave 1 cost guard). Past it new calls
     * are refused with `service_busy`; calls in progress finish. 80% sends the owner an alert.
     */
    SERVICE_DAILY_CALL_SECONDS: z.coerce.number().int().min(0).max(10_000_000).default(0),
    /**
     * Paid plans (ADR-057). off: today's daily limits only. shadow: meter and report, never
     * refuse. on: enforce from BILLING_START_AT. A self-hosted server is always off.
     */
    BILLING_MODE: z.enum(['off', 'shadow', 'on']).default('off'),
    /**
     * What the Twring guide says about price: today (free while we launch), announced (from the
     * notice day: free until 31 January, then plans). It says live by itself once billing is
     * enforced at BILLING_START_AT.
     */
    GUIDE_PRICING_PHASE: z.enum(['today', 'announced', 'live']).default('today'),
    /** When `on` starts enforcing (ISO 8601). Before it, `on` behaves like `shadow`. */
    BILLING_START_AT: z.iso
      .datetime({ offset: true })
      .transform((value) => new Date(value))
      .optional(),
    /**
     * Server secret for hashing emails, phone ids and the usernames of deleted accounts
     * (HMAC-SHA256). Never logged, and never changed: the kept hashes would stop matching.
     */
    BILLING_HASH_KEY: z.string().min(32).optional(),
    /**
     * The Twring ID and username in Settings (ADR-066). Off: the routes answer 404. Needs
     * BILLING_HASH_KEY. Hosted only.
     */
    IDENTITY_ENABLED: envBoolean.default(false),
    /** Accounts never limited or charged (the owner only; never a store review login). Ids. */
    BILLING_COMPLIMENTARY_USERS: userIdList,
    /**
     * Store review logins: billing is enforced for them as soon as the mode is not off, so review
     * sees the paywall, and their sandbox purchases count. Comma-separated ids.
     */
    BILLING_PREVIEW_USERS: userIdList,
    /**
     * RevenueCat (Slice 3): the exact Authorization header value set on the webhook in the
     * RevenueCat dashboard. The webhook route exists only when this is set. Never logged.
     */
    REVENUECAT_WEBHOOK_AUTH: z.string().min(32).max(500).optional(),
    /** RevenueCat secret API key (`sk_...`), server only, for reading a customer. Never logged. */
    REVENUECAT_SECRET_KEY: z.string().startsWith('sk_').max(500).optional(),
    /** Apply SANDBOX purchases for everyone (staging). Unset: only store review logins' count. */
    REVENUECAT_ACCEPT_SANDBOX: envBoolean.optional(),
    /** First app builds that understand the plan error codes; set per server (builds differ). */
    PLAN_ERRORS_MIN_BUILD_ANDROID: z.coerce.number().int().positive().optional(),
    PLAN_ERRORS_MIN_BUILD_IOS: z.coerce.number().int().positive().optional(),
    /** The testers' free month ends here (card: 1 February to 2 March 2027). */
    TESTER_MONTH_ENDS_AT: z.iso
      .datetime({ offset: true })
      .default('2027-03-02T23:59:59Z')
      .transform((value) => new Date(value)),
    /**
     * The service banner on the Agents screen (`GET /v1/me/notice`). Unset: no banner. The id
     * (letters, digits, dashes) is what a dismissal remembers: change it to show a new notice.
     */
    SERVICE_NOTICE_ID: serviceNoticeIdSchema.optional(),
    /** The banner line, at most 280 characters. */
    SERVICE_NOTICE_TEXT: z.string().trim().min(1).max(SERVICE_NOTICE_MAX_TEXT).optional(),
    /** Where the banner links; https on twring.com only. */
    SERVICE_NOTICE_URL: z
      .string()
      .refine(isTwringHttpsUrl, 'must be https on twring.com')
      .optional(),
    /**
     * The LiveKit plan's participant minutes a UTC month (0 = off). Calls are never refused for it
     * (LiveKit's free plan does that itself at the cap); the owner hears at 70%, 90% and 100%.
     * Counted as twice each call's gateway-connected time (the phone and the gateway).
     */
    LIVEKIT_MONTHLY_PARTICIPANT_MINUTES: z.coerce.number().int().min(0).max(10_000_000).default(0),
    /** Where service alerts go (needs an email key and EMAIL_FROM). */
    OWNER_ALERT_TO: z.email().optional(),

    /** Who runs this Twring, as printed on the public /privacy and /account-deletion pages. */
    CORD_OPERATOR_NAME: z.string().min(1).default('[OPERATOR NAME]'),
    /** Where the operator's name links on those pages (e.g. their X profile); https only. */
    CORD_OPERATOR_URL: z.url({ protocol: /^https$/ }).optional(),
    /** Where users write for privacy and account deletion requests. */
    CORD_SUPPORT_EMAIL: z.email().default('support@twring.com'),

    /**
     * Cost rates for the per-call usage estimate, in USD. 0 (the default) means unknown: that part
     * is left out of the estimate. Set them from your own vendor contracts; Twring ships no prices.
     */
    CORD_RATE_STT_PER_MIN: z.coerce.number().nonnegative().default(0),
    CORD_RATE_TTS_PER_1K_CHARS: z.coerce.number().nonnegative().default(0),
    CORD_RATE_ROOM_PER_MIN: z.coerce.number().nonnegative().default(0),
    /**
     * What a call does until users connect their own agents (Milestone 5): `agent` talks with the
     * built-in fake streaming agent; `repeat` speaks back exactly what STT heard (accuracy checks);
     * both need Deepgram. `native` talks with the Twring Native (`cord-agent/1`) agent at
     * AGENT_NATIVE_URL, `rest` with the REST + SSE (`cord-rest/1`) agent at AGENT_REST_URL (both
     * need Deepgram too). `echo` plays the caller back; `tone` plays a chime;
     * `off` is silent. Defaults to `agent` when Deepgram is configured, else `echo`.
     */
    GATEWAY_AUDIO_TEST_MODE: z
      .enum(['agent', 'repeat', 'native', 'rest', 'echo', 'tone', 'off'])
      .optional(),

    // Twring Native agent (Milestone 5). Required when GATEWAY_AUDIO_TEST_MODE=native.
    /** The agent's cord-agent/1 WebSocket endpoint; wss:// and a public host outside development. */
    AGENT_NATIVE_URL: z.url({ protocol: /^wss?$/ }).optional(),
    /** Server-side secret sent as a bearer token to the agent: never in the mobile app or logs. */
    AGENT_NATIVE_TOKEN: z.string().min(1).optional(),

    // REST + SSE agent (Milestone 6). Required when GATEWAY_AUDIO_TEST_MODE=rest.
    /** The agent's cord-rest/1 turn endpoint; https:// and a public host outside development. */
    AGENT_REST_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Server-side secret sent as a bearer token to the agent: never in the mobile app or logs. */
    AGENT_REST_TOKEN: z.string().min(1).optional(),

    // Deepgram (Milestone 2). Server-side secret: never in the mobile app.
    DEEPGRAM_API_KEY: z.string().min(1).optional(),
    /**
     * A second Deepgram key (another account) that hearing moves to when the first key is refused,
     * out of credit or rate limited (ADR-056). Optional. Server-side secret.
     */
    DEEPGRAM_BACKUP_API_KEY: z.string().min(1).optional(),
    /**
     * Last fallback for hearing when Deepgram cannot be used (ADR-056): `cartesia` (on
     * CARTESIA_API_KEY: ink-2 for calls in English, Spanish, French, Hindi and Japanese, ink-whisper
     * for voice notes) or `off`. Unset: `cartesia` on hosted servers with a Cartesia key, else off.
     */
    STT_FALLBACK: z.enum(['cartesia', 'off']).optional(),
    /**
     * Trial languages this server offers (ADR-059), comma-separated, e.g. `id,ta`. Only known trial
     * codes are accepted; `ta` needs the Deepgram and Cartesia keys. Unset: none, and the language list is exactly the ten open languages.
     */
    TRIAL_LANGUAGES: z
      .string()
      .optional()
      .transform((value) =>
        (value ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== ''),
      )
      .pipe(z.array(z.enum(TRIAL_LANGUAGES)))
      .transform((codes) => [...new Set(codes)]),
    /**
     * Which service hears Indonesian first on calls (ADR-059): `cartesia` (ink-preview, the
     * default) or `deepgram` (flux-general-multi-v1.5). The other is its fallback.
     */
    TRIAL_ID_STT: z.enum(['cartesia', 'deepgram']).default('cartesia'),
    /** Self-hosted: the server's own xAI key for listening and voice (hosted people bring theirs). */
    XAI_API_KEY: z.string().min(1).optional(),
    DEEPGRAM_STT_MODEL: z
      .string()
      .regex(/^flux-[a-z0-9-]+$/, 'must be a Flux STT model')
      .default('flux-general-en'),
    /**
     * Comma-separated language hints (e.g. `en,hi` or `en-IN`). Only `flux-general-multi` accepts
     * them; Deepgram rejects hints on `flux-general-en`.
     */
    DEEPGRAM_STT_LANGUAGE_HINTS: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?(,[a-z]{2}(-[A-Z]{2})?)*$/, 'must be codes like en,hi or en-IN')
      .optional(),
    /**
     * Comma-separated words or short phrases STT should favour (names, places), e.g.
     * `Chennai,Mysore`. Up to 50 terms of at most 50 characters each. The interruption words
     * (INTERRUPTION_KEYTERMS) are always appended, deduped, within the 50-term cap.
     */
    DEEPGRAM_STT_KEYTERMS: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((term) => term.trim())
          .filter((term) => term !== ''),
      )
      .pipe(z.array(z.string().max(50)).max(50))
      .optional(),
    /**
     * Flux end-of-turn confidence (`eot_threshold`, 0.5–1.0; Flux default 0.7). Higher means fewer
     * cut-offs mid-thought, at the cost of slightly later replies. Unset: Flux's default.
     */
    DEEPGRAM_STT_EOT_THRESHOLD: z.coerce.number().min(0.5).max(1).optional(),
    /**
     * Flux's early "probably done" (`eager_eot_threshold`, 0.3 to 0.9, not above the end-of-turn
     * one): only measured in the logs, calls do not act on it (ADR-080). Unset: Flux sends none.
     */
    DEEPGRAM_STT_EAGER_EOT_THRESHOLD: z.coerce.number().min(0.3).max(0.9).optional(),
    /** Flux silence before a forced end of turn (`eot_timeout_ms`, 500–60000; default 5000). */
    DEEPGRAM_STT_EOT_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).optional(),
    /**
     * Development only: save each call's STT input audio (16 kHz PCM) and committed captions to
     * this folder so recognition problems can be replayed. Off unless set; refused elsewhere.
     */
    DEBUG_AUDIO_CAPTURE_DIR: z.string().min(1).optional(),
    DEEPGRAM_TTS_MODEL: z
      .string()
      .regex(/^flux-[a-z0-9-]+$/, 'must be a Flux TTS voice')
      .default('flux-haley-en'),

    // Cartesia Sonic TTS (ADR-020): an optional second voice provider. Server-side secret.
    /** Unset hides the Cartesia voices; Deepgram stays the default voice either way. */
    CARTESIA_API_KEY: z.string().min(1).optional(),
    /** Sonic model id; `sonic-3.6` or newer (Twring sends `locale`, which needs 3.6). */
    CARTESIA_TTS_MODEL: z
      .string()
      .regex(/^sonic(-[a-z0-9.]+)*$/, 'must be a Sonic TTS model')
      .default('sonic-3.6'),
    /**
     * Cartesia speaking pace (`generation_config.speed`, 0.6–1.5; 1 is the voice's own pace). The
     * provider treats it as guidance, so pacing stays natural. Owners found long agent replies
     * too fast at 1.
     */
    CARTESIA_TTS_SPEED: z.coerce.number().min(0.6).max(1.5).default(1),

    // xAI Grok listening (BYOK): tuning for a person's own xAI key. No server-side xAI key exists.
    /** Silence (ms) before xAI ends an utterance. */
    XAI_STT_ENDPOINTING_MS: z.coerce.number().int().min(0).max(5000).default(400),
    /** Smart-turn threshold (0..1). Unset leaves smart turn off. */
    XAI_STT_SMART_TURN: z.coerce.number().min(0).max(1).optional(),
    /** Smart-turn timeout (ms). */
    XAI_STT_SMART_TURN_TIMEOUT_MS: z.coerce.number().int().min(1).max(5000).optional(),

    // Agent rings the owner (ADR-024): FCM HTTP v1 push.
    /**
     * Path to the Firebase service-account JSON (server secret; the file, never its contents, is
     * configured). Unset: rings still create invites, but no push is sent.
     */
    FCM_SERVICE_ACCOUNT_FILE: z.string().min(1).optional(),
    // iPhone rings and notifications: APNs straight from the gateway.
    /**
     * Path to the APNs auth key (.p8, server secret; the file, never its contents, is configured).
     * Unset: iPhones get no rings or notifications. Needs APNS_KEY_ID and APNS_TEAM_ID.
     */
    APNS_KEY_FILE: z.string().min(1).optional(),
    APNS_KEY_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    APNS_TEAM_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    /** The app's bundle id: the alert topic, and with `.voip` the VoIP topic. */
    APNS_BUNDLE_ID: z
      .string()
      .regex(/^[A-Za-z0-9.-]{3,155}$/)
      .default('com.twring.app'),
    /** `production` for TestFlight and App Store builds; `sandbox` for Xcode development builds. */
    APNS_ENV: z.enum(['production', 'sandbox']).default('production'),
    // Sign in with Apple: ends an account's Apple sign-in
    // when the account is deleted.
    /**
     * Path to the Sign in with Apple key (.p8, server secret; the file, never its contents).
     * Unset: deleting an Apple account cannot end its Apple sign-in (503 for that step).
     * Needs APPLE_SIGNIN_KEY_ID and APPLE_SIGNIN_TEAM_ID.
     */
    APPLE_SIGNIN_KEY_FILE: z.string().min(1).optional(),
    APPLE_SIGNIN_KEY_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    APPLE_SIGNIN_TEAM_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    /** The app's bundle id, which is the Sign in with Apple client id for the native app. */
    APPLE_SIGNIN_CLIENT_ID: z
      .string()
      .regex(/^[A-Za-z0-9.-]{3,155}$/)
      .default('com.twring.app'),

    // Saved agents (Milestone 7). File-backed until the Supabase move (ADR-018).
    /** Folder for agents, encrypted credentials, and call history. Defaults to ./data in development. */
    CORD_DATA_DIR: z.string().min(1).optional(),
    CORD_THREADS_DB: z.string().min(1).optional(),
    /**
     * 32-byte AES-256-GCM key (base64) that encrypts saved agent credentials. Server secret.
     * Without it the agents API answers 503 (development only; required elsewhere).
     */
    CORD_CREDENTIALS_KEY: credentialsKey.optional(),
    /** Version stored with each secret this key encrypts. Bump it when rotating the key. */
    CORD_CREDENTIALS_KEY_VERSION: z.coerce.number().int().min(1).max(MAX_KEY_VERSION).default(1),
    /** Older keys still able to decrypt, as `version:base64key` pairs separated by commas. */
    CORD_CREDENTIALS_OLD_KEYS: z
      .string()
      .transform((value, ctx) => {
        const keys = new Map<number, string>();
        for (const pair of value
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p !== '')) {
          const match = /^(\d+):(.+)$/.exec(pair);
          const version = match ? Number(match[1]) : NaN;
          if (!match || !isKey(match[2]!) || version < 1 || version > MAX_KEY_VERSION) {
            ctx.addIssue({
              code: 'custom',
              message: `must be version:base64key pairs (32-byte keys, versions 1-${MAX_KEY_VERSION})`,
            });
            return z.NEVER;
          }
          if (keys.has(version)) {
            ctx.addIssue({ code: 'custom', message: 'must not repeat a key version' });
            return z.NEVER;
          }
          keys.set(version, match[2]!);
        }
        return keys;
      })
      .optional(),
  })
  .superRefine((env, ctx) => {
    if (
      env.TRIAL_LANGUAGES.includes('ta') &&
      (!env.DEEPGRAM_API_KEY?.trim() || !env.CARTESIA_API_KEY?.trim())
    )
      ctx.addIssue({
        code: 'custom',
        path: ['TRIAL_LANGUAGES'],
        message: 'ta needs DEEPGRAM_API_KEY to hear Tamil and CARTESIA_API_KEY to speak it',
      });
    // Flux refuses it, and every call would then be heard by the backup.
    if ((env.DEEPGRAM_STT_EAGER_EOT_THRESHOLD ?? 0) > (env.DEEPGRAM_STT_EOT_THRESHOLD ?? 0.7))
      ctx.addIssue({
        code: 'custom',
        path: ['DEEPGRAM_STT_EAGER_EOT_THRESHOLD'],
        message: 'must not be above DEEPGRAM_STT_EOT_THRESHOLD (0.7 when unset)',
      });
    if ((env.SERVICE_NOTICE_ID === undefined) !== (env.SERVICE_NOTICE_TEXT === undefined))
      ctx.addIssue({
        code: 'custom',
        path: [env.SERVICE_NOTICE_ID === undefined ? 'SERVICE_NOTICE_ID' : 'SERVICE_NOTICE_TEXT'],
        message: 'SERVICE_NOTICE_ID and SERVICE_NOTICE_TEXT go together',
      });
    if (env.SERVICE_NOTICE_URL !== undefined && env.SERVICE_NOTICE_ID === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['SERVICE_NOTICE_URL'],
        message: 'needs SERVICE_NOTICE_ID and SERVICE_NOTICE_TEXT',
      });
    if (env.FILES_ENABLED && !env.THREADS_ENABLED)
      ctx.addIssue({
        code: 'custom',
        path: ['FILES_ENABLED'],
        message: 'requires THREADS_ENABLED=true',
      });
    if (env.PRIVATE_CHATS_ENABLED && !env.THREADS_ENABLED)
      ctx.addIssue({
        code: 'custom',
        path: ['PRIVATE_CHATS_ENABLED'],
        message: 'requires THREADS_ENABLED=true',
      });
    if (env.FILES_ENABLED && env.CORD_ENV !== 'development' && !env.CORD_PUBLIC_URL)
      ctx.addIssue({
        code: 'custom',
        path: ['CORD_PUBLIC_URL'],
        message: 'is required when FILES_ENABLED=true outside development',
      });
    if (env.CORD_ENV !== 'development' && env.CORD_PUBLIC_URL?.startsWith('http://'))
      ctx.addIssue({
        code: 'custom',
        path: ['CORD_PUBLIC_URL'],
        message: 'must use https:// outside development',
      });
    for (const [name, origins] of [
      ['WAITLIST_ALLOWED_ORIGINS', env.WAITLIST_ALLOWED_ORIGINS],
      ['SITE_ALLOWED_ORIGINS', env.SITE_ALLOWED_ORIGINS ?? []],
    ] as const)
      for (const origin of origins) {
        const localhost =
          env.CORD_ENV === 'development' && /^http:\/\/localhost:[1-9]\d{0,4}$/.test(origin);
        const secureOrigin =
          /^https:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::[1-9]\d{0,4})?$/.test(origin);
        if (!z.url().safeParse(origin).success || !(secureOrigin || localhost)) {
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: 'must contain HTTPS origins (or development localhost with a port)',
          });
        }
      }
    const selfhost = env.TWRING_MODE === 'selfhost';
    const present = LIVEKIT_KEYS.filter((key) => env[key] !== undefined);
    if (present.length > 0 && present.length < LIVEKIT_KEYS.length) {
      for (const key of LIVEKIT_KEYS.filter((k) => env[k] === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'is required with the other LIVEKIT_* values',
        });
      }
    }
    if (env.CORD_ENV !== 'development' && (!selfhost || env.TWRING_AUDIO === 'own')) {
      if (present.length === 0) {
        for (const key of LIVEKIT_KEYS) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `is required when CORD_ENV=${env.CORD_ENV}`,
          });
        }
      }
      if (env.LIVEKIT_URL !== undefined && !env.LIVEKIT_URL.startsWith('wss://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['LIVEKIT_URL'],
          message: `must use wss:// when CORD_ENV=${env.CORD_ENV}`,
        });
      }
    }
    if (selfhost) validateSelfhost(env, ctx);
    else if (env.AUTH_MODE === 'pairing') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: 'pairing needs TWRING_MODE=selfhost',
      });
    }
    // Paid plans (ADR-057); the self-host refusals live in validateSelfhost.
    if (!selfhost && env.BILLING_MODE !== 'off' && env.BILLING_HASH_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_HASH_KEY'],
        message: `is required when BILLING_MODE=${env.BILLING_MODE}`,
      });
    }
    if (!selfhost && env.IDENTITY_ENABLED && env.BILLING_HASH_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_HASH_KEY'],
        message: 'is required when IDENTITY_ENABLED=true',
      });
    }
    if (env.REVENUECAT_WEBHOOK_AUTH !== undefined && env.REVENUECAT_SECRET_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['REVENUECAT_SECRET_KEY'],
        message:
          'is required with REVENUECAT_WEBHOOK_AUTH (events are checked by reading RevenueCat)',
      });
    }
    if (!selfhost && env.BILLING_MODE === 'on' && env.BILLING_START_AT === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_START_AT'],
        message: 'is required when BILLING_MODE=on',
      });
    }
    if (env.STT_FALLBACK === 'cartesia' && env.CARTESIA_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['STT_FALLBACK'],
        message: 'cartesia needs CARTESIA_API_KEY',
      });
    }
    if (!selfhost && env.CORD_ENV !== 'development' && env.DEEPGRAM_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEEPGRAM_API_KEY'],
        message: `is required when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      env.DEEPGRAM_STT_LANGUAGE_HINTS !== undefined &&
      env.DEEPGRAM_STT_MODEL !== 'flux-general-multi'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEEPGRAM_STT_LANGUAGE_HINTS'],
        message: 'needs DEEPGRAM_STT_MODEL=flux-general-multi',
      });
    }
    if (env.DEBUG_AUDIO_CAPTURE_DIR !== undefined && env.CORD_ENV !== 'development') {
      ctx.addIssue({
        code: 'custom',
        path: ['DEBUG_AUDIO_CAPTURE_DIR'],
        message: 'is only allowed when CORD_ENV=development (Twring does not keep call audio)',
      });
    }
    const mode = env.GATEWAY_AUDIO_TEST_MODE;
    if (mode === 'native') {
      for (const key of ['AGENT_NATIVE_URL', 'AGENT_NATIVE_TOKEN'] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'is required when mode is native' });
        }
      }
    }
    if (mode === 'rest') {
      for (const key of ['AGENT_REST_URL', 'AGENT_REST_TOKEN'] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'is required when mode is rest' });
        }
      }
    }
    if (
      env.AGENT_REST_URL !== undefined &&
      env.CORD_ENV !== 'development' &&
      !env.AGENT_REST_URL.startsWith('https://')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AGENT_REST_URL'],
        message: `must use https:// when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      env.AGENT_REST_TOKEN !== undefined &&
      env.CORD_ENV !== 'development' &&
      env.AGENT_REST_TOKEN.length < 16
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AGENT_REST_TOKEN'],
        message: `must be at least 16 characters when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      env.AGENT_NATIVE_URL !== undefined &&
      env.CORD_ENV !== 'development' &&
      !env.AGENT_NATIVE_URL.startsWith('wss://')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AGENT_NATIVE_URL'],
        message: `must use wss:// when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      env.AGENT_NATIVE_TOKEN !== undefined &&
      env.CORD_ENV !== 'development' &&
      env.AGENT_NATIVE_TOKEN.length < 16
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AGENT_NATIVE_TOKEN'],
        message: `must be at least 16 characters when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      (mode === 'agent' || mode === 'repeat' || mode === 'native' || mode === 'rest') &&
      env.DEEPGRAM_API_KEY === undefined &&
      !(selfhost && env.XAI_API_KEY !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['GATEWAY_AUDIO_TEST_MODE'],
        message: `${mode} needs DEEPGRAM_API_KEY`,
      });
    }
    if (env.CORD_ENV !== 'development') {
      for (const key of ['CORD_DATA_DIR', 'CORD_CREDENTIALS_KEY'] as const) {
        if (env[key] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `is required when CORD_ENV=${env.CORD_ENV}`,
          });
        }
      }
    }
    if (!selfhost && env.CORD_ENV !== 'development' && env.AUTH_MODE !== 'supabase') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: `must be supabase when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (
      env.APNS_KEY_FILE !== undefined &&
      (env.APNS_KEY_ID === undefined || env.APNS_TEAM_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['APNS_KEY_FILE'],
        message: 'needs APNS_KEY_ID and APNS_TEAM_ID',
      });
    }
    const emailKey = emailApiKey(env);
    if (env.EMAIL_PROVIDER === 'zeptomail' && emailKey === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_API_KEY'],
        message: `email_provider_key_missing: EMAIL_PROVIDER=${env.EMAIL_PROVIDER} needs EMAIL_API_KEY`,
      });
    }
    if (
      env.OWNER_ALERT_TO !== undefined &&
      (emailKey === undefined || (env.EMAIL_FROM ?? env.WAITLIST_NOTIFY_FROM) === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['OWNER_ALERT_TO'],
        message:
          'needs EMAIL_API_KEY (or RESEND_API_KEY) and EMAIL_FROM, or the alerts can never send',
      });
    }
    if (
      env.APPLE_SIGNIN_KEY_FILE !== undefined &&
      (env.APPLE_SIGNIN_KEY_ID === undefined || env.APPLE_SIGNIN_TEAM_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['APPLE_SIGNIN_KEY_FILE'],
        message: 'needs APPLE_SIGNIN_KEY_ID and APPLE_SIGNIN_TEAM_ID',
      });
    }
    if (env.AUTH_MODE === 'supabase' && env.SUPABASE_URL === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['SUPABASE_URL'],
        message: 'is required when AUTH_MODE=supabase',
      });
    }
    if (
      env.CONNECTOR_MCP_ENABLED &&
      (env.AUTH_MODE !== 'supabase' || env.CORD_PUBLIC_URL === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONNECTOR_MCP_ENABLED'],
        message: 'requires AUTH_MODE=supabase and CORD_PUBLIC_URL',
      });
    }
    // The token issuer and the JWKS URL are derived from it, so a path would reject every token.
    if (env.SUPABASE_URL !== undefined) {
      if (!/^https?:\/\/[^/?#]+\/?$/.test(env.SUPABASE_URL)) {
        ctx.addIssue({
          code: 'custom',
          path: ['SUPABASE_URL'],
          message: 'must be the project URL alone, like https://<ref>.supabase.co',
        });
      }
    }
    if (
      env.SUPABASE_URL !== undefined &&
      env.CORD_ENV !== 'development' &&
      !env.SUPABASE_URL.startsWith('https://')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['SUPABASE_URL'],
        message: `must use https:// when CORD_ENV=${env.CORD_ENV}`,
      });
    }
    if (env.CORD_CREDENTIALS_OLD_KEYS?.has(env.CORD_CREDENTIALS_KEY_VERSION)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORD_CREDENTIALS_OLD_KEYS'],
        message: 'must not reuse CORD_CREDENTIALS_KEY_VERSION',
      });
    }
    if (env.NODE_ENV === 'production' && env.CORD_ENV === 'development') {
      ctx.addIssue({
        code: 'custom',
        path: ['CORD_ENV'],
        message: 'must be staging or production when NODE_ENV=production',
      });
    }
    if (env.CORD_ENV === 'production') {
      // Hosted Twring reports errors to its own Sentry; a self-hosted server only if its owner
      // sets one (the installer never does: their errors are not ours to collect).
      if (env.SENTRY_DSN === undefined && !selfhost) {
        ctx.addIssue({
          code: 'custom',
          path: ['SENTRY_DSN'],
          message: 'is required when CORD_ENV=production',
        });
      } else if (env.SENTRY_DSN !== undefined && !env.SENTRY_DSN.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['SENTRY_DSN'],
          message: 'must use https:// when CORD_ENV=production',
        });
      }
      // Development test lines and fixtures: a production call always goes to a saved agent.
      for (const key of [
        'GATEWAY_AUDIO_TEST_MODE',
        'AGENT_NATIVE_URL',
        'AGENT_NATIVE_TOKEN',
        'AGENT_REST_URL',
        'AGENT_REST_TOKEN',
      ] as const) {
        if (env[key] !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'is a development setting and is not allowed when CORD_ENV=production',
          });
        }
      }
      if (env.VOICE_ISOLATION === 'on') {
        ctx.addIssue({
          code: 'custom',
          path: ['VOICE_ISOLATION'],
          message: 'must be off when CORD_ENV=production: approved for staging only (ADR-067)',
        });
      }
      if (env.LANGUAGE_DETECT === 'shadow') {
        ctx.addIssue({
          code: 'custom',
          path: ['LANGUAGE_DETECT'],
          message: 'must be off or live when CORD_ENV=production: shadow is for staging (ADR-068)',
        });
      }
      if (env.TRUST_PROXY === true) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_PROXY'],
          message:
            'must list the proxy addresses (like 127.0.0.1) when CORD_ENV=production, not true',
        });
      }
      if (
        env.CORD_CREDENTIALS_KEY !== undefined &&
        isWeakCredentialsKey(env.CORD_CREDENTIALS_KEY)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORD_CREDENTIALS_KEY'],
          message: 'is a published or non-random key; generate a new one (docs/DEVELOPMENT.md)',
        });
      }
    }
  })
  .transform((env) => ({
    ...env,
    CORD_PUBLIC_URL: (env.CORD_PUBLIC_URL ?? `http://localhost:${env.PORT}`).replace(/\/+$/, ''),
    CORD_DATA_DIR: env.CORD_DATA_DIR ?? './data',
    SITE_ALLOWED_ORIGINS: env.SITE_ALLOWED_ORIGINS ?? env.WAITLIST_ALLOWED_ORIGINS,
    EMAIL_FROM: env.EMAIL_FROM ?? env.WAITLIST_NOTIFY_FROM,
    // RESEND_API_KEY stays the Resend key, so servers set up before EMAIL_API_KEY need no change.
    EMAIL_PROVIDER: env.EMAIL_PROVIDER ?? ('resend' as const),
    EMAIL_API_KEY: emailApiKey(env),
    // Own speech keys are self-host only: hosted Twring never uses them (stored keys stay put).
    SPEECH_KEYS_ENABLED: env.TWRING_MODE === 'selfhost' && (env.SPEECH_KEYS_ENABLED ?? true),
    // A hosted server that still asks for them: the gateway warns once at startup.
    SPEECH_KEYS_IGNORED: env.TWRING_MODE === 'hosted' && env.SPEECH_KEYS_ENABLED === true,
    // Hearing's last fallback (ADR-056): on by default only for hosted servers with a Cartesia key.
    STT_FALLBACK:
      env.STT_FALLBACK ??
      (env.TWRING_MODE === 'hosted' && env.CARTESIA_API_KEY !== undefined
        ? ('cartesia' as const)
        : ('off' as const)),
    // Only development can reach this default: elsewhere the refinement above requires supabase.
    AUTH_MODE: env.AUTH_MODE ?? ('dev' as const),
    GATEWAY_AUDIO_TEST_MODE:
      env.GATEWAY_AUDIO_TEST_MODE ??
      (env.DEEPGRAM_API_KEY === undefined &&
      !(env.TWRING_MODE === 'selfhost' && env.XAI_API_KEY !== undefined)
        ? ('echo' as const)
        : ('agent' as const)),
  }));

export type GatewayEnv = z.infer<typeof gatewayEnvSchema>;

export interface LiveKitConfig {
  url: string;
  apiKey: string;
  apiSecret: string;
}

/** The service-wide banner (`GET /v1/me/notice`), or undefined when none is configured. */
export function serviceNoticeConfig(env: GatewayEnv): ServiceNotice | undefined {
  if (env.SERVICE_NOTICE_ID === undefined || env.SERVICE_NOTICE_TEXT === undefined)
    return undefined;
  return {
    id: env.SERVICE_NOTICE_ID,
    text: env.SERVICE_NOTICE_TEXT,
    ...(env.SERVICE_NOTICE_URL !== undefined && { url: env.SERVICE_NOTICE_URL }),
  };
}

/** The LiveKit settings when configured. Undefined only in development without LiveKit. */
export function liveKitConfig(env: GatewayEnv): LiveKitConfig | undefined {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret } = env;
  if (url === undefined || apiKey === undefined || apiSecret === undefined) return undefined;
  return { url, apiKey, apiSecret };
}

/**
 * Words a caller uses to interrupt the agent, always favoured by STT (ADR-017): the first word of an
 * interruption is spoken over the agent's voice and echo cancellation clips it ("stop" → "stuff").
 */
export const INTERRUPTION_KEYTERMS: readonly string[] = [
  'wait',
  'stop',
  'hold on',
  'hang on',
  'one second',
];

/**
 * Keyterm limits. Deepgram documents a 500-token budget across all keyterms; we also keep the
 * 50-term count cap. Tokens are estimated conservatively (proper nouns split into many tokens) and
 * held to 450, leaving headroom under the documented budget.
 */
export const MAX_STT_KEYTERMS = 50;
export const MAX_STT_KEYTERM_TOKENS = 450;

/**
 * A conservative token estimate for one keyterm: about one token per three ASCII characters, one
 * per non-ASCII code point (Tamil, Devanagari and similar scripts tokenize close to a token per
 * character), plus one.
 */
export function estimateKeytermTokens(term: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of term) {
    if (char.codePointAt(0)! < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 3) + other + 1;
}

/**
 * Merges keyterm lists in priority order: trimmed, deduped case-insensitively, and cut off at the
 * count cap or token budget, so earlier lists win when there is no room for all of them.
 */
export function mergeSttKeyterms(...lists: readonly (readonly string[])[]): string[] {
  return mergeWithin(MAX_STT_KEYTERMS, MAX_STT_KEYTERM_TOKENS, lists);
}

function mergeWithin(
  maxTerms: number,
  maxTokens: number,
  lists: readonly (readonly string[])[],
): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  let tokens = 0;
  for (const raw of lists.flat()) {
    const term = raw.trim();
    const key = term.toLowerCase();
    if (term === '' || seen.has(key)) continue;
    const cost = estimateKeytermTokens(term);
    if (terms.length >= maxTerms || tokens + cost > maxTokens) continue;
    seen.add(key);
    terms.push(term);
    tokens += cost;
  }
  return terms;
}

/** The product's own name, which STT otherwise hears as "cord" or "chord". */
export const PRODUCT_KEYTERM = 'Twring';

/** Longest single keyterm, as DEEPGRAM_STT_KEYTERMS and saved agents' terms are capped. */
const MAX_KEYTERM_CHARS = 50;

/**
 * Words every call listens for besides the owner's: `Twring`, the agent's display name, and each word
 * of a multi-word name longer than 2 characters ("Hermes Agent" → "Hermes", "Agent").
 */
export function identityKeyterms(agentName?: string): string[] {
  const terms = [PRODUCT_KEYTERM];
  const name = agentName?.trim() ?? '';
  if (name === '') return terms;
  // Names may run to 60 characters; a keyterm is at most 50 everywhere else (the words still go).
  if (name.length <= MAX_KEYTERM_CHARS) terms.push(name);
  const words = name.split(/\s+/);
  if (words.length > 1) {
    terms.push(...words.filter((word) => [...word].length > 2 && word.length <= MAX_KEYTERM_CHARS));
  }
  return terms;
}

/** The owner's keyterms first, then the interruption defaults and Twring, deduped and within the cap. */
function withInterruptionKeyterms(owner: readonly string[]): string[] {
  return mergeSttKeyterms(owner, INTERRUPTION_KEYTERMS, identityKeyterms());
}

/** Account-wide words for every call of one owner (ADR-042). */
export interface AccountKeyterms {
  /** The owner's display name from their profile; each word becomes its own term. */
  ownerName?: string;
  /** Words added with add_words across all of the owner's agents. */
  words?: readonly string[];
}

/** At most this many words of an owner's display name are kept ("Ana Maria de la Cruz"). */
const MAX_OWNER_NAME_WORDS = 4;

/** The owner's first and last name (each word of the display name) as separate terms. */
export function ownerNameKeyterms(ownerName?: string): string[] {
  return (ownerName?.trim() ?? '')
    .split(/\s+/)
    .filter((word) => [...word].length > 1 && word.length <= MAX_KEYTERM_CHARS)
    .slice(0, MAX_OWNER_NAME_WORDS);
}

/**
 * Keyterms for a call to a saved agent: the agent's own terms first (what its owner asked for),
 * then the interruption defaults, then Twring, the agent's name (identityKeyterms) and the owner's
 * name, then the owner's words from all their agents, then the deployment-wide
 * DEEPGRAM_STT_KEYTERMS. Room for the interruption words and the identity terms is reserved, so a
 * long agent list can never crowd out barge-in (ADR-017) or the names a caller says most (ADR-042).
 */
export function agentSttKeyterms(
  config: DeepgramConfig,
  agentTerms: readonly string[],
  agentName?: string,
  account: AccountKeyterms = {},
): string[] {
  const reserved = mergeSttKeyterms(
    INTERRUPTION_KEYTERMS,
    identityKeyterms(agentName),
    ownerNameKeyterms(account.ownerName),
  );
  const reservedTokens = reserved.reduce((sum, t) => sum + estimateKeytermTokens(t), 0);
  const agent = mergeWithin(
    MAX_STT_KEYTERMS - reserved.length,
    MAX_STT_KEYTERM_TOKENS - reservedTokens,
    [agentTerms],
  );
  return mergeSttKeyterms(agent, reserved, account.words ?? [], config.sttEnvKeyterms);
}

export interface DeepgramConfig {
  apiKey: string;
  /** DEEPGRAM_BACKUP_API_KEY: hearing moves to it when `apiKey` is refused (ADR-056). */
  backupApiKey?: string;
  sttModel: string;
  sttLanguageHints: readonly string[];
  sttKeyterms: readonly string[];
  /** DEEPGRAM_STT_KEYTERMS alone, for merging after a saved agent's own terms. */
  sttEnvKeyterms: readonly string[];
  /** Flux `eot_threshold`; undefined keeps Flux's default. */
  sttEotThreshold?: number;
  sttEagerEotThreshold?: number;
  /** Flux `eot_timeout_ms`; undefined keeps Flux's default. */
  sttEotTimeoutMs?: number;
  ttsModel: string;
}

/** The Deepgram settings when configured. Undefined only in development without a key. */
export function deepgramConfig(env: GatewayEnv): DeepgramConfig | undefined {
  if (env.DEEPGRAM_API_KEY === undefined) return undefined;
  return {
    apiKey: env.DEEPGRAM_API_KEY,
    ...(env.DEEPGRAM_BACKUP_API_KEY !== undefined && { backupApiKey: env.DEEPGRAM_BACKUP_API_KEY }),
    sttModel: env.DEEPGRAM_STT_MODEL,
    sttLanguageHints: env.DEEPGRAM_STT_LANGUAGE_HINTS?.split(',') ?? [],
    sttKeyterms: withInterruptionKeyterms(env.DEEPGRAM_STT_KEYTERMS ?? []),
    sttEnvKeyterms: env.DEEPGRAM_STT_KEYTERMS ?? [],
    ...(env.DEEPGRAM_STT_EOT_THRESHOLD !== undefined && {
      sttEotThreshold: env.DEEPGRAM_STT_EOT_THRESHOLD,
    }),
    ...(env.DEEPGRAM_STT_EAGER_EOT_THRESHOLD !== undefined && {
      sttEagerEotThreshold: env.DEEPGRAM_STT_EAGER_EOT_THRESHOLD,
    }),
    ...(env.DEEPGRAM_STT_EOT_TIMEOUT_MS !== undefined && {
      sttEotTimeoutMs: env.DEEPGRAM_STT_EOT_TIMEOUT_MS,
    }),
    ttsModel: env.DEEPGRAM_TTS_MODEL,
  };
}

export interface CartesiaConfig {
  apiKey: string;
  ttsModel: string;
  ttsSpeed: number;
}

/** The Cartesia settings when configured; undefined means Cartesia voices are not offered. */
export function cartesiaConfig(env: GatewayEnv): CartesiaConfig | undefined {
  if (env.CARTESIA_API_KEY === undefined) return undefined;
  return {
    apiKey: env.CARTESIA_API_KEY,
    ttsModel: env.CARTESIA_TTS_MODEL,
    ttsSpeed: env.CARTESIA_TTS_SPEED,
  };
}

export interface NativeAgentConfig {
  url: string;
  token: string;
}

/** The Twring Native agent endpoint when configured (always, in `native` mode). */
export function nativeAgentConfig(
  env: Pick<GatewayEnv, 'AGENT_NATIVE_URL' | 'AGENT_NATIVE_TOKEN'>,
): NativeAgentConfig | undefined {
  if (env.AGENT_NATIVE_URL === undefined || env.AGENT_NATIVE_TOKEN === undefined) return undefined;
  return { url: env.AGENT_NATIVE_URL, token: env.AGENT_NATIVE_TOKEN };
}

export interface RestAgentConfig {
  url: string;
  token: string;
}

/** The REST + SSE agent endpoint when configured (always, in `rest` mode). */
export function restAgentConfig(
  env: Pick<GatewayEnv, 'AGENT_REST_URL' | 'AGENT_REST_TOKEN'>,
): RestAgentConfig | undefined {
  if (env.AGENT_REST_URL === undefined || env.AGENT_REST_TOKEN === undefined) return undefined;
  return { url: env.AGENT_REST_URL, token: env.AGENT_REST_TOKEN };
}

export interface CredentialKeys {
  /** Version new secrets are sealed with. */
  currentVersion: number;
  /** Every usable key by version (the current one included), base64 of 32 bytes each. */
  keys: ReadonlyMap<number, string>;
}

/** The credential encryption keys when configured. Undefined only in development without a key. */
export function credentialKeys(env: GatewayEnv): CredentialKeys | undefined {
  if (env.CORD_CREDENTIALS_KEY === undefined) return undefined;
  const keys = new Map<number, string>(env.CORD_CREDENTIALS_OLD_KEYS ?? []);
  keys.set(env.CORD_CREDENTIALS_KEY_VERSION, env.CORD_CREDENTIALS_KEY);
  return { currentVersion: env.CORD_CREDENTIALS_KEY_VERSION, keys };
}

export function loadGatewayEnv(source: EnvSource): GatewayEnv {
  return parseEnv(gatewayEnvSchema, source);
}
