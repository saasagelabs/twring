import type { IdentityResponse, MeUsageResponse } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, twringApi } from '@/api';
import { demoLine } from '@/demo/demo-line';
import { useFocusRefresh } from '@/hooks/foreground';
import { savedAgents } from '@/agents/agent-cache';
import { languageStore } from '@/language/store';
import { savedScreens } from '@/saved/screens';

export type Usage =
  { state: 'loading' } | { state: 'loaded'; usage: MeUsageResponse } | { state: 'unavailable' };

/** `off`: the server has no voice accounts (a 404). `unavailable`: it has them but did not answer. */
export type VoiceAccounts = 'loading' | 'on' | 'off' | 'unavailable';

/** What a failed voice-keys read means for the row: a 404 hides it, anything else keeps its place. */
export function voiceAccountsAfterFailure(previous: VoiceAccounts, reason: unknown): VoiceAccounts {
  if (reason instanceof ApiError && reason.status === 404) return 'off';
  return previous === 'on' ? 'on' : 'unavailable';
}

/**
 * Reads the Twring ID and username. A 404 (a server without them) hides the rows; any other
 * failure keeps what is shown.
 */
export async function loadIdentity(
  signal: AbortSignal,
  show: (identity: IdentityResponse | undefined) => void,
): Promise<void> {
  // Back from the username screen: what it saved shows at once.
  const saved = savedScreens.peek('identity');
  if (saved !== undefined) show(saved ?? undefined);
  const save = savedScreens.saver('identity');
  try {
    const result = await twringApi()?.identity?.(signal);
    if (signal.aborted || result === undefined) return;
    show(result);
    save(result);
  } catch (reason) {
    if (signal.aborted || !(reason instanceof ApiError) || reason.status !== 404) return;
    show(undefined);
    save(null);
  }
}

/**
 * What Settings reads from the server on every visit and every return to the app: today's usage,
 * whether the voice accounts setting exists, and the language. Rows that depend on it read it here,
 * and each can be asked again on its own.
 */
export function useSettingsData(): {
  usage: Usage;
  /** The voice service row is shown: the server has it, even when it did not answer just now. */
  voiceAccounts: boolean;
  voiceAccountsUnavailable: boolean;
  /** The agents list came back with at least one agent; false while unknown or empty. */
  hasAgents: boolean;
  /** Undefined while unknown, and on a server without it: the rows are left out. */
  identity: IdentityResponse | undefined;
  retryUsage: () => Promise<void> | undefined;
  retryVoiceAccounts: () => Promise<void> | undefined;
} {
  const [usage, setUsage] = useState<Usage>(() => {
    const saved = savedScreens.peek('usage');
    return saved === undefined ? { state: 'loading' } : { state: 'loaded', usage: saved };
  });
  const [voice, setVoice] = useState<VoiceAccounts>(() => savedScreens.peek('voice') ?? 'loading');
  const [hasAgents, setHasAgents] = useState(() => (savedAgents.peek?.()?.length ?? 0) > 0);
  const [identity, setIdentity] = useState(() => savedScreens.peek('identity') ?? undefined);
  const retrying = useRef<Record<string, AbortController | undefined>>({});

  const loadUsage = useCallback((signal: AbortSignal): Promise<void> | undefined => {
    const api = twringApi();
    if (api === undefined) {
      setUsage({ state: 'unavailable' });
      return undefined;
    }
    const started = demoLine.generation;
    const save = savedScreens.saver('usage');
    return api.usage(signal).then(
      (result) => {
        if (signal.aborted) return;
        setUsage({ state: 'loaded', usage: result });
        save(result);
        // The same answer feeds the demo row: one fetch per visit.
        demoLine.apply(result, started);
      },
      () => {
        // A failed refresh keeps the numbers already shown.
        if (!signal.aborted)
          setUsage((now) => (now.state === 'loaded' ? now : { state: 'unavailable' }));
      },
    );
  }, []);

  const loadVoice = useCallback((signal: AbortSignal): Promise<void> | undefined => {
    const api = twringApi();
    if (api === undefined) return undefined;
    const save = savedScreens.saver('voice');
    return api.listSpeechKeys(signal).then(
      () => {
        if (signal.aborted) return;
        setVoice('on');
        save('on');
      },
      (reason: unknown) => {
        if (signal.aborted) return;
        setVoice((now) => voiceAccountsAfterFailure(now, reason));
        if (voiceAccountsAfterFailure('loading', reason) === 'off') save('off');
      },
    );
  }, []);

  const loadAgents = useCallback((signal: AbortSignal): void => {
    const api = twringApi();
    if (api === undefined) return;
    api.listAgents(signal).then(
      (agents) => {
        if (!signal.aborted) setHasAgents(agents.length > 0);
      },
      () => undefined,
    );
  }, []);

  useFocusRefresh(() => {
    const controller = new AbortController();
    void loadIdentity(controller.signal, setIdentity);
    loadAgents(controller.signal);
    void loadUsage(controller.signal);
    void languageStore.load(true);
    void loadVoice(controller.signal);
    return () => controller.abort();
  });

  // A retry runs on its own controller; leaving the screen or a newer retry cancels it.
  useEffect(() => {
    const open = retrying.current;
    return () => Object.values(open).forEach((controller) => controller?.abort());
  }, []);
  const retry = useCallback(
    (key: string, run: (signal: AbortSignal) => Promise<void> | undefined) => {
      retrying.current[key]?.abort();
      const controller = new AbortController();
      retrying.current[key] = controller;
      return run(controller.signal);
    },
    [],
  );

  return {
    usage,
    voiceAccounts: voice === 'on' || voice === 'unavailable',
    voiceAccountsUnavailable: voice === 'unavailable',
    hasAgents,
    identity,
    retryUsage: () => retry('usage', loadUsage),
    retryVoiceAccounts: () => retry('voice', loadVoice),
  };
}
