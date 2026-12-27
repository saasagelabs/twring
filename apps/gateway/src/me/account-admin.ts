import { chmod, lstat, unlink } from 'node:fs/promises';
import { connect } from 'node:net';

import { normalizeUsername, parseTwringId } from '@twring/contracts';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';

import type { PlaceRecord } from '../places/places';
import type { Collection } from '../store/collection';

import type { IdentityStore } from './identity-store';
import type { UserDataDeleter } from './routes';
import type { UserDeletions } from './user-deletions';

/**
 * Hosted Twring's operator account deletion (ADR-058): a small listener on a Unix socket that runs
 * the app's own Delete account sequence inside the running gateway, so no restart and no hand-edited
 * JSON. The socket's file mode (0600) is the access control; it never listens on TCP.
 */

/** What is cheap to count for one person through the existing stores; absent: not configured. */
export interface AccountCounts {
  agents?: number;
  call_history?: number;
  devices?: number;
  connectors?: number;
  chats?: number;
}

export interface AccountAdminDeps {
  places: Collection<PlaceRecord>;
  deleter: UserDataDeleter;
  /** The app's own record of running deletions: one already running refuses a second. */
  deletions: UserDeletions;
  liveCalls?: { liveCallCount(userId: string): number };
  /** Twring IDs and usernames (ADR-066); absent while they are off or cannot be read. */
  identity?: Pick<IdentityStore, 'get' | 'findByTwringId' | 'resolveUsername'>;
  counts(userId: string): Promise<AccountCounts>;
}

export type AccountAdminErrorCode =
  | 'invalid_request'
  | 'place_not_found'
  | 'live_call'
  | 'delete_in_progress'
  | 'identity_unavailable'
  | 'internal';

const emailSchema = z.string().trim().toLowerCase().max(320).pipe(z.email());
/** A string `read` turns into its stored form, or an issue. */
const readAs = (read: (typed: string) => string | undefined) =>
  z
    .string()
    .max(200)
    .transform((typed, ctx) => {
      const value = read(typed);
      if (value !== undefined) return value;
      ctx.addIssue({ code: 'custom', message: 'not valid' });
      return z.NEVER;
    });
const findSchema = z.union([
  z.object({ email: emailSchema }).strict(),
  z.object({ twring_id: readAs(parseTwringId) }).strict(),
  z
    .object({ username: readAs((typed) => normalizeUsername(typed.trim().replace(/^@/, ''))) })
    .strict(),
]);
const deleteSchema = z
  .object({
    user_id: z.string().trim().min(1).max(128),
    email: emailSchema,
    end_live_calls: z.boolean().optional(),
    allow_missing_place: z.boolean().optional(),
  })
  .strict();

const fail = (
  reply: FastifyReply,
  status: number,
  code: AccountAdminErrorCode,
  message: string,
): FastifyReply => reply.code(status).send({ error: { code, message } });

