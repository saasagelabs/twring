import type { MeUsagePlan } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';

import { twringApi } from '@/api';
import { useAuth } from '@/auth';
import { playCallFeedback } from '@/platform/haptics';
import { purchases, type Offer } from '@/platform/purchases';

import type { FlowDeps } from './buy-flow';
import { buyAndRemember } from './pending-payment';

export type OfferState = { status: 'loading' } | { status: 'done'; offer: Offer | undefined };

/** Loads what the store sells this person; undefined when it cannot (shown as a retry). */
export function useOffer(plan: MeUsagePlan | undefined): { state: OfferState; retry: () => void } {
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

/** The account a purchase lands on; undefined where nothing can be bought (self-host). */
export function useStoreAccount(): string | undefined {
  const auth = useAuth();
  return auth.status === 'signed_in' && purchases() !== undefined ? auth.userId : undefined;
}

/** What a purchase needs from the app; `reload` reads the plan again. */
export function useFlowDeps(reload: () => void): FlowDeps {
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(later.current), []);
  const account = useStoreAccount();
  const store = purchases();
  return {
    buy: (pkg) =>
      store === undefined
        ? Promise.resolve({ ok: false, reason: 'store_problem' })
        : buyAndRemember((p) => store.buy(p), pkg, account),
    restore: () => store?.restore() ?? Promise.resolve({ ok: false, reason: 'store_problem' }),
    refreshPlan: async () => twringApi()?.refreshPlan(),
    reload,
    reloadLater: () => {
      clearTimeout(later.current);
      later.current = setTimeout(reload, 5000);
    },
    feedback: (kind) => playCallFeedback(kind === 'success' ? 'connected' : 'error'),
  };
}
