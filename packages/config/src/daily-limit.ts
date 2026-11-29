/** New people let in per UTC day; null means no limit (ADR-051). */
export type DailyLimit = number | null;

/** `off`, a whole number, or undefined when not set. Throws on anything else. */
export function parseDailyLimit(text: string | undefined): DailyLimit | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  const value = text.trim().toLowerCase();
  if (value === 'off') return null;
  if (!/^\d+$/.test(value)) throw new Error('SIGNUP_DAILY_LIMIT must be off or a whole number');
  const number = Number(value);
  if (number > 100_000) throw new Error('SIGNUP_DAILY_LIMIT is at most 100000');
  return number;
}
