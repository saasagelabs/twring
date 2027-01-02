import type { StarredItem } from '@twring/contracts';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { ErrorNotice } from '@/components/ErrorNotice';
import { GhostButton } from '@/components/GhostButton';
import { Icon } from '@/components/Icon';
import { goBack, Screen } from '@/components/Screen';
import { space, type, usePalette } from '@/theme/tokens';
import { isFromTwring } from '@/threads/after-call';
import { starFailureCopy, UNSTAR_FAILED } from '@/threads/message-actions';
import { rowTime } from '@/threads/presentation';
import { starredText, useStarred } from '@/threads/starred';

export const STARRED_EMPTY_COPY = 'No starred messages yet.';
export const STARRED_HOW_COPY = 'Press and hold a message in the chat, then tap Star.';
export const STARRED_GONE_COPY = 'This agent is no longer here.';

/** The messages starred in one agent's chat, the newest star first. */
export default function StarredScreen() {
  const palette = usePalette();
  const params = useLocalSearchParams<{ id: string; name?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const agentName =
    typeof params.name === 'string' && params.name.trim() !== '' ? params.name : 'Your agent';
  const starred = useStarred(id);

  const unstar = (messageId: string) => {
    starred.unstar(messageId).then(
      () => {
        void Haptics.selectionAsync().catch(() => undefined);
        AccessibilityInfo.announceForAccessibility('Star removed');
      },
      (error: unknown) => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
          () => undefined,
        );
        Alert.alert(UNSTAR_FAILED, starFailureCopy(error));
      },
    );
  };

  const row = ({ message }: StarredItem) => {
    const who = isFromTwring(message) ? 'Twring' : message.kind === 'user_text' ? 'You' : agentName;
    const when = rowTime(message.created_at);
    const text = starredText(message);
    return (
      <View key={message.id} style={[styles.row, { borderColor: palette.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${who}, ${when}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`}
          accessibilityHint="Opens the chat at this message"
          accessibilityActions={[{ name: 'unstar', label: 'Unstar' }]}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'unstar') unstar(message.id);
          }}
          onPress={() =>
            router.push({
              pathname: '/chats/[agentId]',
              params: { agentId: id, messageId: message.id, seq: String(message.seq) },
            })
          }
          style={({ pressed }) => [styles.message, { opacity: pressed ? 0.7 : 1 }]}
        >
          <View style={styles.head}>
            <Text
              numberOfLines={1}
              style={[type.bodyEmphasis, styles.who, { color: palette.textPrimary }]}
            >
              {who}
            </Text>
            <Text style={[type.caption, { color: palette.textTertiary }]}>{when}</Text>
          </View>
          <Text numberOfLines={3} style={[type.body, { color: palette.textSecondary }]}>
            {text}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Unstar message from ${who}, ${when}`}
          onPress={() => unstar(message.id)}
          style={({ pressed }) => [styles.star, { opacity: pressed ? 0.6 : 1 }]}
        >
          <Icon name="starFilled" size={20} color={palette.accent} />
        </Pressable>
      </View>
    );
  };

  let body;
  if (starred.status === 'loading') {
    body = <ActivityIndicator color={palette.accent} accessibilityLabel="Loading" />;
  } else if (starred.status === 'gone') {
    body = (
      <>
        <Text style={[type.body, { color: palette.textSecondary }]}>{STARRED_GONE_COPY}</Text>
        <GhostButton label="Back" onPress={goBack} />
      </>
    );
  } else if (starred.status === 'error' && starred.error !== undefined) {
    body = <ErrorNotice error={starred.error} onRetry={starred.refresh} />;
  } else {
    body = (
      <>
        {starred.items.length === 0 && !starred.hasMore && (
          <View style={styles.empty}>
            <Icon name="star" size={28} color={palette.textTertiary} />
            <Text style={[type.bodyEmphasis, styles.center, { color: palette.textPrimary }]}>
              {STARRED_EMPTY_COPY}
            </Text>
            <Text style={[type.body, styles.center, { color: palette.textSecondary }]}>
              {STARRED_HOW_COPY}
            </Text>
          </View>
        )}
        {starred.items.map(row)}
        {starred.moreError !== undefined && (
          <ErrorNotice
            error={starred.moreError}
            onRetry={starred.hasMore ? starred.loadMore : starred.refresh}
          />
        )}
        {starred.loadingMore ? (
          <ActivityIndicator color={palette.accent} accessibilityLabel="Loading older" />
        ) : (
          starred.hasMore &&
          starred.moreError === undefined && (
            <GhostButton label="Show older" onPress={starred.loadMore} />
          )
        )}
      </>
    );
  }

  return (
    <Screen back title="Starred" refreshing={starred.refreshing} onRefresh={starred.refresh}>
      <View style={styles.body}>{body}</View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  body: { gap: space.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  message: { flex: 1, minHeight: 56, paddingVertical: space.md, gap: space.xs },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  who: { flex: 1 },
  star: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', gap: space.sm, paddingVertical: space.lg },
  center: { textAlign: 'center' },
});
