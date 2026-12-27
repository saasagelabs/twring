import type { ThreadMessage } from '@twring/contracts';
import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Sheet } from '@/components/Sheet';
import { font } from '@/theme/fonts';
import { radius, type, usePalette } from '@/theme/tokens';
import { visibleText } from '../../threads/approval-text';
import { FullApproval, type ApprovalDecision } from '../../threads/full-approval';
import { approvalCountdown, approvalOutcome } from '../../threads/presentation';

type Approval = Extract<ThreadMessage, { kind: 'approval' }>;

/** Pieces drawn per step: the first screen at once, the rest without holding up a slow phone. */
export const DRAW_STEP = 12;
/** Allow stays dim this long under the finished text, so a second tap on "Show all" can't hit it. */
export const ALLOW_DELAY_MS = 400;

export const FULL_TEXT_COPY = {
  loading: 'Loading the full request…',
  failed: "Couldn't load the full request. Try again.",
  send: "Couldn't send. Try again.",
  unread: 'Read the full request before you allow it.',
  answered: 'This was already answered.',
  over: 'This request is over. Nothing was allowed.',
} as const;

/**
 * The whole request as plain fixed-width text: never markdown or links. All of it is drawn, not
 * only what is on the screen, so a screen reader meets every line before it reaches Allow.
 */
export const FullText = memo(function FullText({
  pieces,
  onDrawn,
}: {
  pieces: readonly string[];
  onDrawn: () => void;
}) {
  const palette = usePalette();
  const [count, setCount] = useState(DRAW_STEP);
  const all = count >= pieces.length;
  useEffect(() => {
    const timer = all
      ? setTimeout(onDrawn, ALLOW_DELAY_MS)
      : setTimeout(() => setCount((drawn) => drawn + DRAW_STEP), 0);
    return () => clearTimeout(timer);
  }, [all, count, onDrawn]);
  return (
    <View
      style={[styles.box, { backgroundColor: palette.background, borderColor: palette.border }]}
    >
      {pieces.slice(0, count).map((piece, index) => (
        <Text
          key={index}
          textBreakStrategy="simple"
          style={[styles.text, { color: palette.textPrimary }]}
        >
          {/* A last empty line has no height of its own. */}
          {piece === '' || piece.endsWith('\n') ? `${piece} ` : piece}
        </Text>
      ))}
    </View>
  );
});

function TimeLeft({ expiresAt }: { expiresAt: string }) {
  const palette = usePalette();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Text style={[styles.countdown, { color: palette.textTertiary }]}>
      {approvalCountdown(expiresAt, now)} left
    </Text>
  );
}

function Action({
  label,
  spoken = label,
  filled = false,
  disabled = false,
  onPress,
}: {
  label: string;
  spoken?: string;
  filled?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        filled
          ? { backgroundColor: palette.accent }
          : { borderColor: palette.borderStrong, borderWidth: 1 },
        { opacity: disabled ? 0.5 : 1 },
      ]}
    >
      <Text style={[styles.buttonText, { color: filled ? palette.onAccent : palette.textPrimary }]}>
        {label}
      </Text>
    </Pressable>
  );
}

export interface FullApprovalContentProps {
  card: Approval;
  session: FullApproval;
  onClose: () => void;
}

