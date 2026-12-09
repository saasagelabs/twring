import { FILE_QUOTA_BYTES, type PlanId } from '@twring/contracts';

/** What one plan allows (ADR-057; the approved pricing card of 2026-12-09). Pure data, no IO. */
export interface PlanRules {
  /** Voice seconds a billing period; null = no period bucket. */
  periodSeconds: number | null;
  /** Voice seconds a UTC day; null = no daily minute limit. */
  daySeconds: number | null;
  /** Listen and voice notes take from the bucket (the testers' month counts calls only). */
  countsSpeech: boolean;
  storageBytes: number;
  canBuyTopUp: boolean;
  /** The app hides the paywall (testers' month: no store charge during the promise). */
  hidesPaywall: boolean;
}

const MB = 1024 * 1024;
/** Free, trial and the testers' month keep today's quota exactly. */
const FREE_STORAGE = FILE_QUOTA_BYTES;
const PLUS_STORAGE = 1024 * MB;
const PRO_STORAGE = 5 * 1024 * MB;

export const PLAN_RULES: Readonly<Record<PlanId, Readonly<PlanRules>>> = {
  free: {
    periodSeconds: 15 * 60,
    daySeconds: null,
    countsSpeech: true,
    storageBytes: FREE_STORAGE,
    canBuyTopUp: false,
    hidesPaywall: false,
  },
  trial: {
    periodSeconds: null,
    daySeconds: 30 * 60,
    countsSpeech: true,
    storageBytes: FREE_STORAGE,
    canBuyTopUp: false,
    hidesPaywall: false,
  },
  tester: {
    periodSeconds: null,
    daySeconds: 3600,
    countsSpeech: false,
    storageBytes: FREE_STORAGE,
    canBuyTopUp: false,
    hidesPaywall: true,
  },
  plus: {
    periodSeconds: 120 * 60,
    daySeconds: null,
    countsSpeech: true,
    storageBytes: PLUS_STORAGE,
    canBuyTopUp: true,
    hidesPaywall: false,
  },
  pro: {
    periodSeconds: 250 * 60,
    daySeconds: null,
    countsSpeech: true,
    storageBytes: PRO_STORAGE,
    canBuyTopUp: true,
    hidesPaywall: false,
  },
  // The owner's own account only; never a store review login (those are preview accounts on Free).
  complimentary: {
    periodSeconds: null,
    daySeconds: null,
    countsSpeech: false,
    storageBytes: PRO_STORAGE,
    canBuyTopUp: false,
    hidesPaywall: true,
  },
};

/** Listen: 900 characters read aloud take one voice minute. */
export const LISTEN_CHARS_PER_MINUTE = 900;
/** One top-up: 100 voice minutes. */
export const TOPUP_SECONDS = 100 * 60;
export const TRIAL_DAYS = 7;

/** Voice seconds a Listen of `chars` characters takes, rounded up to the second. */
export function listenSeconds(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil((chars * 60) / LISTEN_CHARS_PER_MINUTE);
}

/** The Free bucket's period: the UTC calendar month holding `now`. */
export function freePeriod(now: Date): { key: string; startsAt: Date; endsAt: Date } {
  const startsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const endsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { key: `m:${startsAt.toISOString().slice(0, 7)}`, startsAt, endsAt };
}
