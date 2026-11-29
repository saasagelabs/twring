/**
 * Counts of people who took a place, by UTC day, never their emails.
 *
 *   node dist/places-export.js /var/lib/cord/places.json
 *   pnpm --filter @twring/gateway exec tsx scripts/places-export.ts ./data/places.json
 *
 * Prints { total, byDay: { 'YYYY-MM-DD': n }, migrated }. People imported from the old invite list
 * are counted in `migrated`, not in a day.
 */
import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { placeRecordSchema } from '../src/places/places';

export interface PlacesExport {
  total: number;
  byDay: Record<string, number>;
  migrated: number;
}

export function summarizePlaces(rows: readonly z.infer<typeof placeRecordSchema>[]): PlacesExport {
  const byDay: Record<string, number> = {};
  let migrated = 0;
  for (const row of rows) {
    if (row.via === 'migrated') {
      migrated += 1;
      continue;
    }
    const day = row.joined_at.slice(0, 10);
    byDay[day] = (byDay[day] ?? 0) + 1;
  }
  return {
    total: rows.length,
    byDay: Object.fromEntries(Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b))),
    migrated,
  };
}

if (/places-export\.(ts|js)$/.test(process.argv[1] ?? '')) {
  const path = process.argv[2];
  if (path === undefined) {
    process.stderr.write('places-export: give the path of places.json\n');
    process.exit(1);
  }
  let rows: z.infer<typeof placeRecordSchema>[] = [];
  try {
    rows = z.array(placeRecordSchema).parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write('places-export: places.json could not be read\n');
      process.exit(1);
    }
  }
  console.log(JSON.stringify(summarizePlaces(rows), null, 2));
}
