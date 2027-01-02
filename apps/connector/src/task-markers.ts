import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The tag this computer's work lines carry (ADR-084); the line itself is in `@twring/contracts`. */

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

const WORK_TAG_FILE = 'work-tag';

/**
 * The four characters a work line must carry to count. A line in a file or web page the agent
 * repeats does not know them. Made once and kept beside the saved conversations, not with the link:
 * an agent copies the code from earlier in its conversation, and that goes on after a new link.
 */
export function workTag(dir: string): string {
  const path = join(dir, WORK_TAG_FILE);
  const saved = () => {
    try {
      return /^[a-z2-7]{4}$/.exec(readFileSync(path, 'utf8').trim())?.[0];
    } catch {
      return undefined;
    }
  };
  const known = saved();
  if (known !== undefined) return known;
  const tag = Array.from(randomBytes(4), (byte) => BASE32[byte & 31]).join('');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    rmSync(path, { force: true }); // damaged
    writeFileSync(path, `${tag}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    // Another copy made it just now, or the folder cannot be written: then it is good for this run.
    return saved() ?? tag;
  }
  return tag;
}
