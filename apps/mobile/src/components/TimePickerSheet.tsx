import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { TextButton } from '@/components/TextButton';
import { font } from '@/theme/fonts';
import { space, type, usePalette } from '@/theme/tokens';

/** Minutes move in steps of five: quiet hours do not need to be exact to the minute. */
export const MINUTE_STEP = 5;

export function clock(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** Moves `value` ("HH:MM") by whole hours or by `MINUTE_STEP` minutes, wrapping around midnight. */
export function stepClock(value: string, unit: 'hour' | 'minute', direction: 1 | -1): string {
  const [h = '0', m = '0'] = value.split(':');
  const total = Number(h) * 60 + Number(m) + direction * (unit === 'hour' ? 60 : MINUTE_STEP);
  const wrapped = ((total % 1440) + 1440) % 1440;
  return clock(Math.floor(wrapped / 60), wrapped % 60);
}

export function Stepper({
  unit,
  value,
  onStep,
}: {
  unit: 'hour' | 'minute';
  value: string;
  onStep: (direction: 1 | -1) => void;
}) {
  const palette = usePalette();
  const name = unit === 'hour' ? 'Hour' : 'Minute';
  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={name}
      accessibilityValue={{ text: value }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(e) => onStep(e.nativeEvent.actionName === 'increment' ? 1 : -1)}
      style={styles.stepper}
    >
      <Text style={[type.caption, { color: palette.textSecondary }]}>{name}</Text>
      <TextButton label="Later" accessibilityLabel={`Later ${unit}`} onPress={() => onStep(1)} />
      <Text
        accessibilityLiveRegion="polite"
        style={[type.title, styles.digits, { color: palette.textPrimary }]}
      >
        {value}
      </Text>
      <TextButton
        label="Earlier"
        accessibilityLabel={`Earlier ${unit}`}
        onPress={() => onStep(-1)}
      />
    </View>
  );
}

/** The steppers, mounted only while the sheet is open, so each opening starts from `value`. */
function PickerBody({
  value,
  onPick,
  onClose,
}: {
  value: string;
  onPick: (value: string) => void;
  onClose: () => void;
}) {
  const palette = usePalette();
  const [draft, setDraft] = useState(value);
  const [hours = '00', minutes = '00'] = draft.split(':');
  return (
    <View style={styles.body}>
      <View style={styles.steppers}>
        <Stepper unit="hour" value={hours} onStep={(d) => setDraft(stepClock(draft, 'hour', d))} />
        <Text style={[type.title, { color: palette.textSecondary }]}>:</Text>
        <Stepper
          unit="minute"
          value={minutes}
          onStep={(d) => setDraft(stepClock(draft, 'minute', d))}
        />
      </View>
      <PrimaryButton label="Set time" onPress={() => onPick(draft)} />
      <TextButton label="Cancel" onPress={onClose} />
    </View>
  );
}

/** A 24-hour time picker in a sheet, so the same control works on Android and iOS. */
export function TimePickerSheet({
  visible,
  title,
  value,
  onPick,
  onClose,
}: {
  visible: boolean;
  title: string;
  value: string;
  onPick: (value: string) => void;
  onClose: () => void;
}) {
  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      {visible && <PickerBody value={value} onPick={onPick} onClose={onClose} />}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.md },
  steppers: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: space.lg },
  stepper: { alignItems: 'center', gap: space.xs },
  digits: { fontFamily: font.mono, fontVariant: ['tabular-nums'] },
});
