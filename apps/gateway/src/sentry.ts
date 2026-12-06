import type { GatewayEnv } from '@twring/config/gateway';
import * as Sentry from '@sentry/node';
import type { Breadcrumb, ErrorEvent, EventHint } from '@sentry/node';

import { SanitizedErrorCopy, safeUrl, toSafeError } from './redact';

/**
 * Sentry skeleton. A no-op unless SENTRY_DSN is configured. Never sends PII, request bodies,
 * headers, or transcript content (docs/SECURITY_AND_PRIVACY.md). Never adds trace headers to any
 * outgoing request (agents, providers). Performance traces are opt-in (SENTRY_TRACES_SAMPLE_RATE)
 * and every span is scrubbed to route templates and known provider host names.
 */
export function initSentry(env: GatewayEnv): boolean {
  if (env.SENTRY_DSN === undefined) return false;
  Sentry.init(sentryOptions(env));
  Sentry.getClient()?.on('beforeEnvelope', scrubEnvelope);
  return true;
}

/**
 * The envelope header's trace context (dynamic sampling context) is built from the root span's
 * name before beforeSendSpan runs, so an outgoing call's raw "<METHOD> <agent host>" would ride
 * along as `transaction`. Drop it; the scrubbed span names carry the grouping.
 */
export function scrubEnvelope(envelope: unknown): void {
  if (!Array.isArray(envelope)) return;
  const header: unknown = envelope[0];
  if (header === null || typeof header !== 'object') return;
  const trace = (header as { trace?: unknown }).trace;
  if (trace !== null && typeof trace === 'object') {
    delete (trace as { transaction?: unknown }).transaction;
  }
}

type SentryEnv = Pick<
  GatewayEnv,
  'SENTRY_DSN' | 'CORD_ENV' | 'CORD_RELEASE' | 'SENTRY_TRACES_SAMPLE_RATE'
>;
type SamplingContext = Parameters<NonNullable<Sentry.NodeOptions['tracesSampler']>>[0];

/** The options initSentry passes to Sentry.init; pure so tests can assert them. */
export function sentryOptions(env: SentryEnv): Sentry.NodeOptions {
  const rate = env.SENTRY_TRACES_SAMPLE_RATE;
  return {
    dsn: env.SENTRY_DSN,
    environment: env.CORD_ENV,
    release: env.CORD_RELEASE,
    // SDK v11 collects most request data by default; opt out of everything that could carry
    // credentials, transcripts, or agent payloads.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    // Even with tracing off the SDK adds sentry-trace and baggage (public key, environment,
    // release) to every outgoing request, including users' own agent endpoints. Never propagate.
    tracePropagationTargets: [],
    propagateTraceparent: false,
    strictTraceContinuation: true,
    includeServerName: false,
    // Tracing only when a rate is configured; a caller's sentry-trace header never forces it.
    ...(rate !== undefined && rate > 0
      ? { tracesSampler: (context: SamplingContext) => sampleTrace(context, rate) }
      : {}),
    beforeSendSpan: scrubSpan,
    integrations: [Sentry.fastifyIntegration({ shouldHandleError: reportsFastifyError })],
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  };
}

/** Health checks are never traced; everything else gets our own rate, whatever the caller sent. */
export function sampleTrace(context: SamplingContext, rate: number): number {
  const path = requestPath(context);
  if (path !== undefined && (path === '/health' || path.startsWith('/health/'))) return 0;
  return rate;
}

function requestPath(context: SamplingContext): string | undefined {
  const fromAttribute = context.attributes?.['url.path'];
  if (typeof fromAttribute === 'string') return fromAttribute;
  const url = context.normalizedRequest?.url;
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url, 'http://local').pathname;
  } catch {
    return undefined;
  }
}

/** Fixed provider hosts a client span may name; any other host (a user's agent) is "external". */
export const NAMED_SPAN_HOSTS: readonly string[] = [
  'api.deepgram.com',
  'api.cartesia.ai',
  'api.x.ai',
  'api.anthropic.com',
  'api.zeptomail.in',
  'api.resend.com',
  'fcm.googleapis.com',
  'oauth2.googleapis.com',
  'appleid.apple.com',
  'api.twring.com',
  'staging.twring.com',
];
const NAMED_SPAN_HOST_SUFFIXES = ['.supabase.co', '.livekit.cloud'];

function namedHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (NAMED_SPAN_HOSTS.includes(lower)) return true;
  return NAMED_SPAN_HOST_SUFFIXES.some(
    (suffix) => lower.endsWith(suffix) && /^[a-z0-9-]+$/.test(lower.slice(0, -suffix.length)),
  );
}

const KEPT_ATTRIBUTES = new Set([
  'http.request.method',
  'http.response.status_code',
  'http.route',
  'url.scheme',
  'network.protocol.name',
  'network.protocol.version',
  'network.transport',
  'app.start_time',
]);
const KEPT_PREFIXES = [
  'sentry.',
  'process.runtime.',
  'os.',
  'device.',
  'culture.',
  'otel.',
  'thread.',
];

function keptAttribute(key: string): boolean {
  return KEPT_ATTRIBUTES.has(key) || KEPT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

type Attributes = Record<string, unknown>;

function plain(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && 'value' in value) {
    return value.value;
  }
  return value;
}

function text(attributes: Attributes, key: string): string | undefined {
  const value = plain(attributes[key]);
  return typeof value === 'string' ? value : undefined;
}

function hostOf(attributes: Attributes, name: string | undefined): string | undefined {
  const direct = text(attributes, 'server.address') ?? text(attributes, 'url.domain');
  if (direct !== undefined) return direct;
  const full = text(attributes, 'url.full');
  if (full !== undefined) {
    try {
      return new URL(full).hostname;
    } catch {
      // fall through
    }
  }
  const fromName = name?.split(' ')[1];
  return fromName !== undefined && /^[a-z0-9.-]+$/i.test(fromName) ? fromName : undefined;
}

