import { z } from 'zod';

import {
  MAX_CREDITED_TRANSACTIONS,
  type BillingAccount,
  type BillingAccounts,
  type Entitlement,
} from './accounts';
import { productFor } from './products';

const idText = z.string().max(200);

/**
 * One RevenueCat webhook event (Rule 6). Only the fields Twring reads; RevenueCat marks several as
 * present but possibly null, and TRANSFER has no `app_user_id` (it names both sides instead).
 */
export const revenueCatEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(64),
  app_user_id: idText.nullish(),
  original_app_user_id: idText.nullish(),
  aliases: z.array(idText).max(50).nullish(),
  transferred_from: z.array(idText).max(50).nullish(),
  transferred_to: z.array(idText).max(50).nullish(),
  product_id: idText.nullish(),
  transaction_id: idText.nullish(),
  /** SANDBOX or PRODUCTION; absent on some TRANSFER events. */
  environment: z.string().max(32).nullish(),
  store: z.string().max(32).nullish(),
  event_timestamp_ms: z.number().int().nullish(),
});
export type RevenueCatEvent = z.infer<typeof revenueCatEventSchema>;

export const revenueCatWebhookSchema = z.object({
  api_version: z.string().max(16),
  event: revenueCatEventSchema,
});

const dateText = z.string().max(64);

/** `GET /v1/subscribers/{id}`, only the parts Twring reads (Rule 6). */
const subscriberAnswerSchema = z.object({
  subscriber: z.object({
    entitlements: z
      .record(
        idText,
        z.object({
          expires_date: dateText.nullish(),
          grace_period_expires_date: dateText.nullish(),
          product_identifier: idText,
          purchase_date: dateText,
        }),
      )
      .default({}),
    subscriptions: z
      .record(
        idText,
        z.object({
          store: z.string().max(32),
          purchase_date: dateText.nullish(),
          expires_date: dateText.nullish(),
          grace_period_expires_date: dateText.nullish(),
          is_sandbox: z.boolean().nullish(),
        }),
      )
      .default({}),
    non_subscriptions: z
      .record(
        idText,
        z
          .array(
            z.object({
              id: idText.nullish(),
              is_sandbox: z.boolean().nullish(),
              store: z.string().max(32).nullish(),
              store_transaction_id: idText.nullish(),
              purchase_date: dateText.nullish(),
            }),
          )
          .max(1000),
      )
      .default({}),
  }),
});
export type SubscriberTruth = z.infer<typeof subscriberAnswerSchema>['subscriber'];
export type FetchSubscriber = (appUserId: string) => Promise<SubscriberTruth>;

/** A RevenueCat read that failed; `code` is safe to log. */
export class RevenueCatError extends Error {
  constructor(
    readonly code:
      | 'revenuecat_http_error'
      | 'revenuecat_rate_limited'
      | 'revenuecat_bad_answer'
      | 'revenuecat_unreachable'
      | 'revenuecat_topup_unconfirmed',
    readonly status?: number,
  ) {
    super(code);
    this.name = 'RevenueCatError';
  }
}

const REVENUECAT_API = 'https://api.revenuecat.com/v1/subscribers/';
/**
 * How far back a refresh looks for a paid top-up whose webhook never came. Older purchases are
 * left alone: the account remembers only its latest credited transactions.
 */
const MISSED_TOPUP_WINDOW_MS = 30 * 86_400_000;
const READ_TIMEOUT_MS = 10_000;

/**
 * Reads one customer with the secret key. RevenueCat creates an unknown id on read (201), so
 * callers ask only about Twring users. No X-Platform header: a lookup must not touch last_seen.
 */
export async function fetchSubscriber(
  appUserId: string,
  opts: { secretKey: string; fetch?: typeof fetch; timeoutMs?: number },
): Promise<SubscriberTruth> {
  const doFetch = opts.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${REVENUECAT_API}${encodeURIComponent(appUserId)}`, {
      headers: { authorization: `Bearer ${opts.secretKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? READ_TIMEOUT_MS),
    });
  } catch {
    throw new RevenueCatError('revenuecat_unreachable');
  }
  if (response.status === 429) throw new RevenueCatError('revenuecat_rate_limited', 429);
  if (response.status !== 200 && response.status !== 201) {
    throw new RevenueCatError('revenuecat_http_error', response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new RevenueCatError('revenuecat_bad_answer', response.status);
  }
  const parsed = subscriberAnswerSchema.safeParse(body);
  if (!parsed.success) throw new RevenueCatError('revenuecat_bad_answer', response.status);
  return parsed.data.subscriber;
}

