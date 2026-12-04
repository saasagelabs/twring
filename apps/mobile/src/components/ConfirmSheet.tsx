import { StyleSheet, Text, View } from 'react-native';

import type { ErrorCopy } from '@/api/errors';
import { space, type, usePalette } from '@/theme/tokens';

import { ErrorNotice } from './ErrorNotice';

import { GhostButton } from './GhostButton';
import { PrimaryButton } from './PrimaryButton';
import { Sheet } from './Sheet';
import { TextButton } from './TextButton';

export interface ConfirmSheetProps {
  visible: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  /** `danger` for anything that deletes or discards. */
  tone?: 'accent' | 'danger';
  /** Disables both buttons while the action runs. */
  busy?: boolean;
  cancelLabel?: string;
  /** Shown above the buttons; the sheet stays open so the person can try again or cancel. */
  error?: ErrorCopy;
  onConfirm: () => void;
  onCancel: () => void;
}

const noop = () => undefined;

/** Every "are you sure" in the app: the same sheet, the action first, Cancel under it. */
export function ConfirmSheet({
  visible,
  title,
  message,
  confirmLabel,
  tone = 'danger',
  busy = false,
  cancelLabel = 'Cancel',
  error,
  onConfirm,
  onCancel,
}: ConfirmSheetProps) {
  const palette = usePalette();
  return (
    <Sheet visible={visible} title={title} onClose={busy ? noop : onCancel}>
      <Text style={[type.body, { color: palette.textSecondary }]}>{message}</Text>
      {error !== undefined && <ErrorNotice error={error} />}
      <View testID="confirm-actions" style={styles.actions}>
        {tone === 'danger' ? (
          <GhostButton label={confirmLabel} tone="danger" disabled={busy} onPress={onConfirm} />
        ) : (
          <PrimaryButton label={confirmLabel} disabled={busy} onPress={onConfirm} />
        )}
        <TextButton label={cancelLabel} disabled={busy} onPress={onCancel} />
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'column', gap: space.sm, paddingTop: space.xl },
});
