import { nextUtcMidnight, utcDay } from '../calls/daily-limits';

/** Thrown when a Listen would pass the person's characters for today; the route maps it to 429. */
export class ListenLimitError extends Error {
  constructor(readonly resetsAt: Date) {
    super('daily listen allowance used up');
    this.name = 'ListenLimitError';
  }
}

export interface ListenAllowanceOptions {
  /** Characters a person may have read aloud on Twring's key each UTC day. 0 means no limit. */
  charsPerDay: number;
  /** Characters already read aloud that day (the usage file), so a restart does not reset it. */
  usedOn: (userId: string, day: string) => Promise<number>;
  now?: () => Date;
}

/**
 * The daily Listen allowance. Reserving happens in one synchronous step after the day's use is
 * known, so parallel requests cannot pass the limit together. A Listen that made no audio on
 * Twring's key gives its characters back.
 */
export class ListenAllowance {
  private day = '';
  private used = new Map<string, Promise<{ chars: number }>>();

  constructor(private readonly options: ListenAllowanceOptions) {}

  /** Takes `chars` from today's allowance; the returned function gives them back (once). */
  async reserve(userId: string, chars: number): Promise<() => void> {
    const { charsPerDay } = this.options;
    if (charsPerDay === 0) return () => undefined;
    const now = this.options.now?.() ?? new Date();
    const row = await this.today(userId, utcDay(now));
    if (row.chars + chars > charsPerDay) throw new ListenLimitError(nextUtcMidnight(now));
    row.chars += chars;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      row.chars -= chars;
    };
  }

  private today(userId: string, day: string): Promise<{ chars: number }> {
    if (day !== this.day) {
      this.day = day;
      this.used = new Map();
    }
    let row = this.used.get(userId);
    if (row === undefined) {
      // An unreadable usage file never stops Listen: the count then starts at 0 and still holds.
      row = this.options.usedOn(userId, day).then(
        (chars) => ({ chars }),
        () => ({ chars: 0 }),
      );
      this.used.set(userId, row);
    }
    return row;
  }
}
