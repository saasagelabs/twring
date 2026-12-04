import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { z } from 'zod';

/** Good rows of a store file; a missing file is empty. Never writes. */
export async function readRows<T>(
  dir: string,
  name: string,
  schema: z.ZodType<T>,
): Promise<{ rows: T[]; skipped: number }> {
  let text: string;
  try {
    text = await readFile(join(dir, name), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], skipped: 0 };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never echo the parser's message: it can quote file contents.
    throw new Error(`${name} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} is not a list`);
  const results = parsed.map((row) => schema.safeParse(row));
  const rows = results.flatMap((result) => (result.success ? [result.data] : []));
  return { rows, skipped: parsed.length - rows.length };
}
