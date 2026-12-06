import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  reportsFastifyError,
  sampleTrace,
  scrubEnvelope,
  scrubSpan,
  sentryOptions,
} from './sentry';

describe('which request errors reach Sentry', () => {
  const reply = (statusCode: number) => ({ statusCode });
  const request = (aborted = false) => ({ raw: { aborted } });

  it('reports a server fault, and an error thrown before any status was set', () => {
    expect(reportsFastifyError(new Error('boom'), request(), reply(500))).toBe(true);
    expect(reportsFastifyError(new Error('boom'), request(), reply(200))).toBe(true);
  });

  it('skips a phone that hung up while its upload was still arriving', () => {
    // Fastify marks a body read that failed as the client's fault (400), before the reply has a
    // status of its own.
    const aborted = Object.assign(new Error('aborted'), { code: 'ECONNRESET', statusCode: 400 });
    expect(reportsFastifyError(aborted, request(true), reply(200))).toBe(false);
    expect(reportsFastifyError(aborted, request(false), reply(200))).toBe(false);
  });

  it('skips a request the client gave up on, whatever the error', () => {
    expect(reportsFastifyError(new Error('late'), request(true), reply(200))).toBe(false);
  });

  it('skips other client errors, and keeps a 5xx the error itself names', () => {
    const tooLarge = Object.assign(new Error('too large'), { statusCode: 413 });
    expect(reportsFastifyError(tooLarge, request(), reply(200))).toBe(false);
    const unavailable = Object.assign(new Error('down'), { statusCode: 503 });
    expect(reportsFastifyError(unavailable, request(), reply(200))).toBe(true);
  });

  it('a real upload cut off mid-body is judged a client fault', async () => {
    const app = Fastify();
    const seen: boolean[] = [];
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_r, body, done) =>
      done(null, body),
    );
    app.setErrorHandler((error, request, reply) => {
      seen.push(reportsFastifyError(error as Error, request, reply));
      return reply.code(400).send();
    });
    app.post('/upload', () => ({ ok: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const { port } = app.server.address() as { port: number };
      const { connect } = await import('node:net');
      await new Promise<void>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(
            'POST /upload HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n' +
              'Content-Length: 100000\r\n\r\npartial',
          );
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 50);
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seen).toEqual([false]);
    } finally {
      await app.close();
    }
  });
});

const baseEnv = {
  SENTRY_DSN: 'https://publickey@sentry.invalid/1',
  CORD_ENV: 'staging' as const,
  CORD_RELEASE: 'test',
  SENTRY_TRACES_SAMPLE_RATE: undefined as number | undefined,
};
type Sampler = (context: Record<string, unknown>) => number;

describe('Sentry options', () => {
  it('never adds trace headers to outgoing requests, with or without tracing', () => {
    for (const rate of [undefined, 0, 0.2]) {
      const options = sentryOptions({ ...baseEnv, SENTRY_TRACES_SAMPLE_RATE: rate });
      expect(options.tracePropagationTargets).toEqual([]);
      expect(options.propagateTraceparent).toBe(false);
      expect(options.strictTraceContinuation).toBe(true);
    }
  });

  it('leaves tracing off when no rate, or a rate of 0, is set', () => {
    for (const rate of [undefined, 0]) {
      const options = sentryOptions({ ...baseEnv, SENTRY_TRACES_SAMPLE_RATE: rate });
      expect(options.tracesSampler).toBeUndefined();
      expect(options.tracesSampleRate).toBeUndefined();
    }
  });

  it('samples requests at the set rate but never health checks', () => {
    const options = sentryOptions({ ...baseEnv, SENTRY_TRACES_SAMPLE_RATE: 0.2 });
    expect(options.tracesSampleRate).toBeUndefined();
    const sampler = options.tracesSampler as unknown as Sampler;
    expect(sampler({ name: 'GET', attributes: { 'url.path': '/health/ready' } })).toBe(0);
    expect(sampler({ name: 'GET', attributes: { 'url.path': '/health/live' } })).toBe(0);
    expect(
      sampler({ name: 'GET', normalizedRequest: { url: 'http://x/health/live?probe=1' } }),
    ).toBe(0);
    expect(sampler({ name: 'POST', attributes: { 'url.path': '/v1/calls' } })).toBe(0.2);
  });

  it('a caller that asks for sampling still gets our rate, not 1', () => {
    const context = { name: 'POST', parentSampled: true, attributes: { 'url.path': '/v1/calls' } };
    expect(sampleTrace(context as never, 0.2)).toBe(0.2);
  });
});

