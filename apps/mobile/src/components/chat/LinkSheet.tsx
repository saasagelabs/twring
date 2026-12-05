import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { GhostButton } from '@/components/GhostButton';
import { PrimaryButton } from '@/components/PrimaryButton';
import { Sheet } from '@/components/Sheet';
import { font } from '@/theme/fonts';
import { usePalette, type } from '@/theme/tokens';

export function LinkSheet({ url, onClose }: { url?: string; onClose: () => void }) {
  const palette = usePalette();
  // The link the phone refused to open; the line shows only while that link is in the sheet.
  const [failedUrl, setFailedUrl] = useState<string>();
  return (
    <Sheet visible={!!url} title="Open link?" onClose={onClose}>
      <View style={{ gap: 12 }}>
        <Text
          selectable
          style={{
            color: palette.textPrimary,
            fontFamily: font.mono,
            fontSize: type.caption.fontSize,
          }}
        >
          {url}
        </Text>
        {failedUrl !== undefined && failedUrl === url ? (
          <Text
            accessibilityLiveRegion="polite"
            style={{
              color: palette.danger,
              fontFamily: font.body,
              fontSize: type.caption.fontSize,
            }}
          >
            Twring couldn&apos;t open this link. Copy it and paste it into your browser.
          </Text>
        ) : null}
        <PrimaryButton
          label="Open link"
          onPress={() => {
            if (!url) return;
            // iOS refuses some links (TWRING-APP-F): keep the sheet so the link can be copied.
            Linking.openURL(url).then(onClose, () => setFailedUrl(url));
          }}
        />
        <GhostButton
          label="Copy link"
          onPress={() => {
            if (url) void Clipboard.setStringAsync(url);
            onClose();
          }}
        />
        <GhostButton label="Cancel" onPress={onClose} />
      </View>
    </Sheet>
  );
}
