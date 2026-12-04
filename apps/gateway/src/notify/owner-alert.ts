import type { EmailSender } from '../email/sender';

/**
 * Emails the owner about the service (wave 1: today's calling is running out). Sent through the
 * shared email sender (EMAIL_PROVIDER), at most once per subject per UTC day so a busy day sends one
 * email, not hundreds. Never throws: an alert must not affect what triggered it. Resolves true
 * when the email went out (or already went out within the repeat window), false when it failed.
 */
export type OwnerAlert = (
  subject: string,
  text: string,
  options?: { repeatAfterMs?: number },
) => Promise<boolean>;

export function createOwnerAlert(options: {
  send: EmailSender;
  to: string;
  now?: () => number;
  log: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}): OwnerAlert {
  const now = options.now ?? Date.now;
  const sentOn = new Map<string, { day: string; at: number }>();

  return async (subject, text, alertOptions) => {
    const at = now();
    const day = new Date(at).toISOString().slice(0, 10);
    const last = sentOn.get(subject);
    // Once a UTC day by default; with repeatAfterMs, again once that long has passed (a second
    // outage the same day still reaches the owner).
    const repeat = alertOptions?.repeatAfterMs;
    if (last !== undefined && (repeat === undefined ? last.day === day : at - last.at < repeat)) {
      return true;
    }
    // Claimed before sending so two triggers at once send one email; released if it fails, so
    // the next trigger tries again.
    const claim = { day, at };
    sentOn.set(subject, claim);
    const release = () => {
      if (sentOn.get(subject) === claim) {
        if (last === undefined) sentOn.delete(subject);
        else sentOn.set(subject, last);
      }
    };
    // The sender never throws and logs its own failures.
    const result = await options.send({ to: options.to, subject, text });
    if (result !== 'sent') {
      // A lost answer may have been delivered: keep the claim so the owner gets no copy.
      if (result !== 'unknown') release();
      options.log.warn({ event: 'owner_alert_failed', result }, 'owner alert failed');
      return false;
    }
    options.log.info({ event: 'owner_alert_sent', subject }, 'owner alert sent');
    return true;
  };
}
