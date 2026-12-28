import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import {
  Animated,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioRecorder } from 'expo-audio';
import { File } from 'expo-file-system';
import { useReducedMotion } from 'react-native-reanimated';
import { Icon } from '@/components/Icon';
import { font } from '@/theme/fonts';
import { glow, usePalette, radius, type, callPalette } from '@/theme/tokens';
import { callDuration } from '@/threads/presentation';
import {
  canSend,
  composerAction,
  composerBox,
  composerHeight,
  COMPOSER_LIMIT,
  COMPOSER_LINE_HEIGHT,
  micPress,
} from './composer-state';
import { VoiceConsentCard } from './PrivateChat';
import { AttachSheet } from './AttachSheet';
import { AttachmentTray } from './AttachmentTray';
import type { PreparedFile } from '@/threads/files';
import Svg, { Path } from 'react-native-svg';
import { reportClientError, reportVoiceAudioReset } from '@/observability/sentry';
import { HANG_UP_TO_RECORD } from '../../call/call-audio-guard';
import { isCallLive, useCallLive } from '@/call/call-live';

export { canSend, composerAction, COMPOSER_LIMIT, micPress } from './composer-state';
/**
 * Speech, not music: AAC in .m4a, mono, 16 kHz, 32 kbps. Two minutes is about 0.5 MB, well under
 * the gateway's 2 MB limit (HIGH_QUALITY, stereo 128 kbps, would be about 1.9 MB).
 */
const VOICE_NOTE_PRESET = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: 16_000,
  numberOfChannels: 1,
  bitRate: 32_000,
};
function removeRecording(uri: string | null): void {
  if (uri)
    try {
      new File(uri).delete();
    } catch {
      /* Already removed. */
    }
}
const FOCUS_AFTER_SHEET_MS = 300;
/** Thrown inside a start that the chat was left during: not an error to report. */
const LEFT = new Error('left the chat while the voice note was starting');

