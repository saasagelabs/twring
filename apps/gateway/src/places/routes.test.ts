import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { AuthError, createRequestAuth, type ProfileResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter } from '../rate-limit';
import { getAppEmail } from '../email/first-hour-emails';
import type { OutgoingEmail, SendResult } from '../email/sender';
import { MemoryCollection } from '../store/collection';
import { createPlaceService, type PlaceRecord } from './places';
import { placeCors, placesGate, registerPlaceRoutes } from './routes';

const userFor: UserResolver = (request) => String(request.headers['x-test-user'] ?? 'u0');
const profileFor: ProfileResolver = (request) => {
  const email = request.headers['x-test-email'];
  return typeof email === 'string' ? { email } : {};
};

function build(options: {
  limit: number | null;
  statusLimiter?: FixedWindowLimiter;
  deleted?: readonly string[];
  seen?: string[];
  from?: { via: string; joined: boolean }[];
  mail?: { sent: OutgoingEmail[]; result: () => Promise<SendResult>; asked: string[] };
}) {
  const places = new MemoryCollection<PlaceRecord>();
  const service = createPlaceService({
    places,
    limit: { read: () => Promise.resolve(options.limit) },
    now: () => new Date('2026-11-29T10:00:00.000Z'),
  });
  const app = Fastify();
  app.addHook('onRequest', placeCors(['https://twring.com']));
  app.addHook('onRequest', placesGate({ service, profileFor, userFor }));
  registerPlaceRoutes(app, {
    service,
    profileFor,
    userFor,
    ...(options.statusLimiter && { statusLimiter: options.statusLimiter }),
    userLimiter: new FixedWindowLimiter(30, 60 * 60_000),
    ...(options.deleted && { recentlyDeleted: (id: string) => options.deleted!.includes(id) }),
    ...(options.seen && {
      onMemberSeen: (id: string, _email, from) => {
        options.seen!.push(id);
        options.from?.push(from);
        return Promise.resolve();
      },
    }),
    ...(options.mail && {
      appLinkEmail: {
        send: (email: OutgoingEmail) => {
          options.mail!.sent.push(email);
          return options.mail!.result();
        },
        replyTo: 'support@example.com',
        onSent: (id: string) => {
          options.mail!.asked.push(id);
          return Promise.resolve();
        },
      },
    }),
  });
  app.get('/v1/agents', () => ({ ok: true }));
  app.delete('/v1/me/data', () => ({ ok: true }));
  return { app, places, service };
}

const as = (user: string, email = `${user}@x.co`) => ({
  'x-test-user': user,
  'x-test-email': email,
});

