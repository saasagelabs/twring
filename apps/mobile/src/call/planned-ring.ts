import {
  inQuietHours,
  PLANNED_RING_MIN_AHEAD_MS,
  type CallState,
  type PlannedRing,
} from '@twring/contracts';

import type { RingSettings } from '../ring/protocol';

/** "Ring me tomorrow" (ADR-081): one time the person picks, at which their agent rings them. */

/** The times on offer, as the phone's clock reads them. */
export const RING_PRESETS = ['08:00', '09:00', '12:00', '15:00', '18:00', '20:00'] as const;
export const DEFAULT_RING_TIME = '09:00';
/** A shorter call is not one to follow up. */
export const GOOD_CALL_MS = 30_000;

export type RingDay = 'today' | 'tomorrow';
export type QuietHours = RingSettings['quiet_hours'];
/** Whether a ring can be booked for a time: `soon` is under the few minutes the agent needs. */
export type TimeState = 'ok' | 'past' | 'soon' | 'quiet';

/** What to say when the chosen time cannot be booked. */
export const TIME_PROBLEM: Record<Exclude<TimeState, 'ok'>, string> = {
  past: 'That time has already passed. Pick a later one.',
  soon: 'That time is too close. Pick one at least 5 minutes from now.',
  quiet: 'That time is inside your quiet hours. Your phone would not ring.',
};

/** The instant "HH:MM" is on that day, by the phone's own calendar, so clock changes are right. */
export function dueAt(day: RingDay, hhmm: string, now: Date): Date {
  const [hours, minutes] = hhmm.split(':').map(Number);
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + (day === 'tomorrow' ? 1 : 0),
    hours,
    minutes,
  );
}

/** The next morning: after midnight that is today's. */
export function nextMorning(now: Date): RingDay {
  return now.getHours() < 5 ? 'today' : 'tomorrow';
}

export function timeState(due: Date, now: Date, quiet: QuietHours): TimeState {
  const ahead = due.getTime() - now.getTime();
  if (ahead <= 0) return 'past';
  if (ahead < PLANNED_RING_MIN_AHEAD_MS) return 'soon';
  return inQuietHours(quiet, due) ? 'quiet' : 'ok';
}

/** `wanted` when it can be booked that day, else the first preset that can, else nothing. */
export function usableTime(
  day: RingDay,
  now: Date,
  quiet: QuietHours,
  wanted: string = DEFAULT_RING_TIME,
): string | undefined {
  return [wanted, ...RING_PRESETS].find(
    (time) => timeState(dueAt(day, time, now), now, quiet) === 'ok',
  );
}

/** The day and clock time a booking is shown as now; undefined when it is neither day. */
export function choiceOf(due: Date, now: Date): { day: RingDay; time: string } | undefined {
  const time = `${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}`;
  const day = (['today', 'tomorrow'] as const).find(
    (each) => dueAt(each, time, now).toDateString() === due.toDateString(),
  );
  return day === undefined ? undefined : { day, time };
}

/** The time as this phone writes it. Its spaces never break, so "9:00" keeps its "AM". */
export function formatRingTime(date: Date, locale?: string): string {
  return date
    .toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    .replace(/\s/g, '\u00a0');
}

/** "Today" or "Tomorrow"; the weekday when travel moved a booking to another day. */
export function dayLabel(due: Date, now: Date, locale?: string): string {
  switch (choiceOf(due, now)?.day) {
    case 'today':
      return 'Today';
    case 'tomorrow':
      return 'Tomorrow';
    case undefined:
      return due.toLocaleDateString(locale, { weekday: 'long' });
  }
}

/** "Tomorrow, 9:00 AM" */
export function plannedLabel(planned: PlannedRing, now: Date, locale?: string): string {
  const due = new Date(planned.due_at);
  return `${dayLabel(due, now, locale)}, ${formatRingTime(due, locale)}`;
}

/** "Ring me tomorrow, 9:00 AM" */
export function bookLabel(day: RingDay, due: Date, locale?: string): string {
  return `Ring me ${day}, ${formatRingTime(due, locale)}`;
}

export function keepComputerOn(name: string): string {
  return `${name} will ring you. Keep its computer on.`;
}

/** A call worth another one: it connected, lasted, ended normally, and nothing is for sale. */
export function goodCall(input: {
  call: CallState;
  connectedAt: number | undefined;
  finishedAt: number | undefined;
  demo: boolean;
  buying: boolean;
}): boolean {
  const { call, connectedAt, finishedAt, demo, buying } = input;
  return (
    call.status === 'ENDED' &&
    connectedAt !== undefined &&
    finishedAt !== undefined &&
    finishedAt - connectedAt >= GOOD_CALL_MS &&
    !demo &&
    !buying
  );
}
