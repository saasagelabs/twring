import { StyleSheet, Text, View } from 'react-native';
import { font } from '@/theme/fonts';
import { usePalette, type } from '@/theme/tokens';
export function DateSeparator({ label }: { label: string }) {
  const palette = usePalette();
  return (
    <View style={styles.wrap}>
      <Text style={[styles.text, { color: palette.textSecondary }]}>{label}</Text>
    </View>
  );
}
const styles = StyleSheet.create({
  wrap: { alignItems: 'center', paddingVertical: 12 },
  // Small plain text, as in the pictures (look v2).
  text: { fontFamily: font.body, fontSize: type.support.fontSize },
});
