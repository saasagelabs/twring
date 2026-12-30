import { useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { buyFlow, restoreFlow, type FlowMessage } from '@/billing/buy-flow';
import { paywallModel } from '@/billing/paywall-model';
import { usePlan } from '@/billing/use-plan';
import { useFlowDeps, useOffer } from '@/billing/use-store';
import { outOfMinutes, usedUpChoices, usedUpLine, type UsedUpChoice } from '@/billing/used-up';
import { Icon } from '@/components/Icon';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Skeleton } from '@/components/Skeleton';
import { TextButton } from '@/components/TextButton';
import { PRIVACY_POLICY_URL, TERMS_URL } from '@/privacy/policy-sections';
import { openLegal } from '@/settings/open-legal';
import { radius, space, type, usePalette } from '@/theme/tokens';

export interface UsedUp {
  /** The plan and the store's prices are still on their way. */
  loading: boolean;
  /** When the minutes come back, once the plan is known. */
  line?: string;
  choices: UsedUpChoice[];
  chosen?: UsedUpChoice;
  choose: (id: UsedUpChoice['id']) => void;
  buy: () => void;
  restore: () => void;
  openLink: (url: string) => void;
  busy: boolean;
  /** The store gave no prices: the plan screen can try again. */
  seePlans: boolean;
  /** What the store or the server said last. */
  message?: FlowMessage;
  /** The person paid: nothing more is offered, so nobody pays twice while it arrives. */
  bought: boolean;
  /** The minutes are there: the person can call again. */
  ready: boolean;
}

/**
 * Buying minutes right where a call was refused, or ended, because they are used up. `wanted` is
 * that ending; `refused` that the server named the plan's minutes, not just today's limit.
 */
export function useUsedUp(wanted: boolean, refused: boolean): UsedUp {
  const { plan, loading, reload } = usePlan(wanted);
  const { state } = useOffer(plan);
  const deps = useFlowDeps(reload);
  const [picked, setPicked] = useState<UsedUpChoice['id'] | undefined>(undefined);
  const [message, setMessage] = useState<FlowMessage | undefined>(undefined);
  const [bought, setBought] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Set at once on press, so a second tap before the re-render cannot start a second purchase. */
  const running = useRef(false);

  const model =
    plan === undefined || state.status === 'loading'
      ? undefined
      : paywallModel(plan, state.offer, Platform.OS === 'ios' ? 'ios' : 'android');
  // A daily safety limit is not the plan's minutes: more minutes would not help there.
  const mine = plan !== undefined && (refused || outOfMinutes(plan));
  const choices = model === undefined || !mine || bought ? [] : usedUpChoices(model);
  const chosen = choices.find((c) => c.id === picked) ?? choices[0];

  async function run(
    task: () => Promise<FlowMessage | undefined>,
    paid: (m: FlowMessage) => boolean,
  ) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const next = await task();
      setMessage(next);
      if (next !== undefined && paid(next)) setBought(true);
    } catch {
      setMessage({ tone: 'error', text: "The store didn't answer. Try again." });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return {
    loading: wanted && !bought && (plan === undefined ? loading : state.status === 'loading'),
    ...(mine && !bought && { line: usedUpLine(plan) }),
    choices,
    ...(chosen !== undefined && { chosen }),
    choose: setPicked,
    buy: () => {
      if (chosen === undefined) return;
      void run(
        () => buyFlow(deps, chosen.pkg, chosen.id),
        (m) => m.tone !== 'error',
      );
    },
    restore: () =>
      void run(
        () => restoreFlow(deps),
        (m) => m.tone === 'success',
      ),
    openLink: (url) =>
      void openLegal(url).then((failed) => {
        if (failed !== undefined) setMessage({ tone: 'error', text: failed });
      }),
    busy,
    seePlans:
      wanted &&
      !bought &&
      !loading &&
      (plan === undefined ? refused : model?.kind === 'offer_failed'),
    ...(message !== undefined && { message }),
    bought,
    ready: bought && (message?.tone === 'success' || (plan !== undefined && !outOfMinutes(plan))),
  };
}

