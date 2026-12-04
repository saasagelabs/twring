/** A chat notice waiting for the one slot above the composer. */
export interface ChatNotice {
  key: string;
  /** Order of arrival: a larger number is newer. */
  since: number;
}

/** The one notice to show: the newest; on a tie, the one listed first. */
export function pickNotice<T extends ChatNotice>(
  notices: readonly (T | undefined | false)[],
): T | undefined {
  let best: T | undefined;
  for (const notice of notices) {
    if (!notice) continue;
    if (best === undefined || notice.since > best.since) best = notice;
  }
  return best;
}

/** Keys in order of arrival: keeps the order of those still active, appends the new ones. */
export function arrivalOrder(previous: readonly string[], active: readonly string[]): string[] {
  const kept = previous.filter((key) => active.includes(key));
  return [...kept, ...active.filter((key) => !kept.includes(key))];
}

/** A notice not yet in the arrival order is the newest. */
export function arrivalNumber(order: readonly string[], key: string): number {
  const index = order.indexOf(key);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index + 1;
}
