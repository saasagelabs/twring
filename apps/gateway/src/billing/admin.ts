import type { Entitlement, BillingAccounts } from './accounts';
import type { MinuteMeter } from './meter';

/**
 * Support and staging commands for paid plans (ADR-057), run through `admin-cli`:
 *
 *   billing:show <userId>     plan, seconds left, top-up, trial and tester dates (never the email hash)
 *   billing:grant <userId> [--plan free|plus|pro --days N] [--topup-minutes N] [--used-seconds N]
 *
 * `--plan plus|pro --days N` writes a manual entitlement (product `manual`) that expires after N
 * days; `--plan free` removes the entitlement. `--topup-minutes` adds bought minutes (store review
 * accounts get 300). `--used-seconds` sets this period's usage, for testing a run-out on staging.
 * Each command is a pure function of the stores, so tests need no process.
 */
export interface BillingAdminStores {
  accounts: BillingAccounts;
  meter: MinuteMeter;
  now: () => Date;
}

/** A command or flag the admin typed wrong. Nothing has been written when this is thrown. */
export class BillingAdminUsageError extends Error {
  readonly code = 'billing_admin_usage';

  constructor(message: string) {
    super(message);
    this.name = 'BillingAdminUsageError';
  }
}

const DAY_MS = 86_400_000;
const MAX_TOPUP_MINUTES = 10_000;
const MAX_DAYS = 366;
const MAX_USED_SECONDS = 1_000_000;
const GRANT_FLAGS = new Set(['plan', 'days', 'topup-minutes', 'used-seconds']);
const GRANT_USAGE =
  'Usage: billing:grant <userId> [--plan free|plus|pro --days N] [--topup-minutes N] [--used-seconds N]';

type PlanGrant = { kind: 'free' } | { kind: 'paid'; plan: 'plus' | 'pro'; days: number };

export async function runAdmin(
  stores: BillingAdminStores,
  argv: readonly string[],
): Promise<string> {
  const [command, userId, ...rest] = argv;
  switch (command) {
    case 'billing:show':
      if (userId === undefined || rest.length > 0) {
        throw new BillingAdminUsageError('Usage: billing:show <userId>');
      }
      return show(stores, userId);
    case 'billing:grant':
      if (userId === undefined || userId.startsWith('--')) {
        throw new BillingAdminUsageError(GRANT_USAGE);
      }
      return grant(stores, userId, rest);
    case undefined:
    default:
      throw new BillingAdminUsageError(
        'Commands: billing:show <userId>, billing:grant <userId> ...',
      );
  }
}

async function show(stores: BillingAdminStores, userId: string): Promise<string> {
  // Read first: showing a user must not create a billing row for them.
  if ((await stores.accounts.get(userId)) === undefined) {
    return `${userId}: no billing account`;
  }
  const standing = await stores.meter.standing(userId);
  const account = (await stores.accounts.get(userId))!;
  const plan = standing.plan;
  const lines = [
    `user: ${userId}`,
    `plan: ${plan.id}`,
    `seconds left: ${standing.secondsLeft === null ? 'unlimited' : standing.secondsLeft}`,
    `used this period: ${Math.round(standing.periodUsed)} s, today: ${Math.round(standing.dayUsed)} s`,
    `top-up: ${account.topup_seconds} s`,
  ];
  if (plan.period !== null) {
    lines.push(
      `period: ${plan.period.startsAt.toISOString()} to ${plan.period.endsAt.toISOString()}`,
    );
  }
  if (account.entitlement !== undefined) {
    const ent = account.entitlement;
    lines.push(
      `entitlement: ${ent.plan} (${ent.store}, ${ent.product_id}) until ${ent.expires_at}`,
    );
  }
  if (account.trial_started_at !== undefined) {
    lines.push(`trial started: ${account.trial_started_at}`);
  }
  if (account.tester_until !== undefined) lines.push(`tester until: ${account.tester_until}`);
  lines.push(
    `founding: ${account.founding ? 'yes' : 'no'}`,
    `existing: ${account.existing ? 'yes' : 'no'}`,
  );
  return lines.join('\n');
}

