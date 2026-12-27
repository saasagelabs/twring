/**
 * Process-wide health of the hearing (STT) links on Twring's keys (ADR-056), so one refused key
 * or outage is skipped by new calls instead of being tried again by every one. A person's own key
 * never uses this: their key's state is per call.
 *
 * A link that failed is down for a cooldown (10 minutes for a key problem, 60 seconds for an
 * outage). After it, the next call that would use it starts one background probe and still uses
 * the next link; only a probe that opens a session marks the link up again (livekit/agents
 * `stt/fallback_adapter.py` recovers the same way, in the background). Cartesia's ink-preview
 * (Indonesian, ADR-059) has its own link, so a preview outage never takes ink-2 down, and so do
 * Deepgram's Indonesian links (flux v1.5 with the id hint) and the links of a call that switched to
 * Tamil (flux v1.5, ADR-069), so a refusal there never moves anyone else's hearing.
 */
export type SttLinkId =
  | 'deepgram'
  | 'deepgram_backup'
  | 'deepgram_id'
  | 'deepgram_id_backup'
  | 'deepgram_v15'
  | 'deepgram_v15_backup'
  | 'cartesia'
  | 'cartesia_preview';
export type SttFailureClass = 'key' | 'outage';

export const KEY_COOLDOWN_MS = 10 * 60_000;
export const OUTAGE_COOLDOWN_MS = 60_000;

export interface SttHealthLogger {
  info(fields: Record<string, unknown>, message?: string): void;
  warn(fields: Record<string, unknown>, message?: string): void;
}

/** Opens the link once and closes it; resolves when the link works, rejects when it does not. */
export type SttProbe = () => Promise<void>;

interface Down {
  until: number;
  cooldown: number;
  probing: boolean;
}

export class SttHealth {
  private readonly down = new Map<SttLinkId, Down>();

  constructor(
    private readonly now: () => number,
    private readonly logger?: SttHealthLogger,
  ) {}

  /** Marks a link down; `stt_link_down` is logged only when it was up (the alert counts it). */
  markDown(id: SttLinkId, cls: SttFailureClass, reasonCode: string): void {
    const cooldown = cls === 'key' ? KEY_COOLDOWN_MS : OUTAGE_COOLDOWN_MS;
    const was = this.down.get(id);
    if (was !== undefined) {
      was.until = this.now() + cooldown;
      was.cooldown = cooldown;
      return;
    }
    this.down.set(id, { until: this.now() + cooldown, cooldown, probing: false });
    this.logger?.warn(
      { event: 'stt_link_down', link: id, reason_code: reasonCode, cooldown_s: cooldown / 1000 },
      'hearing link down',
    );
  }

  /**
   * Whether a new call may use the link now. A link whose cooldown ran out starts one probe (when
   * `probe` is given) and stays unusable until the probe succeeds.
   */
  usable(id: SttLinkId, probe?: SttProbe): boolean {
    const state = this.down.get(id);
    if (state === undefined) return true;
    if (state.probing || this.now() < state.until || probe === undefined) return false;
    state.probing = true;
    void probe().then(
      () => {
        if (this.down.get(id) !== state) return;
        this.down.delete(id);
        this.logger?.info({ event: 'stt_link_restored', link: id }, 'hearing link restored');
      },
      () => {
        state.probing = false;
        state.until = this.now() + state.cooldown;
      },
    );
    return false;
  }

  isDown(id: SttLinkId): boolean {
    return this.down.has(id);
  }
}
