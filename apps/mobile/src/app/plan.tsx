import type { MeUsagePlan } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { buyFlow, restoreFlow, type FlowDeps, type FlowMessage } from '@/billing/buy-flow';
import {
  buyLabel,
  paywallCopy,
  paywallModel,
  selectionFor,
  type PaidPlan,
  type PlanCard,
} from '@/billing/paywall-model';
import { planName } from '@/billing/plan-copy';
import { usePlan } from '@/billing/use-plan';
import { GhostButton } from '@/components/GhostButton';
import { Icon } from '@/components/Icon';
import { PrimaryButton } from '@/components/PrimaryButton';
import { goBack, Screen } from '@/components/Screen';
import { Skeleton } from '@/components/Skeleton';
import { TextButton } from '@/components/TextButton';
import { playCallFeedback } from '@/platform/haptics';
import { purchases, type Offer, type StorePackage } from '@/platform/purchases';
import { PRIVACY_POLICY_URL, TERMS_URL } from '@/privacy/policy-sections';
import { openLegal } from '@/settings/open-legal';
import { radius, space, type, usePalette } from '@/theme/tokens';

type OfferState = { status: 'loading' } | { status: 'done'; offer: Offer | undefined };

/** Loads what the store sells this person; undefined when it cannot (shown as a retry). */
function useOffer(plan: MeUsagePlan | undefined): { state: OfferState; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; offer: Offer | undefined } | undefined>();
  const which = plan?.offering;
  const want =
    which !== undefined && which !== 'none' && purchases() !== undefined ? which : undefined;
  const key = `${want ?? 'none'}:${attempt}`;
  useEffect(() => {
    const store = purchases();
    if (want === undefined || store === undefined) return;
    let live = true;
    store.offer(want).then(
      (offer) => live && setResult({ key, offer }),
      () => live && setResult({ key, offer: undefined }),
    );
    return () => {
      live = false;
    };
  }, [want, key]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const state: OfferState =
    want === undefined
      ? { status: 'done', offer: undefined }
      : result?.key === key
        ? { status: 'done', offer: result.offer }
        : { status: 'loading' };
  return { state, retry };
}

export default function PlanScreen() {
  const palette = usePalette();
  const { plan, loading, reload } = usePlan();
  const { state, retry } = useOffer(plan);
  const [busy, setBusy] = useState(false);
  /** Set at once on press, so a second tap before the re-render cannot start a second purchase. */
  const running = useRef(false);
  const [message, setMessage] = useState<{ flow: FlowMessage; at: 'footer' | 'body' } | undefined>(
    undefined,
  );
  /** The card the person tapped; shown through selectionFor so it falls back to the default. */
  const [selected, setSelected] = useState<PaidPlan | undefined>(undefined);
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);
  const [legalNotice, setLegalNotice] = useState<string | undefined>(undefined);
  const platform = Platform.OS === 'ios' ? 'ios' : 'android';

  if (loading || plan === undefined || state.status === 'loading') {
    return (
      <Screen title={paywallCopy.title} back>
        {loading || state.status === 'loading' ? (
          <View style={styles.body}>
            <Skeleton height={28} />
            <Skeleton height={120} />
            <Skeleton height={120} />
          </View>
        ) : (
          <Text style={[type.body, { color: palette.textSecondary }]}>
            Plans aren't available right now.
          </Text>
        )}
      </Screen>
    );
  }

  const model = paywallModel(plan, state.offer, platform);
  const store = purchases();
  const deps: FlowDeps = {
    buy: (pkg) => store?.buy(pkg) ?? Promise.resolve({ ok: false, reason: 'store_problem' }),
    restore: () => store?.restore() ?? Promise.resolve({ ok: false, reason: 'store_problem' }),
    refreshPlan: async () => twringApi()?.refreshPlan(),
    reload,
    reloadLater: () => {
      clearTimeout(later.current);
      later.current = setTimeout(reload, 5000);
    },
    feedback: (kind) => playCallFeedback(kind === 'success' ? 'connected' : 'error'),
  };

  /** `at` keeps the message next to the button that started it. */
  async function run(task: () => Promise<FlowMessage | undefined>, at: 'footer' | 'body') {
    if (busy || running.current) return;
    running.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const flow = await task();
      setMessage(flow === undefined ? undefined : { flow, at });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const buy = (pkg: StorePackage, what: PaidPlan | 'topup', at: 'footer' | 'body') =>
    void run(() => buyFlow(deps, pkg, what), at);
  const messageView = (at: 'footer' | 'body') =>
    message?.at === at ? <MessageText message={message.flow} /> : null;
  const legal = async (url: string) => setLegalNotice(await openLegal(url));

  const chosenId = selectionFor(model, selected);
  const chosen = model.cards.find((c) => c.id === chosenId && c.pkg !== undefined && !c.current);
  const buyButton =
    chosen?.pkg !== undefined ? (
      <PrimaryButton
        label={buyLabel(chosen, model.upgrade)}
        disabled={busy}
        accessibilityHint={model.upgrade ? `Moves you to ${chosen.name}` : `Buys ${chosen.name}`}
        onPress={() => chosen.pkg !== undefined && buy(chosen.pkg, chosen.id, 'footer')}
      />
    ) : undefined;
  const footerButton =
    buyButton ??
    (model.buttons.includes('retry') ? (
      <PrimaryButton label="Try again" disabled={busy} onPress={retry} />
    ) : undefined);

  /** Restore, Terms and Privacy: in the footer under a buy button, else in the body. Never both. */
  const storeLinks = (
    <>
      {model.buttons.includes('restore') && (
        <TextButton
          label="Restore purchases"
          disabled={busy}
          accessibilityHint="Finds plans you already bought in the store"
          onPress={() => void run(() => restoreFlow(deps), buyButton ? 'footer' : 'body')}
        />
      )}
      {model.links.includes('terms') && (
        <TextButton
          label="Terms of Use"
          accessibilityRole="link"
          onPress={() => void legal(TERMS_URL)}
        />
      )}
      {model.links.includes('privacy') && (
        <TextButton
          label="Privacy Policy"
          accessibilityRole="link"
          onPress={() => void legal(PRIVACY_POLICY_URL)}
        />
      )}
    </>
  );

  const footer =
    footerButton === undefined ? undefined : (
      <View style={styles.footer}>
        {messageView('footer')}
        {footerButton}
        {buyButton !== undefined && (
          <>
            <Text style={[type.caption, { color: palette.textSecondary }]}>
              Renews every month until you cancel.
            </Text>
            <View style={styles.links}>{storeLinks}</View>
          </>
        )}
      </View>
    );

  return (
    <Screen title={paywallCopy.title} back footer={footer}>
      <View style={styles.body}>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          {`${planName(plan.id)}: ${model.currentLine}`}
        </Text>

        {model.cards.length > 0 && (
          <View
            accessibilityRole={model.cards.some((c) => c.selectable) ? 'radiogroup' : undefined}
            style={styles.cards}
          >
            {model.cards.map((card) => (
              <PlanCardView
                key={card.id}
                card={card}
                selected={card.selectable && card.id === chosen?.id}
                busy={busy}
                onSelect={() => setSelected(card.id)}
              />
            ))}
          </View>
        )}

        {messageView('body')}

        {model.lines.map((line) => (
          <Text key={line} style={[type.caption, { color: palette.textSecondary }]}>
            {line}
          </Text>
        ))}

        {model.topUp !== undefined && (
          <View style={styles.topUp}>
            <Text style={[type.body, { color: palette.textPrimary }]}>Need more minutes?</Text>
            <GhostButton
              label={`Buy 100 minutes, ${model.topUp.pkg.priceString}`}
              disabled={busy}
              accessibilityHint="Buys 100 voice minutes, one time. They never expire."
              onPress={() => model.topUp !== undefined && buy(model.topUp.pkg, 'topup', 'body')}
            />
            <Text style={[type.caption, { color: palette.textSecondary }]}>
              One time. They never expire.
            </Text>
          </View>
        )}

        <View style={styles.links}>
          {buyButton === undefined && storeLinks}
          {model.buttons.includes('manage') && (
            <TextButton
              label="Manage subscription"
              accessibilityHint="Opens your subscriptions in the store"
              onPress={() => void store?.manage(plan.store).catch(() => undefined)}
            />
          )}
          <TextButton label="Close" onPress={goBack} />
        </View>
        {legalNotice !== undefined && (
          <Text accessibilityRole="alert" style={[type.caption, { color: palette.danger }]}>
            {legalNotice}
          </Text>
        )}
      </View>
    </Screen>
  );
}