function scrubbedName(name: string | undefined, op: string | undefined, attrs: Attributes): string {
  const method = (
    text(attrs, 'http.request.method') ??
    text(attrs, 'http.method') ??
    name?.split(' ')[0] ??
    ''
  ).toUpperCase();
  if (op === 'http.server') {
    const route = text(attrs, 'http.route');
    return route !== undefined ? `${method} ${route}` : method || 'span';
  }
  if (op === 'http.client') {
    const host = hostOf(attrs, name);
    return `${method} ${host !== undefined && namedHost(host) ? host.toLowerCase() : 'external'}`;
  }
  if (name === undefined) return op ?? 'span';
  const looksLikeUrl =
    name.includes('://') ||
    name.includes('?') ||
    /\/(?!v\d+(?:\/|\s|$))[^\s/]*\d[^\s/]*/.test(name);
  return looksLikeUrl ? (op ?? 'span') : name;
}

function allowedAttributes(attributes: Attributes): Attributes {
  const kept: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (keptAttribute(key)) kept[key] = value;
  }
  return kept;
}

function withSegmentName(attributes: Attributes, name: string): void {
  const current = attributes['sentry.segment.name'];
  attributes['sentry.segment.name'] =
    current !== null && typeof current === 'object' && 'value' in current
      ? { ...current, value: name }
      : name;
}

/**
 * Every span before it leaves the process. SDK v11 streams spans as {name, attributes,
 * is_segment}; the typing still says SpanJSON {description, op, data}, so both shapes are handled.
 * Attributes pass an allowlist (no URL, host, IP, user agent); names keep route templates and
 * known provider hosts only. Spans cannot be dropped here, only scrubbed.
 */
export function scrubSpan<T>(span: T): T {
  const record = span as Record<string, unknown>;
  if (record.attributes !== null && typeof record.attributes === 'object') {
    const original = record.attributes as Attributes;
    const op = text(original, 'sentry.op');
    const name = scrubbedName(
      typeof record.name === 'string' ? record.name : undefined,
      op,
      original,
    );
    const attributes = allowedAttributes(original);
    record.name = name;
    // SDK v11 puts sentry.segment.name on every span; only a segment's own name is its segment
    // name. A child's copy is the raw root name, which this span cannot scrub, so drop it.
    if (record.is_segment === true) withSegmentName(attributes, name);
    else delete attributes['sentry.segment.name'];
    record.attributes = attributes;
  }
  if (record.data !== null && typeof record.data === 'object') {
    const original = record.data as Attributes;
    const op = typeof record.op === 'string' ? record.op : text(original, 'sentry.op');
    const description = typeof record.description === 'string' ? record.description : undefined;
    const name = scrubbedName(description, op, original);
    const data = allowedAttributes(original);
    if (description !== undefined) record.description = name;
    delete data['sentry.segment.name'];
    record.data = data;
  } else if (typeof record.description === 'string') {
    record.description = scrubbedName(
      record.description,
      typeof record.op === 'string' ? record.op : undefined,
      {},
    );
  }
  return span;
}

const WITHHELD = 'message withheld by log policy';

/**
 * Which request errors are faults worth an alert. The SDK's default looks only at the reply's
 * status, which is still 200 when a body read fails, so a phone that hung up mid-upload was
 * reported as a crash (TWRING-SERVER-1). Prefer the status the error itself carries (Fastify sets
 * 400 on a failed body read), and skip requests the client abandoned.
 */
export function reportsFastifyError(
  error: Error,
  request: object,
  reply: { statusCode: number },
): boolean {
  // The SDK types the request loosely; Fastify's real one carries the Node request as `raw`.
  const raw = (request as { raw?: { aborted?: unknown } }).raw;
  if (raw?.aborted === true) return false;
  const own = (error as { statusCode?: unknown }).statusCode;
  const status = typeof own === 'number' ? own : reply.statusCode;
  return status >= 500 || status <= 299;
}

/**
 * Breadcrumbs (console output, HTTP calls) carry arbitrary free text and URLs. Keep only the
 * structural fields; drop message and data.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb {
  const structural = { ...breadcrumb };
  delete structural.message;
  delete structural.data;
  return structural;
}

/**
 * Last line of defense for every event, including ones the SDK captures on its own (uncaught
 * exceptions, auto-instrumentation) that never went through captureError. Exception text is kept
 * only when the original exception is a SanitizedErrorCopy (redact.ts policy); otherwise it is
 * withheld, never pattern-guessed.
 */
export function scrubEvent(event: ErrorEvent, hint?: EventHint): ErrorEvent {
  if (event.request) {
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.data;
    delete event.request.query_string;
    if (event.request.url !== undefined) event.request.url = safeUrl(event.request.url);
  }
  // The gateway never attaches a user or free-form extras; drop any an integration added.
  delete event.user;
  delete event.extra;
  if (event.message !== undefined) event.message = WITHHELD;
  const trusted = hint?.originalException instanceof SanitizedErrorCopy;
  for (const exception of event.exception?.values ?? []) {
    if (!trusted && exception.value !== undefined) exception.value = WITHHELD;
  }
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  return event;
}

/** Captures a sanitized copy (redact.ts policy); the raw error object never reaches Sentry. */
export function captureError(error: unknown, context: { requestId?: string } = {}): void {
  Sentry.captureException(toSafeError(error), { tags: { request_id: context.requestId } });
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  await Sentry.close(timeoutMs);
}
