import type { ThreadMessage } from '@twring/contracts';

import { ApiError } from '../api/client';
import { textPieces, visibleText } from './approval-text';

type ApprovalStatus = Extract<ThreadMessage, { kind: 'approval' }>['status'];
export type ApprovalDecision = 'approve' | 'deny';

/** The server refuses Allow until this phone has loaded the full text of the request. */
export function isUnread(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'approval_unread';
}

export type FullApprovalStep =
  | { step: 'loading' }
  | { step: 'failed' }
  /** `drawn`: every piece is on the screen or above and below it, so Allow may be pressed. */
  | { step: 'text'; pieces: readonly string[]; drawn: boolean }
  /** The request is over: there is nothing left to read or answer. */
  | { step: 'over' };

export type FullApprovalView = FullApprovalStep & {
  sending?: ApprovalDecision;
  error?: 'send' | 'unread';
};

export interface FullApprovalOptions {
  /** The card's `detail_chars`. */
  chars: number | undefined;
  /** The text, or undefined when the request is over. Rejects when it could not be loaded. */
  load: (signal: AbortSignal) => Promise<string | undefined>;
  /** Resolves to the card's status after the answer. */
  decide: (decision: ApprovalDecision) => Promise<ApprovalStatus | undefined>;
}

/**
 * One opened long request. It alone holds the text, in memory, from `open()` until `close()`;
 * Allow goes out only for text that is as long as the card says and has been drawn to its end.
 */
export class FullApproval {
  private view: FullApprovalView = { step: 'loading' };
  private readonly listeners = new Set<() => void>();
  private loading?: AbortController;
  private length?: number;
  private closed = false;
  private answer?: ApprovalDecision;

  private chars: number | undefined;

  constructor(private readonly options: FullApprovalOptions) {
    this.chars = options.chars;
  }

  /** The card's `detail_chars` as it is now; undefined once it no longer waits. */
  expect(chars: number | undefined): void {
    this.chars = chars;
  }

  getView = (): FullApprovalView => this.view;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private show(view: FullApprovalView): void {
    this.view = view;
    for (const listener of this.listeners) listener();
  }

  /** True when the outcome is what this phone last answered here, so there is nothing to explain. */
  answeredHere(status: ApprovalStatus): boolean {
    return (
      (this.answer === 'approve' && status === 'allowed') ||
      (this.answer === 'deny' && status === 'denied')
    );
  }

  open = (): Promise<void> => {
    this.closed = false;
    return this.load();
  };

  load = async (error?: 'unread'): Promise<void> => {
    this.loading?.abort();
    const loading = new AbortController();
    this.loading = loading;
    this.length = undefined;
    this.show({ step: 'loading', ...(error && { error }) });
    let step: FullApprovalStep;
    try {
      const text = await this.options.load(loading.signal);
      if (loading.signal.aborted) return;
      if (text === undefined) step = { step: 'over' };
      // Shorter or longer than the card says is not the whole text: never shown as if it were.
      else if (text.length !== this.chars) step = { step: 'failed' };
      else {
        step = { step: 'text', pieces: textPieces(visibleText(text)), drawn: false };
        this.length = text.length;
      }
    } catch {
      if (loading.signal.aborted) return;
      step = { step: 'failed' };
    }
    const { sending, error: shown } = this.view;
    this.show({ ...step, ...(sending && { sending }), ...(shown && { error: shown }) });
  };

  drawn = (): void => {
    if (this.view.step === 'text' && !this.view.drawn) this.show({ ...this.view, drawn: true });
  };

  get mayAllow(): boolean {
    return (
      this.view.step === 'text' &&
      this.view.drawn &&
      this.view.sending === undefined &&
      this.length !== undefined &&
      this.length === this.chars
    );
  }

  allow = (): Promise<void> => (this.mayAllow ? this.send('approve') : Promise.resolve());
  deny = (): Promise<void> =>
    this.view.sending === undefined ? this.send('deny') : Promise.resolve();

  private async send(decision: ApprovalDecision): Promise<void> {
    this.answer = decision;
    this.show({ ...this.view, sending: decision, error: undefined });
    let error: 'send' | 'unread' | undefined;
    let over = false;
    try {
      // Still waiting after an answer was taken in: its time is over, the outcome is on its way.
      over = (await this.options.decide(decision)) === 'pending';
    } catch (cause) {
      error = isUnread(cause) ? 'unread' : 'send';
    }
    if (this.closed) return;
    if (error === 'unread') return this.load('unread');
    this.show({
      ...(over ? ({ step: 'over' } as const) : this.view),
      sending: undefined,
      error,
    });
  }

  /** Drops the text and any load on its way. An answer already sent still counts. */
  close = (): void => {
    this.closed = true;
    this.loading?.abort();
    this.loading = undefined;
    this.length = undefined;
    this.view = { step: 'loading' };
  };
}
