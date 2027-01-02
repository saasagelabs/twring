import { isActive, type Task, type ThreadMessage } from '@twring/contracts';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  AccessibilityInfo,
  Alert,
  AppState,
  FlatList,
  Keyboard,
  Platform,
  Share,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAvoidingView, KeyboardGestureArea } from 'react-native-keyboard-controller';
import { agentStatusFor, callRefusal } from '@/agents/labels';
import { HelpButton } from '@/components/HelpButton';
import { useTopInset } from '@/hooks/useTopInset';
import { arrivalNumber, arrivalOrder, pickNotice } from '@/threads/notices';
import {
  agentOffline,
  HIGHLIGHT_MS,
  jumpOutcome,
  jumpRetry,
  jumpTarget,
  leaveChat,
  offlineHeader,
  TOO_FAR_BACK,
} from '@/threads/chat-nav';
import { PHONE_OFFLINE_LABEL, usePhoneOnline } from '@/net/usePhoneOnline';
import { loadNotice, useReloadWhenOnline } from '@/net/load-notices';
import { aiAppEmptyChat, canCall, isAiApp, showComputerCallHint } from '@/agents/ai-app';
import { autoListenTarget } from '@/threads/auto-listen';
import { ApiError, twringApi } from '@/api';
import { callAgent } from '@/call/call-agent';
import { callController, useCallView } from '@/call/session';
import { Avatar } from '@/components/Avatar';
import { SwipeArea, useBackAction } from '@/components/BackSwipe';
import { ComputerCallHint } from '@/components/ComputerCallHint';
import { SealedAttachments } from '@/components/chat/SealedAttachments';
import { Bubble } from '@/components/chat/Bubble';
import { ApprovalSheet } from '@/components/chat/ApprovalSheet';
import { ChatApproval, ChatSealedApproval } from '@/components/chat/ChatApproval';
import { CallCard } from '@/components/chat/CallCard';
import { CallTasks } from '@/components/chat/CallTasks';
import { CallTranscript } from '@/components/chat/CallTranscript';
import { ChatChoice } from '@/components/chat/ChatChoice';
import { CommandMenu } from '@/components/chat/CommandMenu';
import { Composer } from '@/components/chat/Composer';
import { DateSeparator } from '@/components/chat/DateSeparator';
import { NewReplyPill, UnreadDivider } from '@/components/chat/NewReplyPill';
import { LinkSheet } from '@/components/chat/LinkSheet';
import { MessageActionSheet, ReplyBar } from '@/components/chat/MessageActions';
import { afterSheet } from '@/components/chat/after-sheet';
import { SelectTextScreen } from '@/components/chat/SelectTextScreen';
import { ReportSheet } from '@/components/ReportSheet';
import type { ReportTarget } from '@/report/note';
import { ListenButton, stopMessageSpeech } from '@/components/chat/ListenButton';
import { Notice } from '@/components/chat/Notice';
import { STATUS_LINE_ROOM, StatusLine } from '@/components/chat/StatusLine';
import { latestOwn, statusLineContent } from '@/components/chat/status-line';
import { WorkBar } from '@/components/chat/WorkBar';
import { StreamingReply } from '@/components/chat/WorkingRow';
import { streamedReply } from '@/threads/chat-store';
import { CHAT_LAG_MS, Reveal } from '@/text/reveal';
import { WorkSheet, type WorkView } from '@/components/chat/WorkSheet';
import { CallButton } from '@/components/CallButton';
import { OnCallChip } from '@/components/OnCallChip';
import { useOnCall } from '@/call/on-call';
import { savedAgents } from '@/agents/agent-cache';
import { ErrorNotice } from '@/components/ErrorNotice';
import { noticeAction } from '@/e2e/devices';
import {
  interruptedNotice,
  labelFor,
  MISSING_MESSAGE,
  NOT_DELIVERED,
  sealedBubble,
  SERVER_READABLE_MARK,
} from '@/e2e/private-state';
import { PrivateBanner, VoiceNoteWarning } from '@/components/chat/PrivateChat';
import { FromTwringCard } from '@/components/chat/FromTwringCard';
import { GhostButton } from '@/components/GhostButton';
import { IconButton } from '@/components/IconButton';
import { Skeleton } from '@/components/Skeleton';
import { useNow } from '@/hooks/useNow';
import { useVoiceConsent } from '@/hooks/useVoiceConsent';
import { ringPlatform } from '@/platform/ring';
import { STATUS_POLL_MS, useResource } from '@/hooks/useResource';
import { bottomEdge } from '@/theme/edges';
import { font } from '@/theme/fonts';
import { type, usePalette } from '@/theme/tokens';
import {
  chatController,
  useAgentCommands,
  useAgentTasks,
  useChat,
  useDraft,
} from '@/threads/chats';
import { askAgainText, isFromTwring } from '@/threads/after-call';
import { canRetry } from '@/threads/outbox';
import {
  firstUnreadSeq,
  initialPill,
  nextPill,
  pillLabel,
  replyIds,
  shouldAnnounce,
  type PillState,
} from '@/threads/scroll-state';
import { fixDraft, stopRequest, taskMessageId, tasksOfCall } from '@/threads/tasks';
import { callDuration, dateLabel, failedSendText } from '@/threads/presentation';
import type { PreparedFile } from '@/threads/files';
import { File } from 'expo-file-system';
import { apiErrorCopy } from '@/api/errors';
import {
  ACTION_LABELS,
  DELETE_CONFIRM,
  DISCARD_CONFIRM,
  STAR_FAILED,
  UNSTAR_FAILED,
  deleteFailureCopy,
  messageActions,
  starFailureCopy,
  type MessageAction,
} from '@/threads/message-actions';

/** The message a long press or screen-reader action is about. */
interface ActionTarget {
  /** The server id; absent for a message still only on this phone. */
  id?: string;
  /** A message still only on this phone: its outbox id. */
  clientId?: string;
  text: string;
  /** "yourself" or the agent's name, for the reply bar. */
  from: string;
  actions: MessageAction[];
}

