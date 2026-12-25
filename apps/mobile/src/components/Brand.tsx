import { Image, Text, View } from 'react-native';

import { font } from '@/theme/fonts';
import { usePalette, callPalette } from '@/theme/tokens';

import twringLogo from '../../assets/images/twring-logo.png';

/**
 * The wordmark: "twring" set in the app's display face (Inter Bold, look v2). `glow` adds Voca's cyan neon as a text shadow.
 */
export function TwringWordmark({
  size = 28,
  color = callPalette.textPrimary,
  glow = false,
}: {
  size?: number;
  color?: string;
  glow?: boolean;
}) {
  const palette = usePalette();
  const glowRadius = Math.max(6, size * 0.45);
  return (
    <Text
      accessibilityRole="image"
      accessibilityLabel="Twring"
      allowFontScaling={false}
      style={{
        // Android clips a text shadow to the text's box: give the glow room to bleed, then
        // take that room back so the layout size is unchanged.
        ...(glow && { padding: glowRadius, margin: -glowRadius }),
        fontFamily: font.display,
        fontSize: size,
        lineHeight: Math.round(size * 1.25),
        letterSpacing: -0.02 * size,
        color,
        includeFontPadding: false,
        ...(glow && {
          textShadowColor: palette.accent,
          textShadowOffset: { width: 0, height: 0 },
          textShadowRadius: glowRadius,
        }),
      }}
    >
      twring
    </Text>
  );
}

/** The logo (scripts/make-logo-pictures.mjs) and the wordmark, which names both to screen readers. */
export function TwringLockup({ size = 28 }: { size?: number }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 0.4 * size }}>
      <Image
        source={twringLogo}
        accessible={false}
        fadeDuration={0}
        style={{ width: 1.44 * size, height: 0.775 * size }}
      />
      <TwringWordmark size={size} />
    </View>
  );
}
