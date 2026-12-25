import { createHash } from 'node:crypto';

import { z } from 'zod';

import { MemoryCollection, type Collection } from '../store/collection';

/** How many top-up transaction ids an account remembers, so a replayed receipt credits once. */
export const MAX_CREDITED_TRANSACTIONS = 200;

/** A store subscription the gateway has checked with Apple or Google (ADR-057). */
export const entitlementSchema = z.object({
  plan: z.enum(['plus', 'pro']),
  product_id: z.string().min(1).max(200),
  store: z.enum(['app_store', 'play_store']),
  period_started_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  founding_product: z.boolean(),
  checked_at: z.iso.datetime(),
});
export type Entitlement = z.infer<typeof entitlementSchema>;

/** One row per user in `billing-accounts.json`. Deleted with the account. */
export const billingAccountSchema = z.object({
  user_id: z.string().min(1),
  email_hash: z.string().min(1).optional(),
  first_seen_at: z.iso.datetime(),
  existing: z.boolean(),
  trial_started_at: z.iso.datetime().optional(),
  tester_until: z.iso.datetime().optional(),
  /** A later account on a phone whose free minutes another account holds: Free gets 0 seconds. */
  free_blocked: z.boolean().optional(),
  founding: z.boolean(),
  /** Bought minutes, in seconds. They never expire. */
  topup_seconds: z.number().int().nonnegative(),
  entitlement: entitlementSchema.optional(),
  /** Set when an app-asked plan refresh failed; the hourly re-check reads the person again. */
  plan_check_due: z.boolean().optional(),
  credited_transactions: z.array(z.string().max(200)).max(MAX_CREDITED_TRANSACTIONS),
  /** Refunded top-up transactions: their minutes were taken back and are never credited again. */
  refunded_transactions: z.array(z.string().max(200)).max(MAX_CREDITED_TRANSACTIONS).optional(),
  updated_at: z.iso.datetime(),
});
export type BillingAccount = z.infer<typeof billingAccountSchema>;

export const claimKindSchema = z.enum([
  'trial_email',
  'trial_device',
  'free_device',
  'existing_email',
  'founding_email',
]);
export type ClaimKind = z.infer<typeof claimKindSchema>;

/**
 * One row per (hash, kind) in `billing-claims.json`. Kept after account deletion so one person
 * gets one trial however often they sign up again; deletion clears `user_id`, leaving only the
 * keyed hash.
 */
export const claimSchema = z.object({
  hash: z.string().min(1),
  kind: claimKindSchema,
  user_id: z.string().min(1).optional(),
  at: z.iso.datetime(),
});
export type Claim = z.infer<typeof claimSchema>;

/**
 * One row per top-up a deleted account had used, in `billing-spent-topups.json`: the store still
 * lists the purchase, and it must not be credited again to whoever holds it next. Names no person.
 */
export const spentTopupSchema = z.object({ hash: z.string().min(1), at: z.iso.datetime() });
export type SpentTopup = z.infer<typeof spentTopupSchema>;

const spentHash = (transactionId: string) =>
  createHash('sha256').update(transactionId).digest('hex');

/** Thrown by `update` when the user has no billing account yet. */
export class BillingAccountMissingError extends Error {
  readonly code = 'billing_account_missing';

  constructor() {
    super('billing account does not exist');
    this.name = 'BillingAccountMissingError';
  }
}

/** Billing state per user, and the hashed claims that make trials and free minutes one per person. */
export class BillingAccounts {
  constructor(
    private readonly accounts: Collection<BillingAccount>,
    private readonly claims: Collection<Claim>,
    private readonly now: () => Date,
    private readonly spent: Collection<SpentTopup> = new MemoryCollection<SpentTopup>(),
  ) {}

  async get(userId: string): Promise<BillingAccount | undefined> {
    return (await this.accounts.read()).find((account) => account.user_id === userId);
  }

  async list(): Promise<readonly BillingAccount[]> {
    return this.accounts.read();
  }

  /**
   * Returns the user's account, creating it on first sight. An account first made without an email
   * (a call debit, an admission check) takes the first email hash it is given; a later email hash
   * never replaces the first. When the email hash is taken, a founding list or existing-user
   * backfill claim for it marks the account founding or existing (Task 2.4).
   */
  async ensure(userId: string, emailHash?: string): Promise<BillingAccount> {
    const marks =
      emailHash === undefined
        ? {}
        : {
            ...((await this.hasClaim(emailHash, 'founding_email')) ? { founding: true } : {}),
            ...((await this.hasClaim(emailHash, 'existing_email')) ? { existing: true } : {}),
          };
    return this.accounts.update((items) => {
      const index = items.findIndex((account) => account.user_id === userId);
      const found = items[index];
      if (found !== undefined) {
        if (emailHash === undefined || found.email_hash !== undefined)
          return { items, result: found };
        const filled: BillingAccount = {
          ...found,
          ...marks,
          email_hash: emailHash,
          updated_at: this.now().toISOString(),
        };
        const next = items.slice();
        next[index] = filled;
        return { items: next, result: filled };
      }
      const at = this.now().toISOString();
      const created: BillingAccount = {
        user_id: userId,
        ...(emailHash === undefined ? {} : { email_hash: emailHash }),
        first_seen_at: at,
        existing: false,
        founding: false,
        ...marks,
        topup_seconds: 0,
        credited_transactions: [],
        updated_at: at,
      };
      return { items: [...items, created], result: created };
    });
  }

