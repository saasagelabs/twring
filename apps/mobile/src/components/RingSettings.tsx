import { router } from 'expo-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';
import { ErrorNotice } from '@/components/ErrorNotice';
import { Choice } from '@/components/Choice';
import { NoticeLine } from '@/components/NoticeLine';
import { SettingsGroup, SettingsRow } from '@/components/SettingsGroup';
import { Sheet } from '@/components/Sheet';
import { TimePickerSheet } from '@/components/TimePickerSheet';
import { Toggle } from '@/components/Toggle';
import { UnavailableRow } from '@/components/UnavailableRow';
import { useFocusRefresh } from '@/hooks/foreground';
import { ringPlatform } from '@/platform/ring';
import type { RingSettings as Settings } from '@/ring/protocol';
import { readyToRingValue } from '@/ring/readiness';
import { TEST_RING_COPY, testRingNotice } from '@/ring/test-ring';
import { useReadiness } from '@/ring/use-readiness';
import { useTestRing } from '@/ring/use-test-ring';
import { savedScreens } from '@/saved/screens';
import {
  applyFields,
  createSaveQueue,
  createSettingsReadGate,
  deviceTimeZone,
  foldSaveError,
  formFromSettings,
  minutesLabel,
  sameForm,
  SOON_RING_MINUTES,
  persistRingSettings,
  settingsFromForm,
  withQuietTime,
  type RingSettingsForm,
  type SaveFailure,
  type SaveField,
  type SaveOutcome,
} from '@/ring/settings';
import { space, type, usePalette } from '@/theme/tokens';

type Load =
  | { state: 'loading' }
  /** `saved`: from last time, until the server's answer lands. */
  | { state: 'loaded'; settings: Settings; saved?: true }
  | { state: 'failed'; error: ErrorCopy };

/** Which end of quiet hours the time picker is changing. */
type PickerField = 'start' | 'end';

function LabeledSwitch({
  label,
  hint,
  value,
  disabled,
  pending = false,
  onChange,
}: {
  label: string;
  hint: string;
  value: boolean;
  disabled: boolean;
  /** A save is on its way: the switch shows its new state, waits, and says so. */
  pending?: boolean;
  onChange: (value: boolean) => void;
}) {
  const palette = usePalette();
  return (
    <View
      accessible
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked: value, disabled: disabled || pending, busy: pending }}
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={() => {
        if (!disabled && !pending) onChange(!value);
      }}
      style={[styles.switchRow, { borderColor: palette.border }]}
    >
      <View style={styles.flex}>
        <Text style={[type.rowLabel, { color: palette.textPrimary }]}>{label}</Text>
        <Text style={[type.support, { color: palette.textSecondary }]}>{hint}</Text>
      </View>
      <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        <Toggle
          accessibilityLabel={label}
          value={value}
          disabled={disabled || pending}
          onValueChange={onChange}
        />
      </View>
    </View>
  );
}

/**
 * Settings, Calls: Ready to ring, a test ring, Do not disturb, quiet hours and what comes after a
 * call's work. The rows after it (Today's calling) arrive as `footer`.
 */
