import { homedir } from 'node:os';
import { join } from 'node:path';

// Internal directory name, kept for existing installs; it is not the public CLI name.
const CONFIG_DIR_NAME = 'cord-connect';

/** The connector's own folder. In its own file: the agent adapters need it, and `config.ts` needs them. */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CORD_CONNECT_CONFIG_DIR !== undefined && env.CORD_CONNECT_CONFIG_DIR !== '') {
    return env.CORD_CONNECT_CONFIG_DIR;
  }
  if (process.platform === 'win32' && env.APPDATA !== undefined) {
    return join(env.APPDATA, CONFIG_DIR_NAME);
  }
  // Set but empty counts as unset (XDG Base Directory specification).
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, CONFIG_DIR_NAME);
}
