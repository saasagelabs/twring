import type { Agent, CallState } from '@twring/contracts';
import { useState } from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import Animated, { FadeIn, useReducedMotion } from 'react-native-reanimated';

import { apiErrorCopy } from '@/api/errors';
import {
  bookLabel,
  DEFAULT_RING_TIME,
  dueAt,
  keepComputerOn,
  nextMorning,
  plannedLabel,
  usableTime,
} from '@/call/planned-ring';
import type { PlannedRingView } from '@/call/use-planned-ring';
import { announceBooked, PlannedRingSheet } from '@/components/call/PlannedRingSheet';
import { AskedToRing, useRingWhenDone } from '@/components/call/RingMeWhenDone';
import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { Icon } from '@/components/Icon';
import { useNow } from '@/hooks/useNow';
import { callPalette as palette, cutEdge, radius, space, type } from '@/theme/tokens';

/** After this long the finished screen stays as it is: the person may be reaching for the stars. */
export const PLANNED_RING_WINDOW_MS = 1000;
/** From this text size on, two buttons no longer fit side by side. */
const STACK_FROM_SCALE = 1.15;

/** After a good call: one tap books a ring for tomorrow, and what is booked can be moved. */
export function PlannedRingCard({
  ring: { state, model },
  name,
  call,
  connectedAt,
  agent,
}: {
  ring: PlannedRingView;
  name: string;
  call: CallState;
  connectedAt: number | undefined;
  agent: Pick<Agent, 'id' | 'name' | 'protocol' | 'connector_removed'> | undefined;
}) {
  const reducedMotion = useReducedMotion();
  const now = useNow();
  const { fontScale } = useWindowDimensions();
  const [sheetOpen, setSheetOpen] = useState(false);
  const whenDone = useRingWhenDone({ call, connectedAt, agent });
  if (state.phase !== 'ready' || model === undefined) return null;

  const { planned, quiet, busy, error } = state;
  const half = fontScale > STACK_FROM_SCALE ? styles.whole : styles.half;
  const day = nextMorning(now);
  const time = usableTime(day, now, quiet, DEFAULT_RING_TIME);
  const due = time === undefined ? undefined : dueAt(day, time, now);
  const entering = reducedMotion ? undefined : FadeIn.duration(200);
  const asked = whenDone?.request.kind === 'asked' && planned === null;
  const openSheet = () => {
    model.clearError();
    setSheetOpen(true);
  };
  const said = (ok: boolean) => {
    const booked = model.getState().planned;
    if (ok && booked !== null) announceBooked(booked, name);
  };
  const failure = error !== undefined && !sheetOpen && (
    <ErrorNotice error={apiErrorCopy(error)} onRetry={() => void model.retry().then(said)} />
  );

  return (
    <View style={styles.container}>
      {planned !== null ? (
        <Animated.View key="booked" entering={entering} style={[styles.card, styles.booked]}>
          <View accessibilityLiveRegion="polite" style={styles.bookedTop}>
            <Icon name="phone" size={30} color={palette.accent} strokeWidth={1.8} />
            <View style={styles.bookedWords}>
              <Text accessibilityRole="header" style={[type.headline, styles.title]}>
                {plannedLabel(planned, now)}
              </Text>
              <Text style={styles.line}>{keepComputerOn(name)}</Text>
            </View>
          </View>
          {failure}
          <View style={styles.row}>
            <View style={half}>
              <GhostButton
                raised
                label="Change"
                accessibilityHint="Pick another time for this call"
                disabled={busy}
                onPress={openSheet}
              />
            </View>
            <View style={half}>
              <GhostButton
                raised
                label="Cancel"
                accessibilityHint={`${name} will not ring you then`}
                disabled={busy}
                onPress={() => void model.cancel()}
              />
            </View>
          </View>
        </Animated.View>
      ) : asked ? (
        <Animated.View
          key="asked"
          entering={entering}
          accessibilityLiveRegion="polite"
          style={[styles.card, styles.asked]}
        >
          <AskedToRing agent={whenDone.agent} />
        </Animated.View>
      ) : (
        <Animated.View key="offer" entering={entering} style={styles.card}>
          <View style={styles.words}>
            <Text accessibilityRole="header" style={[type.headline, styles.title]}>
              {day === 'today' ? 'Want a call this morning?' : 'Want a call tomorrow?'}
            </Text>
            <Text style={styles.line}>{`${name} will ring you with something useful.`}</Text>
          </View>
          {failure}
          {whenDone?.request.kind === 'failed' && (
            <ErrorNotice error={apiErrorCopy(whenDone.request.error)} onRetry={whenDone.retry} />
          )}
          <View style={styles.buttons}>
            {due !== undefined && (
              <GhostButton
                tone="accent"
                raised
                label={bookLabel(day, due)}
                disabled={busy}
                onPress={() => void model.plan(due).then(said)}
              />
            )}
            <View style={styles.row}>
              <View style={half}>
                <GhostButton
                  raised
                  label="Another time"
                  accessibilityHint="Pick the day and the time"
                  disabled={busy}
                  onPress={openSheet}
                />
              </View>
              {whenDone?.request.kind === 'idle' && (
                <View style={half}>
                  <GhostButton
                    raised
                    label="When it's done"
                    accessibilityHint={`Sends ${name} a message asking it to ring you when it finishes`}
                    disabled={busy}
                    onPress={whenDone.ask}
                  />
                </View>
              )}
            </View>
          </View>
        </Animated.View>
      )}
      <PlannedRingSheet
        visible={sheetOpen}
        ring={{ state, model }}
        name={name}
        onClose={() => {
          model.clearError();
          setSheetOpen(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { width: '100%', marginTop: space.sm },
  card: {
    width: '100%',
    gap: space.lg,
    padding: space.lg,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.surface,
    boxShadow: cutEdge,
  },
  booked: { borderColor: palette.borderAccent, backgroundColor: palette.accentTint },
  asked: { alignItems: 'center', gap: space.xs },
  words: { gap: space.xs },
  bookedTop: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  bookedWords: { flex: 1, gap: space.xs },
  title: { color: palette.textPrimary },
  line: { ...type.support, lineHeight: 20, color: palette.textSecondary },
  buttons: { gap: 10 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  half: { flexGrow: 1, flexBasis: '40%' },
  whole: { width: '100%' },
});
