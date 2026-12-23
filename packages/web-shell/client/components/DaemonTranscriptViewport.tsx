/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { MessageList, type MessageListHandle } from './MessageList';
import { Button } from './ui/button';
import { useMessageDeletion } from '../hooks/useMessageDeletion';
import { MessageDeletionToolbar } from './MessageDeletionToolbar';
import { GlobalTurnNavigation } from './GlobalTurnNavigation';
import { TurnBookmarksProvider } from './MessageBookmarkButton';
import { requestToast } from './ToastHost';
import type { Message } from '../adapters/types';
import { createPortal } from 'react-dom';
import { TurnOutlineSlot } from './TurnOutline';
import styles from './TranscriptViewport.module.css';
import { useTranscriptViewport } from '../hooks/useTranscriptViewport';
import {
  useDaemonConnection,
  useOptionalDaemonHistoryNavigationStore,
} from '../daemon/session/DaemonSessionProvider';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import { useI18n } from '../i18n';
import {
  isTurnCallsPrompt,
  TurnCallsProvider,
  useOpenTurnCalls,
} from '../turnCallsContext';
import { SESSION_TIMELINE_MIN_VISIBLE_ENTRIES } from '../constants/sessions';
import {
  indexedEntries,
  turnLabelForOrdinal,
} from '../daemon/session/turn-navigation-store';
import { ModRowsProvider } from './messages/ModAssistantMessage';
import { findLatestHookStatisticsPrompt } from './messages/hook-statistics-turns';
import {
  followRangeFromRows,
  LiveTranscriptViewport,
  type TranscriptViewportProps,
  type TurnFollowRange,
} from './TranscriptViewport';

// Marks rows of a turn the index does not know when the overlay reads the
// follow range. Real ordinals are never negative.
const UNKNOWN_TURN = -1;

/**
 * Whether a user row the turn index does not know yet would be a turn head
 * there. A local command echo never reaches the index. An agent's @-mention
 * or message and a goal row are user-role rows inside a turn. A prompt with
 * no text and no attachment is not a turn either. These rows keep the turn
 * before them. Shell commands and output use the `user_shell` role.
 */
function isUnindexedTurnHead(message: Message): boolean {
  if (message.role !== 'user') return false;
  if (message.agentMessage || message.localCommandId) return false;
  if (!isTurnCallsPrompt(message.source, message.content)) return false;
  return (
    message.content.trim().length > 0 ||
    (message.images?.length ?? 0) > 0 ||
    (message.files?.length ?? 0) > 0
  );
}

interface ReadingAnchor {
  source: string;
  rowKey?: string;
  offset: number;
  callId?: string;
}

export const DaemonTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonTranscriptViewport(props, ref) {
  const historyStore = useOptionalDaemonHistoryNavigationStore();
  if (!historyStore) {
    return <LiveTranscriptViewport ref={ref} {...props} />;
  }
  return <DaemonSessionTranscriptViewport ref={ref} {...props} />;
});

const DaemonSessionTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonSessionTranscriptViewport(
  {
    approvalOverlayActive,
    pinnedPrompt,
    sessionViewportEnabled: _sessionViewportEnabled,
    sessionViewportComponent: _sessionViewportComponent,
    ...props
  },
  ref,
) {
  const { onCanScrollToBottomChange } = props;
  const { t } = useI18n();
  const { sessionId, localPrompt, backgroundTurn } = useDaemonConnection();
  const viewport = useTranscriptViewport(props.messages, t);
  const sendingPrompt =
    localPrompt?.sessionId === sessionId ? localPrompt : undefined;
  const latestPrompt =
    props.isResponding && !viewport.historical
      ? findLatestHookStatisticsPrompt(props.messages)
      : undefined;
  const activeHookPromptBlockId =
    latestPrompt &&
    latestPrompt.id !== sendingPrompt?.previousPromptBlockId &&
    (sendingPrompt ||
      !backgroundTurn ||
      latestPrompt.promptId === backgroundTurn.turnId)
      ? latestPrompt.id
      : undefined;
  const deletion = useMessageDeletion(
    viewport.messages,
    props.isResponding === true ||
      props.loadingTranscript === true ||
      props.catchingUp === true ||
      props.pendingApproval !== null,
    viewport.historical,
  );
  const openTurnCalls = useOpenTurnCalls();
  const openViewportTurnCalls = useCallback(
    (turnId: string) => {
      const recordId = viewport.blocks?.find((block) => block.id === turnId)
        ?.sourceRecordIds?.[0];
      openTurnCalls?.(turnId, recordId);
    },
    [openTurnCalls, viewport.blocks],
  );
  const {
    historical,
    loading,
    returnToLive,
    messages,
    viewKey,
    pin,
    toolSources,
    selectSearchHit,
    continueLive,
  } = viewport;
  const turnNavigation =
    viewport.navigation.mode === 'ready' ||
    viewport.navigation.mode === 'loading';
  const globalNavigation =
    !props.hideSessionTimeline &&
    turnNavigation &&
    viewport.navigation.effectiveTurnCount >=
      SESSION_TIMELINE_MIN_VISIBLE_ENTRIES;
  const root = useRef<HTMLDivElement>(null);
  const navigationVisible = useChatNavigationVisible(
    root,
    !props.hideSessionTimeline,
  );
  const list = useRef<MessageListHandle>(null);
  const anchor = useRef<ReadingAnchor | undefined>(undefined);
  const entryDirection = useRef<'older' | 'newer'>('older');
  const lastView = useRef(viewport.viewKey);
  const lastMessages = useRef(messages);
  const appliedTarget = useRef<number | undefined>(undefined);
  const scrollIntent = useRef(0);
  const restoring = useRef(false);
  const loadFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (loadFrame.current !== undefined)
        cancelAnimationFrame(loadFrame.current);
      loadFrame.current = undefined;
    },
    [viewKey],
  );
  useLayoutEffect(() => {
    if (historical || loading) onCanScrollToBottomChange?.(true);
  }, [historical, loading, onCanScrollToBottomChange]);
  const scroller = useCallback(
    () =>
      root.current?.querySelector<HTMLElement>('[data-web-shell-message-list]'),
    [],
  );
  const rows = useCallback(
    () => [
      ...(root.current?.querySelectorAll<HTMLElement>(
        '[data-source-block-ids]',
      ) ?? []),
    ],
    [],
  );
  const capture = useCallback(() => {
    const scroll = scroller();
    if (!scroll || !historical) return undefined;
    const top = scroll.getBoundingClientRect().top;
    let row = rows().find(
      (row) =>
        row.getBoundingClientRect().bottom > top &&
        row.getBoundingClientRect().top < top + scroll.clientHeight,
    );
    let source = row?.dataset.sourceBlockIds?.split(',')[0];
    const rowKey = row?.dataset.messageRowKey;
    let callId: string | undefined;
    if (row && row.getBoundingClientRect().top < top) {
      const child = [
        ...row.querySelectorAll<HTMLElement>('[data-transcript-tool-call-id]'),
      ].find((child) => {
        const rect = child.getBoundingClientRect();
        return (
          rect.height > 0 &&
          rect.bottom > top &&
          rect.top < top + scroll.clientHeight &&
          toolSources.has(child.dataset.transcriptToolCallId!)
        );
      });
      if (child) {
        row = child;
        callId = child.dataset.transcriptToolCallId;
        source = toolSources.get(callId!);
      }
    }
    if (!source || !row) return undefined;
    pin(source);
    return {
      source,
      rowKey,
      callId,
      offset: row.getBoundingClientRect().top - top,
    };
  }, [historical, pin, rows, scroller, toolSources]);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  const refreshAnchor = () => {
    // Virtual rows may not exist when the scroll event starts the request.
    anchor.current = captureRef.current() ?? anchor.current;
  };

  const blockOrdinal = useMemo(() => {
    if (!globalNavigation && !(pinnedPrompt && turnNavigation))
      return undefined;
    const navigation = viewport.navigation;
    const map = new Map<string, number>();
    for (const page of navigation.indexPages.values())
      for (const entry of page.turns) {
        const blockId = navigation.locations.get(entry.turnId)?.blockId;
        if (blockId !== undefined) map.set(blockId, entry.ordinal);
      }
    navigation.provisionalTurns.forEach((turn, index) => {
      if (turn.blockId) map.set(turn.blockId, navigation.totalTurns + index);
    });
    return map;
  }, [globalNavigation, pinnedPrompt, turnNavigation, viewport.navigation]);
  // The prompt row of a long turn can leave the virtualizer's overscan, so the
  // mounted rows alone cannot say which turn they belong to.
  const turnOrdinal = useMemo(() => {
    if (!blockOrdinal) return undefined;
    // `null` marks the blocks of a turn the index does not know yet, such as
    // a turn streaming in another tab. They must not borrow the turn before.
    const map = new Map<string, number | null>();
    let ordinal: number | null | undefined;
    for (const message of messages) {
      const ids = message.sourceBlockIds ?? [];
      let mapped: number | undefined;
      for (const id of ids) mapped = blockOrdinal.get(id) ?? mapped;
      if (mapped !== undefined) ordinal = mapped;
      // Only a row the index would count as a turn head starts an unknown
      // turn. Other rows stay in the turn before them, as on the rail.
      else if (isUnindexedTurnHead(message)) ordinal = null;
      if (ordinal !== undefined) for (const id of ids) map.set(id, ordinal);
    }
    return map;
  }, [blockOrdinal, messages]);

  const turnBookmarkMaps = useMemo(() => {
    const navigation = viewport.navigation;
    if (!navigation.bookmarksSupported) return undefined;
    const turnIdByBlockId = new Map<string, string>();
    const turnIdByPromptId = new Map<string, string>();
    const ordinalByTurnId = new Map<string, number>();
    for (const [turnId, location] of navigation.locations) {
      turnIdByBlockId.set(location.blockId, turnId);
    }
    for (const page of navigation.indexPages.values()) {
      for (const entry of page.turns) {
        ordinalByTurnId.set(entry.turnId, entry.ordinal);
        if (entry.promptId) turnIdByPromptId.set(entry.promptId, entry.turnId);
      }
    }
    const bookmarkedTurnIds = new Set(
      navigation.bookmarks.map((bookmark) => bookmark.turnId),
    );
    return {
      turnIdByBlockId,
      turnIdByPromptId,
      ordinalByTurnId,
      bookmarkedTurnIds,
    };
  }, [viewport.navigation]);

  const turnBookmarkMapsRef = useRef(turnBookmarkMaps);
  turnBookmarkMapsRef.current = turnBookmarkMaps;

  const toggleMessageBookmark = useCallback(
    (turnId: string, message: Message, target?: HTMLElement | null) => {
      const ordinal = turnBookmarkMapsRef.current?.ordinalByTurnId.get(turnId);
      const label = message.role === 'user' ? message.content : undefined;
      const timestamp =
        message.timestamp !== undefined
          ? new Date(message.timestamp).toISOString()
          : undefined;
      void viewport.store
        .toggleBookmark(turnId, {
          ...(ordinal !== undefined ? { ordinal } : {}),
          ...(label ? { label } : {}),
          ...(timestamp ? { timestamp } : {}),
        })
        .catch(() => {
          requestToast(
            'error',
            t('timeline.bookmarkUpdateFailed'),
            target ?? root.current,
          );
        });
    },
    [t, viewport.store],
  );

  const turnBookmarks = useMemo(() => {
    if (!turnBookmarkMaps) return undefined;
    return {
      bookmarkedTurnIds: turnBookmarkMaps.bookmarkedTurnIds,
      resolveTurnId(message: Message): string | undefined {
        if (message.role !== 'user') return undefined;
        for (const blockId of message.sourceBlockIds ?? []) {
          const mapped = turnBookmarkMaps.turnIdByBlockId.get(blockId);
          if (mapped) return mapped;
        }
        if (message.promptId) {
          const mapped = turnBookmarkMaps.turnIdByPromptId.get(
            message.promptId,
          );
          if (mapped) return mapped;
        }
        return message.sourceRecordIds?.[0];
      },
      onToggle: toggleMessageBookmark,
    };
  }, [turnBookmarkMaps, toggleMessageBookmark]);
  // `pinnedTurn` is the turn whose prompt the overlay shows: undefined while
  // that prompt row is on screen or the turn at the reading line is unknown.
  const [follow, setFollow] = useState<
    (TurnFollowRange & { pinnedTurn: number | undefined }) | undefined
  >(undefined);
  const followFrame = useRef<number | undefined>(undefined);
  const readFollow = useCallback(() => {
    const scroll = scroller();
    if (!scroll || !blockOrdinal || !turnOrdinal) return undefined;
    const rect = scroll.getBoundingClientRect();
    const measured = rows().map((row) => {
      const ids = row.dataset.sourceBlockIds?.split(',') ?? [];
      let ordinal: number | undefined;
      let unknownTurn = false;
      for (const id of ids) {
        const mapped = turnOrdinal.get(id);
        if (mapped === null) unknownTurn = true;
        else if (
          mapped !== undefined &&
          (ordinal === undefined || mapped < ordinal)
        )
          ordinal = mapped;
      }
      const bounds = row.getBoundingClientRect();
      return {
        top: bounds.top,
        bottom: bounds.bottom,
        ordinal,
        unknownTurn: unknownTurn && ordinal === undefined,
        // A turn's collapse and outputs rows carry its prompt's block id too.
        prompts: row.dataset.messageRowKey?.startsWith('msg:')
          ? ids.map((id) => blockOrdinal.get(id))
          : [],
      };
    });
    const range = followRangeFromRows(measured, rect.top, rect.bottom);
    // The rail keeps carrying a turn forward over unknown rows. The overlay
    // reads the same rule with unknown rows marked, so it names no prompt
    // when the reading line is in a turn the index does not know.
    const reading = followRangeFromRows(
      measured.map((row) =>
        row.unknownTurn ? { ...row, ordinal: UNKNOWN_TURN } : row,
      ),
      rect.top,
      rect.bottom,
    )?.current;
    const promptInView =
      range !== undefined &&
      measured.some(
        (row) =>
          row.prompts.includes(range.current) &&
          row.bottom > rect.top &&
          row.top < rect.bottom,
      );
    return (
      range && {
        ...range,
        pinnedTurn:
          promptInView || reading === UNKNOWN_TURN ? undefined : range.current,
      }
    );
  }, [scroller, rows, blockOrdinal, turnOrdinal]);
  const updateFollow = useCallback(() => {
    const next = navigationVisible || pinnedPrompt ? readFollow() : undefined;
    setFollow((previous) =>
      previous &&
      next &&
      previous.start === next.start &&
      previous.end === next.end &&
      previous.current === next.current &&
      previous.pinnedTurn === next.pinnedTurn
        ? previous
        : next,
    );
  }, [readFollow, navigationVisible, pinnedPrompt]);
  const updateFollowRef = useRef(updateFollow);
  updateFollowRef.current = updateFollow;
  const scheduleFollow = useCallback(() => {
    if (followFrame.current !== undefined) return;
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = undefined;
      if (!restoring.current) updateFollowRef.current();
    });
  }, []);
  useLayoutEffect(() => {
    scheduleFollow();
  }, [scheduleFollow, updateFollow, viewKey]);
  useLayoutEffect(() => {
    const scroll = scroller();
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => scheduleFollow());
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [scheduleFollow, scroller, viewKey]);
  useLayoutEffect(
    () => () => {
      if (followFrame.current !== undefined)
        cancelAnimationFrame(followFrame.current);
      followFrame.current = undefined;
    },
    [viewKey],
  );
  const getCurrentTurnOrdinalRef = useRef<() => number | undefined>(
    () => undefined,
  );
  getCurrentTurnOrdinalRef.current = () =>
    (navigationVisible ? follow?.current : undefined) ??
    readFollow()?.current ??
    viewport.navigation.selected?.ordinal;
  const selectTurnRef = useRef<(ordinal: number) => void>(() => {});
  useImperativeHandle(
    ref,
    () => ({
      scrollToSearchHit: (hit, isCurrent) => selectSearchHit(hit, isCurrent),
      scrollToTurnOrdinal: (ordinal) => selectTurnRef.current(ordinal),
      getCurrentTurnOrdinal: () => getCurrentTurnOrdinalRef.current(),
      scrollToMessage: (id, callId, searchMatch, records) => {
        if (list.current?.scrollToMessage(id, callId, searchMatch, records))
          return true;
        if (!historical && !loading) return false;
        const blockId = props.messages.find((message) => message.id === id)
          ?.sourceBlockIds?.[0];
        if (!blockId) return false;
        continueLive(blockId, searchMatch);
        return true;
      },
      scrollToBottom: (behavior) => {
        if (historical || loading) returnToLive();
        if (!historical) list.current?.scrollToBottom(behavior);
      },
    }),
    [
      historical,
      loading,
      returnToLive,
      selectSearchHit,
      continueLive,
      props.messages,
    ],
  );

  useLayoutEffect(() => {
    const changedView = lastView.current !== viewKey;
    const changedMessages = lastMessages.current !== messages;
    lastMessages.current = messages;
    lastView.current = viewKey;
    const target =
      viewport.target?.token !== appliedTarget.current
        ? viewport.target
        : undefined;
    appliedTarget.current = viewport.target?.token;
    if (!changedView && !changedMessages && !target) return;
    if (changedView) {
      anchor.current = undefined;
      setFollow(undefined);
    }
    if (!historical && !target) return;
    restoring.current = true;
    let frame = 0;
    let remaining = 8;
    let searchJumpStarted = false;
    const intent = scrollIntent.current;
    const restore = () => {
      if (intent !== scrollIntent.current) return;
      const scroll = scroller();
      if (!scroll) return;
      const saved = anchor.current;
      const targetMessage =
        target &&
        messages.find((message) =>
          message.sourceBlockIds?.includes(target.blockId),
        );
      if (targetMessage) {
        if (!searchJumpStarted) {
          const located = list.current?.scrollToMessage(
            targetMessage.id,
            undefined,
            target.searchMatch,
          );
          // Keep edge loading paused while the list finishes the search jump.
          searchJumpStarted = Boolean(located && target.searchMatch);
        }
      } else if (saved) {
        const child = saved.callId
          ? [
              ...(root.current?.querySelectorAll<HTMLElement>(
                '[data-transcript-tool-call-id]',
              ) ?? []),
            ].find(
              (child) =>
                child.dataset.transcriptToolCallId === saved.callId &&
                child.getBoundingClientRect().height > 0,
            )
          : undefined;
        const row =
          child ??
          (saved.rowKey
            ? rows().find((row) => row.dataset.messageRowKey === saved.rowKey)
            : undefined) ??
          rows().find((row) =>
            row.dataset.sourceBlockIds?.split(',').includes(saved.source),
          );
        if (row)
          scroll.scrollTop +=
            row.getBoundingClientRect().top -
            scroll.getBoundingClientRect().top -
            saved.offset;
        else {
          const message = messages.find((message) =>
            message.sourceBlockIds?.includes(saved.source),
          );
          if (message) list.current?.scrollToMessage(message.id, saved.callId);
        }
      } else if (changedView) {
        scroll.scrollTop =
          entryDirection.current === 'newer' ? 0 : scroll.scrollHeight;
      }
      capture();
      if (--remaining > 0) frame = requestAnimationFrame(restore);
      else {
        anchor.current = undefined;
        restoring.current = false;
        updateFollowRef.current();
      }
    };
    restore();
    return () => {
      cancelAnimationFrame(frame);
      restoring.current = false;
    };
  }, [messages, viewKey, historical, viewport.target, capture, rows, scroller]);

  const pinnedTurn = pinnedPrompt ? follow?.pinnedTurn : undefined;
  const pinnedLabel = useMemo(
    () =>
      pinnedTurn === undefined
        ? undefined
        : turnLabelForOrdinal(
            viewport.navigation,
            indexedEntries(viewport.navigation.indexPages),
            pinnedTurn,
          ),
    [pinnedTurn, viewport.navigation],
  );

  const load = (direction: 'older' | 'newer') => {
    if (loadFrame.current !== undefined) return;
    const intent = scrollIntent.current;
    let remaining = 8;
    const loadWhenVisible = () => {
      loadFrame.current = undefined;
      if (intent !== scrollIntent.current) return;
      const scroll = scroller();
      if (
        !scroll ||
        (direction === 'older'
          ? scroll.scrollTop >= 200
          : scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop >= 200)
      )
        return;
      const saved = capture();
      // A scroll event can arrive before the virtualized rows mount. Loading
      // without an anchor would leave no reading position to restore.
      if (!saved) {
        if (--remaining > 0)
          loadFrame.current = requestAnimationFrame(loadWhenVisible);
        return;
      }
      anchor.current = saved;
      entryDirection.current = direction;
      void viewport.load(direction, refreshAnchor);
    };
    loadWhenVisible();
  };
  const handleScrollIntent = () => {
    scrollIntent.current += 1;
    if (loadFrame.current !== undefined)
      cancelAnimationFrame(loadFrame.current);
    loadFrame.current = undefined;
    viewport.cancelSelection();
    if (!loading) anchor.current = undefined;
    restoring.current = false;
  };
  const loadAtEdge = (direction?: 'older' | 'newer') => {
    const scroll = scroller();
    if (
      !historical ||
      !viewport.connected ||
      !scroll ||
      loading ||
      viewport.error ||
      restoring.current
    )
      return;
    const edge = direction ?? (scroll.scrollTop < 200 ? 'older' : 'newer');
    if (
      edge === 'older'
        ? scroll.scrollTop >= 200
        : scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop >= 200
    )
      return;
    const boundary = viewport.range?.[edge];
    if (boundary?.kind === 'live' && !viewport.canContinueLive) {
      load('newer');
    } else if (boundary?.kind === 'live') {
      const source = capture()?.source;
      const overlap =
        source &&
        props.messages.some((message) =>
          message.sourceBlockIds?.includes(source),
        );
      viewport.continueLive(
        overlap ? source : props.messages[0]?.sourceBlockIds?.[0],
      );
    } else if (boundary?.kind === 'loadable' || boundary?.kind === 'cached')
      load(edge);
  };

  const outlineSlot = useContext(TurnOutlineSlot);
  const selectTurn = (ordinal: number) => {
    handleScrollIntent();
    anchor.current = undefined;
    setFollow(undefined);
    void viewport.selectOrdinal(ordinal);
  };
  selectTurnRef.current = selectTurn;
  const hasNarrowOutlineAction =
    globalNavigation && !navigationVisible && Boolean(props.timelineAction);
  const narrowAction = hasNarrowOutlineAction ? (
    <div className={styles.headerAction}>{props.timelineAction}</div>
  ) : undefined;

  // Approval centers global navigation against the outer chat wrap instead.
  return (
    <div
      ref={root}
      className={`${styles.root} ${globalNavigation && (approvalOverlayActive ?? props.pendingApproval) ? 'static' : 'relative'} flex min-h-0 flex-1 ${hasNarrowOutlineAction && !outlineSlot ? 'pt-9' : ''}`}
      data-history-viewport={historical ? 'historical' : 'live'}
    >
      {!props.hideSessionTimeline &&
        !navigationVisible &&
        !globalNavigation &&
        props.timelineAction && (
          <div className={styles.searchAction}>{props.timelineAction}</div>
        )}
      {globalNavigation && (
        <>
          {hasNarrowOutlineAction &&
            (outlineSlot ? (
              createPortal(narrowAction, outlineSlot)
            ) : (
              <div className="absolute start-1 top-1 z-4 rounded-md bg-background">
                {narrowAction}
              </div>
            ))}
          <div className={styles.navigation} hidden={!navigationVisible}>
            <GlobalTurnNavigation
              action={navigationVisible ? props.timelineAction : undefined}
              state={viewport.navigation}
              store={viewport.store}
              follow={navigationVisible ? follow : undefined}
              onSelect={selectTurn}
            />
          </div>
        </>
      )}
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        onWheelCapture={(event) => {
          handleScrollIntent();
          loadAtEdge(event.deltaY < 0 ? 'older' : 'newer');
        }}
        onPointerDownCapture={handleScrollIntent}
        onKeyDownCapture={(event) => {
          if (
            [
              'ArrowUp',
              'ArrowDown',
              'PageUp',
              'PageDown',
              'Home',
              'End',
              ' ',
            ].includes(event.key)
          )
            handleScrollIntent();
        }}
        onScrollCapture={(event) => {
          if (event.target !== scroller() || restoring.current) return;
          const current = capture();
          if (loading) anchor.current = current;
          loadAtEdge();
          scheduleFollow();
        }}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <TurnCallsProvider
            onOpen={openTurnCalls ? openViewportTurnCalls : undefined}
          >
            <ModRowsProvider messages={viewport.messages}>
              <TurnBookmarksProvider value={turnBookmarks}>
                <MessageList
                  {...props}
                  key={viewport.viewKey}
                  ref={list}
                  messages={viewport.messages}
                  hookStatisticsSessionId={props.sourceSessionId}
                  activeHookPromptBlockId={activeHookPromptBlockId}
                  deletion={historical ? undefined : deletion}
                  mcpAppSessionId={
                    props.mcpAppSessionId ?? props.sourceSessionId
                  }
                  timelineAction={
                    globalNavigation || !navigationVisible
                      ? undefined
                      : props.timelineAction
                  }
                  hideSessionTimeline={
                    historical || globalNavigation || props.hideSessionTimeline
                  }
                  {...(viewport.historical
                    ? {
                        frozenViewport: true,
                        hasOlderHistory: false,
                        onLoadOlderHistory: undefined,
                        historyCapacityReached: false,
                        historyPaginationError: false,
                        loadingOlderHistory: false,
                        onCanScrollToBottomChange: undefined,
                        firstTurnMetrics: undefined,
                        sessionKey: viewport.viewKey,
                        pendingApproval: null,
                        loadingTranscript: false,
                        catchingUp: false,
                        isResponding: false,
                        transcriptActivity: undefined,
                        onReloadTranscript: undefined,
                        transcriptReloadPaused: true,
                        onEditUserMessage: undefined,
                        onSubmitUserMessageEdit: undefined,
                        onShowContextDetail: undefined,
                        onOpenMemoryFile: undefined,
                        onBranchSession: undefined,
                        onRetryClick: undefined,
                        onRetryFailedPrompt: undefined,
                        showRetryHint: false,
                        failedPromptMessageId: undefined,
                        failedPromptStatus: undefined,
                        tailContent: undefined,
                        welcomeHeader: undefined,
                        activeTurnStartedAt: undefined,
                        turnFileChanges: undefined,
                        sourceEntries: undefined,
                        sourceSessionId: undefined,
                        onSourceOpen: undefined,
                        userShellActions: undefined,
                        turnArtifacts: undefined,
                        turnScheduledTasks: undefined,
                        generateContent: undefined,
                      }
                    : {})}
                />
              </TurnBookmarksProvider>
            </ModRowsProvider>
          </TurnCallsProvider>
          {(loading || viewport.error || pinnedLabel) && (
            // One column, so the pinned prompt always starts below the
            // history banner, whatever height the banner wraps to.
            <div className={styles.topStack} data-transcript-top-stack>
              {(loading || viewport.error) && (
                <div className="pointer-events-auto z-10 max-w-[50%] rounded-lg border bg-background px-3 py-1 text-xs text-muted-foreground">
                  {loading && (
                    <span role="status">{t('history.loadingEarlier')}</span>
                  )}
                  {viewport.error && (
                    <span role="alert">
                      {t('history.viewError')}{' '}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          anchor.current = capture();
                          viewport.retry(refreshAnchor);
                        }}
                      >
                        {t('history.retry')}
                      </Button>
                    </span>
                  )}
                </div>
              )}
              {pinnedLabel && (
                // Not aria-hidden: when the prompt row has left the mounted
                // window, this is the only copy of the prompt in the DOM.
                <div className={styles.pinnedPrompt}>
                  <div
                    className={styles.pinnedPromptText}
                    data-pinned-turn-prompt={pinnedTurn}
                  >
                    {pinnedLabel}
                  </div>
                </div>
              )}
            </div>
          )}
          {deletion && !historical && (
            <MessageDeletionToolbar controls={deletion} />
          )}
          {historical && !onCanScrollToBottomChange && (
            <Button
              className="absolute bottom-3 left-1/2 -translate-x-1/2"
              variant="outline"
              size="sm"
              onClick={returnToLive}
            >
              {t('history.returnLatest')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});