  /**
   * Applies `change` to a copy of the user's account under the store lock. The result is validated
   * before it is saved, so a bad change throws and leaves the stored row as it was.
   */
  update(
    userId: string,
    change: (account: BillingAccount) => BillingAccount,
  ): Promise<BillingAccount> {
    return this.accounts.update((items) => {
      const index = items.findIndex((account) => account.user_id === userId);
      if (index === -1) throw new BillingAccountMissingError();
      // The change gets a copy, so one that edits the row in place and then fails (or whose save
      // fails) cannot alter the stored row.
      const changed = billingAccountSchema.parse({
        ...change(structuredClone(items[index]!)),
        updated_at: this.now().toISOString(),
      });
      if (changed.user_id !== userId) throw new Error('billing account update changed user_id');
      const next = items.slice();
      next[index] = changed;
      return { items: next, result: changed };
    });
  }

  async hasClaim(hash: string, kind: ClaimKind): Promise<boolean> {
    return (await this.claims.read()).some((claim) => claim.hash === hash && claim.kind === kind);
  }

  /** True when `userId` holds at least one claim of `kind` (for example a phone of its own). */
  async holdsAny(userId: string, kind: ClaimKind): Promise<boolean> {
    return (await this.claims.read()).some(
      (claim) => claim.user_id === userId && claim.kind === kind,
    );
  }

  /** True when nobody else holds `kind` for `hash` (a deleted account's claim counts as someone else). */
  async claimFree(hash: string, kind: ClaimKind, userId: string): Promise<boolean> {
    const found = (await this.claims.read()).find(
      (claim) => claim.hash === hash && claim.kind === kind,
    );
    return found === undefined || found.user_id === userId;
  }

  /**
   * Records that `hash` has used `kind`. False when someone else already holds it, including a
   * deleted account (whose claim no longer names a user); true when it is new or already this
   * user's.
   */
  claim(hash: string, kind: ClaimKind, userId?: string): Promise<boolean> {
    return this.claims.update((items) => {
      const found = items.find((claim) => claim.hash === hash && claim.kind === kind);
      if (found !== undefined) return { items, result: found.user_id === userId };
      const created: Claim = {
        hash,
        kind,
        ...(userId === undefined ? {} : { user_id: userId }),
        at: this.now().toISOString(),
      };
      return { items: [...items, created], result: true };
    });
  }

  /** Which of these store transactions a since deleted account had credited or refunded. */
  async spentTopups(transactionIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (transactionIds.length === 0) return new Set();
    const hashes = new Set((await this.spent.read()).map((row) => row.hash));
    return new Set(transactionIds.filter((id) => hashes.has(spentHash(id))));
  }

  /**
   * Deletes the user's account row and clears their id from claims; the claim hashes stay, and so
   * do the hashes of its top-ups, written first so a failure in between never frees them.
   */
  async erase(userId: string): Promise<void> {
    await this.keepSpent(await this.get(userId));
    const removed = await this.accounts.update((items) => ({
      items: items.filter((account) => account.user_id !== userId),
      result: items.find((account) => account.user_id === userId),
    }));
    // A top-up credited since the first read.
    await this.keepSpent(removed);
    await this.claims.update((items) => ({
      items: items.map((claim) => {
        if (claim.user_id !== userId) return claim;
        return { hash: claim.hash, kind: claim.kind, at: claim.at };
      }),
      result: undefined,
    }));
  }

  /** Never trimmed: the store's message about a purchase can be sent again at any time. */
  private async keepSpent(account: BillingAccount | undefined): Promise<void> {
    const ids = [
      ...(account?.credited_transactions ?? []),
      ...(account?.refunded_transactions ?? []),
    ];
    if (ids.length === 0) return;
    const at = this.now().toISOString();
    await this.spent.update((items) => {
      const kept = new Set(items.map((row) => row.hash));
      const fresh = [...new Set(ids.map(spentHash))].filter((hash) => !kept.has(hash));
      return { items: [...items, ...fresh.map((hash) => ({ hash, at }))], result: undefined };
    });
  }
}