describe('scrubbing spans before they leave', () => {
  const clientSpan = (url: string, method = 'POST') => {
    const host = new URL(url).hostname;
    return {
      name: `${method} ${host}`,
      span_id: 'a',
      trace_id: 'b',
      is_segment: false,
      attributes: {
        'sentry.op': 'http.client',
        'http.request.method': method,
        'http.request.method_original': method,
        'url.full': url,
        'url.domain': host,
        'url.path': new URL(url).pathname,
        'server.address': host,
        'server.port': 443,
        'network.peer.address': '203.0.113.9',
        'user_agent.original': 'node',
        'http.response.status_code': 200,
      },
    };
  };

  it('names a call to a user\'s agent "external" and keeps none of its address', () => {
    const span = scrubSpan(clientSpan('https://my-agent.example.com/hook/SECRET'));
    expect(span.name).toBe('POST external');
    const keys = Object.keys(span.attributes);
    expect(keys.some((key) => /^(url|server|network\.peer)\./.test(key))).toBe(false);
    expect(JSON.stringify(span)).not.toMatch(/my-agent|SECRET|203\.0\.113/);
    expect(span.attributes['http.response.status_code']).toBe(200);
  });

  it('names a call to a known provider by its host', () => {
    expect(scrubSpan(clientSpan('https://api.deepgram.com/v1/listen', 'GET')).name).toBe(
      'GET api.deepgram.com',
    );
    expect(scrubSpan(clientSpan('https://abc123.supabase.co/auth/v1/user', 'GET')).name).toBe(
      'GET abc123.supabase.co',
    );
    expect(scrubSpan(clientSpan('https://evil.supabase.co.example.com/', 'GET')).name).toBe(
      'GET external',
    );
  });

  it('names a server request by its route template, never the raw path', () => {
    const span = scrubSpan({
      name: 'GET /v1/link-requests/ABC123',
      is_segment: true,
      attributes: {
        'sentry.op': 'http.server',
        'sentry.segment.name': 'GET /v1/link-requests/ABC123',
        'http.request.method': 'GET',
        'http.route': '/v1/link-requests/:code',
        'url.path': '/v1/link-requests/ABC123',
        'url.full': 'https://api.twring.com/v1/link-requests/ABC123',
        'client.address': '198.51.100.7',
      },
    });
    expect(span.name).toBe('GET /v1/link-requests/:code');
    expect(span.attributes['sentry.segment.name']).toBe('GET /v1/link-requests/:code');
    expect(JSON.stringify(span)).not.toMatch(/ABC123|198\.51/);
  });

  it('names a server request with no route by its method only', () => {
    const span = scrubSpan({
      name: 'GET /v1/files/f1',
      is_segment: true,
      attributes: { 'sentry.op': 'http.server', 'http.request.method': 'GET' },
    });
    expect(span.name).toBe('GET');
  });

  it('handles attributes sent as {value, type}', () => {
    const span = scrubSpan({
      name: 'GET /v1/files/f1',
      is_segment: true,
      attributes: {
        'sentry.op': { value: 'http.server', type: 'string' },
        'sentry.segment.name': { value: 'GET /v1/files/f1', type: 'string' },
        'http.request.method': { value: 'GET', type: 'string' },
        'http.route': { value: '/v1/files/:fileId', type: 'string' },
        'url.query': { value: 'sig=SECRET', type: 'string' },
      },
    });
    expect(span.name).toBe('GET /v1/files/:fileId');
    expect(span.attributes['sentry.segment.name']).toEqual({
      value: 'GET /v1/files/:fileId',
      type: 'string',
    });
    expect(JSON.stringify(span)).not.toContain('SECRET');
  });

  it('handles the older {description, op, data} span shape', () => {
    const span = scrubSpan({
      description: 'POST my-agent.example.com',
      op: 'http.client',
      data: {
        'http.request.method': 'POST',
        'url.full': 'https://my-agent.example.com/hook/SECRET',
        'server.address': 'my-agent.example.com',
      },
    });
    expect(span.description).toBe('POST external');
    expect(JSON.stringify(span)).not.toMatch(/my-agent|SECRET/);
  });

  it('drops a child span copy of the root segment name', () => {
    const span = scrubSpan({
      name: 'fastify - onRequest',
      is_segment: false,
      attributes: {
        'sentry.op': 'middleware.fastify',
        'sentry.segment.name': 'GET /v1/link-requests/ABC123',
      },
    });
    expect(span.name).toBe('fastify - onRequest');
    expect(span.attributes).not.toHaveProperty('sentry.segment.name');
  });

  it('drops the raw root name from the envelope header trace context', () => {
    const envelope = [
      { trace: { trace_id: 't1', transaction: 'GET my-agent.example.com', sampled: 'true' } },
      [],
    ];
    scrubEnvelope(envelope);
    expect(envelope[0]).toEqual({ trace: { trace_id: 't1', sampled: 'true' } });
    expect(() => scrubEnvelope([{}, []])).not.toThrow();
  });

  it('reduces any other span named after a raw URL to its operation', () => {
    const span = scrubSpan({
      name: 'https://my-agent.example.com/x?token=1',
      attributes: { 'sentry.op': 'ws.connect' },
    });
    expect(span.name).toBe('ws.connect');
  });
});

describe('the real SDK with the gateway options', () => {
  const probe = fileURLToPath(
    new URL('../test/fixtures/sentry-propagation-probe.mjs', import.meta.url),
  );
  const sdk = pathToFileURL(createRequire(import.meta.url).resolve('@sentry/node')).href;

  it('sends no trace header on node:http or fetch requests', async () => {
    const options = sentryOptions({ ...baseEnv, SENTRY_TRACES_SAMPLE_RATE: 1 });
    const json = JSON.stringify({
      tracePropagationTargets: options.tracePropagationTargets,
      propagateTraceparent: options.propagateTraceparent,
      strictTraceContinuation: options.strictTraceContinuation,
      tracesSampleRate: 1,
    });
    const output = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [probe, json, sdk], { timeout: 15_000 }, (error, stdout) =>
        error ? reject(new Error(error.message)) : resolve(stdout),
      );
    });
    expect(JSON.parse(output)).toEqual({ requests: 2, headers: [] });
  }, 20_000);
});
