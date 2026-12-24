import type { PlanId } from '@twring/contracts';

import { nextUtcMidnight } from '../calls/daily-limits';
import { toSafeError } from '../redact';

import type { BillingAccount, BillingAccounts } from './accounts';
import { identityHash, normalizeEmail } from './identity';
import type { DebitKind, MinuteMeter, Standing } from './meter';
import { PLAN_RULES, TRIAL_DAYS } from './plans';
import type { RevenueCatSync } from './revenuecat';

/** BILLING_MODE (ADR-057): off is today's behaviour, shadow meters only, on enforces from the start. */
export type BillingMode = 'off' | 'shadow' | 'on';

export type CallAdmission =
  | {
      admitted: true;
      /** Voice seconds left when the call starts, so it is cut at the right second; absent = no cut. */
      secondsLeft?: number;
    }
  | {
      admitted: false;
      /** The plan that ran out, so the refusal can say when its minutes come back. */
      plan: PlanId;
      /** When the minutes come back; absent when only a plan or top-up brings them back. */
      resetsAt?: Date;
    };

export type TrialRefusal = 'not_new' | 'used_email' | 'used_phone' | 'not_on';
export type TrialStart =
  | { started: true; endsAt: Date }
  | {
      started: false;
      reason: TrialRefusal;
      /** With `not_new`: the plan the person is on, so the refusal names it (absent if unreadable). */
      plan?: PlanId;
      freeBlocked?: boolean;
    };

const DAY_MS = 86_400_000;

/** Thrown when a Listen or voice note is refused for voice minutes; routes map it to 429. */
export class MinutesUsedUpError extends Error {
  readonly code = 'minutes_used_up';

  constructor(
    readonly plan: PlanId,
    readonly resetsAt?: Date,
  ) {
    super('voice minutes used up');
    this.name = 'MinutesUsedUpError';
  }
}

export interface BillingServiceOptions {
  mode: BillingMode;
  /** When `on` starts enforcing (BILLING_START_AT); before it `on` behaves like `shadow`. */
  startAt?: Date;
  /** Store review logins (BILLING_PREVIEW_USERS): enforced as soon as the mode is not off. */
  previewUsers?: ReadonlySet<string>;
  meter: MinuteMeter;
  accounts: BillingAccounts;
  /** BILLING_HASH_KEY. Never logged. */
  hashKey: string;
  now?: () => Date;
  logger: { warn(fields: object, message?: string): void };
  /** Reads plans from RevenueCat; absent without REVENUECAT_SECRET_KEY (refresh and recheck no-op). */
  revenueCat?: Pick<RevenueCatSync, 'refresh'>;
}

/** Most RevenueCat reads one re-check run makes (its rate limits are far higher). */
export const RECHECK_MAX_READS = 50;
const RECHECK_EXPIRED_WINDOW_MS = 3 * 86_400_000;

/**
 * The one object routes ask before spending voice minutes (ADR-057). Checks fail open, as the daily
 * allowance does: a damaged billing file must not stop every call. Debits are never awaited.
 */
export class BillingService {
  private readonly now: () => Date;

