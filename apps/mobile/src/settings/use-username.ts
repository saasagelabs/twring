import { normalizeUsername, type IdentityResponse } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, twringApi } from '@/api';
import type { ErrorCopy } from '@/api/errors';
import { savedScreens } from '@/saved/screens';

import {
  usernameLine,
  usernameProblem,
  withoutPassedDates,
  type UsernameAnswer,
  type UsernameLine,
} from './username';

/** Long enough that a name is asked about once it is typed, not at every letter. */
export const CHECK_AFTER_MS = 700;

export interface UsernameForm {
  /** Undefined until the server answers, when this phone has no saved copy. */
  identity: IdentityResponse | undefined;
  typed: string;
  setTyped: (value: string) => void;
  line: UsernameLine;
  saving: boolean;
  error: ErrorCopy | undefined;
  loadError: ErrorCopy | undefined;
  reload: () => void;
  save: () => void;
}

/** The username screen's state: the name now, the check while typing, and the save. */
export function useUsername(onSaved: () => void): UsernameForm {
  const [held, setIdentity] = useState<IdentityResponse | undefined>(
    () => savedScreens.peek('identity') ?? undefined,
  );
  const [edited, setEdited] = useState<string>();
  const [answer, setAnswer] = useState<UsernameAnswer>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ErrorCopy>();
  const [loadError, setLoadError] = useState<ErrorCopy>();
  const loading = useRef<AbortController | undefined>(undefined);
  const open = useRef(true);
  const busy = useRef(false);

  const load = useCallback(() => {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    const save = savedScreens.saver('identity');
    void twringApi()
      ?.identity?.(controller.signal)
      .then(
        (value) => {
          if (controller.signal.aborted) return;
          setIdentity(value);
          setLoadError(undefined);
          save(value);
        },
        (reason: unknown) => {
          if (!controller.signal.aborted) setLoadError(usernameProblem(reason));
        },
      );
  }, []);

  useEffect(() => {
    open.current = true;
    load();
    return () => {
      open.current = false;
      loading.current?.abort();
    };
  }, [load]);

  const identity = held && withoutPassedDates(held, new Date());
  const mine = identity?.username ?? null;
  const typed = edited ?? mine ?? '';
  const name = normalizeUsername(typed);
  const locked = identity === undefined || identity.username_change_at !== null;
  const ask = locked || name === mine ? undefined : name;

  useEffect(() => {
    if (ask === undefined) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      twringApi()
        ?.checkUsername?.(ask, controller.signal)
        .then(
          (result) => {
            if (!controller.signal.aborted) setAnswer({ name: ask, ...result });
          },
          () => {
            if (!controller.signal.aborted) setAnswer({ name: ask, status: 'unknown' });
          },
        );
    }, CHECK_AFTER_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [ask]);

  const line = usernameLine(typed, mine, answer);

  async function save() {
    const api = twringApi();
    if (busy.current || line.blocked || name === undefined || api?.setUsername === undefined)
      return;
    busy.current = true;
    // A read still open would bring the old name back over the new one.
    loading.current?.abort();
    setSaving(true);
    setError(undefined);
    const keep = savedScreens.saver('identity');
    try {
      const saved = await api.setUsername(name);
      keep(saved);
      if (!open.current) return;
      setIdentity(saved);
      onSaved();
    } catch (reason) {
      if (!open.current) return;
      const code = reason instanceof ApiError ? reason.code : undefined;
      if (code === 'username_taken') setAnswer({ name, status: 'taken' });
      else {
        setError(usernameProblem(reason));
        // Changed on another phone: the screen shows that name and its date instead.
        if (code === 'username_change_too_soon') load();
      }
    } finally {
      busy.current = false;
      if (open.current) setSaving(false);
    }
  }

  return {
    identity,
    typed,
    setTyped: (value) => {
      setEdited(value);
      setError(undefined);
    },
    line,
    saving,
    error,
    loadError,
    reload: () => {
      setLoadError(undefined);
      load();
    },
    save: () => void save(),
  };
}
