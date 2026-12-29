import type { Agent } from '@twring/contracts';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { warmCall } from '@/call/warmup';
import { QUICK_CALLS, RECENTS_EMPTY } from '@/ring/history-actions';
import { space, type, usePalette } from '@/theme/tokens';

import { Avatar } from './Avatar';
import { Icon } from './Icon';
import { ListRow } from './ListRow';
import { PrimaryButton } from './PrimaryButton';

interface Props {
  /** Agents that can be called now, at most `QUICK_CALLS`; empty while they are not known. */
  agents: readonly Pick<Agent, 'id' | 'name' | 'avatar_version'>[];
  onCall: (agent: { id: string; name: string }) => void;
  /** Shown when no agent can be called now: a tap opens the agent's page, which says what to do. */
  offline?: Props['agents'];
  onOffline?: (agent: { id: string; name: string }) => void;
  /** Given only to a person with no agents at all: the way to their first call. */
  onConnect?: () => void;
}

const GAP = space.md;
const HINT = 'Opens this agent';
/** The page's own margins (Screen), both sides. */
const PAGE = 44;

/** Recents with nothing in it: what will be here, and a face to tap to make the first call. */
export function RecentsEmpty({ agents, onCall, offline = [], onOffline, onConnect }: Props) {
  const palette = usePalette();
  const away = agents.length === 0;
  const shown = away ? offline : agents;
  const tap = (agent: { id: string; name: string }) => (away ? onOffline?.(agent) : onCall(agent));
  const label = (name: string) => (away ? `${name}, offline` : `Call ${name}`);
  const { width, fontScale } = useWindowDimensions();
  const column = Math.floor((width - PAGE - GAP * (QUICK_CALLS - 1)) / QUICK_CALLS);
  const face = Math.min(92, column);
  return (
    <View style={styles.page}>
      <View style={styles.words}>
        <Text accessibilityRole="header" style={[type.title, { color: palette.textPrimary }]}>
          {RECENTS_EMPTY.title}
        </Text>
        <Text style={[type.body, { color: palette.textSecondary }]}>
          {onConnect === undefined ? RECENTS_EMPTY.line : RECENTS_EMPTY.noAgents}
        </Text>
      </View>
      {onConnect !== undefined && (
        <PrimaryButton label={RECENTS_EMPTY.connect} onPress={onConnect} />
      )}
      {shown.length > 0 && (
        <View style={styles.quick}>
          <Text
            accessibilityRole="header"
            style={[type.sectionLabel, { color: palette.textSecondary }]}
          >
            {away ? RECENTS_EMPTY.offline : RECENTS_EMPTY.call}
          </Text>
          {/* Three names side by side are cut with large text: then one row each. */}
          {fontScale > 1.3 ? (
            shown.map((agent) => (
              <ListRow
                key={agent.id}
                look="compact"
                avatar={
                  <View style={away && styles.away}>
                    <Avatar
                      id={agent.id}
                      name={agent.name}
                      avatarVersion={agent.avatar_version}
                      size={44}
                    />
                  </View>
                }
                title={agent.name}
                titleLines={2}
                line={away ? 'Offline' : 'Call'}
                {...(!away && { lineIcon: 'phone' as const })}
                accessibilityLabel={label(agent.name)}
                {...(away && { accessibilityHint: HINT })}
                onPress={() => tap(agent)}
              />
            ))
          ) : (
            <View style={styles.faces}>
              {shown.map((agent) => (
                <Pressable
                  key={agent.id}
                  accessibilityRole="button"
                  accessibilityLabel={label(agent.name)}
                  {...(away && { accessibilityHint: HINT })}
                  {...(!away && { onPressIn: warmCall })}
                  onPress={() => tap(agent)}
                  style={({ pressed }) => [
                    styles.agent,
                    { width: column, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <View style={away && styles.away}>
                    <Avatar
                      id={agent.id}
                      name={agent.name}
                      avatarVersion={agent.avatar_version}
                      size={face}
                    />
                    {!away && (
                      <View
                        style={[
                          styles.phone,
                          { backgroundColor: palette.accent, borderColor: palette.background },
                        ]}
                      >
                        <Icon name="phone" size={16} color={palette.onAccent} />
                      </View>
                    )}
                  </View>
                  <Text
                    numberOfLines={2}
                    style={[type.rowLabel, styles.name, { color: palette.textPrimary }]}
                  >
                    {agent.name}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
          {away && (
            <Text style={[type.support, { color: palette.textSecondary }]}>
              {RECENTS_EMPTY.offlineHelp}
            </Text>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { gap: space.xxl, paddingTop: space.lg },
  words: { gap: space.sm },
  quick: { gap: space.lg },
  faces: { flexDirection: 'row', gap: GAP },
  agent: { alignItems: 'center', gap: space.md },
  away: { opacity: 0.6 },
  /** The phone sits on the edge of the face, cut out of it by a ring in the page's black. */
  phone: {
    position: 'absolute',
    right: -4,
    bottom: -2,
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: { textAlign: 'center' },
});