export function buildAccountAdminServer(
  deps: AccountAdminDeps,
  log: FastifyBaseLogger,
): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 2048 });
  // This listener's own runs, so two deletes of one person never interleave.
  const running = new Set<string>();
  const liveCalls = (userId: string) => deps.liveCalls?.liveCallCount(userId) ?? 0;

  // A delete that fails part way must be seen and repeated: log the error, answer a stable code.
  app.setErrorHandler<Error & { statusCode?: number }>((error, _request, reply) => {
    if (error.statusCode !== undefined && error.statusCode < 500) {
      return fail(reply, error.statusCode, 'invalid_request', 'Send a small JSON body.');
    }
    log.error({ event: 'account_admin_failed', err: error }, 'account admin request failed');
    return fail(
      reply,
      500,
      'internal',
      'It failed part way. Some data may remain: repeat it (safe to repeat).',
    );
  });

  app.post('/accounts/find', async (request, reply) => {
    const parsed = findSchema.safeParse(request.body);
    if (!parsed.success) {
      return fail(
        reply,
        400,
        'invalid_request',
        'Send {"email":"..."}, {"twring_id":"TW-XXXX-XXXX"} or {"username":"..."}.',
      );
    }
    const by = parsed.data;
    const { identity } = deps;
    const places = await deps.places.read();
    let records: { user_id?: string | undefined; joined_at: string | null }[];
    let matchedOld = false;
    if ('email' in by) {
      records = places.filter((r) => r.email === by.email);
    } else {
      if (identity === undefined) {
        return fail(
          reply,
          503,
          'identity_unavailable',
          'Twring IDs and usernames are off, or identity.db could not be opened. Use the email.',
        );
      }
      let userId: string | undefined;
      if ('twring_id' in by) {
        userId = identity.findByTwringId(by.twring_id);
      } else {
        const match = identity.resolveUsername(by.username);
        userId = match?.userId;
        matchedOld = match?.old ?? false;
      }
      records = userId === undefined ? [] : places.filter((r) => r.user_id === userId);
      // An account whose place is gone is still found.
      if (userId !== undefined && records.length === 0)
        records = [{ user_id: userId, joined_at: null }];
    }
    const accounts = await Promise.all(
      records.map(async (record) => {
        const saved = record.user_id === undefined ? undefined : identity?.get(record.user_id);
        return {
          user_id: record.user_id ?? null,
          joined_at: record.joined_at,
          ...(identity !== undefined && {
            twring_id: saved?.twringId ?? null,
            username: saved?.username ?? null,
          }),
          // The person has since left the username that was looked up.
          ...(matchedOld && { matched_old_username: true }),
          live_calls: record.user_id === undefined ? 0 : liveCalls(record.user_id),
          counts: record.user_id === undefined ? {} : await deps.counts(record.user_id),
        };
      }),
    );
    log.info({ event: 'account_admin_find', accounts: accounts.length }, 'account admin find');
    return { accounts };
  });

  app.post('/accounts/delete', async (request, reply) => {
    const parsed = deleteSchema.safeParse(request.body);
    if (!parsed.success) {
      return fail(reply, 400, 'invalid_request', 'Send {"user_id":"...","email":"..."}.');
    }
    const { user_id: userId, email } = parsed.data;
    // allow_missing_place only covers the case where neither the user id nor the
    // email has a place left; a place for either one must be this same record.
    const records = await deps.places.read();
    // One email can have a place under two account ids (places.ts `ask`).
    const paired = records.some((r) => r.user_id === userId && r.email === email);
    const neither = !records.some((r) => r.user_id === userId || r.email === email);
    if (!paired && !(neither && parsed.data.allow_missing_place === true)) {
      log.warn(
        { event: 'account_admin_refused', code: 'place_not_found' },
        'account admin refused',
      );
      return fail(
        reply,
        404,
        'place_not_found',
        'No place matches both that user id and email. If an earlier delete already removed it, repeat with allow_missing_place.',
      );
    }
    const live = liveCalls(userId);
    if (live > 0 && parsed.data.end_live_calls !== true) {
      log.warn({ event: 'account_admin_refused', code: 'live_call' }, 'account admin refused');
      return fail(reply, 409, 'live_call', 'The person is on a call. Wait, or end it too.');
    }
    if (running.has(userId) || deps.deletions.interrupted(userId, deps.deletions.epoch(userId))) {
      return fail(reply, 409, 'delete_in_progress', 'A delete for this person is running.');
    }
    running.add(userId);
    try {
      const result = await deps.deleter(userId, log, { account: true, email });
      // A token issued before this delete stays valid up to an hour: keep the id out meanwhile.
      deps.deletions.markDeleted(userId);
      const remaining = await deps.counts(userId);
      const placesLeft = (await deps.places.read()).filter(
        (r) => r.user_id === userId || r.email === email,
      ).length;
      log.info(
        {
          event: 'account_admin_deleted',
          ...result.deleted,
          live_calls_ended: result.live_calls_ended,
          remaining,
          places_left: placesLeft,
        },
        'account admin deleted',
      );
      return { ...result, remaining: { ...remaining, places: placesLeft } };
    } finally {
      running.delete(userId);
    }
  });

  return app;
}

const isPipe = (path: string) => path.startsWith('\\\\.\\pipe\\');

/** True when something accepts a connection on the socket at `path`. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * A socket file left by a crash is removed only when it really is a socket (never a regular file,
 * never through a symlink) and nothing answers on it. True when the path is free to listen on.
 */
async function clearStaleSocket(path: string): Promise<boolean> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!stats.isSocket() || (await answers(path))) return false;
  await unlink(path);
  return true;
}

/**
 * Opens the listener on `path` with mode 0600. Never throws: any failure is logged with a stable
 * event code and resolves false, so the gateway keeps serving calls without it.
 */
export async function startAccountAdminSocket(
  app: FastifyInstance,
  path: string,
  log: FastifyBaseLogger,
): Promise<boolean> {
  const pipe = isPipe(path);
  try {
    if (!pipe && !(await clearStaleSocket(path))) {
      log.error({ event: 'account_admin_path_in_use' }, 'account admin socket path is in use');
      return false;
    }
    await app.listen({ path });
  } catch (error) {
    log.error(
      { event: 'account_admin_listen_failed', code: (error as NodeJS.ErrnoException).code },
      'account admin socket failed to open',
    );
    await app.close().catch(() => undefined);
    return false;
  }
  if (!pipe) {
    try {
      await chmod(path, 0o600);
    } catch (error) {
      log.error(
        { event: 'account_admin_chmod_failed', code: (error as NodeJS.ErrnoException).code },
        'account admin socket permissions could not be set; closed',
      );
      await app.close().catch(() => undefined);
      return false;
    }
  }
  log.info({ event: 'account_admin_listening' }, 'account admin socket open');
  return true;
}