/** The things to buy, as one choice. The one-time minutes come first and are chosen. */
export function UsedUpChoices({ usedUp }: { usedUp: UsedUp }) {
  if (usedUp.loading) {
    return (
      <View style={styles.choices}>
        <Skeleton height={72} />
        <Skeleton height={72} />
      </View>
    );
  }
  if (usedUp.choices.length === 0) return null;
  return (
    <View accessibilityRole="radiogroup" style={styles.choices}>
      {usedUp.choices.map((choice) => (
        <ChoiceRow
          key={choice.id}
          choice={choice}
          selected={choice.id === usedUp.chosen?.id}
          busy={usedUp.busy}
          onSelect={() => usedUp.choose(choice.id)}
        />
      ))}
    </View>
  );
}

function ChoiceRow({
  choice,
  selected,
  busy,
  onSelect,
}: {
  choice: UsedUpChoice;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
}) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, checked: selected, disabled: busy }}
      accessibilityLabel={`${choice.title}. ${choice.price}. ${choice.detail}`}
      disabled={busy}
      onPress={onSelect}
      style={({ pressed }) => [
        styles.row,
        {
          borderColor: selected ? palette.borderAccent : 'transparent',
          backgroundColor: selected ? palette.accentTint : palette.surface,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      <View
        style={[
          styles.mark,
          {
            borderColor: selected ? palette.accent : palette.borderStrong,
            backgroundColor: selected ? palette.accent : 'transparent',
          },
        ]}
      >
        {selected && <Icon name="check" size={13} color={palette.onAccent} strokeWidth={2.5} />}
      </View>
      <View style={styles.rowText}>
        <View style={styles.rowTop}>
          <Text style={[type.headline, { color: palette.textPrimary }]}>{choice.title}</Text>
          <Text style={[type.headline, { color: palette.textPrimary }]}>{choice.price}</Text>
        </View>
        <Text style={[type.support, { color: palette.textSecondary }]}>{choice.detail}</Text>
      </View>
    </Pressable>
  );
}

/** The buy button with what the stores ask to stand beside it. */
export function UsedUpBuy({ usedUp }: { usedUp: UsedUp }) {
  const palette = usePalette();
  const { chosen, busy } = usedUp;
  if (chosen === undefined) return null;
  return (
    <View style={styles.buy}>
      {usedUp.message !== undefined && (
        <Text
          accessibilityRole={usedUp.message.tone === 'error' ? 'alert' : undefined}
          accessibilityLiveRegion="polite"
          style={[
            type.support,
            styles.center,
            { color: usedUp.message.tone === 'error' ? palette.danger : palette.textPrimary },
          ]}
        >
          {usedUp.message.text}
        </Text>
      )}
      <PrimaryButton label={chosen.button} disabled={busy} onPress={usedUp.buy} />
      {/* Always one line, so the button stays put when the choice changes. */}
      <Text style={[type.caption, styles.center, { color: palette.textSecondary }]}>
        {chosen.id === 'topup'
          ? 'You pay once. Nothing renews.'
          : 'Renews every month until you cancel.'}
      </Text>
      <View style={styles.links}>
        <TextButton
          label="Restore"
          accessibilityLabel="Restore purchases"
          accessibilityHint="Finds plans you already bought in the store"
          disabled={busy}
          onPress={usedUp.restore}
        />
        <TextButton
          label="Terms"
          accessibilityLabel="Terms of Use"
          accessibilityRole="link"
          onPress={() => usedUp.openLink(TERMS_URL)}
        />
        <TextButton
          label="Privacy"
          accessibilityLabel="Privacy Policy"
          accessibilityRole="link"
          onPress={() => usedUp.openLink(PRIVACY_POLICY_URL)}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  choices: { width: '100%', gap: space.sm },
  row: {
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    borderWidth: 1,
    borderRadius: radius.lg,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  rowText: { flex: 1, gap: 2 },
  rowTop: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    columnGap: space.md,
  },
  mark: {
    width: 20,
    height: 20,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buy: { gap: space.sm },
  center: { textAlign: 'center' },
  links: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: space.sm },
});
