/** How long "Send again" stays off after a code goes out. */
export const RESEND_AFTER_MS = 60_000;

/** What a typed or pasted code means: digits only, the first 6. "123 456" and "12-34-56" both work. */
export function cleanCode(text: string): string {
  return text.replace(/\D/g, '').slice(0, 6);
}

type State = {
  step: 'email' | 'code';
  email: string;
  error?: string;
  busy: boolean;
  sentAt?: number;
};

export interface EmailCodeFlowState {
  step: 'email' | 'code';
  email: string;
  error?: string;
  busy: boolean;
  resendInMs: number;
}

/**
 * The two steps of "Continue with email": ask for the address, then for the 6-digit code. Plain
 * state with no React, so the screen reads it through `subscribe` and tests can drive it with a
 * fake clock. A request in flight (`busy`) turns away any second submit, so a double tap sends one.
 */
export function createEmailCodeFlow(deps: {
  send(email: string): Promise<string | undefined>;
  verify(email: string, code: string): Promise<string | undefined>;
  now(): number;
}) {
  let s: State = { step: 'email', email: '', busy: false };
  let snapshot: EmailCodeFlowState | undefined;
  const listeners = new Set<() => void>();
  const set = (next: State) => {
    s = next;
    snapshot = undefined;
    listeners.forEach((l) => l());
  };
  const resendInMs = () =>
    s.sentAt === undefined ? 0 : Math.max(0, s.sentAt + RESEND_AFTER_MS - deps.now());
  const read = (): EmailCodeFlowState => ({
    step: s.step,
    email: s.email,
    ...(s.error !== undefined && { error: s.error }),
    busy: s.busy,
    resendInMs: resendInMs(),
  });
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    state: read,
    /** The same object until the flow changes, for `useSyncExternalStore`. */
    snapshot: (): EmailCodeFlowState => (snapshot ??= read()),
    async submitEmail(email: string) {
      if (s.busy) return;
      set({ ...s, email, busy: true, error: undefined });
      const failure = await deps.send(email);
      set(
        failure === undefined
          ? { step: 'code', email: email.trim().toLowerCase(), busy: false, sentAt: deps.now() }
          : { ...s, busy: false, error: failure },
      );
    },
    async resend() {
      if (s.busy || s.step !== 'code' || resendInMs() > 0) return;
      set({ ...s, busy: true, error: undefined });
      const failure = await deps.send(s.email);
      set(
        failure === undefined
          ? { ...s, busy: false, sentAt: deps.now() }
          : { ...s, busy: false, error: failure },
      );
    },
    async submitCode(code: string) {
      if (s.busy) return;
      set({ ...s, busy: true, error: undefined });
      const failure = await deps.verify(s.email, code);
      set({ ...s, busy: false, ...(failure !== undefined && { error: failure }) });
    },
    changeEmail() {
      set({ step: 'email', email: s.email, busy: false });
    },
  };
}