export function RingSettings({
  footer,
  chatsAvailable = false,
}: {
  footer?: ReactNode;
  chatsAvailable?: boolean;
}) {
  const palette = usePalette();
  const readiness = useReadiness();
  const testRing = useTestRing();
  const [load, setLoad] = useState<Load>(() => {
    const saved = savedScreens.peek('ring');
    return saved === undefined
      ? { state: 'loading' }
      : { state: 'loaded', settings: saved, saved: true };
  });
  const [form, setForm] = useState<RingSettingsForm | undefined>(() =>
    load.state === 'loaded' ? formFromSettings(load.settings) : undefined,
  );
  const [saveError, setSaveError] = useState<SaveFailure<ErrorCopy>>();
  const [resultSheet, setResultSheet] = useState(false);
  const [invalid, setInvalid] = useState<PickerField | undefined>(undefined);
  const [picking, setPicking] = useState<PickerField>();
  // Fields whose save is on its way: their switch waits instead of taking a second tap.
  const [pending, setPending] = useState<ReadonlySet<SaveField>>(new Set());

  // A save wins over any read issued before it ended, even one that answers after it.
  const readGate = useRef(createSettingsReadGate()).current;
  const readRef = useRef<AbortController | undefined>(undefined);
  // The settings the form was last filled from, to tell unsaved edits from an untouched form.
  const loadedRef = useRef<Settings | undefined>(
    load.state === 'loaded' ? load.settings : undefined,
  );
  // A change made on last time's settings: saved on top of the server's answer, so it never
  // undoes something changed since on another phone.
  const early = useRef<{ form: RingSettingsForm; fields: Set<SaveField> } | undefined>(undefined);
  const queueRef = useRef<ReturnType<typeof createSaveQueue> | undefined>(undefined);
  const [soonSheet, setSoonSheet] = useState(false);
  // Fetches settings; the initial state is already 'loading', so the effect sets no state itself.
  // A refetch keeps what is shown until the answer arrives, and a failed one keeps it too.
  function fetchSettings() {
    const api = twringApi();
    if (api === undefined) return () => undefined;
    readRef.current?.abort();
    const controller = new AbortController();
    readRef.current = controller;
    const canApply = readGate.issueRead();
    const keep = savedScreens.saver('ring');
    api.ringSettings(controller.signal).then(
      (settings) => {
        if (controller.signal.aborted || !canApply()) return;
        const shown = loadedRef.current;
        loadedRef.current = settings;
        setLoad({ state: 'loaded', settings });
        keep(settings);
        const change = early.current;
        early.current = undefined;
        if (change !== undefined) {
          const merged = applyFields(formFromSettings(settings), change.fields, change.form);
          setForm(merged);
          queueRef.current?.enqueue(merged, [...change.fields]);
          return;
        }
        // The switches now show what the server holds, so an old failure's Retry could undo a
        // change made since on another phone or the web: drop it.
        setSaveError(undefined);
        // Hours typed but not saved yet stay; an untouched form follows the newer settings.
        setForm((current) =>
          current === undefined || shown === undefined || sameForm(current, formFromSettings(shown))
            ? formFromSettings(settings)
            : current,
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // Settings from last time cannot be changed safely without the server's own copy.
        if (early.current !== undefined) {
          setPending(new Set());
          setForm(loadedRef.current && formFromSettings(loadedRef.current));
        }
        early.current = undefined;
        setLoad((current) =>
          current.state === 'loaded' && current.saved !== true
            ? current
            : { state: 'failed', error: apiErrorCopy(error) },
        );
      },
    );
    return () => controller.abort();
  }
  // Saves run one at a time; the queue is created once and reads the latest run through a ref.
  const runRef = useRef<(form: RingSettingsForm) => Promise<SaveOutcome | undefined>>(() =>
    Promise.resolve(undefined),
  );
  useEffect(() => {
    queueRef.current = createSaveQueue({
      run: (next) => runRef.current(next),
      // The switch already shows its new state; it only waits (no spinner, so no rows move).
      onPending: (fields) => setPending(fields),
      onSettled: (outcome, fields, sent) => {
        if (outcome === undefined) return;
        const settled = outcome.ok
          ? ({ ok: true } as const)
          : ({ ok: false, error: apiErrorCopy(outcome.error) } as const);
        setSaveError((previous) => foldSaveError<ErrorCopy>(previous, settled, fields, sent));
        setForm((current) =>
          current === undefined ? current : applyFields(current, fields, outcome.form),
        );
      },
    });
  }, []);
  // Settings change on other phones and the web: read them on every visit and return to the app.
  // Permissions and settings are both read on every visit and return to the app.
  useFocusRefresh(() => {
    void readiness.refresh();
    return fetchSettings();
  });
  useEffect(() => {
    runRef.current = async (next) => {
      const api = twringApi();
      if (api === undefined) return undefined;
      const previous = loadedRef.current;
      const check = settingsFromForm(next, deviceTimeZone(), previous, chatsAvailable);
      if (!check.ok) {
        setInvalid(check.field);
        return undefined;
      }
      setInvalid(undefined);
      readGate.saveStarted();
      const result = await persistRingSettings(
        check.settings,
        previous ?? check.settings,
        (request) => api.updateRingSettings(request),
      );
      readGate.saveEnded();
      if (result.ok) {
        loadedRef.current = result.settings;
        setLoad({ state: 'loaded', settings: result.settings });
        savedScreens.saver('ring')(result.settings);
      }
      return result.ok
        ? { ok: true, form: result.form }
        : { ok: false, form: result.form, error: result.error };
    };
  });
  function reload() {
    setLoad({ state: 'loading' });
    fetchSettings();
  }

  if (!ringPlatform.supported && !chatsAvailable)
    return footer === undefined ? null : <SettingsGroup title="Calls">{footer}</SettingsGroup>;

  function save(next: RingSettingsForm, field: SaveField | readonly SaveField[]) {
    if (twringApi() === undefined) return;
    setForm(next);
    if (load.state === 'loaded' && load.saved === true) {
      const added = typeof field === 'string' ? [field] : field;
      early.current = { form: next, fields: new Set([...(early.current?.fields ?? []), ...added]) };
      setPending(new Set(early.current.fields));
      // Its own read: leaving the screen must not drop the change.
      fetchSettings();
      return;
    }
    queueRef.current?.enqueue(next, field);
  }

  function openPicker(field: PickerField) {
    // A refused pick's message belongs to that pick, not to the next one.
    setInvalid(undefined);
    setPicking(field);
  }

  function pickTime(field: PickerField, value: string) {
    setPicking(undefined);
    if (form === undefined) return;
    // Quiet from 22:00 to 22:00 is no time at all: it never saves, and the row says why.
    const check = withQuietTime(form, field, value);
    if (!check.ok) {
      setInvalid(check.field);
      return;
    }
    setInvalid(undefined);
    save(check.form, 'times');
  }

  const resultLabel = 'When work finishes';
  const soonLabel = 'Ring me about an unread message after';
  const notice = testRingNotice(testRing.state);
  const sendingTest = testRing.state.kind === 'sending';

  return (
    <SettingsGroup title="Calls">
      {ringPlatform.supported && (
        <SettingsRow
          label="Ready to ring"
          value={readiness.read ? readyToRingValue(readiness.rows) : undefined}
          accessibilityHint="Opens what to allow so your agents can ring this phone"
          onPress={() => router.push('/settings/ready')}
        />
      )}
      {ringPlatform.supported && (
        <SettingsRow
          label="Send me a test ring"
          value={sendingTest ? TEST_RING_COPY.sending : undefined}
          accessibilityHint="Rings this phone once to check it works"
          onPress={() => {
            if (!sendingTest) testRing.start();
          }}
        />
      )}
      {notice !== undefined && (
        <View style={styles.notice}>
          <NoticeLine text={notice.text} tone={notice.tone} />
        </View>
      )}

      {load.state === 'loading' && (
        <ActivityIndicator
          accessibilityLabel="Loading call settings"
          color={palette.textSecondary}
        />
      )}
      {load.state === 'failed' && <UnavailableRow label="Call settings" onRetry={reload} />}
      {load.state === 'loaded' && form !== undefined && (
        <>
          {ringPlatform.supported && (
            <LabeledSwitch
              label="Do not disturb"
              hint="Agents cannot ring you. You can still call them."
              value={form.dnd}
              disabled={false}
              pending={pending.has('dnd')}
              onChange={(dnd) => save({ ...form, dnd }, 'dnd')}
            />
          )}
          {ringPlatform.supported && (
            <LabeledSwitch
              label="Quiet hours"
              hint={`No rings between these times (${deviceTimeZone()}).`}
              value={form.quietEnabled}
              disabled={false}
              pending={pending.has('quietEnabled')}
              onChange={(quietEnabled) => save({ ...form, quietEnabled }, 'quietEnabled')}
            />
          )}
          {ringPlatform.supported && form.quietEnabled && (
            <>
              <SettingsRow
                label="Starts"
                value={form.start}
                mono
                accessibilityLabel={`Quiet hours start, ${form.start}`}
                accessibilityHint="Opens a time picker"
                onPress={() => openPicker('start')}
              />
              <SettingsRow
                label="Ends"
                value={form.end}
                mono
                accessibilityLabel={`Quiet hours end, ${form.end}`}
                accessibilityHint="Opens a time picker"
                onPress={() => openPicker('end')}
              />
              <TimePickerSheet
                visible={picking !== undefined}
                title={picking === 'end' ? 'Quiet hours end' : 'Quiet hours start'}
                value={picking === 'end' ? form.end : form.start}
                onPick={(value) => picking !== undefined && pickTime(picking, value)}
                onClose={() => setPicking(undefined)}
              />
            </>
          )}
          {invalid !== undefined && (
            <Text
              accessibilityRole="alert"
              style={[type.caption, styles.explainer, { color: palette.danger }]}
            >
              Quiet hours need different start and end times.
            </Text>
          )}
          {chatsAvailable && ringPlatform.supported && (
            <>
              <SettingsRow
                label={resultLabel}
                value={form.afterCallResult === 'message' ? 'Send a message' : 'Ring me'}
                onPress={() => {
                  // Read the latest first so a choice never overwrites a newer one unseen.
                  fetchSettings();
                  setResultSheet(true);
                }}
              />
              <Sheet
                visible={resultSheet}
                title={resultLabel}
                onClose={() => setResultSheet(false)}
              >
                <View style={styles.choices}>
                  <Choice
                    raised
                    label="Ring me"
                    selected={form.afterCallResult === 'ring'}
                    onPress={() => {
                      setResultSheet(false);
                      if (form.afterCallResult !== 'ring')
                        save({ ...form, afterCallResult: 'ring' }, 'afterCallResult');
                    }}
                  />
                  <Choice
                    raised
                    label="Send a message"
                    selected={form.afterCallResult === 'message'}
                    onPress={() => {
                      setResultSheet(false);
                      if (form.afterCallResult !== 'message')
                        save({ ...form, afterCallResult: 'message' }, 'afterCallResult');
                    }}
                  />
                  <Text style={[type.caption, { color: palette.textSecondary }]}>
                    Your agent's answer is always saved in the chat.
                  </Text>
                </View>
              </Sheet>
            </>
          )}
          {/* A server from before this setting does not report it: no row. */}
          {chatsAvailable && ringPlatform.supported && form.soonRingAfterS !== undefined && (
            <>
              <SettingsRow
                label={soonLabel}
                value={minutesLabel(form.soonRingAfterS)}
                accessibilityHint="Opens a choice of times"
                onPress={() => {
                  // As above: read the latest first.
                  fetchSettings();
                  setSoonSheet(true);
                }}
              />
              <Sheet visible={soonSheet} title={soonLabel} onClose={() => setSoonSheet(false)}>
                <View style={styles.choices}>
                  {SOON_RING_MINUTES.map((minutes) => (
                    <Choice
                      key={minutes}
                      raised
                      label={minutesLabel(minutes * 60)}
                      selected={form.soonRingAfterS === minutes * 60}
                      onPress={() => {
                        setSoonSheet(false);
                        if (form.soonRingAfterS !== minutes * 60)
                          save({ ...form, soonRingAfterS: minutes * 60 }, 'soonRingAfter');
                      }}
                    />
                  ))}
                  <Text style={[type.caption, { color: palette.textSecondary }]}>
                    Only for messages your agent marks as needed soon. The phone rings once.
                  </Text>
                </View>
              </Sheet>
            </>
          )}
          {chatsAvailable && !ringPlatform.supported && (
            <Text style={[type.caption, styles.explainer, { color: palette.textSecondary }]}>
              Agents can't ring this phone. Their answers are saved in the chat.
            </Text>
          )}
          {chatsAvailable && load.settings.call_transcripts !== undefined && (
            <LabeledSwitch
              label="Call transcripts in chat"
              hint="After each call, what you and your agent said appears on the call in its chat. Not in private chats."
              value={form.callTranscripts ?? false}
              disabled={false}
              pending={pending.has('callTranscripts')}
              onChange={(callTranscripts) => save({ ...form, callTranscripts }, 'callTranscripts')}
            />
          )}
          {saveError !== undefined && (
            <ErrorNotice
              error={saveError.error}
              onRetry={() =>
                form !== undefined &&
                save(applyFields(form, saveError.fields, saveError.next), [...saveError.fields])
              }
            />
          )}
        </>
      )}
      {footer}
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  notice: { paddingHorizontal: space.lg, paddingVertical: 12 },
  explainer: { paddingHorizontal: space.lg, paddingVertical: 8 },
  choices: { gap: space.md },
  flex: { flex: 1, gap: 2 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    minHeight: 56,
    borderBottomWidth: StyleSheet.hairlineWidth,
    // Look v2: the divider is inset to the text, as in SettingsRow.
    marginHorizontal: space.lg,
    paddingVertical: 14,
  },
});
