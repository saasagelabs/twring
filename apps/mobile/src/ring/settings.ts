import type { RingSettings } from './protocol';

/** What the Settings screen edits. Times are "HH:MM" in the phone's time zone. */
export interface RingSettingsForm {
  dnd: boolean;
  quietEnabled: boolean;
  start: string;
  end: string;
  afterCallResult?: 'ring' | 'message';
  /** Each call's transcript goes to the agent's chat. Off unless turned on. */
  callTranscripts?: boolean;
  /** Seconds before a `soon` message nobody has seen rings. Absent when the server has no such setting. */
  soonRingAfterS?: number;
}

/** What the row offers, in minutes. */
export const SOON_RING_MINUTES = [1, 2, 5, 10, 30] as const;

/** "1 minute", "2 minutes". */
export function minutesLabel(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

export const DEFAULT_QUIET_START = '22:00';
export const DEFAULT_QUIET_END = '07:00';

/** Whether two forms show the same choices (an untouched form equals the one it was filled from). */
export function sameForm(a: RingSettingsForm, b: RingSettingsForm): boolean {
  return (
    a.dnd === b.dnd &&
    a.quietEnabled === b.quietEnabled &&
    a.start === b.start &&
    a.end === b.end &&
    (a.afterCallResult ?? 'ring') === (b.afterCallResult ?? 'ring') &&
    (a.callTranscripts ?? false) === (b.callTranscripts ?? false) &&
    a.soonRingAfterS === b.soonRingAfterS
  );
}

export function formFromSettings(settings: RingSettings): RingSettingsForm {
  return {
    dnd: settings.dnd,
    quietEnabled: settings.quiet_hours?.enabled ?? false,
    start: settings.quiet_hours?.start ?? DEFAULT_QUIET_START,
    end: settings.quiet_hours?.end ?? DEFAULT_QUIET_END,
    afterCallResult: settings.after_call_result ?? 'ring',
    callTranscripts: settings.call_transcripts ?? false,
    ...(settings.soon_ring_after_s !== undefined && {
      soonRingAfterS: settings.soon_ring_after_s,
    }),
  };
}

/** "7:5" is not a time; "7:05", "07:05" and "0705" are 07:05. Undefined when not a time. */
export function normalizeClock(text: string): string | undefined {
  const match = /^\s*(\d{1,2}):?(\d{2})\s*$/.exec(text);
  if (match === null) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return undefined;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export type SettingsCheck =
  { ok: true; settings: RingSettings } | { ok: false; field: 'start' | 'end' };

/**
 * The request for `PUT /v1/me/ring-settings`. Quiet hours are only sent once turned on at least
 * once (`previous` had them, or they are on now), so the times are kept when switched off.
 */
export function settingsFromForm(
  form: RingSettingsForm,
  timeZone: string,
  previous?: RingSettings,
  chatsAvailable = false,
): SettingsCheck {
  const everSet = form.quietEnabled || (previous?.quiet_hours ?? null) !== null;
  const afterCall = chatsAvailable
    ? { after_call_result: form.afterCallResult ?? 'ring' }
    : previous?.after_call_result === undefined
      ? {}
      : { after_call_result: previous.after_call_result };
  // A server from before call transcripts refuses the field (its schema is strict): send it only
  // once the server has reported it, or when the person turns transcripts on.
  const transcripts =
    previous?.call_transcripts !== undefined || form.callTranscripts === true
      ? { call_transcripts: form.callTranscripts ?? false }
      : {};
  // The same: only a server that has reported it takes it.
  const soonRing =
    previous?.soon_ring_after_s !== undefined
      ? { soon_ring_after_s: form.soonRingAfterS ?? previous.soon_ring_after_s }
      : {};
  if (!everSet) {
    return {
      ok: true,
      settings: { dnd: form.dnd, quiet_hours: null, ...afterCall, ...transcripts, ...soonRing },
    };
  }
  const start = normalizeClock(form.start);
  if (start === undefined) return { ok: false, field: 'start' };
  const end = normalizeClock(form.end);
  if (end === undefined) return { ok: false, field: 'end' };
  return {
    ok: true,
    settings: {
      dnd: form.dnd,
      ...afterCall,
      ...transcripts,
      ...soonRing,
      quiet_hours: { enabled: form.quietEnabled, start, end, tz: timeZone },
    },
  };
}

/** Resolve a save to the form the screen should display, including on a failed PUT. */
export async function persistRingSettings(
  request: RingSettings,
  previous: RingSettings,
  update: (settings: RingSettings) => Promise<RingSettings>,
): Promise<
  | { ok: true; settings: RingSettings; form: RingSettingsForm }
  | { ok: false; error: unknown; form: RingSettingsForm }
> {
  try {
    const settings = await update(request);
    return { ok: true, settings, form: formFromSettings(settings) };
  } catch (error) {
    return { ok: false, error, form: formFromSettings(previous) };
  }
}

/** The phone's IANA time zone (e.g. "Asia/Kolkata"); UTC when the runtime cannot say. */
export function deviceTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone !== '' ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** One line for the Settings row. */
export function ringSummary(settings: RingSettings): string {
  if (settings.dnd) return 'Do not disturb is on. Agents cannot ring you.';
  const quiet = settings.quiet_hours;
  if (quiet?.enabled === true) return `Quiet from ${quiet.start} to ${quiet.end}.`;
  return 'Agents can ring you any time.';
}

/**
 * Orders settings reads against saves. A read may apply only when no save is in flight and no
 * save began after the read was issued, so an old answer never overwrites a newer save.
 */
export function createSettingsReadGate() {
  let saves = 0;
  let saving = false;
  return {
    /** Call when a read is issued; the returned check says whether its answer may apply. */
    issueRead(): () => boolean {
      const issuedAt = saves;
      return () => !saving && saves === issuedAt;
    },
    saveStarted(): void {
      saves += 1;
      saving = true;
    },
    saveEnded(): void {
      saving = false;
    },
  };
}

/** The part of the form one control edits, so a save can be tracked and reverted per control. */
export type SaveField =
  'dnd' | 'quietEnabled' | 'callTranscripts' | 'afterCallResult' | 'soonRingAfter' | 'times';

/** `target` with only `fields` taken from `source`: the rest of `target` stays as it is. */
export function applyFields(
  target: RingSettingsForm,
  fields: Iterable<SaveField>,
  source: RingSettingsForm,
): RingSettingsForm {
  const next = { ...target };
  for (const field of fields) {
    switch (field) {
      case 'dnd':
        next.dnd = source.dnd;
        break;
      case 'quietEnabled':
        next.quietEnabled = source.quietEnabled;
        break;
      case 'callTranscripts':
        next.callTranscripts = source.callTranscripts;
        break;
      case 'afterCallResult':
        next.afterCallResult = source.afterCallResult;
        break;
      case 'soonRingAfter':
        next.soonRingAfterS = source.soonRingAfterS;
        break;
      case 'times':
        next.start = source.start;
        next.end = source.end;
        break;
      default: {
        const unreachable: never = field;
        throw new Error(`Unknown field ${String(unreachable)}`);
      }
    }
  }
  return next;
}

/** What one save run reports: `form` is what the server has (success) or had before (failure). */
export interface SaveOutcome {
  ok: boolean;
  form: RingSettingsForm;
  /** Why a failed save failed. */
  error?: unknown;
}

/**
 * Serializes saves. Taps made while a save runs wait and are sent as one follow-up save of the
 * latest form, so two quick taps on different switches both persist. Only the controls with a
 * save pending are reported, so the others stay live. A failed save reverts only its own fields
 * in the waiting form too, so the follow-up does not resend the failed value.
 */
/** What the error line under the settings shows: the fields that failed and the values meant. */
export interface SaveFailure<E> {
  error: E;
  /** The form the failed saves meant to send (Retry re-applies `fields` from it). */
  next: RingSettingsForm;
  fields: ReadonlySet<SaveField>;
}

/**
 * Folds a settled save into the error line. Failures add up, so a quick second tap cannot hide the
 * first one's error; a field leaves the line once a later save carrying it succeeds.
 */
export function foldSaveError<E>(
  previous: SaveFailure<E> | undefined,
  settled: { ok: true } | { ok: false; error: E },
  fields: ReadonlySet<SaveField>,
  sent: RingSettingsForm,
): SaveFailure<E> | undefined {
  if (!settled.ok) {
    return {
      error: settled.error,
      fields: new Set([...(previous?.fields ?? []), ...fields]),
      next: previous === undefined ? sent : applyFields(previous.next, fields, sent),
    };
  }
  if (previous === undefined) return undefined;
  const left = new Set([...previous.fields].filter((field) => !fields.has(field)));
  return left.size === 0 ? undefined : { ...previous, fields: left };
}

export function createSaveQueue(options: {
  /** Saves `form`; undefined when there was nothing to send (e.g. invalid times). */
  run: (form: RingSettingsForm, fields: ReadonlySet<SaveField>) => Promise<SaveOutcome | undefined>;
  onPending: (pending: ReadonlySet<SaveField>) => void;
  onSettled: (
    outcome: SaveOutcome | undefined,
    fields: ReadonlySet<SaveField>,
    sent: RingSettingsForm,
  ) => void;
}) {
  let running = false;
  let inflight: ReadonlySet<SaveField> = new Set();
  let queued = undefined as { form: RingSettingsForm; fields: Set<SaveField> } | undefined;

  function takeQueued() {
    const waiting = queued;
    queued = undefined;
    return waiting;
  }

  function report() {
    options.onPending(new Set([...inflight, ...(queued?.fields ?? [])]));
  }

  async function drain(first: { form: RingSettingsForm; fields: Set<SaveField> }) {
    running = true;
    let job: { form: RingSettingsForm; fields: Set<SaveField> } | undefined = first;
    while (job !== undefined) {
      inflight = job.fields;
      report();
      let outcome: SaveOutcome | undefined;
      try {
        outcome = await options.run(job.form, job.fields);
      } catch {
        outcome = undefined;
      }
      const done = job.fields;
      const sent = job.form;
      inflight = new Set();
      const waiting = takeQueued();
      if (outcome !== undefined && !outcome.ok && waiting !== undefined)
        waiting.form = applyFields(waiting.form, done, outcome.form);
      job = waiting;
      options.onSettled(outcome, done, sent);
      if (job === undefined) report();
    }
    running = false;
  }

  return {
    enqueue(form: RingSettingsForm, field: SaveField | readonly SaveField[]): void {
      const added = typeof field === 'string' ? [field] : field;
      if (running) {
        queued = { form, fields: new Set([...(queued?.fields ?? []), ...added]) };
        report();
        return;
      }
      void drain({ form, fields: new Set(added) });
    },
  };
}

/**
 * Changing one end of quiet hours: the new form, or `invalid` when start and end would be the
 * same time (a range of no time at all). An invalid range is never saved.
 */
export function withQuietTime(
  form: RingSettingsForm,
  field: 'start' | 'end',
  value: string,
): { ok: true; form: RingSettingsForm } | { ok: false; field: 'start' | 'end' } {
  const next = { ...form, [field]: value };
  return next.start === next.end ? { ok: false, field } : { ok: true, form: next };
}
