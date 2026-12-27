import type { ThreadMessage } from '@twring/contracts';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { font } from '@/theme/fonts';
import { usePalette, radius, type } from '@/theme/tokens';
import { visibleText } from '../../threads/approval-text';
import { isUnread } from '../../threads/full-approval';
import { approvalCountdown, approvalOutcome } from '../../threads/presentation';

type Approval = Extract<ThreadMessage, { kind: 'approval' }>;
type Decide = (decision: 'approve' | 'deny') => Promise<unknown> | void;

/** What an approval card shows, from a plain card or a private chat's opened one. */
interface Card {
  title: string;
  description?: string;
  expires_at: string;
  updated_at: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired' | 'answered';
  detail_chars?: number;
}

/** The reason on a long request's card, which cannot show the request itself (ADR-065). */
export function longCardText(description: string | undefined): string {
  const reason = visibleText(description?.trim() ?? '');
  if (reason === '') return 'Read it in full before you allow it.';
  return `${/[.!?]$/.test(reason) ? reason : `${reason}.`} Read it in full before you allow it.`;
}

export function ChatApproval({
  message,
  name,
  onDecide,
  onShowAll,
}: {
  message: Approval;
  name: string;
  onDecide: Decide;
  /** Opens the full text of a request too long for its card: Allow is only there. */
  onShowAll: () => void;
}) {
  return <ApprovalCard message={message} name={name} onDecide={onDecide} onShowAll={onShowAll} />;
}

/**
 * A private chat's approval (C3 #11): what it asks was opened on this phone. Past its time it
 * reads as denied, as the computer denies it then.
 */
export function ChatSealedApproval({
  title,
  description,
  expiresAt,
  answered,
  updatedAt,
  name,
  onDecide,
}: {
  title: string;
  description?: string;
  expiresAt: string;
  answered: boolean;
  updatedAt: string;
  name: string;
  onDecide: Decide;
}) {
  const [shownAt] = useState(Date.now);
  const status = answered ? 'answered' : Date.parse(expiresAt) <= shownAt ? 'expired' : 'pending';
  return (
    <ApprovalCard
      message={{
        title,
        ...(description !== undefined && { description }),
        expires_at: expiresAt,
        updated_at: updatedAt,
        status,
      }}
      name={name}
      onDecide={onDecide}
    />
  );
}

function ApprovalCard({
  message,
  name,
  onDecide,
  onShowAll,
}: {
  message: Card;
  name: string;
  onDecide: Decide;
  onShowAll?: () => void;
}) {
  const palette = usePalette();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (message.status !== 'pending') return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [message.status]);
  const decide = async (decision: 'approve' | 'deny') => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await onDecide(decision);
    } catch (cause) {
      // The server knows of more to read than this card says: the full text opens instead.
      if (onShowAll && isUnread(cause)) onShowAll();
      else setError(true);
    } finally {
      setBusy(false);
    }
  };
  if (message.status !== 'pending') {
    const line = approvalOutcome(message.status, message.updated_at);
    return (
      <Text
        accessible
        accessibilityLabel={line}
        style={[
          styles.notice,
          { color: message.status === 'allowed' ? palette.accent : palette.textSecondary },
        ]}
      >
        {line}
      </Text>
    );
  }
  const long = message.detail_chars !== undefined;
  const heading = (
    <>
      <View style={styles.heading}>
        <View style={[styles.dot, { backgroundColor: palette.accent }]} />
        <Text style={[styles.micro, { color: palette.accent }]}>NEEDS YOUR OK</Text>
      </View>
      <Text style={[styles.title, { color: palette.textPrimary }]}>
        {long ? visibleText(message.title) : message.title}
      </Text>
      {(long || message.description !== undefined) && (
        <Text style={[styles.description, { color: palette.textSecondary }]}>
          {long ? longCardText(message.description) : message.description}
        </Text>
      )}
    </>
  );
  const label = `${name} needs your OK: ${message.title}`;
  return (
    <View
      // One spoken element for a short card. A long one keeps its buttons apart, so that a screen
      // reader can reach Show all, the only way to Allow.
      accessible={!long}
      accessibilityLabel={long ? undefined : label}
      style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.borderAccent }]}
    >
      {long ? (
        <View
          accessible
          accessibilityLabel={`${label}. ${longCardText(message.description)}`}
          style={styles.words}
        >
          {heading}
        </View>
      ) : (
        heading
      )}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={long ? `Show all of ${message.title}` : `Allow ${message.title}`}
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={long ? onShowAll : () => void decide('approve')}
          style={[styles.button, { backgroundColor: palette.accent, opacity: busy ? 0.5 : 1 }]}
        >
          <Text style={[styles.buttonText, { color: palette.onAccent }]}>
            {long ? 'Show all' : 'Allow'}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Deny ${message.title}`}
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => void decide('deny')}
          style={[
            styles.button,
            { borderColor: palette.borderStrong, borderWidth: 1, opacity: busy ? 0.5 : 1 },
          ]}
        >
          <Text style={[styles.buttonText, { color: palette.textPrimary }]}>Deny</Text>
        </Pressable>
      </View>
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
  words: { gap: 12 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  micro: { fontFamily: font.microLabel, fontSize: type.microLabel.fontSize, letterSpacing: 1.4 },
  title: { fontFamily: font.headline, fontSize: type.headline.fontSize },
  description: { fontFamily: font.body, fontSize: type.body.fontSize, lineHeight: 22 },
  actions: { flexDirection: 'row', gap: 12 },
  button: {
    flex: 1,
    minHeight: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontFamily: font.interMedium, fontSize: type.body.fontSize },
  countdown: { fontFamily: font.mono, fontSize: type.caption.fontSize, textAlign: 'center' },
  notice: {
    alignSelf: 'center',
    fontFamily: font.mono,
    fontSize: type.caption.fontSize,
    marginVertical: 8,
  },
});
