import type { StarredItem, StarredPageResponse, ThreadMessage } from '@twring/contracts';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiErrorCopy, twringApi, type ErrorCopy } from '@/api';

import { chatController } from './chats';
import { isMissingRoute } from './media';
import { plainText } from './plain-text';

/** Messages per request; the server allows up to 50. */
export const STARRED_PAGE_SIZE = 30;

export interface StarredState {
  /** `gone`: the agent was removed, say on another phone. `error`: the first load failed. */
  status: 'loading' | 'ready' | 'error' | 'gone';
  items: StarredItem[];
  hasMore: boolean;
  refreshing: boolean;
  loadingMore: boolean;
  error?: ErrorCopy;
  /** Loading failed with a list already on screen; the list stays. */
  moreError?: ErrorCopy;
}

export type ListStarred = (
  agentId: string,
  options: { cursor?: string; limit?: number },
  signal: AbortSignal,
) => Promise<StarredPageResponse>;
export type Unstar = (agentId: string, messageId: string) => Promise<void>;

const INITIAL: StarredState = {
  status: 'loading',
  items: [],
  hasMore: false,
  refreshing: false,
  loadingMore: false,
};

/**
 * Pages one agent's starred messages, the newest star first, as `MediaPager` does for files. A
 * message whose star is taken off leaves the list at once and comes back if that fails.
 */
export class StarredPager {
  private state: StarredState = INITIAL;
  private cursor: string | null = null;
  private inflight: AbortController | undefined;
  private disposed = false;
  /** Unstarred here: hidden even from a page the server answered before it knew. */
  private readonly hidden = new Map<string, 'sending' | 'done'>();

  constructor(
    private readonly agentId: string,
    private readonly list: ListStarred,
    private readonly unstarMessage: Unstar,
    private readonly onChange: (state: StarredState) => void,
  ) {}

  get current(): StarredState {
    return { ...this.state, items: this.state.items.filter((i) => !this.hidden.has(i.message.id)) };
  }

  /** First load, a retry, or a reload. `pulled` shows the spinner over a list on screen. */
  refresh(pulled = true): void {
    if (this.disposed) return;
    for (const [id, step] of this.hidden) if (step === 'done') this.hidden.delete(id);
    const ready = this.state.status === 'ready';
    this.set({
      ...this.state,
      status: ready ? 'ready' : 'loading',
      refreshing: ready && pulled,
      loadingMore: false,
      error: undefined,
      moreError: undefined,
    });
    this.fetch(undefined, [], !pulled);
  }

  loadMore(): void {
    if (this.disposed || this.inflight || this.state.status !== 'ready' || this.cursor === null)
      return;
    this.set({ ...this.state, loadingMore: true, moreError: undefined });
    this.fetch(this.cursor, this.state.items);
  }

  async unstar(messageId: string): Promise<void> {
    if (this.hidden.has(messageId)) return;
    this.hidden.set(messageId, 'sending');
    this.set(this.state);
    try {
      await this.unstarMessage(this.agentId, messageId);
      this.hidden.set(messageId, 'done');
      this.set({
        ...this.state,
        items: this.state.items.filter((item) => item.message.id !== messageId),
      });
    } catch (error) {
      this.hidden.delete(messageId);
      this.set(this.state);
      throw error;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.inflight?.abort();
    this.inflight = undefined;
  }

  private fetch(
    cursor: string | undefined,
    before: readonly StarredItem[],
    keepOlder = false,
  ): void {
    this.inflight?.abort();
    const controller = new AbortController();
    this.inflight = controller;
    this.list(
      this.agentId,
      { ...(cursor !== undefined && { cursor }), limit: STARRED_PAGE_SIZE },
      controller.signal,
    ).then(
      (page) => {
        if (controller.signal.aborted) return;
        this.inflight = undefined;
        // A quiet reload renews the first page and keeps the older ones already shown: coming back
        // from a chat stays at the same place.
        const older = keepOlder ? this.olderThan(page) : [];
        if (older.length === 0) this.cursor = page.next_cursor;
        const seen = new Set(before.map((item) => item.message.id));
        this.set({
          status: 'ready',
          items: [...before, ...page.items.filter((item) => !seen.has(item.message.id)), ...older],
          hasMore: this.cursor !== null,
          refreshing: false,
          loadingMore: false,
        });
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        this.inflight = undefined;
        if (isMissingRoute(reason)) {
          this.cursor = null;
          this.set({ ...INITIAL, status: 'gone' });
        } else if (this.state.status === 'ready') {
          this.set({
            ...this.state,
            refreshing: false,
            loadingMore: false,
            moreError: apiErrorCopy(reason),
          });
        } else {
          this.set({ ...INITIAL, status: 'error', error: apiErrorCopy(reason) });
        }
      },
    );
  }

  /** What is on screen past the end of a new first page. */
  private olderThan(page: StarredPageResponse): StarredItem[] {
    const last = page.items.at(-1);
    if (page.next_cursor === null || last === undefined) return [];
    const fresh = new Set(page.items.map((item) => item.message.id));
    return this.state.items.filter(
      (item) => item.starred_at <= last.starred_at && !fresh.has(item.message.id),
    );
  }

  private set(next: StarredState): void {
    this.state = next;
    if (!this.disposed) this.onChange(this.current);
  }
}

/** Up to a few lines of what a starred message says; one without words names what it holds. */
export function starredText(message: ThreadMessage): string {
  if (message.kind !== 'user_text' && message.kind !== 'agent_text') return '';
  const words = plainText(message.text).trim();
  if (words) return words.replace(/\n{2,}/g, '\n');
  const file = message.attachments?.[0];
  if (file) return file.mime_type.startsWith('image/') ? 'Photo' : 'File';
  return 'Voice note';
}

const unavailable: ListStarred = () => Promise.reject(new Error('Starred messages unavailable'));

export interface Starred extends StarredState {
  refresh: () => void;
  loadMore: () => void;
  unstar: (messageId: string) => Promise<void>;
}

/** One agent's starred messages; loaded again each time its page comes to the front. */
export function useStarred(agentId: string): Starred {
  const pager = useRef<StarredPager | undefined>(undefined);
  const [state, setState] = useState<StarredState>(INITIAL);
  useEffect(() => {
    const api = twringApi();
    const next = new StarredPager(
      agentId,
      api?.listStarred?.bind(api) ?? unavailable,
      // Through the chat, so the star goes there too.
      (agent, message) =>
        chatController()?.setStar(agent, message, false) ??
        Promise.reject(new Error('Not signed in')),
      setState,
    );
    pager.current = next;
    return () => next.dispose();
  }, [agentId]);
  // After the effect above, so there is a pager to ask on the first focus.
  useFocusEffect(
    useCallback(() => {
      pager.current?.refresh(false);
      // A new agent has a new pager to load.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [agentId]),
  );
  return {
    ...state,
    refresh: () => pager.current?.refresh(),
    loadMore: () => pager.current?.loadMore(),
    unstar: (messageId) => pager.current?.unstar(messageId) ?? Promise.resolve(),
  };
}