/** The sheet's inside: the text with Allow under it, or why there is none. */
export function FullApprovalContent({ card, session, onClose }: FullApprovalContentProps) {
  const palette = usePalette();
  const view = useSyncExternalStore(session.subscribe, session.getView);
  const settled = card.status !== 'pending';
  const answeredHere = settled && session.answeredHere(card.status);
  useEffect(() => {
    // It loads when opened, and the text goes as soon as the request is over or the sheet closes.
    if (settled) return undefined;
    void session.open();
    return session.close;
  }, [session, settled]);
  useEffect(() => {
    if (answeredHere) onClose();
  }, [answeredHere, onClose]);
  const words = [styles.words, { color: palette.textSecondary }];
  if (card.status !== 'pending' || view.step === 'over') {
    if (answeredHere) return null;
    const answered = card.status === 'allowed' || card.status === 'denied';
    return (
      <View style={styles.block}>
        <Text accessibilityRole="alert" style={words}>
          {answered ? FULL_TEXT_COPY.answered : FULL_TEXT_COPY.over}
        </Text>
        {card.status !== 'pending' && (
          <Text
            style={[
              styles.countdown,
              { color: card.status === 'allowed' ? palette.accent : palette.textSecondary },
            ]}
          >
            {approvalOutcome(card.status, card.updated_at)}
          </Text>
        )}
        <View style={styles.actions}>
          <Action label="Close" filled onPress={onClose} />
        </View>
      </View>
    );
  }
  const title = visibleText(card.title);
  const busy = view.sending !== undefined;
  const error = view.error && (
    <Text accessibilityRole="alert" style={[styles.words, { color: palette.danger }]}>
      {FULL_TEXT_COPY[view.error]}
    </Text>
  );
  return (
    <View style={styles.block}>
      {!!card.description && <Text style={words}>{visibleText(card.description)}</Text>}
      {view.step === 'loading' && (
        <Text accessibilityLiveRegion="polite" style={words}>
          {FULL_TEXT_COPY.loading}
        </Text>
      )}
      {view.step === 'failed' && (
        <Text accessibilityRole="alert" style={[styles.words, { color: palette.danger }]}>
          {FULL_TEXT_COPY.failed}
        </Text>
      )}
      {view.step === 'text' && <FullText pieces={view.pieces} onDrawn={session.drawn} />}
      <View style={styles.actions}>
        {view.step === 'failed' && (
          <Action label="Try again" filled disabled={busy} onPress={() => void session.load()} />
        )}
        {view.step === 'text' && (
          <Action
            label="Allow"
            spoken={`Allow ${title}`}
            filled
            disabled={busy || !view.drawn}
            onPress={() => void session.allow()}
          />
        )}
        <Action
          label="Deny"
          spoken={`Deny ${title}`}
          disabled={busy}
          onPress={() => void session.deny()}
        />
      </View>
      <TimeLeft expiresAt={card.expires_at} />
      {error}
    </View>
  );
}

/** One opened request: its own session, so another request never inherits this one's text. */
function OpenRequest({
  card,
  load,
  decide,
  onClose,
}: {
  card: Approval;
  load: (signal: AbortSignal) => Promise<string | undefined>;
  decide: (decision: ApprovalDecision) => Promise<Approval['status'] | undefined>;
  onClose: () => void;
}) {
  const [session] = useState(() => new FullApproval({ chars: card.detail_chars, load, decide }));
  const chars = card.status === 'pending' ? card.detail_chars : undefined;
  useEffect(() => session.expect(chars), [chars, session]);
  return <FullApprovalContent card={card} session={session} onClose={onClose} />;
}

/**
 * The full text of a request too long for its card (ADR-065). Closing it, by Back, a swipe or a
 * tap beside it, answers nothing.
 */
export function ApprovalSheet({
  card,
  onLoad,
  onDecide,
  onClose,
}: {
  /** Undefined while closed, and once the card is gone (deleted, chat cleared, signed out). */
  card: Approval | undefined;
  onLoad: (messageId: string, signal: AbortSignal) => Promise<string | undefined>;
  onDecide: (messageId: string, decision: ApprovalDecision) => Promise<ThreadMessage>;
  onClose: () => void;
}) {
  return (
    <Sheet
      visible={card !== undefined}
      title={card && visibleText(card.title)}
      swipeToClose
      onClose={onClose}
    >
      {card && (
        <OpenRequest
          key={card.id}
          card={card}
          load={(signal) => onLoad(card.id, signal)}
          decide={async (decision) => {
            const message = await onDecide(card.id, decision);
            return message.kind === 'approval' ? message.status : undefined;
          }}
          onClose={onClose}
        />
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  block: { gap: 14 },
  words: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 22 },
  box: { borderWidth: 1, borderRadius: radius.lg, padding: 14 },
  text: {
    fontFamily: font.mono,
    fontSize: type.mono.fontSize,
    lineHeight: 21,
    textAlign: 'left',
    writingDirection: 'ltr',
    // This font joins "!=" or "->" into one sign: here every character stays itself.
    fontVariant: ['no-contextual'],
  },
  actions: { flexDirection: 'row', gap: 12 },
  button: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontFamily: font.interMedium, fontSize: type.body.fontSize },
  countdown: { fontFamily: font.mono, fontSize: type.caption.fontSize, textAlign: 'center' },
});
