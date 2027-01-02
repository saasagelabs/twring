import { readFile } from 'node:fs/promises';

import { z } from 'zod';

const stopsSchema = z.array(z.string().trim().min(1).max(128));

/**
 * The people who asked for no automatic emails: `["<account id>", ...]` in `email-stops.json`,
 * edited by the owner and read at each run. No file means nobody. A file that cannot be read as
 * that list gives undefined: then no one may be mailed, since someone's "stop" would be missed.
 */
export async function readEmailStops(
  file: string,
  onInvalid: () => void,
): Promise<ReadonlySet<string> | undefined> {
  try {
    return new Set(stopsSchema.parse(JSON.parse(await readFile(file, 'utf8'))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    onInvalid();
    return undefined;
  }
}
