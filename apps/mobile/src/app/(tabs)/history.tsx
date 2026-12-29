import { router, useLocalSearchParams } from 'expo-router';
import type { Agent } from '@twring/contracts';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import { useReducedMotion } from 'react-native-reanimated';

import { savedAgents } from '@/agents/agent-cache';
import { pinnedAgents, pinnedFirst } from '@/agents/pins';
import { twringApi } from '@/api';
import { ApiError } from '@/api/client';
import { apiErrorCopy, type ErrorCopy } from '@/api/errors';
import { startCall } from '@/call/start';
import { Avatar } from '@/components/Avatar';
import { ErrorNotice } from '@/components/ErrorNotice';
import { OfflineLine } from '@/components/OfflineLine';
import { useReloadWhenOnline } from '@/net/load-notices';
import { usePhoneOnline } from '@/net/usePhoneOnline';
import { GhostButton } from '@/components/GhostButton';
import { ListRow } from '@/components/ListRow';
import { RecentsEmpty } from '@/components/RecentsEmpty';
import { Screen } from '@/components/Screen';
import { Sheet } from '@/components/Sheet';
import { Skeleton } from '@/components/Skeleton';
import { TextButton } from '@/components/TextButton';
import { useNow } from '@/hooks/useNow';
import { STATUS_POLL_MS, useResource, type ResourceCache } from '@/hooks/useResource';
import {
  DAY_GROUP_LABELS,
  DAY_GROUPS,
  groupHistory,
  historyListRow,
  historySummary,
  withoutRemoved,
} from '@/ring/history';
import type { HistoryEntry } from '@/ring/protocol';
import { callBackRoute, recentsOffer, recentsTap } from '@/ring/history-actions';
import { parseCallBack } from '@/ring/missed';
import { canPublishShortcuts } from '@/shortcuts/recent-targets';
import { publishRecentShortcuts } from '@/platform/shortcuts';
import { markMissedSeen, setMissedEntries } from '@/ring/missed-seen';
import { useFocusRefresh } from '@/hooks/foreground';
import { savedScreens } from '@/saved/screens';
import { useChatList } from '@/threads/chats';
import { sortChatAgents } from '@/threads/presentation';
import { space, type, usePalette } from '@/theme/tokens';

const savedHistory: ResourceCache<HistoryEntry[]> = {
  peek: () => savedScreens.peek('history'),
  load: async () => {
    await savedScreens.warm();
    return savedScreens.peek('history');
  },
  saver: () => savedScreens.saver('history'),
};

const DELETE_ACTION = 'delete';
const DELETE_ACTIONS = [{ name: DELETE_ACTION, label: 'Delete from Recents' }] as const;

/** The quiet line shown instead of the error while the calls on screen are from before. */
const OFFLINE_SAVED_CALLS = "Can't connect right now. Showing your calls from last time.";

/** What a failed clear says; an older self-hosted server has no clear endpoint (404/405). */
function clearErrorCopy(error: unknown): ErrorCopy {
  if (
    error instanceof ApiError &&
    error.kind === 'http' &&
    (error.status === 404 || error.status === 405)
  ) {
    return { message: 'Your server needs an update to clear Recents.', retryable: false };
  }
  return apiErrorCopy(error);
}

