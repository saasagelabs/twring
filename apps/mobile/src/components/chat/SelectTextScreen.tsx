import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { useTopInset } from '@/hooks/useTopInset';
import { bottomEdge } from '@/theme/edges';
import { font } from '@/theme/fonts';
import { callPalette, type } from '@/theme/tokens';
import { plainText, textPieces } from '@/threads/plain-text';

export const SELECT_HINT = 'Press and hold a word, then drag to choose.';
const CONFIRM_MS = 1_500;

/** One message on its own calm screen, to choose a part of it with a finger. */
export function SelectTextScreen({ text, onClose }: { text?: string; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const top = useTopInset();
  const reduced = useReducedMotion();
  // The words stay while the screen fades out.
  const [shown, setShown] = useState(text ?? '');
  if (text !== undefined && text !== shown) setShown(text);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const plain = plainText(shown);

  const copyAll = async () => {
    try {
      await Clipboard.setStringAsync(plain);
    } catch {
      return;
    }
    setCopied(true);
    void Haptics.selectionAsync().catch(() => undefined);
    AccessibilityInfo.announceForAccessibility('Copied');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), CONFIRM_MS);
  };

  return (
    <Modal
      visible={text !== undefined}
      animationType={reduced ? 'none' : 'fade'}
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <View style={[styles.screen, { paddingTop: top }]}>
        <View style={styles.head}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={onClose}
            style={styles.button}
          >
            <Icon name="x" size={22} color={callPalette.textPrimary} />
          </Pressable>
          <Text accessibilityRole="header" style={styles.title}>
            Select text
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy all"
            onPress={() => void copyAll()}
            style={({ pressed }) => [styles.button, { opacity: pressed ? 0.6 : 1 }]}
          >
            <Text
              style={[
                styles.copy,
                { color: copied ? callPalette.textSecondary : callPalette.accent },
              ]}
            >
              {copied ? 'Copied' : 'Copy all'}
            </Text>
          </Pressable>
        </View>
        <Text style={styles.hint}>{SELECT_HINT}</Text>
        <ScrollView
          showsVerticalScrollIndicator={false}
          // Android forgets how to select text in a view that was clipped away and came back.
          removeClippedSubviews={false}
          contentContainerStyle={[
            styles.content,
            { paddingBottom: bottomEdge(insets.bottom) + 24 },
          ]}
        >
          {textPieces(plain).map((piece, index) =>
            Platform.OS === 'ios' ? (
              // An iPhone's Text only offers to copy the whole of it; a read-only input selects.
              <TextInput
                key={index}
                value={piece}
                multiline
                editable={false}
                scrollEnabled={false}
                // iOS draws the marked words in a pale tint of this colour by itself.
                selectionColor={callPalette.accent}
                style={[styles.text, styles.input]}
              />
            ) : (
              <Text
                key={index}
                selectable
                selectionColor={callPalette.selection}
                textBreakStrategy="simple"
                style={styles.text}
              >
                {piece}
              </Text>
            ),
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: callPalette.background },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 56,
    paddingHorizontal: 12,
    gap: 8,
  },
  button: {
    minWidth: 48,
    minHeight: 48,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    flex: 1,
    color: callPalette.textPrimary,
    fontFamily: font.title,
    fontSize: type.headline.fontSize,
  },
  copy: { fontFamily: font.bodyEmphasis, fontSize: type.body.fontSize },
  hint: {
    color: callPalette.textSecondary,
    fontFamily: font.body,
    fontSize: type.caption.fontSize,
    paddingHorizontal: 20,
    paddingBottom: 12,
  },
  content: { paddingHorizontal: 20, paddingTop: 4 },
  text: {
    color: callPalette.textPrimary,
    fontFamily: font.body,
    fontSize: type.body.fontSize + 2,
    lineHeight: 28,
  },
  input: { padding: 0, paddingTop: 0 },
});
