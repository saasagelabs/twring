import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import type { PlaceService } from './places';

const emailsOf = z
  .array(z.object({ email: z.string() }).loose())
  .transform((rows) => rows.map((row) => row.email));
const membersOf = z
  .object({ emails: z.array(z.string()) })
  .loose()
  .transform((members) => members.emails);

async function readList<T>(path: string | undefined, schema: z.ZodType<T>): Promise<T | undefined> {
  if (path === undefined) return undefined;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

/**
 * One-time move from the invite system (ADR-051): everyone already let in, and everyone who asked
 * to be, gets a place before the gateway serves anyone. Runs only while places.json is missing.
 * A corrupt old file throws, so startup stops rather than silently locking people out.
 */
export async function bootstrapPlaces(options: {
  placesFile: string;
  dataDir: string;
  betaMembersFile?: string;
  service: PlaceService;
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
}): Promise<{ imported: number; skippedInvalid: number } | { skipped: true }> {
  try {
    await access(options.placesFile);
    return { skipped: true };
  } catch {
    // No places yet: import below.
  }
  const members = (await readList(options.betaMembersFile, membersOf)) ?? [];
  const redeemed =
    (await readList(join(options.dataDir, 'invite-redemptions.json'), emailsOf)) ?? [];
  const waiting = (await readList(join(options.dataDir, 'waitlist.json'), emailsOf)) ?? [];
  const { added: imported, skipped: skippedInvalid } = await options.service.importMigrated([
    ...members,
    ...redeemed,
    ...waiting,
  ]);
  options.log.info(
    {
      event: 'places_imported',
      members: members.length,
      redeemed: redeemed.length,
      waiting: waiting.length,
      imported,
      skipped: skippedInvalid,
    },
    'places imported from the invite system',
  );
  return { imported, skippedInvalid };
}
