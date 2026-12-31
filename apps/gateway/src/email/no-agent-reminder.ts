import type { AccessVia } from '@twring/contracts';
import { z } from 'zod';

import type { Collection } from '../store/collection';
import { getAppEmail } from './first-hour-emails';
import type { EmailSender } from './sender';

/** How the email to get the app ended (ADR-083). Only `sent` and `asked` mailed anything. */
const getAppOutcomeSchema = z.enum([
  'sent',
  'asked',
  'has_app',
  'has_agent',
  'called',
  'expired',
  'rejected',
  'stopped',
]);
export type GetAppOutcome = z.infer<typeof getAppOutcomeSchema>;

/**
 * One row per person Twring has seen signed in, for the one reminder to connect an agent
 * (owner decision 2026-11-18: 10 people had signed in a day earlier and never connected one) and
 * the one email to get the app (ADR-083). The address is kept only until the email it waits for
 * is settled.
 */
export const noAgentReminderRecordSchema = z.object({
  user_id: z.string().min(1),
  email: z.email().optional(),
  first_seen_at: z.iso.datetime(),
  settled_at: z.iso.datetime().optional(),
  outcome: z.enum(['sent', 'has_agent', 'called', 'expired', 'rejected', 'existing']).optional(),
  /** Where the person was first seen, and their first sign-in in the app. */
  via: z.enum(['site', 'app']).optional(),
  app_seen_at: z.iso.datetime().optional(),
  /**
   * Only on people who joined on the website while the email to get the app was on: without it,
   * that email is never sent. For them the reminder's 24 hours start at `app_seen_at`.
   */
  get_app_due_at: z.iso.datetime().optional(),
  get_app_settled_at: z.iso.datetime().optional(),
  get_app_outcome: getAppOutcomeSchema.optional(),
});
export type NoAgentReminderRecord = z.infer<typeof noAgentReminderRecordSchema>;

/** How long after first being seen a person with no agent is reminded. */
export const REMINDER_AFTER_MS = 24 * 60 * 60_000;
/**
 * A reminder this late (the server was off, the email service down) is not sent. Retries only
 * follow a definite "not delivered" answer; a send whose answer was lost is settled as sent, so it
 * can never deliver a second copy with any provider (ADR-053).
 */
export const REMINDER_TOO_LATE_MS = REMINDER_AFTER_MS + 23 * 60 * 60_000;
/** How long after joining on the website a person who has not opened the app gets its link. */
export const GET_APP_AFTER_MS = 60 * 60_000;
/** Not sent once this long has passed since they joined (the server was off, no provider). */
export const GET_APP_TOO_LATE_MS = 24 * 60 * 60_000;
/** Emails per run, so a backlog goes out gently. */
export const MAX_REMINDERS_PER_RUN = 20;

export function noAgentReminderEmail(): { subject: string; text: string } {
  return {
    subject: 'Connect your agent to Twring',
    text: `Hi,

You signed in to Twring, but you haven't connected an agent yet. It takes about a minute:

1. Open Twring and tap Connect my agent.
2. Twring gives you a short message. Send it to the AI agent you already use.
3. Your agent sets itself up, and then you can call it.

Stuck on a step, or not sure your agent will work? Just reply to this email and we'll help.

Twring`,
  };
}

export interface NoAgentReminderOptions {
  records: Collection<NoAgentReminderRecord>;
  hasAgent(userId: string): Promise<boolean>;
  /** Someone calling on an agent shared with them is using Twring already. */
  hasCalled(userId: string): Promise<boolean>;
  /** A phone registered for rings: they have the app. */
  hasPhone?(userId: string): Promise<boolean>;
  /** The email to get the app is on (GET_APP_EMAIL_ENABLED). Off: no one new is due one. */
  getApp?: boolean;
  /** Who asked for no automatic emails (email-stops.ts), read at each run; undefined: send nothing. */
  stops?(): Promise<ReadonlySet<string> | undefined>;
  /** Told how each email to get the app ended, for counting. */
  onGetApp?(outcome: GetAppOutcome): void;
  send: EmailSender;
  replyTo?: string;
  now?: () => Date;
}

export class NoAgentReminder {
  /** People already on file, so an app launch costs no write once they are. */
  private readonly known = new Set<string>();
  private readonly now: () => Date;

