import { DEMO_CALLS_PER_DAY, DEMO_CALLS_PER_MONTH, type MeUsageResponse } from '@twring/contracts';

import { dayMonth, minutesLine } from '../billing/plan-copy';

/** Formats a clock time in the phone's locale, e.g. "5:30 AM". Injectable for tests. */
export type TimeFormatter = (date: Date) => string;

export const localTime: TimeFormatter = (date) =>
  date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** The daily allowance resets at the next UTC midnight. */
export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** "It resets at 5:30 AM." or "It resets tomorrow at 5:30 AM." in the phone's time zone. */
export function resetPhrase(resetsAt: Date, now: Date, format: TimeFormatter = localTime): string {
  const when = sameLocalDay(resetsAt, now) ? '' : 'tomorrow ';
  return `It resets ${when}at ${format(resetsAt)}.`;
}

/**
 * What the phone says when today's calling allowance is used up. `resetsAt` comes from the server
 * when it refused a call; otherwise it is the next UTC midnight.
 */
export function dailyLimitMessage(
  resetsAt: Date | undefined,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): string {
  const reset =
    resetsAt !== undefined && !Number.isNaN(resetsAt.getTime()) ? resetsAt : nextUtcMidnight(now);
  // Later than tonight: the month's minutes, from a server that sends every limit under one code.
  if (reset > nextUtcMidnight(now)) {
    const day = reset.toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
    return `You've used this month's calling time. It comes back on ${day}.`;
  }
  return `You've used today's calling time. ${resetPhrase(reset, now, format)}`;
}

/** What the phone says when today's calling for the whole service is used up (`service_busy`). */
export function serviceBusyMessage(
  resetsAt: Date | undefined,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): string {
  const reset =
    resetsAt !== undefined && !Number.isNaN(resetsAt.getTime()) ? resetsAt : nextUtcMidnight(now);
  const when = sameLocalDay(reset, now) ? '' : 'tomorrow ';
  return `Twring is very busy today. Try again ${when}at ${format(reset)}.`;
}

/**
 * Says when the demo line is back: "at 5:30 am", "tomorrow at 5:30 am", "on 1 March" when it is
 * further away (the month's calls are used up), or "tomorrow" if unknown.
 */
export function demoBackPhrase(
  resetsAt: Date | undefined,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): string {
  if (resetsAt === undefined || Number.isNaN(resetsAt.getTime())) return 'tomorrow';
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (!sameLocalDay(resetsAt, now) && !sameLocalDay(resetsAt, tomorrow)) {
    // The phone's own day, like the two cases above: a UTC month starts the evening before in America.
    const day = Date.UTC(resetsAt.getFullYear(), resetsAt.getMonth(), resetsAt.getDate());
    return `on ${dayMonth(new Date(day).toISOString())}`;
  }
  const when = sameLocalDay(resetsAt, now) ? '' : 'tomorrow ';
  return `${when}at ${format(resetsAt).toLowerCase()}`;
}

/** What the phone says when today's demo calls are used up (`demo_limit_reached`). */
export function demoLimitMessage(
  resetsAt: Date | undefined,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
  callsAllowed: number = DEMO_CALLS_PER_DAY,
): string {
  return `You've used today's ${callsAllowed} Twring guide calls. They're back ${demoBackPhrase(resetsAt, now, format)}.`;
}

/**
 * Whether a `demo_limit_reached` answer is about the month's calls, not today's. Only the server's
 * sentence says which ("this month's 10"); its route test pins those words.
 */
export function isDemoMonthLimit(serverMessage: string | undefined): boolean {
  return serverMessage?.includes("this month's") ?? false;
}

/** What the phone says when this month's demo calls are used up. */
export function demoMonthLimitMessage(
  resetsAt: Date | undefined,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): string {
  const used = `You've used this month's ${DEMO_CALLS_PER_MONTH} Twring guide calls.`;
  return resetsAt === undefined || Number.isNaN(resetsAt.getTime())
    ? `${used} They're back next month.`
    : `${used} They're back ${demoBackPhrase(resetsAt, now, format)}.`;
}

/** The screen reader label of the Agents demo row once today's demo calls are used up. */
export function demoExhaustedA11yLabel(when: string): string {
  return `Twring guide. Guide calls are back ${when}. Connect your own agent.`;
}

/** What the phone says when the demo line is switched off (`demo_unavailable`). */
export const DEMO_UNAVAILABLE_MESSAGE =
  "The Twring guide isn't available right now. Connect your own agent to keep talking.";

function minutes(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

/** Today's use for Settings, e.g. "12 of 60 minutes used today · 3 of 50 calls". */
export function usageSummary(usage: MeUsageResponse): string {
  const time =
    usage.call_seconds_allowed === null
      ? `${minutes(usage.call_seconds_used)} used today`
      : `${Math.floor(usage.call_seconds_used / 60)} of ${minutes(usage.call_seconds_allowed)} used today`;
  const calls =
    usage.calls_allowed === null
      ? `${usage.calls_used} ${usage.calls_used === 1 ? 'call' : 'calls'}`
      : `${usage.calls_used} of ${usage.calls_allowed} calls`;
  return `${time} · ${calls}`;
}

/** The reset line under the summary, or undefined when nothing is limited. */
export function usageResetLine(
  usage: MeUsageResponse,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): string | undefined {
  if (usage.call_seconds_allowed === null && usage.calls_allowed === null) return undefined;
  const used =
    (usage.call_seconds_allowed !== null &&
      usage.call_seconds_used >= usage.call_seconds_allowed) ||
    (usage.calls_allowed !== null && usage.calls_used >= usage.calls_allowed);
  const reset = resetPhrase(new Date(usage.resets_at), now, format);
  return used ? dailyLimitMessage(new Date(usage.resets_at), now, format) : reset;
}

/**
 * The Settings usage row. With paid plans on it shows the voice minutes left; otherwise (billing
 * off or shadow, self-host, older servers) today's calling exactly as before.
 */
export function usageRowCopy(
  usage: MeUsageResponse,
  now: Date = new Date(),
  format: TimeFormatter = localTime,
): { label: string; value: string } {
  if (usage.plan?.billing === 'on') {
    return { label: 'Voice minutes', value: minutesLine(usage.plan) };
  }
  const reset = usageResetLine(usage, now, format);
  return {
    label: "Today's calling",
    value: [usageSummary(usage), reset].filter((line) => line !== undefined).join('\n'),
  };
}
