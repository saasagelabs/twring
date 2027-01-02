import { LinearGradient } from 'expo-linear-gradient';
import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';
import { FOLD_HEIGHT, shouldFold } from '@/threads/presentation';
import { MessageText } from './MessageText';
import { LiveMessageText } from './LiveMessageText';
import type { Reveal } from '@/text/reveal';
import { Icon } from '@/components/Icon';
import { callDuration } from '@/threads/presentation';
import type { Attachment } from '@twring/contracts';
import type { PreparedFile } from '@/threads/files';
import { Attachments } from './Attachments';
import { bubbleTone } from './bubble-tone';

export function Bubble({
  text,
  time,
  sender,
  own,
  onLink,
  caption,
  voiceDuration,
  agentId,
  attachments,
  pendingFiles,
  quote,
  copied,
  starred = false,
  actions,
  onAction,
  onLongPress,
  muted,
  highlighted,
  reveal,
  live = false,
  children,
}: {
  text: string;
  time: string;
  sender: string;
  own: boolean;
  onLink: (url: string) => void;
  caption?: string;
  voiceDuration?: number;
  agentId?: string;
  attachments?: Attachment[];
  pendingFiles?: PreparedFile[];
  /** The message this one answers: who wrote it ("You" or the agent's name) and its text. */
  quote?: { from: string; text: string };
  /** Shows a short "Copied" note under the bubble. */
  copied?: boolean;
  /** A small star beside the time (ADR-076). */
  starred?: boolean;
  /** The long-press choices, offered to screen readers as actions too. */
  actions?: { name: string; label: string }[];
  onAction?: (name: string) => void;
  onLongPress?: () => void;
  /** A private message this phone could not open: a plain line, never rendered as markdown. */
  muted?: boolean;
  /** A search hit the chat just jumped to: tinted for a moment. */
  highlighted?: boolean;
  /** Lets the text out letter by letter: a reply being written, or one whose last letters are due. */
  reveal?: Reveal;
  /** The reply is still being written. */
  live?: boolean;
  /** A private message's photos and files, drawn above the text (`SealedAttachments`). */
  children?: ReactNode;
}) {
  const palette = usePalette();
  const [all, setAll] = useState(false);
  const [height, setHeight] = useState(0);
  const folded = shouldFold(height) && !all;
  const tone = bubbleTone(palette, own, highlighted);
  return (
    <View style={[styles.wrap, { alignItems: own ? 'flex-end' : 'flex-start' }]}>
      <Pressable
        accessible={!attachments?.length && !pendingFiles?.length && !children}
        accessibilityLabel={`${sender}, ${time}${starred ? ', Starred' : ''}: ${quote ? `replying to ${quote.from}, ` : ''}${text}`}
        accessibilityActions={actions}
        onAccessibilityAction={(event) => onAction?.(event.nativeEvent.actionName)}
        onLongPress={onLongPress}
        style={[
          styles.bubble,
          own ? styles.own : styles.agent,
          { backgroundColor: tone.background, borderColor: tone.border },
        ]}
      >
        {quote && (
          <View
            testID="bubble-quote"
            style={[styles.quote, { borderLeftColor: tone.quoteEdge }]}
            importantForAccessibility="no-hide-descendants"
          >
            <Text numberOfLines={1} style={[styles.quoteFrom, { color: tone.quoteEdge }]}>
              {quote.from}
            </Text>
            <Text numberOfLines={2} style={[styles.quoteText, { color: tone.secondary }]}>
              {quote.text}
            </Text>
          </View>
        )}
        {voiceDuration !== undefined && (
          <View style={styles.voice}>
            <Icon name="mic" size={15} color={tone.secondary} />
            <Text style={[styles.voiceTime, { color: tone.secondary }]}>
              {callDuration(voiceDuration)}
            </Text>
          </View>
        )}
        {agentId && ((attachments?.length ?? 0) > 0 || (pendingFiles?.length ?? 0) > 0) && (
          <Attachments
            agentId={agentId}
            files={pendingFiles ?? attachments ?? []}
            pending={!!pendingFiles}
            noteColor={tone.note}
          />
        )}
        {children}
        {!!text && muted && (
          <Text style={[styles.muted, { color: tone.secondary, fontStyle: 'italic' }]}>{text}</Text>
        )}
        {!!text && !muted && (
          // Clipped until Show all, so a tall message never flashes full height before it is
          // measured; the inner view keeps its full height, which decides the fold. `scroll`
          // clips like `hidden`, but `hidden` also passes the max height down: one long text
          // was then measured as exactly the fold, never folded, and its end was unreadable.
          <View style={all ? undefined : styles.fold}>
            <View
              onLayout={(event) => {
                const measured = event.nativeEvent.layout.height;
                // Only a height past the fold matters: a reply being written grows every frame.
                setHeight(shouldFold(measured) ? measured : 0);
              }}
            >
              {reveal ? (
                <LiveMessageText
                  text={text}
                  reveal={reveal}
                  live={live}
                  folded={folded}
                  onLink={onLink}
                  tone={tone}
                />
              ) : (
                <MessageText text={text} onLink={onLink} tone={tone} strong={own} />
              )}
            </View>
            {folded && (
              <LinearGradient
                pointerEvents="none"
                colors={['transparent', tone.background]}
                style={styles.fade}
              />
            )}
          </View>
        )}
        {folded && (
          <Pressable accessibilityRole="button" onPress={() => setAll(true)} style={styles.showAll}>
            <Text style={{ color: tone.action, fontFamily: font.bodyEmphasis }}>Show all</Text>
          </Pressable>
        )}
        <View style={styles.meta}>
          {starred && (
            <Icon name="starFilled" size={11} color={own ? tone.secondary : palette.accent} />
          )}
          <Text
            accessibilityLabel={starred ? `${time}, Starred` : undefined}
            style={[styles.time, { color: tone.secondary }]}
          >
            {time}
          </Text>
        </View>
      </Pressable>
      {caption && <Text style={[styles.caption, { color: palette.textTertiary }]}>{caption}</Text>}
      {copied && (
        <Text
          accessibilityLiveRegion="polite"
          style={{ color: palette.accent, fontFamily: font.body }}
        >
          Copied
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  wrap: { width: '100%', marginVertical: 3 },
  // Solid fills with large round corners (look v2); the edge shows only on a search hit.
  bubble: {
    borderWidth: 1,
    borderRadius: radius.card,
    paddingHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 9,
  },
  // One tight corner points at who spoke.
  own: { maxWidth: '82%', borderBottomRightRadius: 5 },
  agent: { maxWidth: '90%', borderBottomLeftRadius: 5 },
  fold: { maxHeight: FOLD_HEIGHT, overflow: 'scroll' },
  fade: { position: 'absolute', bottom: 0, left: 0, right: 0, height: 56 },
  showAll: { minHeight: 48, justifyContent: 'center' },
  time: {
    fontFamily: font.body,
    fontSize: type.caption.fontSize - 1,
  },
  meta: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    gap: 4,
    marginTop: 5,
  },
  caption: { fontFamily: font.mono, fontSize: type.microLabel.fontSize, marginTop: 3 },
  quote: { borderLeftWidth: 3, paddingLeft: 8, marginBottom: 6 },
  quoteFrom: { fontFamily: font.bodyEmphasis, fontSize: type.caption.fontSize },
  quoteText: { fontFamily: font.body, fontSize: type.caption.fontSize },
  muted: { fontFamily: font.body, fontSize: type.body.fontSize },
  voice: { flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 5 },
  voiceTime: { fontFamily: font.mono, fontSize: type.caption.fontSize },
});
