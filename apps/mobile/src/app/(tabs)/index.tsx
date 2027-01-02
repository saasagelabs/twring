import type { Agent } from '@twring/contracts';
import { router } from 'expo-router';
import { useCallback, useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { FINISH_COPY } from '@/agents/agent-choice';
import { OFFLINE_SAVED_AGENTS, savedAgents } from '@/agents/agent-cache';
import { connectPick, useConnectPick } from '@/agents/connect-pick';
import { BROKEN_BUILD, CONNECT_ANOTHER, CONNECT_FIRST, homeRow } from '@/agents/home-rows';
import { pinnedAgents, pinnedFirst } from '@/agents/pins';
import { usePinMenu } from '@/agents/use-pin-menu';
import { twringApi } from '@/api';
import { useAuth } from '@/auth';
import { startCall } from '@/call/start';
import { Avatar } from '@/components/Avatar';
import { CallButton } from '@/components/CallButton';
import { ErrorNotice } from '@/components/ErrorNotice';
import { FinishCard } from '@/components/FinishCard';
import { OfflineLine } from '@/components/OfflineLine';
import { useReloadWhenOnline } from '@/net/load-notices';
import { usePhoneOnline } from '@/net/usePhoneOnline';
import { HelpButton } from '@/components/HelpButton';
import { Icon } from '@/components/Icon';
import { IconButton } from '@/components/IconButton';
import { ListRow } from '@/components/ListRow';
import { PinMenu } from '@/components/PinMenu';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Screen } from '@/components/Screen';
import { Skeleton } from '@/components/Skeleton';
import { mobileEnv } from '@/config/env';
import { demoExhausted, demoLine, demoOff, useDemoLine } from '@/demo/demo-line';
import { useFocusRefresh } from '@/hooks/foreground';
import { STATUS_POLL_MS, useResource } from '@/hooks/useResource';
import { firstRunUser, rememberOnboardingSeen } from '@/onboarding/state';
import { ServiceBanner } from '@/notices/ServiceBanner';
import { useServiceNotice } from '@/notices/useServiceNotice';
import { DEMO_TARGET } from '@/onboarding/first-run';
import { publishRecentShortcuts, shortcutsGeneration } from '@/platform/shortcuts';
import { markAgentMissedSeen, missedGeneration, setMissedEntries } from '@/ring/missed-seen';
import { useUnseenMissed } from '@/ring/use-missed';
import { savedScreens } from '@/saved/screens';
import { markFirstScreenDrawn } from '@/startup/first-screen';
import { space, type, usePalette } from '@/theme/tokens';
import { useChatList } from '@/threads/chats';
import { sortChatAgents } from '@/threads/presentation';
import { demoBackPhrase, demoExhaustedA11yLabel } from '@/usage/copy';

const GUIDE_LINE = 'Ask how Twring works, or get help connecting your agent.';
const GUIDE_A11Y_LABEL = 'Twring guide, ask how Twring works';

/** Keeps the shared missed-call list fresh, also on return to the foreground. */
function useMissedRefresh(): void {
  useFocusRefresh(() => {
    const api = twringApi();
    if (!api) return;
    const controller = new AbortController();
    // A sign-out while this loads must not bring the old account's list or names back.
    const missedFrom = missedGeneration();
    const shortcutsFrom = shortcutsGeneration();
    const save = savedScreens.saver('history');
    void api
      .history(controller.signal)
      .then(async (entries) => {
        if (controller.signal.aborted) return;
        save(entries);
        setMissedEntries(entries, missedFrom);
        const list = await savedAgents.load();
        if (list && !controller.signal.aborted)
          publishRecentShortcuts(entries, list, shortcutsFrom);
      })
      .catch(() => undefined);
    return () => controller.abort();
  });
}

/** Reads whether the demo line is on and how many calls are left; a failed read changes nothing. */
function useDemoRefresh(): void {
  useFocusRefresh(() => {
    const api = twringApi();
    if (!api) return;
    const controller = new AbortController();
    const save = savedScreens.saver('usage');
    void demoLine.load(
      {
        usage: async (signal) => {
          const usage = await api.usage(signal);
          save(usage);
          return usage;
        },
      },
      controller.signal,
    );
    return () => controller.abort();
  });
}

