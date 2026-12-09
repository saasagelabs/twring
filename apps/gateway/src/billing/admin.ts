import { z } from 'zod';

import type { Entitlement, BillingAccounts } from './accounts';
import { identityHash, normalizeEmail } from './identity';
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
 *
 *   billing:testers --file <csv> [--until <ISO time>] csv has a `user_id` column; sets tester_until
 *                                                     (default: TESTER_MONTH_ENDS_AT)
 *   billing:founding --file <txt>                     one email per line; founding claims (hashes only)
 *   billing:founding --user <userId>                  one founder whose email cannot match the list
 *   billing:backfill --emails <txt> --users <txt>     people from before paid plans: never a trial
 *
 * The list commands print counts only, never an email or a hash, and store only keyed hashes. A
 * founding or existing claim also marks an account that signs up later (`BillingAccounts.ensure`).
 * Running a list command again changes nothing.
 * Each command is a pure function of the stores, so tests need no process.
 */
export interface BillingAdminStores {
  accounts: BillingAccounts;
  meter: MinuteMeter;
  now: () => Date;
  /** BILLING_HASH_KEY, for the email lists. Never printed. */
  hashKey?: string;
  /** Reads a list file; the CLI reads from disk. */
  readText?: (path: string) => Promise<string>;
  /** TESTER_MONTH_ENDS_AT: the testers' month end when `--until` is not given. */
  testerUntil?: string;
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
    case 'billing:testers':
      return testers(stores, argv.slice(1));
    case 'billing:founding':
      return founding(stores, argv.slice(1));
    case 'billing:backfill':
      return backfill(stores, argv.slice(1));
    case undefined:
    default:
      throw new BillingAdminUsageError(
        'Commands: billing:show <userId>, billing:grant <userId> ..., billing:testers, billing:founding, billing:backfill',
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

const UNTIL_SCHEMA = z.iso.datetime({ offset: true });
const TESTERS_USAGE =
  'Usage: billing:testers --file <csv> --until <ISO time> (or set TESTER_MONTH_ENDS_AT)';
const FOUNDING_USAGE = 'Usage: billing:founding --file <txt> | --user <userId>';
const BACKFILL_USAGE = 'Usage: billing:backfill --emails <txt> --users <txt>';

async function testers(stores: BillingAdminStores, args: readonly string[]): Promise<string> {
  const flags = parseFlags(args, new Set(['file', 'until']), TESTERS_USAGE);
  const path = flags.get('file');
  const untilText = flags.get('until') ?? stores.testerUntil;
  if (path === undefined || untilText === undefined)
    throw new BillingAdminUsageError(TESTERS_USAGE);
  // A Z or an offset is required: a bare time would be read in the machine's time zone, and Date
  // alone rolls a day that does not exist (30 February) into the next month.
  if (!UNTIL_SCHEMA.safeParse(untilText).success) {
    throw new BillingAdminUsageError(
      '--until (or TESTER_MONTH_ENDS_AT) must be an ISO time with Z or an offset, like 2027-03-02T23:59:59Z.',
    );
  }
  const until = Date.parse(untilText);
  const [header, ...rows] = (await readLines(stores, path)).map((line) => line.split(','));
  const column = header?.map((cell) => cell.trim()).indexOf('user_id') ?? -1;
  if (column === -1) throw new BillingAdminUsageError('The tester CSV needs a user_id column.');
  const userIds = new Set(
    rows.map((cells) => cells[column]?.trim() ?? '').filter((id) => id !== ''),
  );
  const tester_until = new Date(until).toISOString();
  for (const userId of userIds) {
    await stores.accounts.ensure(userId);
    await stores.accounts.update(userId, (a) => ({ ...a, tester_until }));
  }
  return `testers: ${userIds.size} accounts until ${tester_until}`;
}

async function founding(stores: BillingAdminStores, args: readonly string[]): Promise<string> {
  const flags = parseFlags(args, new Set(['file', 'user']), FOUNDING_USAGE);
  const path = flags.get('file');
  const userId = flags.get('user');
  if ((path === undefined) === (userId === undefined)) {
    throw new BillingAdminUsageError(FOUNDING_USAGE);
  }
  if (userId !== undefined) {
    await stores.accounts.ensure(userId);
    await stores.accounts.update(userId, (a) => ({ ...a, founding: true }));
    return 'founding: 1 accounts marked';
  }
  const key = hashKey(stores);
  const emails = await readLines(stores, path!);
  const hashes = new Set<string>();
  for (const email of emails) {
    // The normalized form, and the plain lower-cased one the founding sheet promises.
    for (const hash of emailHashes(key, email)) {
      hashes.add(hash);
      await stores.accounts.claim(hash, 'founding_email');
    }
  }
  const marked = await markAccounts(stores, hashes, 'founding');
  return `founding: ${emails.length} emails, ${marked} accounts marked`;
}

async function backfill(stores: BillingAdminStores, args: readonly string[]): Promise<string> {
  const flags = parseFlags(args, new Set(['emails', 'users']), BACKFILL_USAGE);
  const emailsPath = flags.get('emails');
  const usersPath = flags.get('users');
  if (emailsPath === undefined || usersPath === undefined) {
    throw new BillingAdminUsageError(BACKFILL_USAGE);
  }
  const key = hashKey(stores);
  const emails = await readLines(stores, emailsPath);
  const userIds = new Set(await readLines(stores, usersPath));
  let newClaims = 0;
  const hashes = new Set<string>();
  for (const email of emails) {
    for (const hash of emailHashes(key, email)) {
      hashes.add(hash);
      if (!(await stores.accounts.hasClaim(hash, 'existing_email'))) {
        await stores.accounts.claim(hash, 'existing_email');
        newClaims += 1;
      }
    }
  }
  let marked = 0;
  for (const userId of userIds) {
    const account = await stores.accounts.ensure(userId);
    if (account.existing) continue;
    await stores.accounts.update(userId, (a) => ({ ...a, existing: true }));
    marked += 1;
  }
  marked += await markAccounts(stores, hashes, 'existing');
  return `backfill: ${marked} accounts marked existing, ${newClaims} new email claims`;
}

/** Sets `flag` on every account whose email hash is in `hashes` and lacks it; returns how many. */
async function markAccounts(
  stores: BillingAdminStores,
  hashes: ReadonlySet<string>,
  flag: 'founding' | 'existing',
): Promise<number> {
  let marked = 0;
  for (const account of await stores.accounts.list()) {
    if (account[flag] || account.email_hash === undefined || !hashes.has(account.email_hash)) {
      continue;
    }
    await stores.accounts.update(account.user_id, (a) => ({ ...a, [flag]: true }));
    marked += 1;
  }
  return marked;
}

/** The keyed hashes of the normalized and the plain lower-cased address (one when they match). */
function emailHashes(key: string, email: string): string[] {
  const plain = email.trim().toLowerCase();
  return [...new Set([normalizeEmail(email), plain])].map((form) =>
    identityHash(key, 'email', form),
  );
}

function hashKey(stores: BillingAdminStores): string {
  if (stores.hashKey === undefined || stores.hashKey === '') {
    throw new BillingAdminUsageError('BILLING_HASH_KEY is not set.');
  }
  return stores.hashKey;
}

/** Non-empty trimmed lines. The error never repeats the file's contents. */
async function readLines(stores: BillingAdminStores, path: string): Promise<string[]> {
  if (stores.readText === undefined) throw new BillingAdminUsageError(`Could not read ${path}.`);
  let text: string;
  try {
    text = await stores.readText(path);
  } catch {
    throw new BillingAdminUsageError(`Could not read ${path}.`);
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function parseFlags(
  args: readonly string[],
  allowed: ReadonlySet<string> = GRANT_FLAGS,
  usage: string = GRANT_USAGE,
): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const word = args[i]!;
    const value = args[i + 1];
    const name = word.startsWith('--') ? word.slice(2) : '';
    if (!allowed.has(name) || value === undefined || flags.has(name)) {
      throw new BillingAdminUsageError(usage);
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
