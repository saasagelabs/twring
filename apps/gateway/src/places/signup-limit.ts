import { readFile, stat } from 'node:fs/promises';

import { parseDailyLimit, type DailyLimit } from '@twring/config';
import { z } from 'zod';

export { parseDailyLimit, type DailyLimit };

export const signupLimitFileSchema = z.strictObject({
  perDay: z.number().int().min(0).max(100_000).nullable(),
});

const WARN_EVERY_MS = 60_000;

/**
 * The owner's live limit (signup-limit.json), read on every ask so a change applies to the next
 * sign-up without a restart. A missing or invalid file falls back to SIGNUP_DAILY_LIMIT.
 */
export function createSignupLimit(options: {
  path: string;
  fallback: DailyLimit;
  onInvalid?: () => void;
  now?: () => number;
}): { read(): Promise<DailyLimit> } {
  const now = options.now ?? Date.now;
  let version: string | undefined;
  let cached: DailyLimit = options.fallback;
  let lastWarn = -Infinity;
  return {
    async read() {
      let next: string;
      try {
        const metadata = await stat(options.path);
        next = `${metadata.mtimeMs}:${metadata.size}:${metadata.ctimeMs}`;
      } catch {
        version = undefined;
        return options.fallback;
      }
      if (next === version) return cached;
      try {
        const parsed = signupLimitFileSchema.parse(
          JSON.parse(await readFile(options.path, 'utf8')),
        );
        cached = parsed.perDay;
        version = next;
        return cached;
      } catch {
        version = undefined;
        if (now() - lastWarn >= WARN_EVERY_MS) {
          lastWarn = now();
          options.onInvalid?.();
        }
        return options.fallback;
      }
    },
  };
}