export default function AgentsScreen() {
  const palette = usePalette();
  const demo = useDemoLine();
  useDemoRefresh();
  const service = useServiceNotice();
  const load = useCallback(async (signal: AbortSignal): Promise<Agent[]> => {
    const api = twringApi();
    if (!api) return [];
    // Only the server's own list may tidy the pins, never a saved copy or a failed load.
    const keepPins = pinnedAgents.keeper();
    const list = await api.listAgents(signal);
    keepPins(list.map((agent) => agent.id));
    return list;
  }, []);
  const agents = useResource(load, { pollMs: STATUS_POLL_MS, cache: savedAgents });
  useReloadWhenOnline(usePhoneOnline(), [agents]);
  const chats = useChatList();
  const { setFrame, ...pins } = usePinMenu((agents.data ?? []).map((agent) => agent.id));
  useMissedRefresh();
  const { agents: missed } = useUnseenMissed();
  const auth = useAuth();
  const userId = firstRunUser(auth);
  // First run is decided at the root before this screen shows (spec 5.3); an empty list shows its
  // own empty state. A person with agents is still marked done with first run here.
  const agentCount = agents.stale ? undefined : agents.data?.length;
  useEffect(() => {
    if (userId !== undefined && agentCount !== undefined && agentCount > 0)
      rememberOnboardingSeen(userId);
  }, [agentCount, userId]);
  // The agent picked but not connected yet: done with once anything is connected.
  const pick = useConnectPick();
  useEffect(() => {
    if (agentCount !== undefined && agentCount > 0 && pick.agent !== undefined)
      void connectPick.forget();
  }, [agentCount, pick.agent]);
  useEffect(() => {
    if (!mobileEnv.ok) console.warn('[twring] missing configuration', mobileEnv.issues.join('; '));
  }, []);
  // Rows wait for the pins and the chat list or its saved copy: agents alone sort and read wrong.
  const waiting = (agents.data?.length ?? 0) > 0 && !(chats.ready && pins.ready);
  // The launch lifts once the rows, the empty state or an error shows, not the skeleton. An empty
  // saved list shows nothing until the server answers.
  const blank = agents.data?.length === 0 && (agents.stale ? !agents.error : !pick.ready);
  const settled = !mobileEnv.ok || !(agents.loading || waiting || blank);
  useEffect(() => {
    if (settled) markFirstScreenDrawn();
  }, [settled]);
  if (!mobileEnv.ok) {
    return (
      <Screen title="Twring">
        <Text style={[type.body, { color: palette.textPrimary }]}>{BROKEN_BUILD}</Text>
      </Screen>
    );
  }
  const sorted = waiting
    ? []
    : pinnedFirst(sortChatAgents(agents.data ?? [], chats.threads), pins.pinned);
  const summaries = new Map(chats.threads.map((thread) => [thread.agent_id, thread]));
  const empty = agents.data?.length === 0 && !agents.stale && pick.ready;
  const unfinished = empty ? pick.agent : undefined;
  // The Twring guide answers questions about Twring: first for someone with no agents yet,
  // after their own agents for everyone else.
  const guideBack = demoExhausted(demo)
    ? demoBackPhrase(typeof demo === 'string' ? undefined : demo.resetsAt, new Date())
    : undefined;
  const guideLine = unfinished === undefined ? GUIDE_LINE : FINISH_COPY.guide;
  const guideRow = demoOff(demo) ? null : (
    <ListRow
      avatar={<Avatar id={DEMO_TARGET.agentId} name={DEMO_TARGET.name} size={44} online />}
      title={DEMO_TARGET.name}
      lineLines={2}
      line={guideBack !== undefined ? `Guide calls are back ${guideBack}` : guideLine}
      accessibilityLabel={
        guideBack === undefined
          ? GUIDE_A11Y_LABEL
          : empty
            ? demoExhaustedA11yLabel(guideBack)
            : `Twring guide. Guide calls are back ${guideBack}.`
      }
      accessibilityHint={guideBack !== undefined && empty ? `Opens ${CONNECT_FIRST}` : undefined}
      onPress={() => {
        if (guideBack === undefined) startCall(DEMO_TARGET);
        else if (empty) router.push('/connect');
      }}
      right={
        guideBack !== undefined ? (
          empty ? (
            <Icon name="chev" size={20} color={palette.textTertiary} />
          ) : undefined
        ) : (
          <CallButton
            name={DEMO_TARGET.name}
            variant="outline"
            onPress={() => startCall(DEMO_TARGET)}
          />
        )
      }
    />
  );
  const page = (
    <Screen
      brand
      title="Agents"
      onScrollStart={pins.close}
      onBodyTop={pins.setBodyTop}
      headerRight={
        chats.available ? (
          <IconButton
            icon="search"
            accessibilityLabel="Search your chats"
            onPress={() => router.push('/chats/search')}
          />
        ) : undefined
      }
      refreshing={agents.refreshing}
      onRefresh={() => {
        agents.reload({ refresh: true });
        chats.refresh();
      }}
      footer={
        empty && unfinished === undefined ? (
          <PrimaryButton label={CONNECT_FIRST} onPress={() => router.push('/connect')} />
        ) : undefined
      }
    >
      {service.notice !== null && (
        <ServiceBanner notice={service.notice} onDismiss={service.dismiss} />
      )}
      {(agents.loading || waiting) && (
        <View
          accessibilityRole="progressbar"
          accessibilityLabel="Loading agents"
          style={styles.loading}
        >
          {[0, 1, 2].map((item) => (
            <Skeleton key={item} height={72} />
          ))}
        </View>
      )}
      {agents.error &&
      (agents.stale || (agents.error.network && (agents.data?.length ?? 0) > 0)) ? (
        <OfflineLine text={OFFLINE_SAVED_AGENTS} />
      ) : (
        agents.error && <ErrorNotice error={agents.error} onRetry={() => agents.reload()} />
      )}
      {unfinished !== undefined && (
        <FinishCard
          agent={unfinished}
          line={pick.line === true}
          onContinue={() => router.push({ pathname: '/connect', params: { agent: unfinished } })}
          onAnother={() => {
            void connectPick.forget();
            router.push('/connect');
          }}
        />
      )}
      {empty && unfinished === undefined && (
        <Text style={[type.body, { color: palette.textSecondary, textAlign: 'center' }]}>
          {chats.off
            ? 'No agents yet. Connect one to call it.'
            : 'No agents yet. Connect one to start a chat or call.'}
        </Text>
      )}
      {empty && guideRow}
      <View onLayout={pins.listMoved}>
        {sorted.map((agent, index) => {
          // Look v2: the first agent is drawn as the large card; same row, same taps.
          const hero = index === 0;
          const pinned = pins.pinned.includes(agent.id);
          const row = homeRow(
            agent,
            summaries.get(agent.id),
            missed,
            chats.off,
            undefined,
            chats.preview(agent.id),
          );
          const listRow = (
            <View
              key={agent.id}
              ref={(view) => pins.setRow(agent.id, view)}
              collapsable={false}
              onLayout={pins.listMoved}
            >
              <ListRow
                look={hero ? 'hero' : 'row'}
                avatar={
                  <Avatar
                    id={agent.id}
                    name={agent.name}
                    avatarVersion={agent.avatar_version}
                    size={hero ? 50 : 44}
                    online={row.aiApp || agents.stale ? undefined : !row.offline}
                  />
                }
                title={agent.name}
                pinned={pinned}
                meta={row.time}
                metaTone={row.unread ? 'accent' : 'tertiary'}
                line={row.line}
                lineLines={row.lineLines}
                lineTone={row.lineTone}
                badge={row.unread}
                accessibilityLabel={
                  pinned ? `${row.accessibilityLabel}, pinned` : row.accessibilityLabel
                }
                onLongPress={() => pins.show(agent)}
                accessibilityActions={[{ name: 'pin', label: pinned ? 'Unpin' : 'Pin to top' }]}
                onAccessibilityAction={(event) => {
                  if (event.nativeEvent.actionName === 'pin') pins.toggle(agent.id);
                }}
                onPress={() => {
                  if (row.missed) void markAgentMissedSeen(agent.id);
                  router.push(
                    chats.available
                      ? { pathname: '/chats/[agentId]', params: { agentId: agent.id } }
                      : { pathname: '/agents/[id]', params: { id: agent.id } },
                  );
                }}
                right={
                  row.action === 'call' ? (
                    <CallButton
                      name={agent.name}
                      variant={hero ? 'fill' : 'outline'}
                      onPress={() => {
                        if (row.missed) void markAgentMissedSeen(agent.id);
                        startCall({ agentId: agent.id, name: agent.name });
                      }}
                    />
                  ) : row.action === 'help' ? (
                    <HelpButton
                      name={agent.name}
                      onPress={() =>
                        router.push({ pathname: '/agents/[id]', params: { id: agent.id } })
                      }
                    />
                  ) : chats.available ? (
                    <IconButton
                      icon="chat"
                      size={40}
                      accessibilityLabel={`Open chat with ${agent.name}`}
                      onPress={() =>
                        router.push({ pathname: '/chats/[agentId]', params: { agentId: agent.id } })
                      }
                    />
                  ) : undefined
                }
              />
            </View>
          );
          if (!hero || (sorted.length < 2 && guideRow === null)) return listRow;
          return (
            <View key={agent.id}>
              {listRow}
              <Text style={[type.sectionLabel, styles.others, { color: palette.textSecondary }]}>
                Other agents
              </Text>
            </View>
          );
        })}
        {sorted.length > 0 && guideRow}
        {sorted.length > 0 && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={CONNECT_ANOTHER}
            onPress={() => router.push('/connect')}
            style={({ pressed }) => [styles.add, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Icon name="add" size={22} color={palette.accent} />
            <Text style={[type.rowTitle, styles.addText, { color: palette.accent }]}>
              {CONNECT_ANOTHER}
            </Text>
          </Pressable>
        )}
      </View>
    </Screen>
  );
  return (
    <View ref={setFrame} collapsable={false} style={styles.fill}>
      {/* While the menu is open, a screen reader stays in it. */}
      <View
        importantForAccessibility={pins.open ? 'no-hide-descendants' : 'auto'}
        accessibilityElementsHidden={pins.open}
        style={styles.fill}
      >
        {page}
      </View>
      {pins.menu !== undefined && (
        <PinMenu
          visible={pins.open}
          layout={pins.menu.layout}
          name={pins.menu.agent.name}
          pinned={pins.menu.pinned}
          onChoose={pins.choose}
          onClose={pins.close}
          onDismiss={pins.dismissed}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  loading: { gap: space.sm },
  others: { paddingTop: space.xxl, paddingBottom: space.xs },
  add: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space.md,
    paddingVertical: space.lg,
  },
  addText: { flexShrink: 1, textAlign: 'center' },
});