function MessageText({ message }: { message: FlowMessage }) {
  const palette = usePalette();
  return (
    <Text
      accessibilityRole={message.tone === 'error' ? 'alert' : undefined}
      accessibilityLiveRegion="polite"
      style={[
        type.bodyEmphasis,
        { color: message.tone === 'error' ? palette.danger : palette.textPrimary },
      ]}
    >
      {message.text}
    </Text>
  );
}

/**
 * One paid plan. A card that can be bought is a radio choice (the look of Choice: accent border
 * and a filled check mark when chosen); the person's own plan only carries its "Your plan" tag.
 */
function PlanCardView({
  card,
  selected,
  busy,
  onSelect,
}: {
  card: PlanCard;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
}) {
  const palette = usePalette();
  const label = [
    card.name,
    card.current ? 'your plan' : undefined,
    card.price,
    card.body,
    card.note,
  ]
    .filter((part) => part !== undefined)
    .join('. ');
  const content = (
    <>
      <View style={styles.cardText}>
        <Text style={[type.headline, { color: palette.textPrimary }]}>
          {card.name}
          {card.current ? (
            <Text style={[type.caption, { color: palette.accent }]}>{'  Your plan'}</Text>
          ) : null}
        </Text>
        {card.price !== undefined && (
          <Text style={[type.title, { color: palette.textPrimary }]}>{card.price}</Text>
        )}
        <Text style={[type.body, { color: palette.textSecondary }]}>{card.body}</Text>
        {card.note !== undefined && (
          <Text style={[type.caption, { color: palette.accent }]}>{card.note}</Text>
        )}
      </View>
      {card.selectable && (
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
      )}
    </>
  );
  if (!card.selectable) {
    return (
      <View
        accessible
        accessibilityLabel={label}
        style={[styles.card, { borderColor: 'transparent', backgroundColor: palette.surface }]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, checked: selected, disabled: busy }}
      accessibilityLabel={label}
      disabled={busy}
      onPress={onSelect}
      style={({ pressed }) => [
        styles.card,
        {
          borderColor: selected ? palette.borderAccent : 'transparent',
          backgroundColor: selected ? palette.accentTint : palette.surface,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.lg, paddingBottom: space.xl },
  cards: { gap: space.md },
  footer: { gap: space.sm },
  card: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: space.lg,
  },
  cardText: { flex: 1, gap: space.sm },
  mark: {
    width: 20,
    height: 20,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topUp: { gap: space.sm },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
});
