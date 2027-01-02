import { FlatList, Platform, StatusBar, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BackSwipe } from '@/components/BackSwipe';
import { goBack } from '@/components/Screen';
import { IconButton } from '@/components/IconButton';
import { bottomEdge } from '@/theme/edges';
import licences from '@/settings/licences.json';
import { space, type, usePalette } from '@/theme/tokens';

interface Licence {
  name: string;
  version: string;
  license: string;
}

const LICENCES: readonly Licence[] = licences;

/** Settings, About: the open-source packages Twring is built on, one virtualised list. */
export default function LicencesScreen() {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: palette.background,
          paddingTop: Math.max(
            insets.top,
            Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0,
          ),
          paddingBottom: bottomEdge(insets.bottom),
        },
      ]}
    >
      <BackSwipe action={goBack} custom={false}>
        <View style={styles.header}>
          <IconButton icon="back" accessibilityLabel="Back" onPress={goBack} />
          <Text
            accessibilityRole="header"
            style={[type.screenTitle, styles.title, { color: palette.textPrimary }]}
          >
            Open-source licences
          </Text>
        </View>
        <FlatList
          accessibilityRole="list"
          data={LICENCES}
          keyExtractor={(item) => `${item.name}@${item.version}`}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.content}
          initialNumToRender={20}
          ListHeaderComponent={
            <Text style={[type.body, styles.intro, { color: palette.textSecondary }]}>
              Twring is built with the free software below. Each package keeps its own licence.
            </Text>
          }
          renderItem={({ item }) => (
            <View
              accessible
              accessibilityLabel={`${item.name} ${item.version}, ${item.license}`}
              style={[styles.row, { borderColor: palette.border }]}
            >
              <Text style={[type.bodyEmphasis, { color: palette.textPrimary }]}>{item.name}</Text>
              <Text style={[type.caption, { color: palette.textTertiary }]}>
                {item.version} · {item.license}
              </Text>
            </View>
          )}
        />
      </BackSwipe>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: 18,
    paddingTop: 4,
    paddingBottom: 12,
  },
  title: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingBottom: space.xl },
  intro: { paddingBottom: space.md },
  row: {
    minHeight: 52,
    justifyContent: 'center',
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
