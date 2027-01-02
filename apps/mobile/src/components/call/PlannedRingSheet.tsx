import type { PlannedRing } from '@twring/contracts';
import { useState } from 'react';
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import { apiErrorCopy } from '@/api/errors';
import {
  bookLabel,
  choiceOf,
  DEFAULT_RING_TIME,
  dueAt,
  formatRingTime,
  keepComputerOn,
  nextMorning,
  plannedLabel,
  RING_PRESETS,
  TIME_PROBLEM,
  timeState,
  usableTime,
  type RingDay,
  type TimeState,
} from '@/call/planned-ring';
import type { PlannedRingModel, PlannedRingState } from '@/call/planned-ring-model';
import { ErrorNotice } from '@/components/ErrorNotice';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { TextButton } from '@/components/TextButton';
import { Stepper, stepClock } from '@/components/TimePickerSheet';
import { useNow } from '@/hooks/useNow';
import { playCallFeedback } from '@/platform/haptics';
import { callPalette as palette, radius, space, type } from '@/theme/tokens';

const DAYS: readonly { day: RingDay; label: string }[] = [
  { day: 'today', label: 'Today' },
  { day: 'tomorrow', label: 'Tomorrow' },
];
const CHIP_HINT: Record<TimeState, string | undefined> = {
  ok: undefined,
  past: 'Already past',
  soon: 'Too close to now',
  quiet: 'Inside your quiet hours',
};

/** A booking just made: felt, and said (Android reads the card's live region by itself). */
export function announceBooked(planned: PlannedRing, name: string): void {
  playCallFeedback('connected');
  if (Platform.OS === 'ios') {
    AccessibilityInfo.announceForAccessibility(
      `${plannedLabel(planned, new Date())}. ${keepComputerOn(name)}`,
    );
  }
}

interface Props {
  visible: boolean;
  ring: { state: PlannedRingState; model: PlannedRingModel };
  name: string;
  /** Adds "Cancel this call", where the sheet is the only place to do it. */
  canCancel?: boolean;
  onClose: () => void;
}

/** Picks the day and the time an agent rings, and books it. */
export function PlannedRingSheet({ visible, ...body }: Props) {
  return (
    <Sheet visible={visible} title={`When should ${body.name} ring?`} onClose={body.onClose}>
      {visible && <PlannedRingBody {...body} />}
    </Sheet>
  );
}