/** Supabase user ids are UUIDs; anything else (`$RCAnonymousID:...`, TEST ids) is not a Twring user. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isTwringUserId = (id: string): boolean => UUID.test(id);

function isoOrUndefined(text: string | null | undefined): number | undefined {
  if (text === null || text === undefined) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * The plan RevenueCat says is active now: an entitlement whose end (or grace period end) is in the
 * future, backed by an App Store or Play subscription. Pro wins over Plus. An entitlement with no
 * end (lifetime or promotional) is not a Twring product and is skipped. Without `acceptSandbox`, a
 * sandbox subscription never counts, so a later production event cannot let one through.
 */
export function entitlementFrom(
  truth: SubscriberTruth,
  now: Date,
  acceptSandbox: boolean,
): Omit<Entitlement, 'checked_at'> | undefined {
  let best: Omit<Entitlement, 'checked_at'> | undefined;
  for (const [key, ent] of Object.entries(truth.entitlements)) {
    const product = productFor(ent.product_identifier);
    const plan =
      key === 'plus' || key === 'pro'
        ? key
        : product?.kind === 'subscription'
          ? product.plan
          : undefined;
    if (plan === undefined) continue;
    const expires = isoOrUndefined(ent.expires_date);
    const grace = isoOrUndefined(ent.grace_period_expires_date);
    const started = isoOrUndefined(ent.purchase_date);
    if (expires === undefined || started === undefined) continue;
    const ends = Math.max(expires, grace ?? 0);
    if (ends <= now.getTime()) continue;
    // Play keys subscriptions by the subscription id, with or without the base plan.
    const sub =
      truth.subscriptions[ent.product_identifier] ??
      truth.subscriptions[ent.product_identifier.split(':')[0]!];
    if (sub === undefined) continue;
    if (sub.is_sandbox === true && !acceptSandbox) continue;
    const store = sub.store.toLowerCase();
    if (store !== 'app_store' && store !== 'play_store') continue;
    const found: Omit<Entitlement, 'checked_at'> = {
      plan,
      product_id: ent.product_identifier,
      store,
      period_started_at: new Date(started).toISOString(),
      expires_at: new Date(ends).toISOString(),
      founding_product: product?.kind === 'subscription' && product.founding,
    };
    if (
      best === undefined ||
      (found.plan === 'pro' && best.plan === 'plus') ||
      (found.plan === best.plan && found.expires_at > best.expires_at)
    ) {
      best = found;
    }
  }
  return best;
}

/** Event types after which the plan is read again; any other type changes nothing. */
const REREAD_TYPES: ReadonlySet<string> = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'PRODUCT_CHANGE',
  'CANCELLATION',
  'UNCANCELLATION',
  'EXPIRATION',
  'BILLING_ISSUE',
  'SUBSCRIPTION_PAUSED',
  'SUBSCRIPTION_EXTENDED',
  'REFUND_REVERSED',
  'TEMPORARY_ENTITLEMENT_GRANT',
]);

export type ApplyOutcome = 'applied' | 'ignored' | 'unknown_user';

export interface RevenueCatSyncOptions {
  accounts: BillingAccounts;
  fetchSubscriber: FetchSubscriber;
  /** REVENUECAT_ACCEPT_SANDBOX, or a store review login (BILLING_PREVIEW_USERS). */
  acceptSandbox: (userId: string) => boolean;
  now?: () => Date;
  logger: {
    info(fields: object, message?: string): void;
    warn(fields: object, message?: string): void;
  };
}

/**
 * Keeps each account's store plan equal to RevenueCat's current answer (ADR-057). Events only say
 * "look again": the plan comes from the REST read, so duplicate and out-of-order events are
 * harmless. Only top-ups are credited from an event, once per store transaction.
 */
export class RevenueCatSync {
  private readonly now: () => Date;

