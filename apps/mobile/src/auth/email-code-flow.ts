/** Shown only when the app has no sign-in at all (a broken build), never after a real send. */
export const NOT_READY_COPY = 'Sign-in is not ready yet. Close the app and open it again.';

/** What the flow needs from the sign-in controller: undefined means success, a string is the copy. */
export interface EmailCodeSender {
  sendEmailCode(email: string): Promise<string | undefined>;
  verifyEmailCode(email: string, code: string): Promise<string | undefined>;
}

/**
 * The flow's `send` and `verify`, backed by the sign-in controller. The controller answers
 * undefined on success, so a missing controller must be told apart from that answer: only no
 * controller at all is "not ready".
 */
export function emailCodeActions(controller: () => EmailCodeSender | undefined): {
  send(email: string): Promise<string | undefined>;
  verify(email: string, code: string): Promise<string | undefined>;
} {
  return {
    send: (email) => controller()?.sendEmailCode(email) ?? Promise.resolve(NOT_READY_COPY),
    verify: (email, code) =>
      controller()?.verifyEmailCode(email, code) ?? Promise.resolve(NOT_READY_COPY),
  };
}

/** How long "Send again" stays off after a code goes out. */
export const RESEND_AFTER_MS = 60_000;

/** Before sending: one @, something on both sides, a dot in the domain, no spaces. */
export function isEmailLike(text: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim());
}

export const EMAIL_FORMAT_COPY = 'Enter your full email address, like name@example.com.';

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
      if (!isEmailLike(email)) {
        set({ ...s, email, error: EMAIL_FORMAT_COPY });
        return;
      }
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