  constructor(private readonly opts: BillingServiceOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  /** True only when limits are enforced right now (mode on, start passed), or for a store review login. */
  enforcing(userId?: string): boolean {
    if (this.opts.mode === 'off') return false;
    if (userId !== undefined && this.opts.previewUsers?.has(userId) === true) return true;
    return (
      this.opts.mode === 'on' &&
      this.opts.startAt !== undefined &&
      this.now().getTime() >= this.opts.startAt.getTime()
    );
  }

  /** The person's plan and minutes; with `email`, a first sight keeps its keyed hash. */
  async standing(userId: string, email?: string): Promise<Standing> {
    if (email !== undefined) {
      await this.opts.accounts.ensure(
        userId,
        identityHash(this.opts.hashKey, 'email', normalizeEmail(email)),
      );
    }
    return this.opts.meter.standing(userId);
  }

  /** Whether the person could start a trial now (ignoring the phone, which only the app knows). */
  async trialAvailable(userId: string, email?: string): Promise<boolean> {
    const emailHash = this.emailHash(email);
    const refusal = await this.trialRefusal(userId, emailHash);
    return refusal === undefined;
  }

  /**
   * Starts the one 7-day trial (card): only while enforcing for this person, for a new account,
   * and when neither the normalized email nor the phone had a trial before (even on a deleted
   * account). Both trial claims are taken only when the trial starts.
   */
  async startTrial(
    userId: string,
    email: string | undefined,
    deviceId: string,
  ): Promise<TrialStart> {
    // The request carries the phone id, so it records the phone's free minutes as a ring
    // registration does: a second account there that never registered for rings (Android sends
    // that only with notifications on) gets no free minutes either. It can only block this account.
    await this.registerDevice(userId, deviceId);
    const emailHash = this.emailHash(email);
    const refusal = await this.trialRefusal(userId, emailHash);
    if (refusal === 'not_new')
      return { started: false, reason: refusal, ...(await this.planOf(userId)) };
    if (refusal !== undefined) return { started: false, reason: refusal };
    const deviceHash = identityHash(this.opts.hashKey, 'device', deviceId);
    const { accounts } = this.opts;
    // A phone whose free minutes another account holds is that person's phone: no trial for a
    // second account there either (store review logins are never blocked).
    const preview = this.opts.previewUsers?.has(userId) === true;
    if (
      !(await accounts.claimFree(deviceHash, 'trial_device', userId)) ||
      (!preview && !(await accounts.claimFree(deviceHash, 'free_device', userId)))
    ) {
      return { started: false, reason: 'used_phone' };
    }
    if (emailHash !== undefined && !(await accounts.claim(emailHash, 'trial_email', userId))) {
      return { started: false, reason: 'used_email' };
    }
    if (!(await accounts.claim(deviceHash, 'trial_device', userId))) {
      return { started: false, reason: 'used_phone' };
    }
    // The trial's phone is this account's: it holds the phone's free minutes too, even when the
    // phone never registered for rings (Android sends that only with notifications on).
    if (!preview) await accounts.claim(deviceHash, 'free_device', userId);
    const at = this.now();
    await accounts.update(userId, (a) => ({ ...a, trial_started_at: at.toISOString() }));
    return { started: true, endsAt: new Date(at.getTime() + TRIAL_DAYS * DAY_MS) };
  }

  private async planOf(userId: string): Promise<{ plan?: PlanId; freeBlocked?: boolean }> {
    try {
      const { plan } = await this.opts.meter.standing(userId);
      return { plan: plan.id, ...(plan.freeBlocked === true && { freeBlocked: true }) };
    } catch {
      return {};
    }
  }

  private emailHash(email: string | undefined): string | undefined {
    return email === undefined
      ? undefined
      : identityHash(this.opts.hashKey, 'email', normalizeEmail(email));
  }

  private async trialRefusal(
    userId: string,
    emailHash: string | undefined,
  ): Promise<TrialRefusal | undefined> {
    if (!this.enforcing(userId)) return 'not_on';
    const account = await this.opts.accounts.ensure(userId, emailHash);
    const { startAt } = this.opts;
    if (
      account.existing ||
      account.trial_started_at !== undefined ||
      (startAt !== undefined && Date.parse(account.first_seen_at) < startAt.getTime())
    ) {
      return 'not_new';
    }
    // A second account on a phone that already has a free account (store review logins never are).
    if (account.free_blocked === true && this.opts.previewUsers?.has(userId) !== true) {
      return 'used_phone';
    }
    if (
      emailHash !== undefined &&
      !(await this.opts.accounts.claimFree(emailHash, 'trial_email', userId))
    ) {
      return 'used_email';
    }
    return undefined;
  }

  /**
   * One free account per phone (card): the first account seen on a phone holds its free minutes;
   * a later different account there gets a 0-second Free bucket (it can still subscribe, and
   * bought top-up still works). Store review logins, existing (pre-launch), complimentary and
   * current tester accounts are never blocked, nor is an account that holds a phone of its own.
   * Recorded in shadow too (shadow never refuses). Never throws: a failure is logged.
   */
  async registerDevice(userId: string, deviceId: string): Promise<{ freeBlocked: boolean }> {
    if (this.opts.mode === 'off' || this.opts.previewUsers?.has(userId) === true) {
      return { freeBlocked: false };
    }
    try {
      const { accounts } = this.opts;
      const account = await accounts.ensure(userId);
      // Existing (owner, 2026-12-09), tester (while the month lasts) and complimentary accounts are
      // never blocked, but a phone they were first on is still theirs, so a later account there
      // gets no free minutes.
      const exempt =
        account.existing ||
        (account.tester_until !== undefined &&
          Date.parse(account.tester_until) > this.now().getTime()) ||
        (await this.opts.meter.standing(userId)).plan.id === 'complimentary';
      const hash = identityHash(this.opts.hashKey, 'device', deviceId);
      // `claim` takes the phone only when nobody else holds it, never another account's phone. An
      // account that holds a phone of its own (one sign-in on a spouse's phone) is not blocked
      // (owner, 2026-12-09), whichever of the two phones it was seen on first.
      const ownsPhone =
        (await accounts.claim(hash, 'free_device', userId)) ||
        (await accounts.holdsAny(userId, 'free_device'));
      if (ownsPhone || exempt) {
        // A block from before it had a phone of its own, or from before the backfill, is lifted.
        if (account.free_blocked === true && (ownsPhone || account.existing)) {
          await accounts.update(userId, (a) => {
            const next = { ...a };
            delete next.free_blocked;
            return next;
          });
        }
        return { freeBlocked: false };
      }
      if (account.free_blocked !== true) {
        await accounts.update(userId, (a) => ({ ...a, free_blocked: true }));
      }
      return { freeBlocked: true };
    } catch (error) {
      this.opts.logger.warn(
        { event: 'billing_device_failed', err: toSafeError(error) },
        'could not record the phone for free minutes',
      );
      return { freeBlocked: false };
    }
  }

  /** Whether a new call may start, and how long it may run. Always admits when not enforcing. */
  admitCall(userId: string): Promise<CallAdmission> {
    return this.admit(userId, 'call');
  }

  /**
   * Whether a Listen or voice note may run. As for calls, except a plan whose bucket counts calls
   * only (the testers' month, complimentary) always admits speech.
   */
  admitSpeech(userId: string): Promise<CallAdmission> {
    return this.admit(userId, 'speech');
  }

  private async admit(userId: string, kind: 'call' | 'speech'): Promise<CallAdmission> {
    if (!this.enforcing(userId)) return { admitted: true };
    try {
      const standing = await this.opts.meter.standing(userId);
      if (standing.secondsLeft === null) return { admitted: true };
      if (kind === 'speech' && !PLAN_RULES[standing.plan.id].countsSpeech) {
        return { admitted: true };
      }
      if (standing.secondsLeft < 1) {
        const resetsAt = refusalResetsAt(standing, this.now());
        return {
          admitted: false,
          plan: standing.plan.id,
          ...(resetsAt !== undefined && { resetsAt }),
        };
      }
      return { admitted: true, secondsLeft: standing.secondsLeft };
    } catch (error) {
      this.opts.logger.warn(
        { event: 'billing_unavailable', err: toSafeError(error) },
        'billing could not be checked; admitted',
      );
      return { admitted: true };
    }
  }

  async canSpend(userId: string): Promise<boolean> {
    return (await this.admitCall(userId)).admitted;
  }

  /** No minutes, no rings (card): true only when enforcing and nothing is left. */
  async noMinutes(userId: string): Promise<boolean> {
    return !(await this.canSpend(userId));
  }

  /**
   * The person's file storage allowance while their plan is enforced; undefined otherwise (and when
   * billing cannot be read), so the store keeps today's quota. Downgrading never deletes files.
   */
  async storageBytes(userId: string): Promise<number | undefined> {
    if (!this.enforcing(userId)) return undefined;
    try {
      const standing = await this.opts.meter.standing(userId);
      return PLAN_RULES[standing.plan.id].storageBytes;
    } catch (error) {
      this.opts.logger.warn(
        { event: 'billing_unavailable', err: toSafeError(error) },
        'billing could not be checked; default storage quota',
      );
      return undefined;
    }
  }

  /**
   * Reads the person's plan from RevenueCat now (the app calls this after a purchase, so it never
   * waits for a webhook). Creates the billing row first, so a brand-new buyer is known. False when
   * RevenueCat is not configured; throws when the read fails.
   */
  async refreshPlan(userId: string, email?: string): Promise<boolean> {
    if (this.opts.revenueCat === undefined) return false;
    await this.opts.accounts.ensure(userId, this.emailHash(email));
    // Marked first and cleared by a successful read, so a failed read (and a purchase webhook
    // that also went missing) is picked up by the hourly re-check.
    await this.opts.accounts.update(userId, (a) => ({ ...a, plan_check_due: true }));
    return (await this.opts.revenueCat.refresh(userId)) === 'updated';
  }

  /**
   * Catches missed webhooks: re-reads accounts whose app-asked refresh failed (first), and those
   * whose store plan ended less than 3 days ago or was last checked more than `maxAgeMs` ago,
   * oldest check first, at most 50 a run. Returns how many
   * were read. A failed read is logged and the run goes on.
   */
  async recheckStale(maxAgeMs: number): Promise<number> {
    const sync = this.opts.revenueCat;
    if (sync === undefined) return 0;
    const now = this.now().getTime();
    const due = (await this.opts.accounts.list())
      .filter((account) => {
        if (account.plan_check_due === true) return true;
        const ent = account.entitlement;
        if (ent === undefined) return false;
        const expires = Date.parse(ent.expires_at);
        const ended = expires <= now && now - expires < RECHECK_EXPIRED_WINDOW_MS;
        return ended || now - Date.parse(ent.checked_at) > maxAgeMs;
      })
      .sort((a, b) => checkedAt(a) - checkedAt(b))
      .slice(0, RECHECK_MAX_READS);
    for (const account of due) {
      try {
        await sync.refresh(account.user_id);
      } catch (error) {
        this.opts.logger.warn(
          { event: 'revenuecat_recheck_failed', err: toSafeError(error) },
          'could not re-read a plan',
        );
      }
    }
    return due.length;
  }

  /** The person's billing row, if they have one (founding offer, store of the subscription). */
  account(userId: string): Promise<BillingAccount | undefined> {
    return this.opts.accounts.get(userId);
  }

  /** Delete my data: the billing account and minute rows go; hashed claims stay, unnamed. */
  async deleteAllForUser(userId: string): Promise<void> {
    await this.opts.accounts.erase(userId);
    await this.opts.meter.deleteAllForUser(userId);
  }

  /**
   * Takes spent seconds off the person's minutes, in shadow too (so reports show real use). Never
   * throws or rejects, and callers do not await it on the request path: a failure is logged as
   * `billing_debit_failed`. The promise lets a graceful shutdown wait for the write to land.
   */
  debit(userId: string, seconds: number, kind: DebitKind, at?: Date): Promise<void> {
    if (this.opts.mode === 'off') return Promise.resolve();
    return this.opts.meter.debit(userId, seconds, kind, at).catch((error: unknown) => {
      this.opts.logger.warn(
        { event: 'billing_debit_failed', kind, err: toSafeError(error) },
        'could not debit voice minutes',
      );
    });
  }
}

/**
 * When a refused person's minutes come back. Trial: next UTC midnight, or the trial's end if sooner
 * (Free then applies). Testers: next UTC midnight. Free, Plus, Pro: the period end.
 */
function refusalResetsAt(standing: Standing, now: Date): Date | undefined {
  const { plan } = standing;
  switch (plan.id) {
    case 'trial': {
      const midnight = nextUtcMidnight(now);
      return plan.trialEndsAt !== undefined && plan.trialEndsAt < midnight
        ? plan.trialEndsAt
        : midnight;
    }
    case 'tester':
      return nextUtcMidnight(now);
    case 'free':
      // A blocked Free (second account on a phone) has no minutes to come back: offer a plan.
      return plan.freeBlocked === true ? undefined : plan.period?.endsAt;
    case 'plus':
    case 'pro':
      return plan.period?.endsAt;
    case 'complimentary':
      return undefined;
  }
}

/** When the plan was last read; a pending check sorts first. */
function checkedAt(account: BillingAccount): number {
  if (account.plan_check_due === true || account.entitlement === undefined) return 0;
  return Date.parse(account.entitlement.checked_at);
}
