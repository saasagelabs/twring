import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { safeUrl } from '../redact';
import { registerGoPage } from './go-page';

function server() {
  const app = Fastify();
  registerGoPage(app, { server: 'https://api.example.com/' });
  return app;
}

describe('GET /go/:code', () => {
  it('gives an agent the one command, as plain text no cache keeps', async () => {
    const res = await server().inject('/go/K7QM-2P9X');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-robots-tag']).toBe('noindex');
    expect(res.body).toContain(
      'curl -fsSL https://api.example.com/downloads/twring-connect.mjs -o twring-connect.mjs && node twring-connect.mjs setup --code K7QM-2P9X --server https://api.example.com\n',
    );
    expect(res.body).not.toContain('\u2014');
  });

  it.each(['k7qm2p9x', 'k7qm-2p9x', 'K7QM%E2%80%932P9X'])(
    'reads %s as typed by hand',
    async (code) => {
      const res = await server().inject(`/go/${code}`);
      expect(res.body).toContain('--code K7QM-2P9X ');
    },
  );

  it.each(['K7QM', 'K7QM-2P9X;rm', '%3Cb%3E', 'K7QM-2P9X%20%26%26'])(
    'puts nothing of %s in the page',
    async (code) => {
      const res = await server().inject(`/go/${code}`);
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('curl');
      expect(res.body).not.toContain(decodeURIComponent(code));
    },
  );

  it('never logs the code', () => {
    expect(safeUrl('/go/K7QM-2P9X?x=1')).toBe('/go/[code]?[query omitted]');
  });
});
