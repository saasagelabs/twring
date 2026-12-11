import type { MeUsagePlan } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { twringApi } from '@/api';
import { buyFlow, restoreFlow, type FlowDeps, type FlowMessage } from '@/billing/buy-flow';
import { paywallCopy, paywallModel, type PlanCard } from '@/billing/paywall-model';
import { planName } from '@/billing/plan-copy';
import { usePlan } from '@/billing/use-plan';
import { GhostButton } from '@/components/GhostButton';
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
  const [message, setMessage] = useState<{ flow: FlowMessage; at: 'footer' | 'body' } | undefined>(
    undefined,
  );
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
    if (busy) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const flow = await task();
      setMessage(flow === undefined ? undefined : { flow, at });
    } finally {
      setBusy(false);
    }
  }
  const buy = (pkg: StorePackage, what: 'plus' | 'pro' | 'topup', at: 'footer' | 'body') =>
    void run(() => buyFlow(deps, pkg, what), at);
  const messageView = (at: 'footer' | 'body') =>
    message?.at === at ? <MessageText message={message.flow} /> : null;
  const legal = async (url: string) => setLegalNotice(await openLegal(url));

  const primaryCard = model.cards.find((c) => c.id === model.primary);
  const footerButton =
    primaryCard?.pkg !== undefined ? (
      <PrimaryButton
        label={`Get ${primaryCard.name}`}
        disabled={busy}
        accessibilityHint={`Buys ${primaryCard.name} for ${primaryCard.price ?? ''}`}
        onPress={() =>
          buy(primaryCard.pkg as StorePackage, primaryCard.id as 'plus' | 'pro', 'footer')
        }
      />
    ) : model.buttons.includes('retry') ? (
      <PrimaryButton label="Try again" disabled={busy} onPress={retry} />
    ) : undefined;
  const footer =
    footerButton === undefined ? undefined : (
      <View style={styles.footer}>
        {messageView('footer')}
        {footerButton}
      </View>
    );

  return (
    <Screen title={paywallCopy.title} back footer={footer}>
      <View style={styles.body}>
        <View style={styles.current} accessible>
          <Text style={[type.headline, { color: palette.textPrimary }]}>{planName(plan.id)}</Text>
          <Text style={[type.body, { color: palette.textSecondary }]}>{model.currentLine}</Text>
        </View>

        {model.cards.map((card) => (
          <PlanCardView
            key={card.id}
            card={card}
            primary={card.id === model.primary}
            busy={busy}
            onBuy={(pkg) => buy(pkg, card.id as 'plus' | 'pro', 'body')}
          />
        ))}

        {model.topUp !== undefined && (
          <View style={[styles.card, { borderColor: palette.border }]}>
            <Text style={[type.body, { color: palette.textPrimary }]}>{model.topUp.line}</Text>
            <GhostButton
              label="Buy 100 minutes"
              disabled={busy}
              accessibilityHint={`Buys 100 voice minutes for ${model.topUp.pkg.priceString}, one time`}
              onPress={() => model.topUp !== undefined && buy(model.topUp.pkg, 'topup', 'body')}
            />
          </View>
        )}

        {messageView('body')}

        {model.lines.map((line) => (
          <Text key={line} style={[type.caption, { color: palette.textSecondary }]}>
            {line}
          </Text>
        ))}

        <View style={styles.links}>
          {model.buttons.includes('restore') && (
            <TextButton
              label="Restore purchases"
              disabled={busy}
              accessibilityHint="Finds plans you already bought in the store"
              onPress={() => void run(() => restoreFlow(deps), 'body')}
            />
          )}
          {model.buttons.includes('manage') && (
            <TextButton
              label="Manage subscription"
              accessibilityHint="Opens your subscriptions in the store"
              onPress={() => void store?.manage(plan.store).catch(() => undefined)}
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

function PlanCardView({
  card,
  primary,
  busy,
  onBuy,
}: {
  card: PlanCard;
  primary: boolean;
  busy: boolean;
  onBuy: (pkg: StorePackage) => void;
}) {
  const palette = usePalette();
  const canBuy = card.pkg !== undefined && !card.current && !primary && card.id !== 'free';
  return (
    <View
      style={[
        styles.card,
        { borderColor: card.current || primary ? palette.borderAccent : palette.border },
      ]}
    >
      <View
        accessible
        accessibilityLabel={[
          card.name,
          card.current ? 'your plan' : undefined,
          card.price,
          card.body,
          card.note,
        ]
          .filter((part) => part !== undefined)
          .join('. ')}
      >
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
      {canBuy && card.pkg !== undefined && (
        <GhostButton
          label={`Get ${card.name}`}
          disabled={busy}
          accessibilityHint={`Buys ${card.name} for ${card.price ?? ''}`}
          onPress={() => card.pkg !== undefined && onBuy(card.pkg)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.lg, paddingBottom: space.xl },
  current: { gap: space.xs },
  footer: { gap: space.sm },
  card: { borderWidth: 1, borderRadius: radius.lg, padding: space.lg, gap: space.sm },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
});
