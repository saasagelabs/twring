/**
 * How long an operator deletion keeps the person out (ADR-058): longer than the 1 hour access token,
 * so a token issued before the delete cannot sign them back in and recreate their place or agents.
 */
export const DELETED_TOMBSTONE_MS = 2 * 60 * 60_000;

/**
 * In-process record of Delete my data runs, shared by the routes that delete a person's data and
 * the routes that save it after a slow check (a speech key). A save that started before, or
 * finishes during, a deletion is dropped instead of re-adding what was just removed.
 */
export class UserDeletions {
  private readonly running = new Map<string, number>();
  private readonly epochs = new Map<string, number>();
  /**
   * Operator deletions by user id and when they finished. In memory only: a restart clears it,
   * which is acceptable since a restart takes longer than most stale tokens have left.
   */
  private readonly deleted = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** An operator deletion finished: refuse this account id for DELETED_TOMBSTONE_MS. */
  markDeleted(userId: string): void {
    this.prune();
    this.deleted.delete(userId);
    this.deleted.set(userId, this.now());
  }

  /** True within DELETED_TOMBSTONE_MS of `markDeleted`. A new sign-up has a new id, never this. */
  recentlyDeleted(userId: string): boolean {
    const at = this.deleted.get(userId);
    return at !== undefined && this.now() - at < DELETED_TOMBSTONE_MS;
  }

  /** How many tombstones are kept (tests). */
  tombstoneCount(): number {
    return this.deleted.size;
  }

  /** Drops expired tombstones; the map is in insertion (and so time) order. */
  private prune(): void {
    const now = this.now();
    for (const [userId, at] of this.deleted) {
      if (now - at < DELETED_TOMBSTONE_MS) break;
      this.deleted.delete(userId);
    }
  }

  /** Marks a deletion as running; call `end` when its sweeps are done. */
  begin(userId: string): void {
    this.running.set(userId, (this.running.get(userId) ?? 0) + 1);
    this.epochs.set(userId, this.epoch(userId) + 1);
  }

  end(userId: string): void {
    const left = (this.running.get(userId) ?? 1) - 1;
    if (left > 0) this.running.set(userId, left);
    else this.running.delete(userId);
  }

  /** How many deletions have started for this person; compare before and after a slow step. */
  epoch(userId: string): number {
    return this.epochs.get(userId) ?? 0;
  }

  /** True while a deletion runs, or when one started since `epoch` was read. */
  interrupted(userId: string, since: number): boolean {
    return this.running.has(userId) || this.epoch(userId) !== since;
  }
}
