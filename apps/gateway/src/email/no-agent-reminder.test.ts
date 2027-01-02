import { describe, expect, it } from 'vitest';

import { MemoryCollection } from '../store/collection';

import { getAppEmail } from './first-hour-emails';
import {
  GET_APP_AFTER_MS,
  MAX_REMINDERS_PER_RUN,
  NoAgentReminder,
  noAgentReminderEmail,
  type NoAgentReminderRecord,
} from './no-agent-reminder';

const HOUR = 60 * 60_000;
const START = Date.parse('2026-11-18T10:00:00.000Z');

function setup(
  options: {
    agents?: Set<string>;
    callers?: Set<string>;
    result?: 'sent' | 'retry' | 'rejected' | 'unknown';
    rows?: NoAgentReminderRecord[];
    getApp?: boolean;
    phones?: Set<string>;
    stops?: () => ReadonlySet<string> | undefined;
    onSend?: () => Promise<void>;
  } = {},
) {
  let now = START;
  const records = new MemoryCollection<NoAgentReminderRecord>();
  void records.update(() => ({ items: options.rows ?? [], result: undefined }));
  const sent: {
    to: string;
    subject: string;
    text: string;
    replyTo?: string;
    idempotencyKey?: string;
  }[] = [];
  const outcomes: string[] = [];
  let writes = 0;
  const counted = {
    read: () => records.read(),
    update: <R>(change: Parameters<typeof records.update<R>>[0]) => {
      writes += 1;
      return records.update(change);
    },
  };
  const reminder = new NoAgentReminder({
    records: counted,
    hasAgent: (userId) => Promise.resolve(options.agents?.has(userId) ?? false),
    hasCalled: (userId) => Promise.resolve(options.callers?.has(userId) ?? false),
    hasPhone: (userId) => Promise.resolve(options.phones?.has(userId) ?? false),
    ...(options.getApp !== undefined && { getApp: options.getApp }),
    ...(options.stops !== undefined && { stops: () => Promise.resolve(options.stops!()) }),
    onGetApp: (outcome) => outcomes.push(outcome),
    send: async (email) => {
      sent.push(email);
      await options.onSend?.();
      return options.result ?? 'sent';
    },
    replyTo: 'support@example.com',
    now: () => new Date(now),
  });
  return {
    reminder,
    records,
    sent,
    outcomes,
    writes: () => writes,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('the reminder to connect an agent', () => {
  it('remembers when a person was first seen, once', async () => {
    const { reminder, records, writes, advance } = setup();
    await reminder.seen('u1', ' Person@Example.com ');
    advance(HOUR);
    await reminder.seen('u1', 'person@example.com');
    expect(await records.read()).toEqual([
      { user_id: 'u1', email: 'person@example.com', first_seen_at: new Date(START).toISOString() },
    ]);
    expect(writes()).toBe(1);
  });

  it('emails a person with no agent once, 24 hours after they were first seen', async () => {
    const { reminder, records, sent, advance } = setup();
    await reminder.seen('u1', 'person@example.com');
    advance(23 * HOUR);
    await reminder.run();
    expect(sent).toEqual([]);
    advance(HOUR);
    await reminder.run();
    expect(sent).toEqual([
      {
        to: 'person@example.com',
        replyTo: 'support@example.com',
        idempotencyKey: 'no-agent-reminder/u1',
        ...noAgentReminderEmail(),
      },
    ]);
    await reminder.run();
    expect(sent).toHaveLength(1);
    // Settled: the address is no longer kept.
    expect(await records.read()).toEqual([
      {
        user_id: 'u1',
        first_seen_at: new Date(START).toISOString(),
        settled_at: new Date(START + 24 * HOUR).toISOString(),
        outcome: 'sent',
      },
    ]);
  });

  it('does not email someone who connected an agent, or who has made calls', async () => {
    const { reminder, records, sent, advance } = setup({
      agents: new Set(['u1']),
      callers: new Set(['u2']),
    });
    await reminder.seen('u1', 'one@example.com');
    await reminder.seen('u2', 'two@example.com');
    advance(25 * HOUR);
    await reminder.run();
    expect(sent).toEqual([]);
    expect((await records.read()).map((r) => [r.outcome, r.email])).toEqual([
      ['has_agent', undefined],
      ['called', undefined],
    ]);
  });

  it('lets a reminder go unsent once it is more than a day late (the server was off)', async () => {
    const { reminder, records, sent, advance } = setup();
    await reminder.seen('u1', 'person@example.com');
    advance(2 * 24 * HOUR);
    await reminder.run();
    expect(sent).toEqual([]);
    expect((await records.read())[0]?.outcome).toBe('expired');
  });

  it('tries again later when the email service is busy, and gives up on an address that refuses', async () => {
    const busy = setup({ result: 'retry' });
    await busy.reminder.seen('u1', 'person@example.com');
    busy.advance(25 * HOUR);
    await busy.reminder.run();
    await busy.reminder.run();
    expect(busy.sent).toHaveLength(2);
    expect((await busy.records.read())[0]?.settled_at).toBeUndefined();

    // The same key both times: if the first was delivered and only the answer was lost, the
    // email service drops the second.
    expect(busy.sent.map((e) => e.idempotencyKey)).toEqual([
      'no-agent-reminder/u1',
      'no-agent-reminder/u1',
    ]);

    const refused = setup({ result: 'rejected' });
    await refused.reminder.seen('u1', 'person@example.com');
    refused.advance(25 * HOUR);
    await refused.reminder.run();
    await refused.reminder.run();
    expect(refused.sent).toHaveLength(1);
    expect((await refused.records.read())[0]).toMatchObject({ outcome: 'rejected' });
    expect((await refused.records.read())[0]?.email).toBeUndefined();
  });

  it('stops retrying within a day, while the email service still remembers the first try', async () => {
    const { reminder, records, sent, advance } = setup({ result: 'retry' });
    await reminder.seen('u1', 'person@example.com');
    advance(24 * HOUR);
    await reminder.run();
    advance(22 * HOUR + 30 * 60_000);
    await reminder.run();
    expect(sent).toHaveLength(2);
    advance(HOUR);
    await reminder.run();
    expect(sent).toHaveLength(2);
    expect((await records.read())[0]).toMatchObject({ outcome: 'expired' });
    expect((await records.read())[0]?.email).toBeUndefined();
  });

  it('a lost answer settles as sent: no second copy without an idempotency key (ADR-053)', async () => {
    const { reminder, records, sent, advance } = setup({ result: 'unknown' });
    await reminder.seen('u1', 'person@example.com');
    advance(24 * HOUR);
    await reminder.run();
    advance(HOUR);
    await reminder.run();
    expect(sent).toHaveLength(1);
    expect((await records.read())[0]).toMatchObject({ outcome: 'sent' });
  });

  it('never emails someone already settled (people from before the reminder existed)', async () => {
    const { reminder, sent, advance } = setup({
      rows: [
        {
          user_id: 'u1',
          first_seen_at: new Date(START - 30 * 24 * HOUR).toISOString(),
          settled_at: new Date(START).toISOString(),
          outcome: 'existing',
        },
      ],
    });
    await reminder.seen('u1', 'person@example.com');
    advance(25 * HOUR);
    await reminder.run();
    expect(sent).toEqual([]);
  });

  it(`sends at most ${MAX_REMINDERS_PER_RUN} in one run; the rest go next time`, async () => {
    const { reminder, sent, advance } = setup();
    for (let i = 0; i < MAX_REMINDERS_PER_RUN + 3; i += 1)
      await reminder.seen(`u${i}`, `p${i}@example.com`);
    advance(25 * HOUR);
    await reminder.run();
    expect(sent).toHaveLength(MAX_REMINDERS_PER_RUN);
    await reminder.run();
    expect(sent).toHaveLength(MAX_REMINDERS_PER_RUN + 3);
  });

  it('forgets a person entirely on Delete my data', async () => {
    const { reminder, records, sent, advance } = setup();
    await reminder.seen('u1', 'person@example.com');
    await reminder.seen('u2', 'other@example.com');
    expect(await reminder.deleteAllForUser('u1')).toBe(1);
    expect((await records.read()).map((r) => r.user_id)).toEqual(['u2']);
    advance(25 * HOUR);
    await reminder.run();
    expect(sent.map((e) => e.to)).toEqual(['other@example.com']);
  });

  it('writes nothing when Delete my data started while the app was opening', async () => {
    const { reminder, records } = setup();
    await reminder.seen('u1', 'person@example.com', () => false);
    expect(await records.read()).toEqual([]);
    // Not remembered as on file either: the next open records them.
    await reminder.seen('u1', 'person@example.com', () => true);
    expect((await records.read()).map((r) => r.user_id)).toEqual(['u1']);
  });

  it('a person whose sign-in carries no email address is not tracked', async () => {
    const { reminder, records, sent } = setup();
    await reminder.seen('u1', undefined);
    expect(await records.read()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('says what to do in plain words, with no em dashes', () => {
    const email = noAgentReminderEmail();
    expect(email.subject).toBe('Connect your agent to Twring');
    expect(email.text).toContain('tap Connect my agent');
    expect(email.text).not.toContain(String.fromCodePoint(0x2014));
  });
});

describe('the email to get the app', () => {
  const SITE_JOIN = { via: 'site', joined: true } as const;
  const SITE_AGAIN = { via: 'site', joined: false } as const;
  const APP = { via: 'app', joined: false } as const;
  const yes = () => true;
  const join = (s: ReturnType<typeof setup>, user = 'u1') =>
    s.reminder.seen(user, `${user}@example.com`, yes, SITE_JOIN);
  const subjects = (s: ReturnType<typeof setup>) => s.sent.map((e) => e.subject);
  const GET_APP = getAppEmail().subject;
  const REMINDER = noAgentReminderEmail().subject;

  it('goes once, an hour after joining on the website, and the address is then removed', async () => {
    const s = setup({ getApp: true });
    await join(s);
    s.advance(GET_APP_AFTER_MS - 1);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    s.advance(1);
    await s.reminder.run();
    await s.reminder.run();
    expect(s.sent).toEqual([
      {
        to: 'u1@example.com',
        replyTo: 'support@example.com',
        idempotencyKey: 'get-app/u1',
        ...getAppEmail(),
      },
    ]);
    expect(await s.records.read()).toEqual([
      {
        user_id: 'u1',
        via: 'site',
        first_seen_at: new Date(START).toISOString(),
        get_app_due_at: new Date(START + HOUR).toISOString(),
        get_app_settled_at: new Date(START + HOUR).toISOString(),
        get_app_outcome: 'sent',
      },
    ]);
    expect(s.outcomes).toEqual(['sent']);
    // And no "open Twring and tap Connect" to someone who has no app.
    s.advance(60 * HOUR);
    await s.reminder.run();
    expect(s.sent).toHaveLength(1);
  });

  it('flag turned on later: nobody who joined before it is mailed, not even on a new visit', async () => {
    const before = setup();
    await join(before);
    const rows = [...(await before.records.read())];
    expect(rows[0]).not.toHaveProperty('get_app_due_at');
    expect(rows[0]).not.toHaveProperty('via');
    const after = setup({ getApp: true, rows });
    await after.reminder.seen('u1', 'u1@example.com', yes, SITE_AGAIN);
    // Even an answer that says "joined" makes no old row due.
    await join(after);
    after.advance(2 * HOUR);
    await after.reminder.run();
    expect(after.sent).toEqual([]);
    // The reminder still comes as it always did, from the first time they were seen.
    after.advance(22 * HOUR);
    await after.reminder.run();
    expect(subjects(after)).toEqual([REMINDER]);
  });

  it('an account that already had a place, or joined in the app, is never due it', async () => {
    const s = setup({ getApp: true });
    await s.reminder.seen('old', 'old@example.com', yes, SITE_AGAIN);
    await s.reminder.seen('app', 'app@example.com', yes, { via: 'app', joined: true });
    s.advance(2 * HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
  });

  it('turned off after they joined: nothing is sent, and the address goes after a day', async () => {
    const on = setup({ getApp: true });
    await join(on);
    const off = setup({ rows: [...(await on.records.read())] });
    off.advance(2 * HOUR);
    await off.reminder.run();
    expect(off.sent).toEqual([]);
    off.advance(22 * HOUR);
    await off.reminder.run();
    expect(off.sent).toEqual([]);
    expect((await off.records.read())[0]).toMatchObject({ get_app_outcome: 'expired' });
    expect((await off.records.read())[0]).not.toHaveProperty('email');
  });

  it('opened the app at 59 minutes: no such email, and one write however often it opens', async () => {
    const s = setup({ getApp: true });
    await join(s);
    s.advance(59 * 60_000);
    // Two launches at once, and more after them.
    await Promise.all([1, 2].map(() => s.reminder.seen('u1', 'u1@example.com', yes, APP)));
    const writes = s.writes();
    await s.reminder.seen('u1', 'u1@example.com', yes, APP);
    await s.reminder.seen('u1', 'u1@example.com', yes, SITE_AGAIN);
    expect(s.writes()).toBe(writes);
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect(s.outcomes).toEqual(['has_app']);
    // The reminder counts from the app, not from the website.
    s.advance(22 * HOUR + 59 * 60_000);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    s.advance(60_000);
    await s.reminder.run();
    expect(subjects(s)).toEqual([REMINDER]);
    expect((await s.records.read())[0]).toMatchObject({
      via: 'site',
      app_seen_at: new Date(START + 59 * 60_000).toISOString(),
      get_app_outcome: 'has_app',
      outcome: 'sent',
    });
    expect((await s.records.read())[0]).not.toHaveProperty('email');
  });

  it('first signs in on the phone on day 3: the address is back, and the 24 hours start then', async () => {
    const s = setup({ getApp: true });
    await join(s);
    s.advance(HOUR);
    await s.reminder.run();
    s.advance(71 * HOUR);
    await s.reminder.seen('u1', 'u1@example.com', yes, APP);
    expect((await s.records.read())[0]?.email).toBe('u1@example.com');
    s.advance(23 * HOUR);
    await s.reminder.run();
    expect(subjects(s)).toEqual([GET_APP]);
    s.advance(HOUR);
    await s.reminder.run();
    await s.reminder.run();
    expect(subjects(s)).toEqual([GET_APP, REMINDER]);
  });

  it('joins on the website and opens the app at the same moment: still counts as having it', async () => {
    const s = setup({ getApp: true });
    await Promise.all([join(s), s.reminder.seen('u1', 'u1@example.com', yes, APP)]);
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect(await s.records.read()).toHaveLength(1);
  });

  it('counts a launch whose sign-in carries no address as having the app', async () => {
    const s = setup({ getApp: true });
    await join(s);
    await s.reminder.seen('u1', undefined, yes, APP);
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
  });

  it('notes the first app launch of an old row once, and changes nothing else in it', async () => {
    const old: NoAgentReminderRecord = {
      user_id: 'u1',
      first_seen_at: new Date(START - 40 * HOUR).toISOString(),
      settled_at: new Date(START - 16 * HOUR).toISOString(),
      outcome: 'sent',
    };
    const s = setup({ getApp: true, rows: [old] });
    // The rows above are in place.
    await s.records.update((items) => ({ items, result: undefined }));
    await s.reminder.seen('u1', 'u1@example.com', yes, APP);
    await s.reminder.seen('u1', 'u1@example.com', yes, APP);
    expect(await s.records.read()).toEqual([
      { ...old, app_seen_at: new Date(START).toISOString() },
    ]);
    expect(s.writes()).toBe(1);
  });

  it.each([
    ['has_app', { phones: new Set(['u1']) }],
    ['has_agent', { agents: new Set(['u1']) }],
    ['called', { callers: new Set(['u1']) }],
    ['stopped', { stops: () => new Set(['u1']) }],
  ] as const)('is not sent: %s', async (outcome, options) => {
    const s = setup({ getApp: true, ...options });
    await join(s);
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect(s.outcomes).toEqual([outcome]);
    expect((await s.records.read())[0]).not.toHaveProperty('email');
  });

  it('server down for a day: expired, no email', async () => {
    const s = setup({ getApp: true });
    await join(s);
    s.advance(24 * HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect(s.outcomes).toEqual(['expired']);
  });

  it('retries only a definite "not now"; a lost answer counts as sent', async () => {
    const busy = setup({ getApp: true, result: 'retry' });
    await join(busy);
    busy.advance(HOUR);
    await busy.reminder.run();
    await busy.reminder.run();
    expect(busy.sent).toHaveLength(2);
    expect((await busy.records.read())[0]?.email).toBe('u1@example.com');
    const lost = setup({ getApp: true, result: 'unknown' });
    await join(lost);
    lost.advance(HOUR);
    await lost.reminder.run();
    await lost.reminder.run();
    expect(lost.sent).toHaveLength(1);
    expect(lost.outcomes).toEqual(['sent']);
  });

  it('never mails a refused address again, the reminder included', async () => {
    const s = setup({ getApp: true, result: 'rejected' });
    await join(s);
    s.advance(HOUR);
    await s.reminder.run();
    await s.reminder.seen('u1', 'u1@example.com', yes, APP);
    s.advance(25 * HOUR);
    await s.reminder.run();
    expect(s.sent).toHaveLength(1);
    expect((await s.records.read())[0]).toMatchObject({ outcome: 'rejected' });
  });

  it('is not sent to someone who asked for the link themselves', async () => {
    const s = setup({ getApp: true });
    await join(s);
    await s.reminder.asked('u1');
    await s.reminder.asked('nobody');
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect(s.outcomes).toEqual(['asked']);
  });

  it('Delete my data while a run is sending: that person gets nothing and nothing comes back', async () => {
    const s: ReturnType<typeof setup> = setup({
      getApp: true,
      onSend: async () => {
        await s.reminder.deleteAllForUser('u1');
        await s.reminder.deleteAllForUser('u2');
      },
    });
    await join(s, 'u1');
    await join(s, 'u2');
    s.advance(HOUR);
    await s.reminder.run();
    expect(s.sent.map((e) => e.to)).toEqual(['u1@example.com']);
    expect(await s.records.read()).toEqual([]);
  });

  it('a launch that Delete my data overtook changes nothing', async () => {
    const s = setup({ getApp: true });
    await join(s);
    await s.reminder.seen('u1', 'u1@example.com', () => false, APP);
    expect((await s.records.read())[0]).not.toHaveProperty('app_seen_at');
  });

  it('an unreadable stop list holds every automatic email; a stop holds the reminder too', async () => {
    let stops: ReadonlySet<string> | undefined;
    const s = setup({ getApp: true, stops: () => stops });
    await join(s, 'site');
    await s.reminder.seen('app', 'app@example.com', yes, APP);
    s.advance(HOUR);
    await s.reminder.run();
    s.advance(23 * HOUR);
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    stops = new Set(['app']);
    await s.reminder.run();
    stops = new Set();
    await s.reminder.run();
    expect(s.sent).toEqual([]);
    expect((await s.records.read()).find((r) => r.user_id === 'app')?.settled_at).toBeDefined();
  });
});