async function grant(
  stores: BillingAdminStores,
  userId: string,
  args: readonly string[],
): Promise<string> {
  const flags = parseFlags(args);
  const plan = planGrant(flags.get('plan'), flags.get('days'));
  const topupMinutes = wholeNumber(
    flags.get('topup-minutes'),
    1,
    MAX_TOPUP_MINUTES,
    '--topup-minutes',
  );
  const usedSeconds = wholeNumber(flags.get('used-seconds'), 0, MAX_USED_SECONDS, '--used-seconds');
  if (plan === undefined && topupMinutes === undefined && usedSeconds === undefined) {
    throw new BillingAdminUsageError(GRANT_USAGE);
  }
  // Everything is checked above, so a typo never leaves half a grant behind.
  await stores.accounts.ensure(userId);
  const done: string[] = [];
  if (plan !== undefined) {
    const now = stores.now();
    switch (plan.kind) {
      case 'free':
        await stores.accounts.update(userId, ({ entitlement: _removed, ...rest }) => rest);
        done.push('plan free');
        break;
      case 'paid': {
        const entitlement: Entitlement = {
          plan: plan.plan,
          product_id: 'manual',
          store: 'play_store',
          period_started_at: now.toISOString(),
          expires_at: new Date(now.getTime() + plan.days * DAY_MS).toISOString(),
          founding_product: false,
          checked_at: now.toISOString(),
        };
        await stores.accounts.update(userId, (a) => ({ ...a, entitlement }));
        done.push(`${plan.plan} until ${entitlement.expires_at}`);
        break;
      }
      default: {
        const unreachable: never = plan;
        throw new Error(`unknown plan grant ${String(unreachable)}`);
      }
    }
  }
  if (topupMinutes !== undefined) {
    await stores.accounts.update(userId, (a) => ({
      ...a,
      topup_seconds: a.topup_seconds + topupMinutes * 60,
    }));
    done.push(`top-up ${topupMinutes} min`);
  }
  if (usedSeconds !== undefined) {
    // After the plan change, so the usage lands in the period of the plan just granted.
    done.push(
      (await stores.meter.setUsed(userId, usedSeconds))
        ? `used ${usedSeconds} s`
        : 'usage not set (complimentary, never counted)',
    );
  }
  return `${userId}: ${done.join(', ')}`;
}

function parseFlags(args: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const word = args[i]!;
    const value = args[i + 1];
    const name = word.startsWith('--') ? word.slice(2) : '';
    if (!GRANT_FLAGS.has(name) || value === undefined || flags.has(name)) {
      throw new BillingAdminUsageError(GRANT_USAGE);
    }
    flags.set(name, value);
  }
  return flags;
}

function planGrant(plan: string | undefined, days: string | undefined): PlanGrant | undefined {
  if (plan === undefined) {
    if (days !== undefined) throw new BillingAdminUsageError('--days goes with --plan plus|pro.');
    return undefined;
  }
  if (plan === 'free') {
    if (days !== undefined) throw new BillingAdminUsageError('--plan free takes no --days.');
    return { kind: 'free' };
  }
  if (plan !== 'plus' && plan !== 'pro') {
    throw new BillingAdminUsageError('--plan must be free, plus or pro.');
  }
  if (days === undefined) throw new BillingAdminUsageError(`--plan ${plan} needs --days N.`);
  return { kind: 'paid', plan, days: wholeNumber(days, 1, MAX_DAYS, '--days')! };
}

function wholeNumber(
  text: string | undefined,
  min: number,
  max: number,
  flag: string,
): number | undefined {
  if (text === undefined) return undefined;
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BillingAdminUsageError(`${flag} must be a whole number between ${min} and ${max}.`);
  }
  return value;
}