type Row =
  | { key: string; kind: 'date'; label: string }
  | { key: string; kind: 'message'; message: ThreadMessage }
  | {
      key: string;
      kind: 'pending';
      text: string;
      clientId: string;
      state: 'sending' | 'failed';
      createdAt: string;
      voice?: { uri: string; durationMs: number; serverReadable?: true };
      files?: PreparedFile[];
      error?: unknown;
      errorCode?: string;
    }
  | { key: string; kind: 'working' }
  | { key: string; kind: 'unread' };
const timeOf = (date: string) =>
  new Date(date).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false });

export default function ChatScreen() {
  const { agentId, listen, messageId, seq } = useLocalSearchParams<{
    agentId: string;
    listen?: string;
    messageId?: string;
    seq?: string;
  }>();
  const topInset = useTopInset();
  const bottomInset = useSafeAreaInsets().bottom;
  const backSwipe = useBackAction(leaveChat, false);
  const id = typeof agentId === 'string' ? agentId : '';
  useFocusEffect(
    useCallback(() => {
      if (id) ringPlatform.clearMessages(id);
      return () => stopMessageSpeech();
    }, [id]),
  );
  // Native shows no notification for the chat on screen; a chat behind the home screen is not.
  useFocusEffect(
    useCallback(() => {
      if (!id) return undefined;
      const show = (state: string) => ringPlatform.setVisibleChat(state === 'active' ? id : null);
      show(AppState.currentState);
      const subscription = AppState.addEventListener('change', show);
      return () => {
        subscription.remove();
        ringPlatform.setVisibleChat(null);
      };
    }, [id]),
  );
  const palette = usePalette();
  const now = useNow();
  const chat = useChat(id);
  const call = useCallView();
  const liveCall = useOnCall();
  const [callForThisChat, setCallForThisChat] = useState(false);
  const onCall = callForThisChat && isActive(call.call);
  useEffect(() => {
    if (isActive(call.call)) stopMessageSpeech();
  }, [call.call]);
  useEffect(() => {
    const controller = callController();
    return controller?.subscribe(() => {
      if (!isActive(controller.getView().call)) setCallForThisChat(false);
    });
  }, []);
  const [draft, setDraft] = useDraft(id);
  // The agent's work list (ADR-064): always empty for a private chat or an older server.
  const tasks = useAgentTasks(id);
  const commands = useAgentCommands(id, draft === '/');
  const [workView, setWorkView] = useState<WorkView>();
  const [focusRequest, setFocusRequest] = useState(0);
  /** The long request whose full text is open. */
  const [fullRequestId, setFullRequestId] = useState<string>();
  const closeFullRequest = useCallback(() => setFullRequestId(undefined), []);
  // Another screen came in front (an incoming ring): an open sheet would lie over it.
  useFocusEffect(
    useCallback(
      () => () => {
        setWorkView(undefined);
        setFullRequestId(undefined);
      },
      [],
    ),
  );
  const [files, setFiles] = useState<PreparedFile[]>([]);
  const unsentFiles = useRef<PreparedFile[]>([]);
  useEffect(() => {
    unsentFiles.current = files;
  }, [files]);
  useEffect(
    () => () => {
      for (const file of unsentFiles.current) {
        try {
          new File(file.uri).delete();
        } catch {
          /* cache may already be gone */
        }
      }
    },
    [],
  );
  const [url, setUrl] = useState<string>();
  const [actionTarget, setActionTarget] = useState<ActionTarget>();
  const [reportTarget, setReportTarget] = useState<ReportTarget>();
  const [selectText, setSelectText] = useState<string>();
  /** The last Listen chosen from a menu; the number tells one choice from the next. */
  const [listenChoice, setListenChoice] = useState<{ id: string; count: number }>();
  /** Holds what a menu choice opens until the menu itself is gone. */
  const [menuGone] = useState(() => afterSheet(Platform.OS));
  useEffect(() => () => menuGone.cancel(), [menuGone]);
  const [replyTo, setReplyTo] = useState<{ id: string; from: string; text: string }>();
  const [copiedKey, setCopiedKey] = useState<string>();
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const [removed, setRemoved] = useState(false);
  /** A search hit that is too far back to load: a quiet note, the chat stays at the latest. */
  const [tooFar, setTooFar] = useState(false);
  const [jumpFailed, setJumpFailed] = useState(false);
  const [jumpAttempt, setJumpAttempt] = useState(0);
  /** A recorded voice note waiting for "Send anyway" in a private chat. */
  const [heldVoice, setHeldVoice] = useState<{ uri: string; durationMs: number }>();
  const heldUri = useRef<string>(undefined);
  const voiceConsent = useVoiceConsent(id, !!chat.private);
  const discardHeld = () => {
    if (heldUri.current === undefined) return;
    try {
      new File(heldUri.current).delete();
    } catch {
      /* cache may already be gone */
    }
    heldUri.current = undefined;
  };
  // Leaving the chat with a note still held deletes the recording, as "Don't send" does.
  useEffect(() => () => discardHeld(), []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        return await (twringApi()?.getAgent(id, signal) ??
          Promise.reject(new Error('Not configured')));
      } catch (error) {
        if (error instanceof ApiError && error.kind === 'http' && error.status === 404)
          setRemoved(true);
        throw error;
      }
    },
    [id],
  );
  const agent = useResource(load, { pollMs: STATUS_POLL_MS });
  // A message from the agent proves it is reachable now; refresh its status rather than wait for the poll.
  const latestRev = chat.state.maxRev;
  const reloadAgent = agent.reload;
  useEffect(() => {
    if (latestRev > 0) reloadAgent({ silent: true });
  }, [latestRev, reloadAgent]);
  const loadMessages = useCallback(
    async (signal: AbortSignal) => {
      const api = twringApi();
      if (!api) throw new Error('Not configured');
      return api.listMessages(id, { limit: 50 }, signal);
    },
    [id],
  );
  const messagePage = useResource(loadMessages);
  const messages = useMemo(
    () =>
      chat.state.messages.length
        ? chat.state.messages
        : [...(messagePage.data?.messages ?? [])].sort((a, b) => a.seq - b.seq),
    [chat.state.messages, messagePage.data?.messages],
  );
  // Private chats (ADR-044): opened on this phone only, and the label only while it is true.
  const openedById = useMemo(
    () => (chat.opened ? new Map(chat.opened.map((entry) => [entry.id, entry])) : undefined),
    [chat.opened],
  );
  const privateLabel = labelFor({
    private: chat.private,
    messages,
    readableMessages: chat.readableMessages,
  });
  // The read marker as the chat opened: later reads move it, but the divider stays put.
  const [openedReadSeq] = useState(
    () =>
      chatController()
        ?.getSummaries()
        .find((thread) => thread.agent_id === id)?.read_seq,
  );
  // Fixed once the first page is in: new replies never move the divider.
  const [unreadSeq, setUnreadSeq] = useState<number>();
  const unreadFixed = useRef(false);
  useEffect(() => {
    if (unreadFixed.current || messagePage.loading) return;
    unreadFixed.current = true;
    setUnreadSeq(firstUnreadSeq(messages, openedReadSeq));
  }, [messagePage.loading, messages, openedReadSeq]);
  // Until the server answers, the name this phone last knew.
  const name = agent.data?.name ?? savedAgents.peek?.()?.find((a) => a.id === id)?.name ?? 'Agent';
  const aiApp = isAiApp(agent.data);
  const autoListenId = autoListenTarget(messages, listen === '1' && !messagePage.loading);
  useEffect(() => {
    if (autoListenId) router.setParams({ listen: undefined });
  }, [autoListenId]);
  const offline = agent.data ? callRefusal(agent.data) !== undefined : true;
  // With no network on this phone, the computer's cached Online/Offline is stale.
  const phoneOnline = usePhoneOnline();
  const loadSources = [agent, messagePage];
  // An empty chat says why it is empty; over messages the header's line is enough.
  const failedLoad = loadNotice(loadSources, phoneOnline || messages.length === 0);
  useReloadWhenOnline(phoneOnline, loadSources);
  // One notice at a time above the message box: the newest to arrive.
  const noticeKeys = [
    removed && 'removed',
    tooFar && 'tooFar',
    jumpFailed && 'jump',
    !removed && chat.privateNotice !== undefined && 'private',
    !removed && failedLoad !== undefined && 'load',
  ].filter((key): key is string => typeof key === 'string');
  const [arrived, setArrived] = useState<string[]>([]);
  const arrivals = arrivalOrder(arrived, noticeKeys);
  if (arrivals.join('|') !== arrived.join('|')) setArrived(arrivals);
  const notice = pickNotice(
    noticeKeys.map((key) => ({ key, since: arrivalNumber(arrivals, key) })),
  );
  const lastUser = latestOwn(messages);
  // An AI app reads a sent message whenever it next checks: that is not work.
  const working =
    !!chat.state.progress || (lastUser?.working === true && !(aiApp && lastUser.status === 'sent'));
  const asking = messages.some((m) => m.kind === 'approval' && m.status === 'pending');
  const questioning = messages.some((m) => m.kind === 'choice' && m.status === 'pending');
  const nothingTyped = useRef(true);
  useEffect(() => {
    nothingTyped.current = draft.trim() === '';
  }, [draft]);
  // With the keyboard up, a card's own words are above the screen and only its buttons show.
  useEffect(() => {
    if ((asking || questioning) && nothingTyped.current) Keyboard.dismiss();
  }, [asking, questioning]);
  // Only from the live chat, which signing out, clearing or another chat empties: the text goes too.
  const fullRequest = chat.state.messages.find(
    (m): m is Extract<ThreadMessage, { kind: 'approval' }> =>
      m.id === fullRequestId && m.kind === 'approval',
  );
  if (fullRequestId !== undefined && fullRequest === undefined) setFullRequestId(undefined);
  const start = () => {
    if (agent.data && canCall(agent.data) && !offline && phoneOnline) {
      stopMessageSpeech();
      setCallForThisChat(true);
      callAgent(agent.data);
    }
  };
  const streaming = working && !!chat.state.progress?.text;
  // One flow of letters per reply. The finished message takes it over, so its last words still
  // come in softly instead of all at once.
  const streamOf = streaming ? chat.state.progress?.messageId : undefined;
  const [stream, setStream] = useState<{ messageId: string; reveal: Reveal }>();
  if (streamOf !== undefined && stream?.messageId !== streamOf)
    setStream({ messageId: streamOf, reveal: new Reveal(CHAT_LAG_MS) });
  const streamedId = streaming ? undefined : streamedReply(messages, stream?.messageId);
  const rows = useMemo(() => {
    const ordered: Row[] = [];
    let previous = '';
    // A failed send stays where it was sent, among the messages; one still sending stays last
    // (the phone's clock may run behind the server's).
    const failed = chat.pending
      .filter((pending) => pending.state === 'failed')
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const placed = new Set<string>();
    const placeFailedBefore = (createdAt: string) => {
      for (const pending of failed) {
        if (
          placed.has(pending.clientId) ||
          !(Date.parse(pending.createdAt) < Date.parse(createdAt))
        )
          continue;
        const label = dateLabel(pending.createdAt, now);
        if (label !== previous) {
          ordered.push({ key: `date-${pending.clientId}`, kind: 'date', label });
          previous = label;
        }
        ordered.push({ key: pending.clientId, kind: 'pending', ...pending });
        placed.add(pending.clientId);
      }
    };
    for (const message of messages) {
      if (
        message.kind === 'ring' &&
        (message.outcome === 'answered' || message.outcome === 'cancelled')
      )
        continue;
      placeFailedBefore(message.created_at);
      const label = dateLabel(message.created_at, now);
      if (label !== previous) {
        ordered.push({ key: `date-${message.seq}`, kind: 'date', label });
        previous = label;
      }
      if (message.seq === unreadSeq) ordered.push({ key: 'unread', kind: 'unread' });
      ordered.push({ key: message.id, kind: 'message', message });
    }
    for (const pending of chat.pending)
      if (!placed.has(pending.clientId))
        ordered.push({ key: pending.clientId, kind: 'pending', ...pending });
    if (streaming) ordered.push({ key: 'working', kind: 'working' });
    return ordered.reverse();
  }, [messages, chat.pending, streaming, now, unreadSeq]);
  const list = useRef<FlatList<Row>>(null);
  // A search hit: load older pages until it is in the chat, scroll to it, tint it for 2 s.
  const target = useMemo(() => jumpTarget(messageId, seq), [messageId, seq]);
  const [highlightId, setHighlightId] = useState<string>();
  /** What the jump on its way is for: the words it says, and where it ends when it finds nothing. */
  const jumpFor = useRef<'search' | 'task'>('search');
  const toBottom = useCallback(
    () => list.current?.scrollToOffset({ offset: 0, animated: true }),
    [],
  );
  const showNewest = useCallback(() => {
    toBottom();
    AccessibilityInfo.announceForAccessibility('Showing the newest messages');
  }, [toBottom]);
  const loadUntil = chat.loadUntil;
  const jumpStarted = useRef(false);
  const retriedScroll = useRef(false);
  const jumpAbort = useRef<AbortController>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Ready once the first load has settled: with messages, or with nothing to wait for.
  const jumpReady =
    !!target &&
    !messagePage.loading &&
    (chat.state.messages.length > 0 ||
      !!messagePage.error ||
      (messagePage.data?.messages.length ?? 0) === 0);
  useEffect(() => {
    if (!target || !jumpReady || jumpStarted.current) return;
    jumpStarted.current = true;
    retriedScroll.current = false;
    clearTimeout(retryTimer.current);
    const abort = new AbortController();
    jumpAbort.current = abort;
    void loadUntil(target, abort.signal).then((result) => {
      if (abort.signal.aborted) return;
      const outcome = jumpOutcome(result, {
        messages: chat.state.messages.length,
        loadFailed: !!messagePage.error,
      });
      if (outcome === 'found') {
        jumpFor.current = 'search';
        setHighlightId(target.id);
      } else if (outcome === 'too_far') setTooFar(true);
      else setJumpFailed(true);
    });
    // jumpStarted keeps a later change of these from starting a second jump.
  }, [target, jumpReady, loadUntil, jumpAttempt, chat.state.messages.length, messagePage.error]);
  useEffect(
    () => () => {
      jumpAbort.current?.abort();
      clearTimeout(retryTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!tooFar) return undefined;
    AccessibilityInfo.announceForAccessibility(TOO_FAR_BACK);
    const timer = setTimeout(() => setTooFar(false), 6000);
    return () => clearTimeout(timer);
  }, [tooFar]);
  const highlightIndex = highlightId
    ? rows.findIndex((row) => row.kind === 'message' && row.message.id === highlightId)
    : -1;
  const scrolledTo = useRef<string>(undefined);
  // Found, yet no row for it (a kind the list does not draw): say it is not there to show.
  useEffect(() => {
    if (highlightId === undefined || highlightIndex >= 0) return undefined;
    const timer = setTimeout(() => {
      setHighlightId(undefined);
      if (jumpFor.current === 'task') showNewest();
      else setTooFar(true);
    }, 500);
    return () => clearTimeout(timer);
  }, [highlightId, highlightIndex, showNewest]);
  useEffect(() => {
    if (highlightId === undefined || highlightIndex < 0 || scrolledTo.current === highlightId)
      return undefined;
    // Marked done only when it runs: rows shifting before then reschedule it with the new index.
    const timer = setTimeout(() => {
      scrolledTo.current = highlightId;
      AccessibilityInfo.announceForAccessibility(
        jumpFor.current === 'task'
          ? 'Showing where you asked for this'
          : 'Showing the message you chose',
      );
      list.current?.scrollToIndex({ index: highlightIndex, viewPosition: 0.5, animated: false });
    }, 0);
    return () => clearTimeout(timer);
  }, [highlightId, highlightIndex]);
  useEffect(() => {
    if (highlightId === undefined) return undefined;
    const timer = setTimeout(() => setHighlightId(undefined), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightId]);
  // Open at the first unread message, once, when there is one (not when a search hit leads).
  const jumped = useRef(false);
  const unreadIndex = rows.findIndex((row) => row.kind === 'unread');
  const unreadIndexRef = useRef(unreadIndex);
  useEffect(() => {
    unreadIndexRef.current = unreadIndex;
  }, [unreadIndex]);
  useEffect(() => {
    if (jumped.current || unreadIndex < 0 || target) return;
    // Marked done only when it runs: rows shifting before then reschedule it with the new index.
    const timer = setTimeout(() => {
      jumped.current = true;
      list.current?.scrollToIndex({ index: unreadIndex, viewPosition: 1, animated: false });
    }, 0);
    return () => clearTimeout(timer);
  }, [unreadIndex, target]);
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      list.current?.scrollToOffset({
        offset: info.averageItemLength * info.index,
        animated: false,
      });
      // Once more after the rows near it have been laid out.
      if (retriedScroll.current) return;
      retriedScroll.current = true;
      retryTimer.current = setTimeout(
        () =>
          list.current?.scrollToIndex({
            index: info.index,
            viewPosition: info.index === unreadIndexRef.current ? 1 : 0.5,
            animated: false,
          }),
        100,
      );
    },
    [],
  );
  // The "New reply" pill: scroll position and replies feed one pure state (threads/scroll-state).
  const [pill, setPill] = useState<PillState>(initialPill);
  const scroll = useRef({ distanceFromBottom: 0, viewportHeight: 0 });
  const ids = useMemo(() => replyIds(messages), [messages]);
  const idsRef = useRef(ids);
  useEffect(() => {
    idsRef.current = ids;
  }, [ids]);
  const updatePill = useCallback(() => {
    setPill((previous) => nextPill(previous, { ids: idsRef.current, ...scroll.current }));
  }, []);
  useEffect(updatePill, [ids, updatePill]);
  // Screen readers hear the pill once per burst of replies, not per streamed word.
  const pillRef = useRef(pill);
  useEffect(() => {
    if (shouldAnnounce(pillRef.current, pill))
      AccessibilityInfo.announceForAccessibilityWithOptions(pillLabel(pill.count), {
        queue: true,
      });
    pillRef.current = pill;
  }, [pill]);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Inverted: offset 0 is the newest message.
      scroll.current = {
        distanceFromBottom: event.nativeEvent.contentOffset.y,
        viewportHeight: event.nativeEvent.layoutMeasurement.height,
      };
      updatePill();
    },
    [updatePill],
  );
  /** Goes to where the task was asked; when that is not there to show, the newest messages. */
  const openTask = (task: Task) => {
    const source = taskMessageId(task, messages);
    if (source === undefined) {
      showNewest();
      return;
    }
    jumpAbort.current?.abort();
    const abort = new AbortController();
    jumpAbort.current = abort;
    setHighlightId(undefined);
    // Its place in the chat is not known: older pages load until it is found, as for a search hit.
    void loadUntil({ id: source, seq: 0 }, abort.signal).then((result) => {
      if (abort.signal.aborted) return;
      if (result !== 'found') {
        showNewest();
        return;
      }
      scrolledTo.current = undefined;
      retriedScroll.current = false;
      jumpFor.current = 'task';
      setHighlightId(source);
    });
  };
  const fixTask = (task: Task) => {
    setDraft(fixDraft(task.title, draft));
    setFocusRequest((count) => count + 1);
  };
  const askToStop = (task: Task) => {
    if (onCall) return;
    chat.send(stopRequest(task.title));
    toBottom();
  };
  const send = () => {
    if (draft.trim() || files.length) {
      if (files.length) chat.sendFiles(draft.trim(), files, replyTo?.id);
      else chat.send(draft.trim(), replyTo?.id);
      setReplyTo(undefined);
      setDraft('');
      toBottom();
      unsentFiles.current = [];
      setFiles([]);
    }
  };
  const latestId = lastUser?.id;
  const latestPending = chat.pending.at(-1);
  const latestPendingId = latestPending?.clientId;
  const statusContent = statusLineContent({
    name,
    aiApp,
    working,
    activity: chat.state.progress?.activity,
    asking,
    questioning,
    pending: latestPending,
    latest: lastUser,
  });
  const stop = () => {
    const target = chat.state.progress?.messageId ?? latestId;
    if (target) void chat.stop(target);
  };
  const confirmDiscard = (clientId: string) =>
    Alert.alert('Delete message?', DISCARD_CONFIRM, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => chat.discard(clientId) },
    ]);
  const openActions = (target: ActionTarget) => {
    if (!target.actions.length) return;
    void Haptics.selectionAsync().catch(() => undefined);
    setActionTarget(target);
  };
  const setStar = (messageId: string, on: boolean) => {
    chat.setStar(messageId, on).then(
      () => {
        void Haptics.selectionAsync().catch(() => undefined);
        AccessibilityInfo.announceForAccessibility(on ? 'Starred' : 'Star removed');
      },
      (error: unknown) => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
          () => undefined,
        );
        Alert.alert(on ? STAR_FAILED : UNSTAR_FAILED, starFailureCopy(error));
      },
    );
  };
  const runAction = (target: ActionTarget, action: MessageAction, key: string) => {
    const menuOpen = actionTarget !== undefined;
    setActionTarget(undefined);
    switch (action) {
      case 'reply':
        if (target.id) setReplyTo({ id: target.id, from: target.from, text: target.text });
        return;
      case 'copy':
        void Clipboard.setStringAsync(target.text);
        setCopiedKey(key);
        clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopiedKey(undefined), 2000);
        return;
      case 'select':
        menuGone.open(() => setSelectText(target.text), menuOpen);
        return;
      case 'listen': {
        const messageId = target.id;
        if (messageId)
          setListenChoice((last) => ({ id: messageId, count: (last?.count ?? 0) + 1 }));
        return;
      }
      case 'star':
      case 'unstar':
        if (target.id) setStar(target.id, action === 'star');
        return;
      case 'share':
        void Share.share({ message: target.text }).catch(() => undefined);
        return;
      case 'delete': {
        const clientId = target.clientId;
        if (clientId) {
          confirmDiscard(clientId);
          return;
        }
        const messageId = target.id;
        if (!messageId) return;
        Alert.alert('Delete message?', DELETE_CONFIRM, [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: () => {
              if (replyTo?.id === messageId) setReplyTo(undefined);
              chat.deleteMessage(messageId).catch((error: unknown) => {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
                  () => undefined,
                );
                Alert.alert("Couldn't delete", deleteFailureCopy(error));
              });
            },
          },
        ]);
        return;
      }
      case 'report': {
        if (!target.id) return;
        const report: ReportTarget = {
          kind: 'reply',
          messageId: target.id,
          agentId: id,
          text: target.text,
          private: !!chat.private,
        };
        menuGone.open(() => setReportTarget(report), menuOpen);
        return;
      }
    }
  };
  const actionProps = (target: ActionTarget, key: string) => ({
    actions: target.actions.map((action) => ({ name: action, label: ACTION_LABELS[action] })),
    onAction: (name: string) => {
      const action = target.actions.find((entry) => entry === name);
      if (action) runAction(target, action, key);
    },
    onLongPress: () => {
      actionKey.current = key;
      openActions(target);
    },
    copied: copiedKey === key,
  });
  const actionKey = useRef('');
  const render = ({ item }: { item: Row }) => {
    if (item.kind === 'date') return <DateSeparator label={item.label} />;
    if (item.kind === 'unread') return <UnreadDivider />;
    if (item.kind === 'working')
      return (
        <StreamingReply
          name={name}
          text={chat.state.progress?.text}
          reveal={stream?.reveal}
          onLink={setUrl}
        />
      );
    if (item.kind === 'pending') {
      const pendingTarget: ActionTarget = {
        clientId: item.clientId,
        text: item.voice ? '' : item.text,
        from: 'yourself',
        actions: messageActions({
          kind: 'pending',
          text: item.voice ? '' : item.text,
          failed: item.state === 'failed',
        }),
      };
      return (
        <View>
          <Bubble
            {...actionProps(pendingTarget, item.clientId)}
            text={
              item.voice
                ? `Voice note · ${callDuration(Math.round(item.voice.durationMs / 1000))} · ${item.state === 'failed' ? 'Failed' : 'Sending…'}`
                : item.text
            }
            time={timeOf(item.createdAt)}
            sender="You"
            own
            agentId={id}
            pendingFiles={item.files}
            onLink={setUrl}
          />
          {item.state === 'failed' && item.clientId !== latestPendingId && (
            <View style={styles.status}>
              <Text
                style={{
                  flexShrink: 1,
                  color: palette.danger,
                  fontFamily: font.mono,
                  fontSize: type.microLabel.fontSize,
                }}
              >
                {failedSendText(
                  name,
                  item.errorCode,
                  item.error ? apiErrorCopy(item.error).message : undefined,
                )}
              </Text>
              {!canRetry(item) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Delete"
                  style={styles.retry}
                  onPress={() => confirmDiscard(item.clientId)}
                >
                  <Text style={[styles.retryLabel, { color: palette.accent }]}>Delete</Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Retry"
                  style={styles.retry}
                  onPress={() => chat.retry(item.clientId)}
                >
                  <Text style={[styles.retryLabel, { color: palette.accent }]}>Retry</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>
      );
    }
    const message = item.message;
    if (message.kind === 'call' || message.kind === 'ring') {
      return (
        <CallCard
          message={message}
          name={name}
          time={timeOf(message.created_at)}
          onCallBack={aiApp ? undefined : start}
          callBackDisabled={offline}
          highlighted={message.id === highlightId}
        >
          {message.kind === 'call' && (
            <CallTasks
              tasks={tasksOfCall(tasks, message.call_id)}
              now={now}
              onOpen={(task) => setWorkView({ step: 'task', taskId: task.id, fromList: false })}
            />
          )}
          {message.kind === 'call' && message.transcript !== undefined && (
            <CallTranscript transcript={message.transcript} name={name} />
          )}
        </CallCard>
      );
    }
    if (message.kind === 'approval')
      return (
        <ChatApproval
          message={message}
          name={name}
          onDecide={(decision) => chat.decideApproval(message.id, decision)}
          onShowAll={() => {
            Keyboard.dismiss(); // it could stay up over Allow and Deny
            setFullRequestId(message.id);
          }}
        />
      );
    if (message.kind === 'choice')
      return (
        <ChatChoice
          message={message}
          name={name}
          onAnswer={(answer) => chat.answerChoice(message.id, answer)}
        />
      );
    if (message.kind === 'notice' && message.code === 'new_session')
      return <Notice text={`New conversation: ${name} won't remember earlier messages.`} />;
    if (message.kind === 'sealed') {
      const card = openedById?.get(message.id);
      if (card?.state === 'approval')
        return (
          <ChatSealedApproval
            title={card.title}
            description={card.description}
            expiresAt={card.expiresAt}
            answered={message.approval?.state === 'answered'}
            updatedAt={message.updated_at}
            name={name}
            onDecide={(decision) =>
              chat.decideSealedApproval(message.id, card.approvalId, decision)
            }
          />
        );
      // Messages from the computer that never reached this phone: one quiet row per gap.
      const gap = openedById?.get(`${message.id}:gap`)?.state === 'missing_before';
      const gapRow = gap ? (
        <View accessible accessibilityLabel={MISSING_MESSAGE}>
          <Notice text={MISSING_MESSAGE} />
        </View>
      ) : null;
      const bubble = sealedBubble(message, openedById, name);
      // Removed by another phone: what it sent since was never read; the rest stays hidden.
      if (bubble === undefined && chat.undelivered.has(message.id))
        return (
          <Bubble
            text={NOT_DELIVERED}
            muted
            time={timeOf(message.created_at)}
            sender="You"
            own
            onLink={setUrl}
          />
        );
      if (bubble === undefined) return gapRow;
      const sealedTarget: ActionTarget = {
        id: message.id,
        text: bubble.opened ? bubble.text : '',
        from: bubble.own ? 'yourself' : name,
        actions: bubble.actions,
      };
      const bubbleView = (
        <Bubble
          {...actionProps(sealedTarget, message.id)}
          quote={bubble.quote}
          text={bubble.text}
          muted={!bubble.opened}
          time={timeOf(message.created_at)}
          sender={bubble.own ? 'You' : name}
          own={bubble.own}
          onLink={setUrl}
        >
          {bubble.files && (
            <SealedAttachments
              files={bubble.files}
              open={(file) =>
                chatController()?.openSealedFile(id, file) ??
                Promise.resolve({ error: 'couldnt_open' as const })
              }
            />
          )}
        </Bubble>
      );
      const interrupted = interruptedNotice(message, bubble, name);
      if (!gap && !interrupted) return bubbleView;
      return (
        <View>
          {gapRow}
          {bubbleView}
          {interrupted && (
            <Notice
              text={interrupted.text}
              {...(interrupted.draft && {
                action: 'Ask again',
                onPress: () => setDraft(interrupted.draft),
              })}
            />
          )}
        </View>
      );
    }
    if (message.kind !== 'agent_text' && message.kind !== 'user_text') return null;
    if (isFromTwring(message))
      return (
        <View>
          <FromTwringCard
            {...actionProps(
              {
                id: message.id,
                text: message.text,
                from: 'Twring',
                actions: messageActions({
                  kind: 'message',
                  message,
                  stars: chat.starsAvailable,
                }),
              },
              message.id,
            )}
            text={message.text}
            name={name}
            time={timeOf(message.created_at)}
            highlighted={message.id === highlightId}
          />
          {message.status === 'interrupted' && (
            <Notice
              text={`Interrupted: ${name} may have started this. Its answer will appear here if it finishes.`}
              action="Ask again"
              onPress={() => setDraft(askAgainText(message.text))}
            />
          )}
        </View>
      );
    const own = message.kind === 'user_text';
    const target: ActionTarget = {
      id: message.id,
      text: message.text,
      from: own ? 'yourself' : name,
      actions: messageActions({ kind: 'message', message, stars: chat.starsAvailable }),
    };
    const quote = message.kind === 'user_text' ? message.quote : undefined;
    return (
      <View>
        <Bubble
          {...actionProps(target, message.id)}
          highlighted={message.id === highlightId}
          starred={chat.starsAvailable && message.starred === true}
          quote={quote && { from: quote.from === 'owner' ? 'You' : name, text: quote.text }}
          text={message.text}
          reveal={message.id === streamedId ? stream?.reveal : undefined}
          voiceDuration={message.kind === 'user_text' ? message.voice?.duration_s : undefined}
          time={timeOf(message.created_at)}
          sender={own ? 'You' : name}
          own={own}
          onLink={setUrl}
          agentId={id}
          attachments={message.attachments}
          caption={
            !own && message.partial
              ? 'Cut off'
              : !own && message.cut
                ? 'The full reply is longer.'
                : // In a private chat, a message the server could read is marked (Task 24).
                  chat.private
                  ? SERVER_READABLE_MARK
                  : undefined
          }
        />
        {message.kind === 'agent_text' && !!message.text && (
          <ListenButton
            agentId={id}
            messageId={message.id}
            name={name}
            autoPlay={message.id === autoListenId}
            playRequest={listenChoice?.id === message.id ? listenChoice.count : undefined}
          />
        )}
        {own && message.status === 'interrupted' && (
          <Notice
            text={`Interrupted: ${name} may have started this. Its answer will appear here if it finishes.`}
            action="Ask again"
            onPress={() => setDraft(message.text)}
          />
        )}
      </View>
    );
  };
  return (
    <View
      style={[
        styles.screen,
        {
          backgroundColor: palette.background,
          paddingTop: topInset,
          paddingBottom: bottomEdge(bottomInset),
        },
      ]}
    >
      <View style={[styles.top, { borderBottomColor: palette.border }]}>
        <IconButton icon="back" accessibilityLabel="Back" onPress={leaveChat} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${name} info`}
          onPress={() => router.push({ pathname: '/agents/[id]', params: { id } })}
          style={styles.identity}
        >
          <Avatar
            id={id}
            name={name}
            avatarVersion={agent.data?.avatar_version}
            size={40}
            online={aiApp || !phoneOnline ? undefined : !offline}
          />
          <View style={styles.titleBlock}>
            <Text numberOfLines={1} style={[styles.name, { color: palette.textPrimary }]}>
              {name}
            </Text>
            <Text
              numberOfLines={2}
              ellipsizeMode="tail"
              style={[styles.subtitle, { color: palette.textSecondary }]}
            >
              {/* Working shows once, in the status line above the message box. */}
              {aiApp
                ? 'AI app'
                : !phoneOnline
                  ? PHONE_OFFLINE_LABEL
                  : agent.data && agentOffline(agent.data)
                    ? offlineHeader(agent.data)
                    : agent.data
                      ? agentStatusFor(agent.data).label
                      : ''}
            </Text>
          </View>
        </Pressable>
        {liveCall.active ? (
          <OnCallChip startedAt={liveCall.connectedAt} />
        ) : (
          canCall(agent.data) &&
          (agent.data && phoneOnline && agentOffline(agent.data) ? (
            <HelpButton
              name={name}
              onPress={() => router.push({ pathname: '/agents/[id]', params: { id } })}
            />
          ) : (
            <CallButton
              name={name}
              variant="fill"
              disabled={offline || !phoneOnline}
              onPress={start}
            />
          ))
        )}
      </View>
      {privateLabel && <PrivateBanner label={privateLabel.text} />}
      {!removed && (
        <WorkBar
          name={name}
          tasks={tasks}
          now={now}
          onPress={() => setWorkView({ step: 'list' })}
        />
      )}
      <KeyboardAvoidingView behavior="padding" style={styles.body}>
        <SwipeArea action={backSwipe.run} enabled={backSwipe.js} skipEdge={backSwipe.skipEdge}>
          {(agent.loading || messagePage.loading) && (
            <View style={styles.skeleton}>
              <Skeleton height={64} />
              <Skeleton height={88} />
              <Skeleton height={64} />
            </View>
          )}
          {!agent.loading &&
            !messagePage.loading &&
            !removed &&
            !messagePage.error &&
            rows.length === 0 && (
              <View style={styles.empty}>
                <Avatar
                  id={id}
                  name={name}
                  avatarVersion={agent.data?.avatar_version}
                  size={72}
                  online={aiApp || !phoneOnline ? undefined : !offline}
                />
                <Text style={[type.title, { color: palette.textPrimary }]}>{name}</Text>
                <Text style={[type.body, { color: palette.textSecondary, textAlign: 'center' }]}>
                  {aiApp ? aiAppEmptyChat(name) : `Messages and calls with ${name} appear here.`}
                </Text>
                {showComputerCallHint(agent.data) && <ComputerCallHint name={name} />}
                {!aiApp && (
                  <GhostButton label={`Call ${name}`} onPress={start} disabled={offline} />
                )}
              </View>
            )}
          {rows.length > 0 && (
            <KeyboardGestureArea interpolator="ios" style={styles.body}>
              <FlatList
                ref={list}
                inverted
                // Scrolled up, a streaming or new reply must not move what the reader sees; at the
                // bottom, new rows keep the list pinned to the newest message.
                maintainVisibleContentPosition={{
                  minIndexForVisible: 0,
                  autoscrollToTopThreshold: 48,
                }}
                onScroll={onScroll}
                scrollEventThrottle={100}
                extraData={highlightId}
                onScrollToIndexFailed={onScrollToIndexFailed}
                keyboardDismissMode="interactive"
                showsVerticalScrollIndicator={false}
                data={rows}
                renderItem={render}
                keyExtractor={(item) => item.key}
                onEndReached={() => {
                  void chat.loadOlder();
                }}
                onEndReachedThreshold={0.25}
                contentContainerStyle={styles.list}
                keyboardShouldPersistTaps="handled"
              />
            </KeyboardGestureArea>
          )}
          {!removed && (
            <StatusLine
              name={name}
              content={statusContent}
              onStop={stop}
              onRetry={(clientId) => chat.retry(clientId)}
              onDelete={confirmDiscard}
            />
          )}
          {pill.show && rows.length > 0 && <NewReplyPill count={pill.count} onPress={toBottom} />}
        </SwipeArea>
        {notice !== undefined && (
          <View style={styles.notice}>
            {notice.key === 'removed' && <Notice text="This agent was removed." />}
            {notice.key === 'tooFar' && (
              <View accessibilityLiveRegion="polite">
                <Notice text={TOO_FAR_BACK} />
              </View>
            )}
            {notice.key === 'jump' && (
              <ErrorNotice
                error={{ message: "Couldn't load older messages. Try again.", retryable: true }}
                onRetry={() => {
                  // A chat that never loaded is loaded again first; the jump reruns once it lands.
                  if (
                    jumpRetry({
                      messages: chat.state.messages.length,
                      loadFailed: !!messagePage.error,
                    }) === 'reload'
                  ) {
                    messagePage.reload();
                  }
                  jumpStarted.current = false;
                  setJumpFailed(false);
                  setJumpAttempt((attempt) => attempt + 1);
                }}
              />
            )}
            {notice.key === 'private' && chat.privateNotice !== undefined && (
              <ErrorNotice
                error={{ message: chat.privateNotice, retryable: true }}
                actionLabel={noticeAction(chat.privateNotice)}
                onRetry={() => router.push({ pathname: '/private/pair', params: { agentId: id } })}
              />
            )}
            {notice.key === 'load' && failedLoad !== undefined && (
              <ErrorNotice error={failedLoad.error} onRetry={failedLoad.retry} />
            )}
          </View>
        )}
        {!removed && (
          <View>
            {heldVoice && (
              <VoiceNoteWarning
                onSend={() => {
                  // The person's consent: the server may read this voice note, and this chat's
                  // later ones.
                  voiceConsent.give();
                  chat.sendVoice(heldVoice.uri, heldVoice.durationMs, replyTo?.id, {
                    serverReadable: true,
                  });
                  heldUri.current = undefined;
                  setReplyTo(undefined);
                  setHeldVoice(undefined);
                }}
                onCancel={() => {
                  discardHeld();
                  setHeldVoice(undefined);
                }}
              />
            )}
            {replyTo && (
              <ReplyBar
                from={replyTo.from}
                text={replyTo.text}
                onCancel={() => setReplyTo(undefined)}
              />
            )}
            {!onCall && !chat.private && (
              <CommandMenu
                commands={commands}
                draft={draft}
                onPick={(text) => {
                  setDraft(text);
                  setFocusRequest((count) => count + 1);
                }}
              />
            )}
            <Composer
              name={name}
              value={draft}
              onChange={setDraft}
              onSend={send}
              files={files}
              filesAvailable={chat.filesAvailable}
              privateChat={!!chat.private}
              onAddFiles={(chosen) => setFiles((current) => [...current, ...chosen].slice(0, 5))}
              onRemoveFile={(clientId) =>
                setFiles((current) => {
                  const removed = current.find((file) => file.clientId === clientId);
                  if (removed) {
                    try {
                      new File(removed.uri).delete();
                    } catch {
                      /* cache may already be gone */
                    }
                  }
                  return current.filter((file) => file.clientId !== clientId);
                })
              }
              askBeforeVoice={!!chat.private && voiceConsent.given !== true}
              onVoiceConsent={voiceConsent.give}
              onVoiceSend={(uri, durationMs) => {
                // A voice note is turned into text on the server: in a private chat it goes once
                // the person said yes for this chat, before recording or after it.
                if (chat.private && voiceConsent.latest.current === true) {
                  chat.sendVoice(uri, durationMs, replyTo?.id, { serverReadable: true });
                  setReplyTo(undefined);
                  return;
                }
                if (chat.private) {
                  discardHeld();
                  heldUri.current = uri;
                  setHeldVoice({ uri, durationMs });
                  return;
                }
                chat.sendVoice(uri, durationMs, replyTo?.id);
                setReplyTo(undefined);
              }}
              disabled={onCall}
              focusRequest={focusRequest}
            />
          </View>
        )}
      </KeyboardAvoidingView>
      <WorkSheet
        name={name}
        tasks={tasks}
        now={now}
        view={workView}
        onView={setWorkView}
        runningMessageId={chat.state.progress?.messageId ?? (working ? latestId : undefined)}
        onCall={onCall}
        onOpen={openTask}
        onFix={fixTask}
        onStop={(messageId) => void chat.stop(messageId)}
        onAskToStop={askToStop}
        onRemove={(task) => chatController()?.removeTask(id, task.id) ?? Promise.resolve()}
      />
      <ApprovalSheet
        card={fullRequest}
        onLoad={chat.loadApprovalText}
        // Allow is pressed only under the full text, so this phone has shown it.
        onDecide={(messageId, decision) =>
          chat.decideApproval(messageId, decision, decision === 'approve')
        }
        onClose={closeFullRequest}
      />
      <LinkSheet url={url} onClose={() => setUrl(undefined)} />
      <MessageActionSheet
        target={actionTarget}
        onClose={() => setActionTarget(undefined)}
        onDismiss={() => menuGone.dismissed()}
        onChoose={(action) => {
          if (actionTarget) runAction(actionTarget, action, actionKey.current);
        }}
      />
      <SelectTextScreen text={selectText} onClose={() => setSelectText(undefined)} />
      <ReportSheet target={reportTarget} onClose={() => setReportTarget(undefined)} />
    </View>
  );
}
const styles = StyleSheet.create({
  screen: { flex: 1 },
  // Look v2: back, photo, name and status, the round call button, a hairline below.
  top: {
    minHeight: 72,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  identity: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 },
  titleBlock: { flex: 1 },
  name: { ...type.headline, fontFamily: font.display },
  subtitle: { fontFamily: font.body, fontSize: type.support.fontSize },
  body: { flex: 1 },
  notice: { paddingHorizontal: 18, paddingVertical: 8 },
  // The list is inverted: its top padding is the room under the newest message.
  list: { paddingHorizontal: 18, paddingTop: STATUS_LINE_ROOM, paddingBottom: 12 },
  status: {
    alignSelf: 'flex-end',
    maxWidth: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  retry: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 },
  retryLabel: { fontFamily: font.bodyEmphasis, fontSize: type.caption.fontSize },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 24,
  },
  skeleton: { gap: 12, padding: 22 },
});