/** Call history: calls and missed agent rings, with no transcript kept. */
export default function HistoryScreen() {
  const palette = usePalette();
  const reducedMotion = useReducedMotion();
  // The time sits at the end of the row; with large text it goes back under the name.
  const timeAtEnd = useWindowDimensions().fontScale <= 1.3;
  const chats = useChatList();
  const now = useNow();
  const load = useCallback((signal: AbortSignal) => {
    const api = twringApi();
    return api === undefined ? Promise.resolve<HistoryEntry[]>([]) : api.history(signal);
  }, []);
  const history = useResource(load, { cache: savedHistory });
  const agents = useResource(
    useCallback((signal: AbortSignal): Promise<Agent[]> => {
      const api = twringApi();
      return api ? api.listAgents(signal) : Promise.resolve([]);
    }, []),
    // Asked again like on the Agents tab: an empty list offers only agents that are online.
    { pollMs: STATUS_POLL_MS, cache: savedAgents },
  );
  useReloadWhenOnline(usePhoneOnline(), [history, agents]);
  useEffect(() => {
    // A saved copy is only for show: it must not undo what a newer list already set.
    if (history.data && !history.stale) setMissedEntries(history.data);
    // An empty list (no api yet) must not wipe the shortcuts that are already set.
    if (
      history.data &&
      agents.data &&
      !history.stale &&
      !agents.stale &&
      canPublishShortcuts(agents.data)
    )
      publishRecentShortcuts(history.data, agents.data);
  }, [history.data, history.stale, agents.data, agents.stale]);
  const avatarVersion = (agentId: string) =>
    agents.data?.find((agent) => agent.id === agentId)?.avatar_version;
  const params = useLocalSearchParams<{ call_back?: string; name?: string }>();

  // Seeing Recents sees every missed call: Chats drops them and their notifications go.
  // Also on return to the foreground, when Recents reloads with rings missed while away.
  useFocusRefresh(() => {
    void markMissedSeen();
  });

  // "Call back" on a missed-call notification opens the agent's chat (Call is ready there) and
  // forgets the link; it never rings the agent by itself, and a deleted agent lands on Agents.
  const callBack = parseCallBack(params);
  const callBackId = callBack?.agentId;
  const callBackName = callBack?.name;
  // The link waits until chats and the agents list are known, so it does not route too early.
  const chatsKnown = chats.ready;
  const agentsKnown = (agents.data !== undefined && !agents.stale) || agents.error !== undefined;
  useEffect(() => {
    if (callBackId === undefined || !chatsKnown || !agentsKnown) return;
    router.setParams({ call_back: undefined, name: undefined });
    router.push(
      callBackRoute(
        { agentId: callBackId, ...(callBackName !== undefined && { name: callBackName }) },
        chats.available,
        agents.data,
      ),
    );
  }, [callBackId, callBackName, chats.available, chatsKnown, agentsKnown, agents.data]);

  // Deleted entries leave the list as soon as the server confirms, before the reload lands.
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<{ kind: 'one'; id: string } | { kind: 'all' }>();
  const [busy, setBusy] = useState(false);
  // The swipe rows, closed whenever the confirm sheet opens or goes away.
  const swipeRows = useRef(new Map<string, SwipeableMethods>());
  const closeRow = () => swipeRows.current.forEach((row) => row.close());
  const [deleteError, setDeleteError] = useState<ErrorCopy>();
  const entries = withoutRemoved(history.data ?? [], removed);

  function runDelete() {
    const api = twringApi();
    if (confirm === undefined || api === undefined || busy) return;
    const ids = confirm.kind === 'one' ? [confirm.id] : entries.map((entry) => entry.call_id);
    setBusy(true);
    setDeleteError(undefined);
    const request = confirm.kind === 'one' ? api.deleteHistoryItem(confirm.id) : api.clearHistory();
    void request
      .then(
        () => {
          setRemoved((current) => new Set([...current, ...ids]));
          savedScreens.saver('history')(withoutRemoved(entries, new Set(ids)));
          setConfirm(undefined);
          closeRow();
          history.reload({ silent: true });
        },
        (error: unknown) => {
          setConfirm(undefined);
          closeRow();
          setDeleteError(confirm.kind === 'all' ? clearErrorCopy(error) : apiErrorCopy(error));
        },
      )
      .finally(() => setBusy(false));
  }
  const rowActions = (id: string) => ({
    onLongPress: () => setConfirm({ kind: 'one', id }),
    accessibilityActions: DELETE_ACTIONS,
    onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => {
      if (event.nativeEvent.actionName === DELETE_ACTION) setConfirm({ kind: 'one', id });
    },
  });

  // An empty list offers agents to call, in the order of the Agents tab. They wait for the pins and
  // the chat list, as that tab does, so they are not first drawn in another order.
  const pins = useSyncExternalStore(pinnedAgents.subscribe, pinnedAgents.snapshot);
  const offer = recentsOffer(agents, chats.ready && pins.ready, (list) =>
    pinnedFirst(sortChatAgents(list, chats.threads), pins.ids),
  );

  const groups = groupHistory(entries, now);
  const summary = historySummary(entries);
  return (
    <Screen
      brand
      title="Recents"
      refreshing={history.refreshing}
      onRefresh={() => {
        history.reload({ refresh: true });
        agents.reload({ silent: true });
      }}
    >
      {summary !== undefined && (
        <View style={styles.summaryRow}>
          <Text style={[type.support, styles.summary, { color: palette.textSecondary }]}>
            {summary}
          </Text>
          {entries.length > 0 && (
            <TextButton
              label="Clear all"
              tone="danger"
              disabled={busy}
              onPress={() => setConfirm({ kind: 'all' })}
            />
          )}
        </View>
      )}
      {deleteError !== undefined && <ErrorNotice error={deleteError} />}
      {history.loading && (
        <View accessible accessibilityLabel="Loading call history" style={styles.loading}>
          {[0, 1, 2, 3, 4].map((item) => (
            <Skeleton key={item} height={72} />
          ))}
        </View>
      )}
      {history.error !== undefined &&
        (history.error.network && entries.length > 0 ? (
          <OfflineLine text={OFFLINE_SAVED_CALLS} />
        ) : (
          <ErrorNotice error={history.error} onRetry={() => history.reload()} />
        ))}
      {history.data !== undefined && entries.length === 0 && (
        <RecentsEmpty
          agents={offer.call}
          onCall={(agent) => startCall({ agentId: agent.id, name: agent.name })}
          offline={offer.offline}
          onOffline={({ id }) => router.push({ pathname: '/agents/[id]', params: { id } })}
          {...(offer.connect && { onConnect: () => router.push('/connect') })}
        />
      )}
      {DAY_GROUPS.map(
        (group) =>
          groups[group].length > 0 && (
            <View key={group} style={styles.group}>
              <Text
                accessibilityRole="header"
                style={[type.sectionLabel, styles.groupLabel, { color: palette.textSecondary }]}
              >
                {DAY_GROUP_LABELS[group]}
              </Text>
              <View>
                {groups[group].map((item) => {
                  const row = historyListRow(item, now);
                  const avatar = (
                    <Avatar
                      id={item.agent_id}
                      name={row.agentName}
                      avatarVersion={avatarVersion(item.agent_id)}
                      size={44}
                    />
                  );
                  const tap = recentsTap(item, agents.data);
                  const missed = row.kind === 'missed';
                  // Under "Yesterday" a row says 16:24, not "Yesterday 16:24".
                  const heading = `${DAY_GROUP_LABELS[group]} `;
                  const when = row.when.startsWith(heading)
                    ? row.when.slice(heading.length)
                    : row.when;
                  const reason = item.reason?.trim();
                  const listRow = (
                    <ListRow
                      look="compact"
                      avatar={avatar}
                      title={row.agentName}
                      line={
                        row.kind === 'missed'
                          ? timeAtEnd
                            ? 'Missed'
                            : `Missed · ${when}`
                          : timeAtEnd
                            ? `${row.outcome} · ${row.duration}`
                            : `${row.outcome} · ${when} · ${row.duration}`
                      }
                      lineIcon={missed ? 'phoneMissed' : 'phone'}
                      {...(timeAtEnd && { meta: when })}
                      lineLines={2}
                      lineTone={row.kind === 'missed' || row.failed ? 'danger' : 'secondary'}
                      {...(missed && reason ? { line2: reason } : {})}
                      accessibilityLabel={row.accessibilityLabel}
                      {...(tap.kind !== 'none' && {
                        accessibilityHint: tap.kind === 'chat' ? 'Opens chat' : 'Calls back',
                      })}
                      onPress={() => {
                        if (tap.kind === 'call')
                          startCall({ agentId: tap.agentId, name: tap.name });
                        else if (tap.kind === 'chat')
                          router.push({
                            pathname: '/chats/[agentId]',
                            params: { agentId: tap.agentId },
                          });
                        // A removed agent has nothing to call: the Agents tab is where to go next.
                        else router.navigate('/');
                      }}
                      {...rowActions(item.call_id)}
                    />
                  );
                  // Swipe is a shortcut: long press and the screen-reader action reach Delete too.
                  if (reducedMotion) return <View key={row.key}>{listRow}</View>;
                  return (
                    <ReanimatedSwipeable
                      key={row.key}
                      ref={(instance) => {
                        if (instance) swipeRows.current.set(item.call_id, instance);
                        else swipeRows.current.delete(item.call_id);
                      }}
                      friction={2}
                      rightThreshold={40}
                      renderRightActions={() => (
                        <View style={styles.swipeAction}>
                          <TextButton
                            label="Delete"
                            tone="danger"
                            onPress={() => {
                              setConfirm({ kind: 'one', id: item.call_id });
                              closeRow();
                            }}
                          />
                        </View>
                      )}
                    >
                      {listRow}
                    </ReanimatedSwipeable>
                  );
                })}
              </View>
            </View>
          ),
      )}
      <Sheet
        visible={confirm !== undefined}
        title={confirm?.kind === 'all' ? 'Clear Recents?' : 'Delete this call?'}
        onClose={() => {
          if (!busy) {
            setConfirm(undefined);
            closeRow();
          }
        }}
      >
        <View style={styles.sheet}>
          <Text style={[type.body, { color: palette.textSecondary }]}>
            {confirm?.kind === 'all'
              ? "This deletes your call list from Twring. Calls in your chats stay. This can't be undone."
              : 'It is removed from Recents. Calls in your chats stay.'}
          </Text>
          <GhostButton
            label={confirm?.kind === 'all' ? 'Clear all' : 'Delete'}
            tone="danger"
            disabled={busy}
            onPress={runDelete}
          />
          <GhostButton
            label="Cancel"
            disabled={busy}
            onPress={() => {
              setConfirm(undefined);
              closeRow();
            }}
          />
        </View>
      </Sheet>
    </Screen>
  );
}

const styles = StyleSheet.create({
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.md,
  },
  summary: { flex: 1, fontVariant: ['tabular-nums'] },
  sheet: { gap: 14 },
  swipeAction: {
    justifyContent: 'center',
    minWidth: 48,
    minHeight: 48,
    paddingHorizontal: space.md,
  },
  loading: { gap: space.xs },
  group: { gap: space.xs },
  groupLabel: { paddingTop: space.xs },
});