export function Composer({
  name,
  value,
  onChange,
  onSend,
  onVoiceSend,
  files,
  filesAvailable,
  onAddFiles,
  onRemoveFile,
  privateChat,
  disabled,
  askBeforeVoice,
  onVoiceConsent,
  focusRequest = 0,
}: {
  name: string;
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  onVoiceSend: (uri: string, durationMs: number) => void;
  files?: PreparedFile[];
  filesAvailable?: boolean;
  onAddFiles?: (files: PreparedFile[]) => void;
  onRemoveFile?: (clientId: string) => void;
  /** A private chat takes no Word or Excel files. */
  privateChat?: boolean;
  disabled?: boolean;
  /** A private chat with no stored consent: the mic asks before recording. */
  askBeforeVoice?: boolean;
  /** "Record" on that card: the chat stores the consent. */
  onVoiceConsent?: () => void;
  /** Raised when code filled the box for the person to finish: opens the keyboard at the end. */
  focusRequest?: number;
}) {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const [height, setHeight] = useState(24);
  // Counts the times code, not typing, changed the text (Send, a saved draft): see composerBox.
  const typed = useRef(value);
  const [remeasure, setRemeasure] = useState(0);
  useLayoutEffect(() => {
    if (value === typed.current) return;
    typed.current = value;
    setRemeasure((count) => count + 1);
  }, [value]);
  const input = useRef<TextInput>(null);
  // A box drawn again must not open the keyboard for a request it already answered.
  const focusHandled = useRef(focusRequest);
  useEffect(() => {
    if (focusRequest === focusHandled.current) return undefined;
    focusHandled.current = focusRequest;
    // The sheet that asked is still closing; a keyboard asked for under it would not open.
    const timer = setTimeout(() => {
      input.current?.focus();
      input.current?.setSelection(typed.current.length, typed.current.length);
    }, FOCUS_AFTER_SHEET_MS);
    return () => clearTimeout(timer);
  }, [focusRequest]);
  const box = composerBox(height, {
    empty: value === '',
    fontScale,
    android: Platform.OS === 'android',
    remeasure,
  });
  const recorder = useAudioRecorder(VOICE_NOTE_PRESET);
  const reducedMotion = useReducedMotion();
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [note, setNote] = useState('');
  const [attachOpen, setAttachOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  // A chat that stops asking (no longer private, or consent loaded) closes the card for good.
  if (asking && !askBeforeVoice) setAsking(false);
  const fileCount = files?.length ?? 0;
  const started = useRef(0);
  const stopped = useRef(false);
  const autoStopped = useRef(false);
  const active = useRef(false);
  const autoStopPromise = useRef<Promise<void> | null>(null);
  const [opacity] = useState(() => new Animated.Value(1));
  // Resetting the audio mode switches the iOS audio session: never while a call owns it.
  const resetAudioMode = () =>
    isCallLive()
      ? Promise.resolve()
      : setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
  const stop = async (send: boolean) => {
    if (stopped.current && !autoStopped.current) return;
    stopped.current = true;
    const durationMs = Math.min(120_000, Date.now() - started.current);
    try {
      if (autoStopped.current) await autoStopPromise.current;
      else await recorder.stop();
      if (send && durationMs >= 1_000 && recorder.uri) onVoiceSend(recorder.uri, durationMs);
      else removeRecording(recorder.uri);
    } catch (error) {
      reportClientError('voice_stop', error);
      removeRecording(recorder.uri);
      setNote("Couldn't record the voice note. Try again.");
    } finally {
      setRecording(false);
      active.current = false;
      autoStopped.current = false;
      await resetAudioMode().catch((error: unknown) => reportVoiceAudioReset(error));
    }
  };
  // A call that starts mid-recording (any agent) takes the mic: drop the note at once.
  const callLive = useCallLive();
  useEffect(() => {
    // stop() sets state only after awaiting the recorder, never synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (callLive && recording) void stop(false).then(() => setNote(HANG_UP_TO_RECORD));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callLive, recording]);
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const seconds = Math.min(120, Math.floor((Date.now() - started.current) / 1000));
      setElapsed(seconds);
      if (seconds >= 120 && !stopped.current) {
        stopped.current = true;
        autoStopped.current = true;
        autoStopPromise.current = recorder
          .stop()
          .then(resetAudioMode)
          .catch((error: unknown) => {
            reportClientError('voice_auto_stop', error);
            throw error;
          });
      }
    }, 250);
    return () => clearInterval(timer);
  }, [recording, recorder]);
  useEffect(() => {
    if (!recording || reducedMotion) {
      opacity.setValue(1);
      return;
    }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.3, duration: 600, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: 600, useNativeDriver: true }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [recording, reducedMotion, opacity]);
  // Starting takes a moment (permission, audio mode). A second tap in that time would prepare
  // the recorder twice, which expo-audio refuses (TWRING-APP-8), so it is ignored.
  const starting = useRef(false);
  const leftWhileStarting = useRef(false);
  useFocusEffect(
    useCallback(
      () => () => {
        if (starting.current) leftWhileStarting.current = true;
        if (active.current) {
          active.current = false;
          stopped.current = true;
          setRecording(false);
          void (
            recorder.isRecording ? recorder.stop() : (autoStopPromise.current ?? Promise.resolve())
          )
            .finally(() => {
              removeRecording(recorder.uri);
              return resetAudioMode();
            })
            .catch((error: unknown) => reportClientError('voice_cleanup', error));
        }
      },
      [recorder],
    ),
  );
  const start = async () => {
    if (starting.current || active.current) return;
    // A live call owns the audio session: recording would switch it and silence the call.
    if (isCallLive()) {
      setNote(HANG_UP_TO_RECORD);
      return;
    }
    starting.current = true;
    leftWhileStarting.current = false;
    // Leaving the chat in the middle of starting cancels it: the mic must not record off-screen.
    const stillHere = () => {
      if (leftWhileStarting.current) throw LEFT;
    };
    let stage = 'voice_permission';
    let prepared = false;
    try {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      stillHere();
      if (!permission.granted) {
        setNote('Allow the microphone in Settings to send voice notes.');
        return;
      }
      // A call may have started while the permission prompt was up.
      if (isCallLive()) {
        setNote(HANG_UP_TO_RECORD);
        return;
      }
      setNote('');
      stage = 'voice_audio_mode';
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      stillHere();
      stage = 'voice_prepare';
      await recorder.prepareToRecordAsync();
      prepared = true;
      stillHere();
      stopped.current = false;
      autoStopped.current = false;
      started.current = Date.now();
      setElapsed(0);
      stage = 'voice_record';
      recorder.record();
      active.current = true;
      setRecording(true);
    } catch (error) {
      if (error !== LEFT) {
        reportClientError(stage, error);
        setNote("Couldn't record the voice note. Try again.");
      }
      // A recorder left prepared refuses every later start: release it so "Try again" works.
      if (prepared) await recorder.stop().catch(() => undefined);
      await resetAudioMode().catch((reason: unknown) => reportVoiceAudioReset(reason));
    } finally {
      starting.current = false;
    }
  };
  return (
    <View>
      {filesAvailable && (
        <AttachmentTray files={files ?? []} onRemove={(clientId) => onRemoveFile?.(clientId)} />
      )}
      {asking && !!askBeforeVoice && !recording && (
        <VoiceConsentCard
          onCancel={() => setAsking(false)}
          onRecord={() => {
            onVoiceConsent?.();
            setAsking(false);
            void start();
          }}
        />
      )}
      {recording ? (
        <View style={styles.recordRow}>
          <Animated.View style={[styles.dot, { opacity }]} />
          <Text style={[styles.timer, { color: palette.textPrimary }]}>
            {callDuration(elapsed)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel voice note"
            onPress={() => void stop(false)}
            style={styles.action}
          >
            <Text style={[styles.actionLabel, { color: palette.textPrimary }]}>Cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send voice note"
            onPress={() => void stop(true)}
            style={[styles.action, { backgroundColor: palette.accent }]}
          >
            <Text style={[styles.actionLabel, { color: palette.onAccent }]}>Send</Text>
          </Pressable>
        </View>
      ) : (
        <View
          style={[styles.row, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          {filesAvailable && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Attach"
              disabled={disabled}
              onPress={() => setAttachOpen(true)}
              style={styles.attach}
            >
              <Svg
                width={24}
                height={24}
                viewBox="0 0 24 24"
                fill="none"
                stroke={palette.textPrimary}
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <Path d="m21 11.5-8.5 8.5a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8-8" />
              </Svg>
            </Pressable>
          )}
          <View style={[styles.field, !filesAvailable && styles.fieldAlone]}>
            <TextInput
              ref={input}
              accessibilityLabel={`Message ${name}`}
              multiline
              editable={!disabled}
              maxLength={COMPOSER_LIMIT}
              value={value}
              onChangeText={(text) => {
                typed.current = text;
                onChange(text);
              }}
              onKeyPress={(event) => {
                const key = event.nativeEvent as { key: string; shiftKey?: boolean };
                if (key.key === 'Enter' && !key.shiftKey && canSend(value, fileCount)) {
                  event.preventDefault();
                  onSend();
                }
              }}
              onContentSizeChange={(event) =>
                setHeight(composerHeight(event.nativeEvent.contentSize.height))
              }
              placeholder={disabled ? `You're on a call with ${name}` : `Message ${name}`}
              placeholderTextColor={palette.textTertiary}
              style={[styles.input, { color: palette.textPrimary }, box]}
            />
          </View>
          {composerAction(value, !!disabled, fileCount) !== 'none' && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={canSend(value, fileCount) ? 'Send' : 'Record voice note'}
              onPress={
                canSend(value, fileCount)
                  ? onSend
                  : () => {
                      if (isCallLive()) setNote(HANG_UP_TO_RECORD);
                      else if (micPress(!!askBeforeVoice) === 'ask') setAsking(true);
                      else void start();
                    }
              }
              style={[styles.send, { backgroundColor: palette.accent, boxShadow: glow.button }]}
            >
              <Icon
                name={canSend(value, fileCount) ? 'send' : 'mic'}
                color={palette.onAccent}
                size={20}
              />
            </Pressable>
          )}
        </View>
      )}
      {!!note && (
        <Text accessibilityLiveRegion="polite" style={[styles.note, { color: palette.danger }]}>
          {note}
        </Text>
      )}
      {filesAvailable && (
        <AttachSheet
          visible={attachOpen}
          count={fileCount}
          privateChat={privateChat}
          onClose={() => setAttachOpen(false)}
          onAdd={(picked) => onAddFiles?.(picked)}
          onNote={setNote}
        />
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  // One rounded bar on surface holding attach, the text, and mic or send (look v2).
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 4,
    marginHorizontal: 16,
    marginTop: 4,
    marginBottom: 6,
    padding: 4,
    borderWidth: 1,
    borderRadius: radius.xxl,
  },
  attach: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  field: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: 4,
    paddingVertical: 13,
  },
  fieldAlone: { paddingLeft: 14 },
  input: {
    fontFamily: font.body,
    fontSize: type.body.fontSize,
    lineHeight: COMPOSER_LINE_HEIGHT,
    padding: 0,
    textAlignVertical: 'top',
  },
  send: {
    width: 48,
    height: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  recordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: callPalette.dangerFill },
  timer: { flex: 1, fontFamily: font.mono, fontSize: type.body.fontSize },
  action: {
    minHeight: 48,
    minWidth: 64,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionLabel: { fontFamily: font.bodyEmphasis, fontSize: type.body.fontSize },
  note: {
    paddingHorizontal: 18,
    paddingBottom: 8,
    fontFamily: font.body,
    fontSize: type.caption.fontSize,
  },
});
