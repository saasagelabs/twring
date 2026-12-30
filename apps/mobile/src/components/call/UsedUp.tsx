import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { buyFlow, restoreFlow, type FlowMessage } from '@/billing/buy-flow';
import { paywallModel } from '@/billing/paywall-model';
import { keepReloading, pendingPayments } from '@/billing/pending-payment';
import { usePlan } from '@/billing/use-plan';
import { useFlowDeps, useOffer, useStoreAccount } from '@/billing/use-store';
import {
  outOfMinutes,
  usedUpChoices,
  usedUpCopy,
  usedUpLine,
  type UsedUpChoice,
} from '@/billing/used-up';
import { Icon } from '@/components/Icon';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Skeleton } from '@/components/Skeleton';
import { TextButton } from '@/components/TextButton';
import { PRIVACY_POLICY_URL, TERMS_URL } from '@/privacy/policy-sections';
import { openLegal } from '@/settings/open-legal';
import { radius, space, type, usePalette } from '@/theme/tokens';

export interface UsedUp {
  /** The store's prices are still on their way. */
  loading: boolean;
  /** When the minutes come back, once the plan is known. */
  line?: string;
  choices: UsedUpChoice[];
  chosen?: UsedUpChoice;
  /** What the stores ask to stand beside a price: renewing, cancelling, tax. */
  notes: string[];
  choose: (id: UsedUpChoice['id']) => void;
  buy: () => void;
  restore: () => void;
  openLink: (url: string) => void;
  busy: boolean;
  /** The store gave no prices: the plan screen can try again. */
  seePlans: boolean;
  /** What the store or the server said last. */
  message?: FlowMessage;
  /** Paid, here or a moment ago: nothing more is offered, so nobody pays twice. */
  bought: boolean;
  /** The plan has the minutes: the person can call again. */
  ready: boolean;
}

/**
 * Buying minutes right where a call was refused, or ended, because they are used up. `wanted` is
 * that ending; `refused` that the server named the plan's minutes, not just today's limit.
 */
export function useUsedUp(wanted: boolean, refused: boolean): UsedUp {
  const { plan: read, loading, reload } = usePlan(wanted);
  /** The last plan that could be read: one failed reload must not empty the screen. */
  const [plan, setPlan] = useState(read);
  if (read !== undefined && read !== plan) setPlan(read);
  const { state } = useOffer(plan);
  const account = useStoreAccount();
  /** The account whose payment was already on its way when this screen came up. */
  const [earlier] = useState(() =>
    account !== undefined && pendingPayments.has(account) ? account : undefined,
  );
  const deps = useFlowDeps(reload);
  const [picked, setPicked] = useState<UsedUpChoice['id'] | undefined>(undefined);
  const [message, setMessage] = useState<FlowMessage | undefined>(undefined);
  const [paid, setPaid] = useState(false);
  /** A restore went through; `seen` when the server has read what it found. */
  const [restored, setRestored] = useState<'seen' | 'unseen' | undefined>(undefined);
  /** The plan as it was when the store was asked: only a newer one can have the minutes. */
  const [before, setBefore] = useState<typeof plan>(undefined);
  const [busy, setBusy] = useState(false);
  /** Set at once on press, so a second tap before the re-render cannot start a second purchase. */
  const running = useRef(false);

  const model =
    plan === undefined || state.status === 'loading'
      ? undefined
      : paywallModel(plan, state.offer, Platform.OS === 'ios' ? 'ios' : 'android');
  // A daily safety limit is not the plan's minutes: more minutes would not help there.
  const mine = plan !== undefined && (refused || outOfMinutes(plan));
  const sent = earlier !== undefined && earlier === account;
  const paying = paid || (wanted && sent && (refused || mine));
  const hasMinutes = plan !== undefined && !outOfMinutes(plan);
  const ready = hasMinutes && plan !== before && (paying || restored !== undefined);
  const bought = paying || ready;
  const choices = model === undefined || !mine || bought ? [] : usedUpChoices(model);
  const chosen = choices.find((c) => c.id === picked) ?? choices[0];

  const waiting = paying && !ready;
  useEffect(() => (waiting ? keepReloading(reload) : undefined), [waiting, reload]);
  useEffect(() => {
    if (hasMinutes && account !== undefined) pendingPayments.clear(account);
  }, [plan, hasMinutes, account]);

  /** The plan is being read after a restore: only it can tell whether there are minutes. */
  const checking = restored === 'seen' && loading && !ready;
  const said = checking ? undefined : wordsFor();
  function wordsFor(): FlowMessage | undefined {
    if (ready) {
      return message?.tone === 'success' ? message : { tone: 'success', text: usedUpCopy.ready };
    }
    if (paying) {
      return message?.tone === 'info' ? message : { tone: 'info', text: usedUpCopy.onItsWay };
    }
    if (restored === 'seen' && message?.tone === 'success' && plan !== before) {
      return { tone: 'info', text: usedUpCopy.restoredEmpty };
    }
    return message;
  }
  const title = ready ? 'All set. ' : paying ? 'Almost there. ' : '';
  const spoken = said === undefined ? undefined : `${title}${said.text}`;
  useEffect(() => {
    // Android reads the live regions by itself.
    if (spoken !== undefined && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibility(spoken);
    }
  }, [spoken]);

  async function run(
    task: () => Promise<FlowMessage | undefined>,
    after: (m: FlowMessage) => void,
  ) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setMessage(undefined);
    setRestored(undefined);
    setBefore(plan);
    try {
      const next = await task();
      setMessage(next);
      if (next !== undefined) after(next);
    } catch {
      setMessage({ tone: 'error', text: "The store didn't answer. Try again." });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return {
    loading: wanted && mine && !bought && state.status === 'loading',
    ...(mine && !bought && { line: usedUpLine(plan) }),
    choices,
    notes: choices.length === 0 ? [] : (model?.lines ?? []),
    ...(chosen !== undefined && { chosen }),
    choose: setPicked,
    buy: () => {
      if (chosen === undefined) return;
      void run(
        () => buyFlow(deps, chosen.pkg, chosen.id),
        (m) => {
          if (m.tone !== 'error') setPaid(true);
        },
      );
    },
    restore: () =>
      void run(
        () => restoreFlow(deps),
        (m) => {
          if (m.tone !== 'error') setRestored(m.tone === 'success' ? 'seen' : 'unseen');
        },
      ),
    openLink: (url) =>
      void openLegal(url).then((failed) => {
        if (failed !== undefined) setMessage({ tone: 'error', text: failed });
      }),
    busy: busy || checking,
    seePlans:
      wanted &&
      !bought &&
      (plan === undefined ? refused && !loading : mine && model?.kind === 'offer_failed'),
    ...(said !== undefined && { message: said }),
    bought,
    ready,
  };
}

/** The things to buy, as one choice. The one-time minutes come first and are chosen. */
export function UsedUpChoices({ usedUp }: { usedUp: UsedUp }) {
  const palette = usePalette();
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
      {usedUp.notes.map((note) => (
        <Text key={note} style={[type.caption, { color: palette.textSecondary }]}>
          {note}
        </Text>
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