describe('place routes', () => {
  it('a new person gets a place and is a member; a second ask is the same', async () => {
    const { app, places } = build({ limit: 200 });
    const url = '/v1/me/access?via=site';
    const res = await app.inject({ method: 'GET', url, headers: as('u1', 'A@x.co') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ member: true, email: 'a@x.co' });
    expect((await places.read())[0]).toMatchObject({ user_id: 'u1', via: 'site' });
    const again = await app.inject({ method: 'GET', url, headers: as('u1', 'A@x.co') });
    expect(again.json()).toEqual({ member: true, email: 'a@x.co' });
    expect(await places.read()).toHaveLength(1);
  });

  it('when full: member false, full true, opens_at next UTC midnight', async () => {
    const { app } = build({ limit: 0 });
    const res = await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u1') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      member: false,
      email: 'u1@x.co',
      full: true,
      opens_at: '2026-11-30T00:00:00.000Z',
    });
  });

  it('an account deleted by the operator gets the full answer and no place or reminder', async () => {
    const seen: string[] = [];
    const { app, places } = build({ limit: 200, deleted: ['u1'], seen });
    const res = await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u1') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ member: false, email: 'u1@x.co', full: true });
    expect(res.json<{ opens_at?: string }>().opens_at).toEqual(expect.any(String));
    expect(await places.read()).toEqual([]);
    expect(seen).toEqual([]);
    // A new sign-up with the same email has a new account id and gets in.
    const fresh = await app.inject({
      method: 'GET',
      url: '/v1/me/access',
      headers: as('u9', 'u1@x.co'),
    });
    expect(fresh.json()).toEqual({ member: true, email: 'u1@x.co' });
    expect(seen).toEqual(['u9']);
  });

  it('records via=site and defaults to app when absent or unknown', async () => {
    const { app, places } = build({ limit: 200 });
    await app.inject({ method: 'GET', url: '/v1/me/access?via=site', headers: as('u1') });
    await app.inject({ method: 'GET', url: '/v1/me/access?via=mail', headers: as('u2') });
    await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u3') });
    expect((await places.read()).map((p) => p.via)).toEqual(['site', 'app', 'app']);
  });

  it('rate limits asks per user (31st in an hour is 429 rate_limited)', async () => {
    const { app } = build({ limit: 200 });
    for (let i = 0; i < 30; i += 1) {
      const ok = await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u1') });
      expect(ok.statusCode).toBe(200);
    }
    const res = await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u1') });
    expect(res.statusCode).toBe(429);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('rate_limited');
  });

  it('OPTIONS from the site: 204 with allow-origin, methods GET, headers authorization', async () => {
    const { app } = build({ limit: 200 });
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/me/access',
      headers: { origin: 'https://twring.com' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://twring.com');
    expect(res.headers['access-control-allow-methods']).toBe('GET');
    expect(res.headers['access-control-allow-headers']).toBe('authorization');
    expect(res.headers['access-control-max-age']).toBe('600');
  });

  it('OPTIONS from another origin: 204 without allow-origin', async () => {
    const { app } = build({ limit: 200 });
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/me/access',
      headers: { origin: 'https://evil.example' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('GET with the site origin echoes allow-origin; vary Origin always', async () => {
    const { app } = build({ limit: 200 });
    const site = await app.inject({
      method: 'GET',
      url: '/v1/me/access',
      headers: { ...as('u1'), origin: 'https://twring.com' },
    });
    expect(site.headers['access-control-allow-origin']).toBe('https://twring.com');
    expect(site.headers.vary).toContain('Origin');
    const none = await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u2') });
    expect(none.headers['access-control-allow-origin']).toBeUndefined();
    expect(none.headers.vary).toContain('Origin');
  });

  it('GET /v1/signup/status: not full, then full with opens_at; never counts', async () => {
    const open = build({ limit: 5 });
    const res = await open.app.inject({ method: 'GET', url: '/v1/signup/status' });
    expect(res.json()).toEqual({ full: false });
    expect(await open.places.read()).toHaveLength(0);
    const full = build({ limit: 0 });
    const closed = await full.app.inject({ method: 'GET', url: '/v1/signup/status' });
    expect(closed.json()).toEqual({ full: true, opens_at: '2026-11-30T00:00:00.000Z' });
    expect(await full.places.read()).toHaveLength(0);
  });

  it('POST /v1/me/invite answers 410 invites_ended', async () => {
    const { app } = build({ limit: 200 });
    const res = await app.inject({ method: 'POST', url: '/v1/me/invite', headers: as('u1') });
    expect(res.statusCode).toBe(410);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('invites_ended');
  });

  it('the gate: 403 not_invited without a place, passes with one, ignores OPTIONS and open routes', async () => {
    const { app } = build({ limit: 200 });
    const denied = await app.inject({ method: 'GET', url: '/v1/agents', headers: as('u1') });
    expect(denied.statusCode).toBe(403);
    expect(denied.json<{ error: { code: string } }>().error.code).toBe('not_invited');
    const del = await app.inject({ method: 'DELETE', url: '/v1/me/data', headers: as('u1') });
    expect(del.statusCode).toBe(200);
    await app.inject({ method: 'GET', url: '/v1/me/access', headers: as('u1') });
    const allowed = await app.inject({ method: 'GET', url: '/v1/agents', headers: as('u1') });
    expect(allowed.statusCode).toBe(200);
    const pre = await app.inject({ method: 'OPTIONS', url: '/v1/me/access' });
    expect(pre.statusCode).toBe(204);
  });

  it('the auth hook lets OPTIONS through without a token', async () => {
    const auth = createRequestAuth(() =>
      Promise.reject(new AuthError(401, 'auth_required', 'Sign in.')),
    );
    const app = Fastify();
    app.addHook('onRequest', (request, reply) => auth.hook(request, reply));
    app.options('/v1/anything', (_request, reply) => reply.code(204).send());
    app.get('/v1/anything', () => ({ ok: true }));
    expect((await app.inject({ method: 'OPTIONS', url: '/v1/anything' })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/v1/anything' })).statusCode).toBe(401);
  });

  it('429 on /v1/me/access and /v1/signup/status carries CORS for the site', async () => {
    const access = build({ limit: 200 });
    const headers = { ...as('u1'), origin: 'https://twring.com' };
    for (let i = 0; i < 30; i += 1) {
      await access.app.inject({ method: 'GET', url: '/v1/me/access', headers });
    }
    const limited = await access.app.inject({ method: 'GET', url: '/v1/me/access', headers });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['access-control-allow-origin']).toBe('https://twring.com');
    const status = build({ limit: 5, statusLimiter: new FixedWindowLimiter(1, 60_000) });
    const site = { origin: 'https://twring.com' };
    await status.app.inject({ method: 'GET', url: '/v1/signup/status', headers: site });
    const res = await status.app.inject({ method: 'GET', url: '/v1/signup/status', headers: site });
    expect(res.statusCode).toBe(429);
    expect(res.headers['access-control-allow-origin']).toBe('https://twring.com');
  });

  it('OPTIONS /v1/signup/status: 204 for the site, no allow-origin for another origin', async () => {
    const { app } = build({ limit: 200 });
    const site = await app.inject({
      method: 'OPTIONS',
      url: '/v1/signup/status',
      headers: { origin: 'https://twring.com' },
    });
    expect(site.statusCode).toBe(204);
    expect(site.headers['access-control-allow-origin']).toBe('https://twring.com');
    expect(site.headers['access-control-allow-methods']).toBe('GET');
    const other = await app.inject({
      method: 'OPTIONS',
      url: '/v1/signup/status',
      headers: { origin: 'https://evil.example' },
    });
    expect(other.statusCode).toBe(204);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  describe('CORS on a 401 from the auth hook', () => {
    function withAuth() {
      const auth = createRequestAuth(() =>
        Promise.reject(new AuthError(401, 'auth_required', 'Sign in.')),
      );
      const { service } = build({ limit: 200 });
      const app = Fastify();
      app.addHook('onRequest', placeCors(['https://twring.com']));
      app.addHook('onRequest', (request, reply) => auth.hook(request, reply));
      registerPlaceRoutes(app, { service, profileFor: auth.profileFor, userFor: auth.userFor });
      return app;
    }
    it('a 401 to an allowed origin carries allow-origin, vary, and no credentials header', async () => {
      const res = await withAuth().inject({
        method: 'GET',
        url: '/v1/me/access',
        headers: { origin: 'https://twring.com' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['access-control-allow-origin']).toBe('https://twring.com');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      expect(res.headers.vary).toContain('Origin');
    });
    it('a 401 to another origin has no allow-origin but still varies on Origin', async () => {
      const res = await withAuth().inject({
        method: 'GET',
        url: '/v1/me/access',
        headers: { origin: 'https://evil.example' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers.vary).toContain('Origin');
    });
    it('appends Origin to an existing vary value', async () => {
      const app = Fastify();
      app.addHook('onRequest', (_request, reply, done) => {
        void reply.header('vary', 'Accept-Encoding');
        done();
      });
      app.addHook('onRequest', placeCors(['https://twring.com']));
      app.get('/v1/me/access', () => ({}));
      const res = await app.inject({ method: 'GET', url: '/v1/me/access' });
      expect(res.headers.vary).toBe('Accept-Encoding, Origin');
    });
  });
});

describe('"Email me the link" on the join page', () => {
  const mailer = (result: () => Promise<SendResult> = () => Promise.resolve('sent')) => ({
    sent: [] as OutgoingEmail[],
    asked: [] as string[],
    result,
  });
  const post = (app: ReturnType<typeof build>['app'], user = 'u1', body?: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/me/app-link-email',
      headers: { ...as(user), origin: 'https://twring.com' },
      ...(body && { payload: body }),
    });
  const join = (app: ReturnType<typeof build>['app'], query = '?via=site', user = 'u1') =>
    app.inject({ method: 'GET', url: `/v1/me/access${query}`, headers: as(user) });

  it('is offered to the website only, and says who has just joined', async () => {
    const from: { via: string; joined: boolean }[] = [];
    const { app } = build({ limit: 200, mail: mailer(), seen: [], from });
    expect((await join(app)).json()).toMatchObject({ can_email_app_link: true });
    expect((await join(app)).json()).toMatchObject({ can_email_app_link: true });
    expect((await join(app, '')).json()).toEqual({ member: true, email: 'u1@x.co' });
    expect(from).toEqual([
      { via: 'site', joined: true },
      { via: 'site', joined: false },
      { via: 'app', joined: false },
    ]);
  });

  it('off: not offered, and there is no such route', async () => {
    const { app } = build({ limit: 200 });
    expect((await join(app)).json()).toEqual({ member: true, email: 'u1@x.co' });
    expect((await post(app)).statusCode).toBe(404);
  });

  it('mails only the address of the sign-in, whatever the body says', async () => {
    const mail = mailer();
    const { app } = build({ limit: 200, mail });
    await join(app);
    const res = await post(app, 'u1', { email: 'victim@example.com', to: 'victim@example.com' });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://twring.com');
    expect(mail.sent).toEqual([
      { to: 'u1@x.co', replyTo: 'support@example.com', ...getAppEmail() },
    ]);
    expect(mail.asked).toEqual(['u1']);
  });

  it('answers the browser preflight for POST', async () => {
    const { app } = build({ limit: 200, mail: mailer() });
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/me/app-link-email',
      headers: { origin: 'https://twring.com' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-methods']).toBe('POST');
    expect(res.headers['access-control-allow-origin']).toBe('https://twring.com');
  });

  it('needs a place, and refuses a deleted account', async () => {
    const mail = mailer();
    const none = build({ limit: 200, mail });
    expect((await post(none.app)).statusCode).toBe(403);
    const deleted = build({ limit: 200, mail, deleted: ['u1'] });
    await deleted.places.update(() => ({
      items: [{ user_id: 'u1', joined_at: '2026-11-29T10:00:00.000Z', via: 'site' }],
      result: undefined,
    }));
    expect((await post(deleted.app)).statusCode).toBe(404);
    expect(mail.sent).toEqual([]);
  });

  it('two a day for a person, even when tapped twice at once', async () => {
    const mail = mailer();
    const { app } = build({ limit: 200, mail });
    await join(app);
    const codes = (await Promise.all([post(app), post(app), post(app)])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([204, 204, 429]);
    expect(mail.sent).toHaveLength(2);
  });

  it('a send that failed does not use up the day, but tries end after six in an hour', async () => {
    let result: SendResult = 'retry';
    const mail = mailer(() => Promise.resolve(result));
    const { app } = build({ limit: 200, mail });
    await join(app);
    for (let i = 0; i < 4; i += 1) expect((await post(app)).statusCode).toBe(503);
    expect(mail.asked).toEqual([]);
    result = 'sent';
    expect((await post(app)).statusCode).toBe(204);
    result = 'rejected';
    expect((await post(app)).statusCode).toBe(503);
    expect((await post(app)).statusCode).toBe(429);
    expect(mail.sent).toHaveLength(6);
  });

  it('a lost answer is not called sent, but counts as one', async () => {
    const mail = mailer(() => Promise.resolve('unknown'));
    const { app } = build({ limit: 200, mail });
    await join(app);
    expect((await post(app)).statusCode).toBe(503);
    expect(mail.asked).toEqual(['u1']);
    expect((await post(app)).statusCode).toBe(503);
    expect((await post(app)).statusCode).toBe(429);
  });

  it('ten an hour from one address, across accounts', async () => {
    const mail = mailer();
    const { app } = build({ limit: 200, mail });
    const codes: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      await join(app, '?via=site', `p${i}`);
      codes.push((await post(app, `p${i}`)).statusCode);
    }
    expect(codes).toEqual([...Array<number>(10).fill(204), 429]);
  });
});
