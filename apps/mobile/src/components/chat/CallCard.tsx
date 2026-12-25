import type { ThreadMessage } from '@twring/contracts';
import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { font } from '@/theme/fonts';
import { cutEdge, usePalette, radius, type } from '@/theme/tokens';
import { callCardLine } from '../../threads/presentation';

type CallOrRing = Extract<ThreadMessage, { kind: 'call' | 'ring' }>;

export function CallCard({
  message,
  name,
  time,
  onCallBack,
  callBackDisabled = false,
  highlighted = false,
  children,
}: {
  message: CallOrRing;
  name: string;
  time: string;
  onCallBack?: () => void;
  callBackDisabled?: boolean;
  /** A search hit the chat just jumped to: tinted for a moment. */
  highlighted?: boolean;
  /** The call's transcript, inside the same card. */
  children?: ReactNode;
}) {
  const palette = usePalette();
  const line = callCardLine(message, name);
  if (!line) return null;
  const missed = message.kind === 'ring' && message.outcome === 'missed';
  const color = missed
    ? palette.danger
    : message.kind === 'call' && message.outcome === 'failed'
      ? palette.textSecondary
      : palette.textPrimary;
  return (
    <View style={styles.wrap}>
      <View
        style={[
          styles.card,
          {
            backgroundColor: highlighted ? palette.accentTint : palette.surface,
            borderColor: highlighted ? palette.accent : palette.border,
            boxShadow: cutEdge,
          },
        ]}
      >
        <View accessible accessibilityLabel={`${line}, ${time}`} style={styles.chip}>
          <Icon
            name={missed ? 'phoneMissed' : 'phone'}
            size={20}
            color={missed ? palette.danger : palette.accent}
          />
          <Text numberOfLines={2} style={[styles.line, { color }]}>
            {line}
          </Text>
          <Text style={[styles.time, { color: palette.textTertiary }]}>{time}</Text>
        </View>
        {children}
      </View>
      {missed && onCallBack && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Call back"
          accessibilityState={{ disabled: callBackDisabled }}
          disabled={callBackDisabled}
          onPress={onCallBack}
          style={[
            styles.callBack,
            { backgroundColor: palette.accentTintStrong, opacity: callBackDisabled ? 0.5 : 1 },
          ]}
        >
          <Text style={[styles.callBackText, { color: palette.accent }]}>Call back</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: 4, paddingVertical: 4 },
  // A solid card on surface (look v2): the edge shows only on a search hit.
  card: { alignSelf: 'stretch', borderWidth: 1, borderRadius: radius.card },
  chip: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  line: { flexShrink: 1, ...type.rowLabel },
  time: { marginLeft: 'auto', fontFamily: font.body, fontSize: type.support.fontSize },
  callBack: {
    minHeight: 48,
    borderRadius: radius.pill,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  callBackText: { ...type.rowLabel },
});
