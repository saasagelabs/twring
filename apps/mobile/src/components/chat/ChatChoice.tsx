import { MAX_CHOICE_OTHER_CHARS, type ChoiceAnswer } from '@twring/contracts';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';
import { visibleText } from '../../threads/approval-text';
import { choiceOutcome, type ChoiceMessage } from '../../threads/choice';
import { approvalCountdown } from '../../threads/presentation';

/**
 * A question with fixed answers (ADR-074). With one answer to give, a tap sends it; with several,
 * the person picks and presses Send. Where the agent takes their own words, they can be typed here or
 * in the message box: the server gives either one to the question.
 */
export function ChatChoice({
  message,
  name,
  onAnswer,
}: {
  message: ChoiceMessage;
  name: string;
  onAnswer: (answer: ChoiceAnswer) => Promise<unknown> | void;
}) {
  const palette = usePalette();
  const [now, setNow] = useState(Date.now);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [typing, setTyping] = useState(false);
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (message.status !== 'pending') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [message.status]);

  const question = visibleText(message.question);
  const outcome = choiceOutcome(message, now);
  if (outcome !== undefined) {
    const line = visibleText(outcome);
    return (
      <View
        accessible
        accessibilityLabel={`${name} asked: ${question}. ${line}`}
        style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
      >
        <Text style={[styles.words, { color: palette.textPrimary }]}>{question}</Text>
        <Text
          style={[
            styles.words,
            { color: message.status === 'answered' ? palette.accent : palette.textSecondary },
          ]}
        >
          {line}
        </Text>
      </View>
    );
  }

  const multiple = message.multiple === true;
  const answer = async (given: ChoiceAnswer) => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await onAnswer(given);
    } catch {
      if (!multiple) setPicked([]);
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  const press = (id: string) => {
    setTyping(false);
    if (!multiple) {
      setPicked([id]);
      void answer({ option_ids: [id] });
      return;
    }
    setPicked(picked.includes(id) ? picked.filter((one) => one !== id) : [...picked, id]);
  };
  const other = words.trim();
  const ready = typing ? other !== '' : picked.length > 0;
  const send = () => {
    if (ready) void answer(typing ? { option_ids: [], other } : { option_ids: [...picked] });
  };
  const hint = multiple ? 'Pick one or more, then press Send.' : undefined;

  return (
    <View
      style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.borderAccent }]}
    >
      {/* The words are one spoken element, apart from the buttons: iPhone hides what is inside one. */}
      <View
        accessible
        accessibilityLabel={`${name} asks: ${question}${hint ? `. ${hint}` : ''}`}
        style={styles.heading}
      >
        <View style={styles.label}>
          <View style={[styles.dot, { backgroundColor: palette.accent }]} />
          <Text style={[styles.micro, { color: palette.accent }]}>NEEDS YOUR ANSWER</Text>
        </View>
        <Text style={[styles.question, { color: palette.textPrimary }]}>{question}</Text>
        {!!hint && <Text style={[styles.words, { color: palette.textSecondary }]}>{hint}</Text>}
      </View>
      <View accessibilityRole={multiple ? undefined : 'radiogroup'} style={styles.options}>
        {message.options.map((option) => {
          const checked = picked.includes(option.id);
          return (
            <Pressable
              key={option.id}
              accessibilityRole={multiple ? 'checkbox' : 'radio'}
              accessibilityLabel={visibleText(option.label)}
              accessibilityHint={multiple ? undefined : 'Sends this answer'}
              accessibilityState={{ checked, disabled: busy }}
              disabled={busy}
              onPress={() => press(option.id)}
              style={[
                styles.option,
                {
                  borderColor: checked ? palette.accent : palette.borderStrong,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              {multiple && (
                <View
                  style={[
                    styles.box,
                    {
                      borderColor: checked ? palette.accent : palette.borderStrong,
                      backgroundColor: checked ? palette.accent : 'transparent',
                    },
                  ]}
                >
                  {checked && (
                    <Icon name="check" size={13} color={palette.onAccent} strokeWidth={2.5} />
                  )}
                </View>
              )}
              <Text style={[styles.optionText, { color: palette.textPrimary }]}>
                {visibleText(option.label)}
              </Text>
            </Pressable>
          );
        })}
        {message.other === true && !typing && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Something else"
            accessibilityHint="Lets you type your own answer"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => {
              setPicked([]);
              setTyping(true);
            }}
            style={[styles.option, { borderColor: palette.borderStrong, opacity: busy ? 0.5 : 1 }]}
          >
            <Text style={[styles.optionText, { color: palette.textSecondary }]}>
              Something else
            </Text>
          </Pressable>
        )}
      </View>
      {typing && (
        <TextInput
          accessibilityLabel={`Your answer to ${name}`}
          autoFocus
          multiline
          editable={!busy}
          maxLength={MAX_CHOICE_OTHER_CHARS}
          value={words}
          onChangeText={setWords}
          placeholder="Type your answer"
          placeholderTextColor={palette.textTertiary}
          style={[styles.input, { color: palette.textPrimary, borderColor: palette.borderStrong }]}
        />
      )}
      {message.other === true && (
        <Text style={[styles.words, { color: palette.textSecondary }]}>
          Or type your answer below.
        </Text>
      )}
      {(multiple || typing) && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Send answer"
          accessibilityState={{ disabled: busy || !ready }}
          disabled={busy || !ready}
          onPress={send}
          style={[
            styles.send,
            { backgroundColor: palette.accent, opacity: busy || !ready ? 0.5 : 1 },
          ]}
        >
          <Text style={[styles.sendText, { color: palette.onAccent }]}>Send</Text>
        </Pressable>
      )}
      <Text style={[styles.countdown, { color: palette.textTertiary }]}>
        {approvalCountdown(message.expires_at, now)} left
      </Text>
      {error && (
        <Text accessibilityRole="alert" style={{ color: palette.danger }}>
          Couldn't send. Try again.
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    alignSelf: 'stretch',
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: 18,
    gap: 12,
    marginVertical: 6,
  },
  heading: { gap: 12 },
  label: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  micro: { fontFamily: font.microLabel, fontSize: type.microLabel.fontSize, letterSpacing: 1.4 },
  question: { fontFamily: font.headline, fontSize: type.headline.fontSize },
  words: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 22 },
  options: { gap: 8 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 48,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  optionText: { flex: 1, fontFamily: font.interMedium, fontSize: type.body.fontSize },
  box: {
    width: 22,
    height: 22,
    borderWidth: 1.5,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    minHeight: 48,
    maxHeight: 132,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontFamily: font.body,
    fontSize: type.body.fontSize,
    textAlignVertical: 'top',
  },
  send: {
    minHeight: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendText: { fontFamily: font.interMedium, fontSize: type.body.fontSize },
  countdown: { fontFamily: font.mono, fontSize: type.caption.fontSize, textAlign: 'center' },
});
