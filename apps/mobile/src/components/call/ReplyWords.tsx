import { useState } from 'react';
import { Text, View, type TextLayoutEvent, type TextStyle } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';

import { captionTail, continued, REPLY_TAIL_CHARS, REPLY_TAIL_STEP } from '@/call/captions';
import { CALL_LAG_MS, letterColor, Reveal, stretches, UNSEEN } from '@/text/reveal';
import { useReveal } from '@/text/useReveal';
import { callPalette as palette } from '@/theme/tokens';

/** An answer this long did not just begin. */
const ALREADY_SAID_CHARS = 80;

/** The agent's words as they are heard: each letter turns from Twring blue to white. */
export function ReplyWords({
  text,
  label,
  onTextLayout,
  style,
}: {
  text: string;
  label: string;
  onTextLayout?: (event: TextLayoutEvent) => void;
  style: TextStyle;
}) {
  const still = useReducedMotion();
  const [reveal] = useState(() => {
    const started = new Reveal(CALL_LAG_MS);
    // Opened in the middle of an answer: what was already said is simply there.
    if (text.length > ALREADY_SAID_CHARS) started.finish(text);
    return started;
  });
  const [said, setSaid] = useState(text);
  const whole = continued(said, text);
  if (whole !== said) setSaid(whole);
  const { frame } = useReveal(reveal, whole, still);
  // The end of a long answer, up to the word being shown.
  const seen = frame.text.slice(0, frame.held);
  const tail = captionTail(still ? whole : seen, REPLY_TAIL_CHARS, REPLY_TAIL_STEP);
  const cut = tail !== seen && tail.startsWith('…');
  return (
    // The label is on the outside: a screen reader hears whole sentences, never the letters.
    <View accessible accessibilityLabel={label}>
      <Text
        importantForAccessibility="no-hide-descendants"
        onTextLayout={onTextLayout}
        style={style}
      >
        {still ? (
          tail
        ) : (
          <>
            {cut && '…'}
            {stretches(frame, seen.length - (cut ? tail.length - 1 : tail.length), seen.length).map(
              (stretch, index) => (
                <Text
                  key={index}
                  style={
                    stretch.unseen
                      ? { color: UNSEEN }
                      : stretch.age !== undefined && {
                          color: letterColor(stretch.age, palette.accent, palette.textPrimary),
                        }
                  }
                >
                  {stretch.text}
                </Text>
              ),
            )}
          </>
        )}
      </Text>
    </View>
  );
}