  constructor(private readonly opts: RevenueCatSyncOptions) {
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Reads the person again and stores the active plan, or removes it. Only for people with a
   * billing account: RevenueCat creates any id it is asked about, so a stray id must not reach it.
   */
  async refresh(userId: string): Promise<'updated' | 'unknown'> {
    const account = await this.opts.accounts.get(userId);
    if (account === undefined) return 'unknown';
    const truth = await this.opts.fetchSubscriber(userId);
    const found = entitlementFrom(truth, this.now(), this.opts.acceptSandbox(userId));
    const checkedAt = this.now().toISOString();
    const missed = await this.notCreditedElsewhere(userId, this.paidTopups(truth, userId));
    await this.opts.accounts.update(userId, (a) => {
      let next = { ...a };
      delete next.plan_check_due;
      if (found === undefined) delete next.entitlement;
      else next.entitlement = { ...found, checked_at: checkedAt };
      // A top-up whose webhook never came is credited here, under the same lock and once-only
      // rule as the webhook path.
      for (const { transactionId, seconds } of missed) {
        next = addTopupOnce(next, transactionId, seconds);
      }
      return next;
    });
    if (found?.founding_product === true && !account.founding) {
      // Allowed (the store sold it), but the owner should know: founding is by invitation.
      this.opts.logger.warn(
        { event: 'founding_mismatch' },
        'founding product on a non-founding account',
      );
    }
    return 'updated';
  }

  /**
   * Recent top-ups RevenueCat lists with a store transaction id (the same id the webhook carries),
   * production only unless sandbox is accepted for this person.
   */
  private paidTopups(
    truth: SubscriberTruth,
    userId: string,
  ): { transactionId: string; seconds: number }[] {
    const acceptSandbox = this.opts.acceptSandbox(userId);
    const since = this.now().getTime() - MISSED_TOPUP_WINDOW_MS;
    const found: { transactionId: string; seconds: number }[] = [];
    for (const [productId, purchases] of Object.entries(truth.non_subscriptions)) {
      const product = productFor(productId);
      if (product?.kind !== 'topup') continue;
      for (const purchase of purchases) {
        if (purchase.is_sandbox === true && !acceptSandbox) continue;
        const transactionId = purchase.store_transaction_id;
        if (typeof transactionId !== 'string' || transactionId === '') continue;
        const boughtAt = isoOrUndefined(purchase.purchase_date);
        if (boughtAt === undefined || boughtAt < since) continue;
        found.push({ transactionId, seconds: product.seconds });
      }
    }
    return found;
  }

  /**
   * Leaves out purchases another account was already credited (or refunded) for: a restore on a
   * second account moves the purchase list there, and its minutes must not count twice. The same
   * goes for purchases an account had used before it was deleted.
   */
  private async notCreditedElsewhere<T extends { transactionId: string }>(
    userId: string,
    purchases: T[],
  ): Promise<T[]> {
    if (purchases.length === 0) return purchases;
    const used = new Set(
      await this.opts.accounts.spentTopups(purchases.map(({ transactionId }) => transactionId)),
    );
    for (const other of await this.opts.accounts.list()) {
      if (other.user_id === userId) continue;
      for (const id of other.credited_transactions) used.add(id);
      for (const id of other.refunded_transactions ?? []) used.add(id);
    }
    return purchases.filter(({ transactionId }) => !used.has(transactionId));
  }

  async apply(event: RevenueCatEvent): Promise<ApplyOutcome> {
    if (event.type === 'TRANSFER') return this.transfer(event);
    const userId = event.app_user_id;
    if (userId === null || userId === undefined || !isTwringUserId(userId)) return 'unknown_user';
    const product =
      event.product_id === null || event.product_id === undefined
        ? undefined
        : productFor(event.product_id);
    const buysTopup =
      product?.kind === 'topup' &&
      (event.type === 'NON_RENEWING_PURCHASE' || event.type === 'INITIAL_PURCHASE');
    if (buysTopup) {
      // A top-up can arrive before anything made the buyer's billing row, and nothing re-reads
      // top-ups later, so the row is made here. The REST check below proves the purchase is real.
      await this.opts.accounts.ensure(userId);
    } else if ((await this.opts.accounts.get(userId)) === undefined) {
      return 'unknown_user';
    }
    if (product?.kind === 'topup') {
      if (buysTopup) {
        return this.creditTopup(userId, event.product_id!, event.transaction_id, product.seconds);
      }
      if (event.type === 'CANCELLATION') {
        return this.takeBackTopup(userId, event.transaction_id, product.seconds);
      }
      return 'ignored';
    }
    if (!REREAD_TYPES.has(event.type)) return 'ignored';
    await this.refresh(userId);
    return 'applied';
  }

  /** Sent for the destination only: both sides are read again, so the old account loses the plan. */
  private async transfer(event: RevenueCatEvent): Promise<ApplyOutcome> {
    const ids = [...new Set([...(event.transferred_to ?? []), ...(event.transferred_from ?? [])])];
    let known = false;
    for (const id of ids) {
      if (!isTwringUserId(id)) continue;
      if ((await this.refresh(id)) === 'updated') known = true;
    }
    return known ? 'applied' : 'unknown_user';
  }

  /**
   * Adds a top-up once per store transaction. The purchase must show in RevenueCat's answer first
   * (a production purchase, unless sandbox is accepted for this person); if it does not yet, the
   * webhook fails and RevenueCat delivers it again. The check and the credit run under the
   * account store's lock, so two deliveries at once credit once.
   */
  private async creditTopup(
    userId: string,
    productId: string,
    transactionId: string | null | undefined,
    seconds: number,
  ): Promise<ApplyOutcome> {
    if (transactionId === null || transactionId === undefined || transactionId === '') {
      this.opts.logger.warn({ event: 'revenuecat_topup_no_transaction' }, 'top-up without an id');
      return 'ignored';
    }
    const account = await this.opts.accounts.get(userId);
    if (account?.credited_transactions.includes(transactionId) === true) return 'applied';
    if (account?.refunded_transactions?.includes(transactionId) === true) return 'applied';
    if ((await this.opts.accounts.spentTopups([transactionId])).size > 0) return 'applied';
    const truth = await this.opts.fetchSubscriber(userId);
    const acceptSandbox = this.opts.acceptSandbox(userId);
    const purchases = (truth.non_subscriptions[productId] ?? []).filter(
      (purchase) => acceptSandbox || purchase.is_sandbox !== true,
    );
    // RevenueCat may list a purchase without its store id. Then an untagged purchase counts only
    // when there are more of them than credited transactions it cannot already account for, so an
    // earlier top-up never confirms a later one.
    const tagged = new Set(
      purchases.flatMap((purchase) =>
        typeof purchase.store_transaction_id === 'string' ? [purchase.store_transaction_id] : [],
      ),
    );
    const untagged = purchases.length - tagged.size;
    const creditedUntagged = (account?.credited_transactions ?? []).filter(
      (id) => !tagged.has(id),
    ).length;
    const confirmed = tagged.has(transactionId) || untagged > creditedUntagged;
    if (!confirmed) throw new RevenueCatError('revenuecat_topup_unconfirmed');
    await this.opts.accounts.update(userId, (a) => addTopupOnce(a, transactionId, seconds));
    return 'applied';
  }
  /**
   * A refunded top-up (RevenueCat sends a CANCELLATION for it) takes its minutes back, once per
   * store transaction, as far as the balance goes (never below zero: minutes already spent are not
   * charged again). The transaction is remembered, so a refund that arrives before its purchase
   * stops the later credit. Runs under the account store's lock.
   */
  private async takeBackTopup(
    userId: string,
    transactionId: string | null | undefined,
    seconds: number,
  ): Promise<ApplyOutcome> {
    if (transactionId === null || transactionId === undefined || transactionId === '') {
      this.opts.logger.warn({ event: 'revenuecat_topup_no_transaction' }, 'refund without an id');
      return 'ignored';
    }
    let takenBack: number | undefined;
    await this.opts.accounts.update(userId, (a) => {
      const refunded = a.refunded_transactions ?? [];
      if (refunded.includes(transactionId)) return a;
      const credited = a.credited_transactions.includes(transactionId);
      takenBack = credited ? Math.min(seconds, a.topup_seconds) : 0;
      return {
        ...a,
        topup_seconds: a.topup_seconds - takenBack,
        refunded_transactions: [...refunded, transactionId].slice(-MAX_CREDITED_TRANSACTIONS),
      };
    });
    if (takenBack !== undefined) {
      this.opts.logger.warn(
        { event: 'revenuecat_topup_refunded', taken_back_s: takenBack },
        'a top-up was refunded',
      );
    }
    return 'applied';
  }
}

/** Adds a top-up's seconds unless its transaction was already credited or refunded. */
function addTopupOnce(a: BillingAccount, transactionId: string, seconds: number): BillingAccount {
  if (a.credited_transactions.includes(transactionId)) return a;
  if (a.refunded_transactions?.includes(transactionId) === true) return a;
  return {
    ...a,
    topup_seconds: a.topup_seconds + seconds,
    credited_transactions: [...a.credited_transactions, transactionId].slice(
      -MAX_CREDITED_TRANSACTIONS,
    ),
  };
}
