import { request } from 'node:http';

import { z } from 'zod';

/**
 * `account:find <email>` (or `--twring-id <code>`, `--username <name>`) and `account:delete <email>
 * --user <id> [--end-live-calls] [--allow-missing-place] --yes` (ADR-058): talk to the running gateway's operator socket
 * (ACCOUNT_ADMIN_SOCKET) over HTTP. No token: the socket's file mode is the access control.
 */

const USAGE =
  'Usage: account:find <email> | account:find --twring-id <code> | account:find --username <name> | account:delete <email> --user <id> [--end-live-calls] [--allow-missing-place] --yes';
const FIND_FLAGS = new Map([
  ['--twring-id', 'twring_id'],
  ['--username', 'username'],
]);
const DELETE_FLAGS = new Set(['--end-live-calls', '--allow-missing-place', '--yes']);

const foundSchema = z.object({
  accounts: z.array(z.looseObject({ user_id: z.string().nullable() })),
});

interface SocketReply {
  status: number;
  text: string;
}

function post(
  socketPath: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<SocketReply> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on('timeout', () =>
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })),
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function explain(error: unknown, socketPath: string): string {
  const code = (error as NodeJS.ErrnoException).code;
  switch (code) {
    case 'ENOENT':
    case 'ECONNREFUSED':
      return `No account socket at ${socketPath}. Is the gateway running with ACCOUNT_ADMIN_SOCKET set?`;
    case 'EACCES':
    case 'EPERM':
      return `Permission denied on ${socketPath}. Run this as the user that runs the gateway.`;
    case 'ETIMEDOUT':
      return 'The gateway did not answer in time. A delete may still be running: check with account:find, and repeat it if needed (it is safe to repeat).';
    case undefined:
    default:
      return `Could not reach the account socket (${code ?? 'unknown error'}).`;
  }
}

export async function runAccountCommand(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  out: (text: string) => void,
  timeoutMs = 30_000,
): Promise<number> {
  const socketPath = env.ACCOUNT_ADMIN_SOCKET;
  if (socketPath === undefined || socketPath === '') {
    out('ACCOUNT_ADMIN_SOCKET is not set.');
    return 2;
  }
  const [command, email, ...rest] = argv;
  const field = command === 'account:find' ? FIND_FLAGS.get(email ?? '') : undefined;
  if (field !== undefined && rest.length === 1) {
    try {
      const reply = await post(socketPath, '/accounts/find', { [field]: rest[0] }, timeoutMs);
      out(reply.text);
      return reply.status === 200 ? 0 : 1;
    } catch (error) {
      out(explain(error, socketPath));
      return 3;
    }
  }
  if (email === undefined || email.startsWith('--')) {
    out(USAGE);
    return 2;
  }
  try {
    if (command === 'account:find') {
      if (rest.length > 0) {
        out(USAGE);
        return 2;
      }
      const reply = await post(socketPath, '/accounts/find', { email }, timeoutMs);
      out(reply.text);
      return reply.status === 200 ? 0 : 1;
    }
    if (command !== 'account:delete') {
      out(USAGE);
      return 2;
    }
    const userIndex = rest.indexOf('--user');
    const userId = userIndex === -1 ? undefined : rest[userIndex + 1];
    const flags = rest.filter((_, i) => i !== userIndex && i !== userIndex + 1);
    if (
      userId === undefined ||
      userId.startsWith('--') ||
      flags.some((f) => !DELETE_FLAGS.has(f))
    ) {
      out(USAGE);
      return 2;
    }
    if (!flags.includes('--yes')) {
      const reply = await post(socketPath, '/accounts/find', { email }, timeoutMs);
      if (reply.status !== 200) {
        out(reply.text);
        return 1;
      }
      const found = foundSchema.parse(JSON.parse(reply.text)).accounts;
      out(JSON.stringify({ would_delete: found.filter((a) => a.user_id === userId) }, null, 2));
      out('Nothing was deleted. Repeat with --yes to delete.');
      return 1;
    }
    const reply = await post(
      socketPath,
      '/accounts/delete',
      {
        user_id: userId,
        email,
        ...(flags.includes('--end-live-calls') && { end_live_calls: true }),
        ...(flags.includes('--allow-missing-place') && { allow_missing_place: true }),
      },
      timeoutMs,
    );
    out(reply.text);
    if (reply.status !== 200) return 1;
    out(
      'Twring data deleted. Next: 1) delete the sign-in account (Supabase auth user) now; 2) then reply to the person.',
    );
    return 0;
  } catch (error) {
    out(explain(error, socketPath));
    return 3;
  }
}