/** Mounted only while the sheet is open, so each opening starts from what is booked. */
export function PlannedRingBody({
  ring: { state, model },
  name,
  canCancel = false,
  onClose,
}: Omit<Props, 'visible'>) {
  const now = useNow();
  const { fontScale } = useWindowDimensions();
  const { planned, quiet, busy, error } = state;
  const [choice, setChoice] = useState<{ day: RingDay; time: string }>(
    () =>
      (planned === null ? undefined : choiceOf(new Date(planned.due_at), now)) ?? {
        day: nextMorning(now),
        time: usableTime(nextMorning(now), now, quiet) ?? DEFAULT_RING_TIME,
      },
  );
  const [exact, setExact] = useState(() => !RING_PRESETS.some((preset) => preset === choice.time));
  const due = dueAt(choice.day, choice.time, now);
  const chosen = timeState(due, now, quiet);
  const pick = (next: { day: RingDay; time: string }) => {
    model.clearError();
    setChoice(next);
  };
  const [hours = '00', minutes = '00'] = choice.time.split(':');
  const chipWidth =
    fontScale > 1.9 ? styles.chipWhole : fontScale > 1.1 ? styles.chipHalf : styles.chipThird;

  return (
    <View style={styles.body}>
      <View accessibilityRole="radiogroup" accessibilityLabel="Day" style={styles.days}>
        {DAYS.map(({ day, label }) => {
          const selected = day === choice.day;
          return (
            <Pressable
              key={day}
              accessibilityRole="radio"
              accessibilityState={{ selected, checked: selected, disabled: busy }}
              disabled={busy}
              onPress={() =>
                pick({ day, time: usableTime(day, now, quiet, choice.time) ?? choice.time })
              }
              style={({ pressed }) => [
                styles.day,
                selected && styles.daySelected,
                { opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Text
                style={[type.rowLabel, styles.centered, selected ? styles.accent : styles.quiet]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel="Time" style={styles.chips}>
        {RING_PRESETS.map((preset) => {
          const presetDue = dueAt(choice.day, preset, now);
          const possible = timeState(presetDue, now, quiet);
          const selected = preset === choice.time;
          const disabled = busy || possible !== 'ok';
          return (
            <Pressable
              key={preset}
              accessibilityRole="radio"
              accessibilityState={{ selected, checked: selected, disabled }}
              accessibilityHint={CHIP_HINT[possible]}
              disabled={disabled}
              onPress={() => {
                setExact(false);
                pick({ ...choice, time: preset });
              }}
              style={({ pressed }) => [
                styles.chip,
                chipWidth,
                selected && styles.chipSelected,
                { opacity: disabled ? 0.45 : pressed ? 0.8 : 1 },
              ]}
            >
              <Text
                style={[type.rowLabel, styles.centered, selected ? styles.accent : styles.plain]}
              >
                {formatRingTime(presetDue)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {exact ? (
        <View style={styles.steppers}>
          <Stepper
            unit="hour"
            value={hours}
            onStep={(d) => pick({ ...choice, time: stepClock(choice.time, 'hour', d) })}
          />
          <Text style={[type.title, styles.quiet]}>:</Text>
          <Stepper
            unit="minute"
            value={minutes}
            onStep={(d) => pick({ ...choice, time: stepClock(choice.time, 'minute', d) })}
          />
        </View>
      ) : (
        <View style={styles.exact}>
          <TextButton label="Choose an exact time" disabled={busy} onPress={() => setExact(true)} />
        </View>
      )}
      {error !== undefined && <ErrorNotice error={apiErrorCopy(error)} />}
      <PrimaryButton
        label={bookLabel(choice.day, due)}
        disabled={busy || chosen !== 'ok'}
        onPress={() =>
          void model.plan(due).then((ok) => {
            if (!ok) return;
            const booked = model.getState().planned;
            if (booked !== null) announceBooked(booked, name);
            onClose();
          })
        }
      />
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.note, chosen === 'ok' ? styles.quiet : styles.problem]}
      >
        {chosen === 'ok' ? 'If its computer is off then, you get a message.' : TIME_PROBLEM[chosen]}
      </Text>
      {canCancel && planned !== null && (
        <View style={styles.exact}>
          <TextButton
            label="Cancel this call"
            tone="danger"
            disabled={busy}
            onPress={() =>
              void model.cancel().then((ok) => {
                if (ok) onClose();
              })
            }
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.md },
  days: {
    flexDirection: 'row',
    padding: space.xs,
    borderRadius: radius.md,
    backgroundColor: palette.background,
  },
  day: {
    flex: 1,
    minHeight: 48,
    borderRadius: radius.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  daySelected: { backgroundColor: palette.accentTintStrong },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  chip: {
    flexGrow: 1,
    minHeight: 50,
    paddingHorizontal: space.xs,
    borderRadius: radius.button,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surfaceRaised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipThird: { flexBasis: '30%' },
  chipHalf: { flexBasis: '45%' },
  chipWhole: { flexBasis: '100%' },
  chipSelected: { borderColor: palette.borderAccent, backgroundColor: palette.accentTintStrong },
  steppers: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.lg },
  exact: { alignItems: 'center' },
  centered: { textAlign: 'center' },
  accent: { color: palette.accent },
  plain: { color: palette.textPrimary },
  quiet: { color: palette.textSecondary },
  problem: { color: palette.warning },
  note: { ...type.support, lineHeight: 20, textAlign: 'center' },
});