  constructor(private readonly options: NoAgentReminderOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * A signed-in member joined or opened the app: the first time starts their 24 hours, or, when
   * they `joined` on the website, the hour before the email to get the app. `stillWanted` is
   * checked as the row is written: false once Delete my data has started, so a slow app open
   * cannot bring back what the deletion removed.
   */
  async seen(
    userId: string,
    email: string | undefined,
    stillWanted: () => boolean = () => true,
    from: { via: AccessVia; joined: boolean } = { via: 'app', joined: false },
  ): Promise<void> {
    if (this.known.has(userId)) return;
    const parsed = z.email().safeParse(email?.trim().toLowerCase());
    const address = parsed.success ? parsed.data : undefined;
    const found = (await this.options.records.read()).find((r) => r.user_id === userId);
    if (found !== undefined) {
      if (!this.missesApp(found)) this.known.add(userId);
      else if (from.via === 'app') await this.appSeen(userId, address, stillWanted);
      return;
    }
    if (address === undefined) return;
    let raced = false;
    const written = await this.options.records.update((items) => {
      if (!stillWanted()) return { items, result: false };
      raced = items.some((r) => r.user_id === userId);
      if (raced) return { items, result: false };
      return {
        items: [
          ...items,
          {
            user_id: userId,
            email: address,
            first_seen_at: this.now().toISOString(),
            ...(this.options.getApp === true && this.firstHour(from)),
          },
        ],
        result: true,
      };
    });
    // Written meanwhile by another request (the website and the app at once): read that row instead,
    // so an app launch is never lost.
    if (raced) return this.seen(userId, email, stillWanted, from);
    // Someone seen on the website only is looked at again: the app may still come.
    if (written && !(this.options.getApp === true && from.via === 'site')) this.known.add(userId);
  }

  /** The person had the app's link mailed to them on the join page: no second one by itself. */
  asked(userId: string): Promise<void> {
    return this.settleGetApp(userId, 'asked');
  }

  /** Sends the emails that are due; each person gets at most one of each kind. */
  async run(): Promise<void> {
    const at = this.now().getTime();
    const stops = this.options.stops === undefined ? new Set<string>() : await this.options.stops();
    const rows = await this.options.records.read();
    const budget = { left: stops === undefined ? 0 : MAX_REMINDERS_PER_RUN };
    await this.runGetApp(rows, at, stops, budget);
    const due = rows.filter((r) => {
      const start = reminderStart(r);
      return (
        r.settled_at === undefined &&
        start !== undefined &&
        Date.parse(start) + REMINDER_AFTER_MS <= at
      );
    });
    for (const row of due) {
      // Kept as `rejected`, an outcome every earlier version can read back: a row it cannot read
      // would be dropped, and the person mailed as if new.
      const outcome = stops?.has(row.user_id) ? 'rejected' : await this.decide(row, at);
      if (outcome === 'send') {
        if (budget.left <= 0 || !(await this.stillOpen(row.user_id, 'settled_at'))) continue;
        budget.left -= 1;
        const result = await this.options.send({
          to: row.email!,
          ...(this.options.replyTo !== undefined && { replyTo: this.options.replyTo }),
          // Resend also drops a repeat with the same key; ZeptoMail relies on the guard below.
          idempotencyKey: `no-agent-reminder/${row.user_id}`,
          ...noAgentReminderEmail(),
        });
        // Only a definite "try later" is retried. 'unknown' (the answer was lost) may have been
        // delivered, so it settles as sent: better no second email than two (ADR-053).
        if (result === 'retry') continue;
        await this.settle(row.user_id, result === 'rejected' ? 'rejected' : 'sent');
      } else {
        await this.settle(row.user_id, outcome);
      }
    }
  }

  async deleteAllForUser(userId: string): Promise<number> {
    this.known.delete(userId);
    return this.options.records.update((items) => {
      const kept = items.filter((r) => r.user_id !== userId);
      return { items: kept, result: items.length - kept.length };
    });
  }

  private async decide(
    row: NoAgentReminderRecord,
    at: number,
  ): Promise<'send' | 'has_agent' | 'called' | 'expired' | 'rejected'> {
    if (row.email === undefined) return 'rejected';
    if (Date.parse(reminderStart(row)!) + REMINDER_TOO_LATE_MS <= at) return 'expired';
    if (await this.options.hasAgent(row.user_id)) return 'has_agent';
    if (await this.options.hasCalled(row.user_id)) return 'called';
    return 'send';
  }

  private settle(userId: string, outcome: NonNullable<NoAgentReminderRecord['outcome']>) {
    const settledAt = this.now().toISOString();
    return this.options.records.update((items) => ({
      items: items.map((r) =>
        r.user_id === userId && r.settled_at === undefined
          ? { ...withoutEmail(r), settled_at: settledAt, outcome }
          : r,
      ),
      result: undefined,
    }));
  }

  /** What a new row carries for the email to get the app. */
  private firstHour(from: { via: AccessVia; joined: boolean }): Partial<NoAgentReminderRecord> {
    const at = this.now().getTime();
    if (from.via === 'app') return { via: 'app', app_seen_at: new Date(at).toISOString() };
    return {
      via: 'site',
      ...(from.joined && { get_app_due_at: new Date(at + GET_APP_AFTER_MS).toISOString() }),
    };
  }

  /** The row still waits to hear of the person's first sign-in in the app. */
  private missesApp(row: NoAgentReminderRecord): boolean {
    return (
      row.app_seen_at === undefined &&
      (this.options.getApp === true || row.get_app_due_at !== undefined)
    );
  }

  /** First sign-in in the app: no email to get it, and the reminder's 24 hours start now. */
  private async appSeen(
    userId: string,
    address: string | undefined,
    stillWanted: () => boolean,
  ): Promise<void> {
    const appSeenAt = this.now().toISOString();
    let settled = false;
    const written = await this.options.records.update((items) => {
      const row = items.find((r) => r.user_id === userId);
      if (row === undefined || !stillWanted()) return { items, result: false };
      if (row.app_seen_at !== undefined) return { items, result: true };
      settled = row.get_app_due_at !== undefined && row.get_app_settled_at === undefined;
      const next: NoAgentReminderRecord = {
        ...row,
        app_seen_at: appSeenAt,
        ...(settled && { get_app_settled_at: appSeenAt, get_app_outcome: 'has_app' as const }),
        // Removed when the first email was settled; back for the reminder, unless it was refused
        // or they asked for no emails.
        ...(row.get_app_due_at !== undefined &&
          row.settled_at === undefined &&
          row.email === undefined &&
          row.get_app_outcome !== 'rejected' &&
          row.get_app_outcome !== 'stopped' &&
          address !== undefined && { email: address }),
      };
      return { items: items.map((r) => (r === row ? next : r)), result: true };
    });
    if (!written) return;
    this.known.add(userId);
    if (settled) this.options.onGetApp?.('has_app');
  }

  /** The email to get the app, an hour after joining on the website. */
  private async runGetApp(
    rows: readonly NoAgentReminderRecord[],
    at: number,
    stops: ReadonlySet<string> | undefined,
    budget: { left: number },
  ): Promise<void> {
    for (const row of rows) {
      if (row.get_app_due_at === undefined || row.get_app_settled_at !== undefined) continue;
      if (Date.parse(row.get_app_due_at) > at) continue;
      const outcome = stops?.has(row.user_id) ? 'stopped' : await this.decideGetApp(row, at);
      if (outcome !== 'send') {
        await this.settleGetApp(row.user_id, outcome);
        continue;
      }
      // Turned off since they joined: nothing is sent, and the row still ends after a day.
      if (this.options.getApp !== true || budget.left <= 0) continue;
      if (!(await this.stillOpen(row.user_id, 'get_app_settled_at'))) continue;
      budget.left -= 1;
      const result = await this.options.send({
        to: row.email!,
        ...(this.options.replyTo !== undefined && { replyTo: this.options.replyTo }),
        idempotencyKey: `get-app/${row.user_id}`,
        ...getAppEmail(),
      });
      // As for the reminder: only a definite "try later" is retried (ADR-053).
      if (result === 'retry') continue;
      await this.settleGetApp(row.user_id, result === 'rejected' ? 'rejected' : 'sent');
    }
  }

  private async decideGetApp(
    row: NoAgentReminderRecord,
    at: number,
  ): Promise<'send' | GetAppOutcome> {
    if (row.email === undefined) return 'rejected';
    if (Date.parse(row.first_seen_at) + GET_APP_TOO_LATE_MS <= at) return 'expired';
    if (await this.options.hasPhone?.(row.user_id)) return 'has_app';
    if (await this.options.hasAgent(row.user_id)) return 'has_agent';
    if (await this.options.hasCalled(row.user_id)) return 'called';
    return 'send';
  }

  /** Looks again just before a send: the person may have opened the app or deleted their data. */
  private async stillOpen(
    userId: string,
    settled: 'settled_at' | 'get_app_settled_at',
  ): Promise<boolean> {
    const row = (await this.options.records.read()).find((r) => r.user_id === userId);
    return row !== undefined && row.email !== undefined && row[settled] === undefined;
  }

  private async settleGetApp(userId: string, outcome: GetAppOutcome): Promise<void> {
    const settledAt = this.now().toISOString();
    const settled = await this.options.records.update((items) => {
      const row = items.find((r) => r.user_id === userId);
      if (row?.get_app_due_at === undefined || row.get_app_settled_at !== undefined)
        return { items, result: false };
      const next = {
        ...withoutEmail(row),
        get_app_settled_at: settledAt,
        get_app_outcome: outcome,
      };
      return { items: items.map((r) => (r === row ? next : r)), result: true };
    });
    if (settled) this.options.onGetApp?.(outcome);
  }
}

/** When the reminder's 24 hours start; undefined while a website joiner has not opened the app. */
function reminderStart(row: NoAgentReminderRecord): string | undefined {
  return row.get_app_due_at === undefined ? row.first_seen_at : row.app_seen_at;
}

function withoutEmail({ email: _email, ...row }: NoAgentReminderRecord): NoAgentReminderRecord {
  return row;
}
