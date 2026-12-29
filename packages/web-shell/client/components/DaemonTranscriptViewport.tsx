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
import {
  MessageList,
  type MessageListHandle,
  type SettledStaleMessages,
} from './MessageList';
import {
  captureHistoryPosition,
  type HistoryPosition,
  readingRowDelta,
} from './HistoryScrollSnapshot';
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
import { sessionUsesAutofixPr } from './messages/autofix-pr-answer-json';
import { isStreamingSettled } from './messages/streaming-settlement';
import {
  useDaemonConnection,
  useOptionalDaemonHistoryNavigationStore,
} from '../daemon/session/DaemonSessionProvider';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import { useI18n } from '../i18n';
import { isProgrammaticScrollTarget } from '../utils/programmaticScroll';
import { TurnCallsProvider, useOpenTurnCalls } from '../turnCallsContext';
import {
  createToolRevealStore,
  ToolRevealProvider,
  useToolRevealStore,
} from '../toolRevealContext';
import { SESSION_TIMELINE_MIN_VISIBLE_ENTRIES } from '../constants/sessions';
import { ModRowsProvider } from './messages/ModAssistantMessage';
import { AcpResultShelf } from './messages/AcpResultShelf';
import { SqlDraftSession } from './messages/DataResultCard';
import { findLatestHookStatisticsPrompt } from './messages/hook-statistics-turns';
import {
  followRangeFromRows,
  LiveTranscriptViewport,
  type TranscriptViewportProps,
  type TurnFollowRange,
} from './TranscriptViewport';

interface ReadingAnchor {
  source: string;
  rowKey?: string;
  offset: number;
  callId?: string;
  position?: HistoryPosition;
}

const HISTORY_EDGE_PX = 200;

function distanceToEdge(scroll: HTMLElement, direction: 'older' | 'newer') {
  return direction === 'older'
    ? scroll.scrollTop
    : scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
}

export const DaemonTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonTranscriptViewport(props, ref) {
  const historyStore = useOptionalDaemonHistoryNavigationStore();
  const parent = useToolRevealStore();
  const reveal = useMemo(() => parent ?? createToolRevealStore(), [parent]);
  if (!historyStore) {
    return <LiveTranscriptViewport ref={ref} {...props} />;
  }
  return (
    <ToolRevealProvider store={reveal}>
      <DaemonSessionTranscriptViewport ref={ref} {...props} />
    </ToolRevealProvider>
  );
});

const DaemonSessionTranscriptViewport = forwardRef<
  MessageListHandle,
  TranscriptViewportProps
>(function DaemonSessionTranscriptViewport(
  {
    approvalOverlayActive,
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
  const sessionHasAutofixPr = useMemo(() => {
    if (sessionUsesAutofixPr(props.messages)) return true;
    return (
      viewport.messages !== props.messages &&
      sessionUsesAutofixPr(viewport.messages)
    );
  }, [props.messages, viewport.messages]);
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
  const globalNavigation =
    !props.hideSessionTimeline &&
    (viewport.navigation.mode === 'ready' ||
      viewport.navigation.mode === 'loading') &&
    viewport.navigation.effectiveTurnCount >=
      SESSION_TIMELINE_MIN_VISIBLE_ENTRIES;
  const root = useRef<HTMLDivElement>(null);
  const navigationVisible = useChatNavigationVisible(
    root,
    !props.hideSessionTimeline,
    'viewport',
  );
  const list = useRef<MessageListHandle>(null);
  const liveSettlementRef = useRef<SettledStaleMessages | undefined>(undefined);
  const liveSessionKey = props.sessionKey ?? sessionId;
  useLayoutEffect(() => {
    if (
      !props.messages.length ||
      liveSettlementRef.current?.sessionKey !== liveSessionKey
    ) {
      liveSettlementRef.current = undefined;
    }
  }, [liveSessionKey, props.messages.length]);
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
    const saved = captureRef.current() ?? anchor.current;
    const scroll = scroller();
    if (saved && scroll) {
      anchor.current = { ...saved, position: captureHistoryPosition(scroll) };
    }
  };

  const blockOrdinal = useMemo(() => {
    if (!globalNavigation) return undefined;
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
  }, [globalNavigation, viewport.navigation]);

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
  const [follow, setFollow] = useState<TurnFollowRange | undefined>(undefined);
  const followFrame = useRef<number | undefined>(undefined);
  const readFollow = useCallback(() => {
    const scroll = scroller();
    if (!scroll || !blockOrdinal) return undefined;
    const rect = scroll.getBoundingClientRect();
    return followRangeFromRows(
      rows().map((row) => {
        let ordinal: number | undefined;
        for (const id of row.dataset.sourceBlockIds?.split(',') ?? []) {
          const mapped = blockOrdinal.get(id);
          if (
            mapped !== undefined &&
            (ordinal === undefined || mapped < ordinal)
          )
            ordinal = mapped;
        }
        const bounds = row.getBoundingClientRect();
        return { top: bounds.top, bottom: bounds.bottom, ordinal };
      }),
      rect.top,
      rect.bottom,
    );
  }, [scroller, rows, blockOrdinal]);
  const updateFollow = useCallback(() => {
    const next = navigationVisible ? readFollow() : undefined;
    setFollow((previous) =>
      previous &&
      next &&
      previous.start === next.start &&
      previous.end === next.end &&
      previous.current === next.current
        ? previous
        : next,
    );
  }, [readFollow, navigationVisible]);
  const scheduleFollow = useCallback(() => {
    if (followFrame.current !== undefined) return;
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = undefined;
      if (!restoring.current) updateFollow();
    });
  }, [updateFollow]);
  useLayoutEffect(() => {
    scheduleFollow();
  }, [scheduleFollow, messages, blockOrdinal]);
  useLayoutEffect(() => {
    const scroll = scroller();
    if (!scroll || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => scheduleFollow());
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [scheduleFollow, scroller, viewKey]);
  const updateFollowRef = useRef(updateFollow);
  updateFollowRef.current = updateFollow;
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
      isMessageSettled: (messageId) => {
        if (!historical) return list.current?.isMessageSettled?.(messageId);
        // /copy always targets the live transcript. A history page has its
        // own block ids and forces isResponding to false.
        const live = props.messages.find((message) => message.id === messageId);
        if (live?.role !== 'assistant') return undefined;
        const settled = liveSettlementRef.current;
        return (
          isStreamingSettled(live, props.isResponding ?? false) ||
          (settled !== undefined &&
            settled.sessionKey === liveSessionKey &&
            settled.ids.get(messageId) === live.content)
        );
      },
    }),
    [
      historical,
      loading,
      returnToLive,
      selectSearchHit,
      continueLive,
      props.messages,
      props.isResponding,
      liveSessionKey,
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
    if (changedView) anchor.current = undefined;
    if (!historical && !target) return;
    restoring.current = true;
    let frame = 0;
    let remaining = 8;
    let jumpStarted = false;
    let restoredTop: number | undefined;
    const intent = scrollIntent.current;
    let observer: MutationObserver | undefined;
    const finish = () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      anchor.current = undefined;
      restoring.current = false;
      updateFollowRef.current();
    };
    const restore = (onMutation = false) => {
      if (intent !== scrollIntent.current) {
        observer?.disconnect();
        return;
      }
      const scroll = scroller();
      if (!scroll) return finish();
      const saved = anchor.current;
      const targetMessage =
        target &&
        messages.find((message) =>
          message.sourceBlockIds?.includes(target.blockId),
        );
      if (targetMessage) {
        if (!jumpStarted) {
          const located = list.current?.scrollToMessage(
            targetMessage.id,
            undefined,
            target.searchMatch,
            undefined,
            target.passive,
          );
          // Keep edge loading paused while the list finishes the search jump.
          jumpStarted = Boolean(
            located && (target.searchMatch || target.passive),
          );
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
        // A regrouped tool row can change identity and height. Preserve a
        // surviving neighbour instead of centering and flashing a search hit.
        const shift =
          !child &&
          saved.position &&
          saved.position.rows[0]?.key === saved.rowKey
            ? readingRowDelta(scroll, saved.position.rows)
            : undefined;
        const delta =
          shift ??
          (row
            ? row.getBoundingClientRect().top -
              scroll.getBoundingClientRect().top -
              saved.offset
            : undefined);
        if (delta !== undefined) {
          const nextTop = scroll.scrollTop + delta;
          // A wheel event can land after the first correction. Stop when
          // only the scroll offset changed, but allow virtual rows to resize.
          if (
            restoredTop !== undefined &&
            scroll.scrollTop !== restoredTop &&
            Math.abs(nextTop - restoredTop) < 1
          ) {
            capture();
            return finish();
          }
          if (Math.abs(delta) >= 0.5) scroll.scrollTop = nextTop;
          restoredTop = scroll.scrollTop;
        }
      } else if (changedView) {
        scroll.scrollTop =
          entryDirection.current === 'newer' ? 0 : scroll.scrollHeight;
      }
      if (onMutation) return;
      capture();
      if (--remaining > 0) frame = requestAnimationFrame(() => restore());
      else finish();
    };
    // The virtualizer can reposition rows again after our layout effect.
    // A long prompt can also fold above the reader. Correct these commits
    // before paint, only during the bounded page restoration.
    const scroll = scroller();
    if (
      !target &&
      anchor.current?.position &&
      scroll &&
      typeof MutationObserver !== 'undefined'
    ) {
      observer = new MutationObserver(() => restore(true));
      observer.observe(scroll, {
        subtree: true,
        childList: true,
        attributeFilter: ['style', 'class'],
      });
    }
    restore();
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      restoring.current = false;
    };
  }, [messages, viewKey, historical, viewport.target, capture, rows, scroller]);

  const load = (direction: 'older' | 'newer', threshold = HISTORY_EDGE_PX) => {
    if (loadFrame.current !== undefined) return;
    const intent = scrollIntent.current;
    let remaining = 8;
    const loadWhenVisible = () => {
      loadFrame.current = undefined;
      if (intent !== scrollIntent.current) return;
      const scroll = scroller();
      if (!scroll || distanceToEdge(scroll, direction) >= threshold) return;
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
    const edge =
      direction ?? (scroll.scrollTop < HISTORY_EDGE_PX ? 'older' : 'newer');
    const boundary = viewport.range?.[edge];
    // Resolve a split turn before its last rows enter view. Only read ahead
    // on downward input, including pages we can re-open from a saved cursor.
    // Keep explicit range and live transitions at the original threshold.
    const threshold =
      direction === 'newer' &&
      boundary?.kind === 'loadable' &&
      (boundary.request.kind === 'cursor' ||
        (boundary.request.kind === 'gap' &&
          !boundary.request.beforeAnchor &&
          viewport.range &&
          'gapCursor' in viewport.range &&
          viewport.range.gapCursor))
        ? Math.max(HISTORY_EDGE_PX, scroll.clientHeight)
        : HISTORY_EDGE_PX;
    if (distanceToEdge(scroll, edge) >= threshold) return;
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
        undefined,
        true,
      );
    } else if (boundary?.kind === 'loadable' || boundary?.kind === 'cached')
      load(edge, threshold);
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

  const liveSession =
    !historical &&
    !props.loadingTranscript &&
    sessionId &&
    (!props.mcpAppSessionId || props.mcpAppSessionId === sessionId) &&
    sessionId === props.sourceSessionId &&
    sessionId === viewport.navigation.sessionId
      ? sessionId
      : undefined;
  const syncing = loading || props.catchingUp;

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
              visible={navigationVisible}
            />
          </div>
        </>
      )}
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        onWheelCapture={(event) => {
          if (!event.nativeEvent.composedPath().includes(event.currentTarget))
            return;
          handleScrollIntent();
          if (event.deltaY) loadAtEdge(event.deltaY < 0 ? 'older' : 'newer');
        }}
        onPointerDownCapture={(event) => {
          if (event.nativeEvent.composedPath().includes(event.currentTarget))
            handleScrollIntent();
        }}
        onKeyDownCapture={(event) => {
          if (
            event.nativeEvent.composedPath().includes(event.currentTarget) &&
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
          // Strip-compensated offset writes are not user scrolling; feeding
          // them to loadAtEdge would fetch an older page near the top.
          if (isProgrammaticScrollTarget(event.target as HTMLElement)) return;
          const current = capture();
          if (loading) anchor.current = current;
          loadAtEdge();
          scheduleFollow();
        }}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {(loading || viewport.error) && (
            <div className="absolute left-1/2 top-2 z-10 -translate-x-1/2 rounded-lg border bg-background px-3 py-1 text-xs text-muted-foreground">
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
          <SqlDraftSession.Provider value={syncing ? undefined : liveSession}>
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
                    sessionKey={historical ? viewport.viewKey : liveSessionKey}
                    liveSettlementRef={
                      historical ? undefined : liveSettlementRef
                    }
                    sessionHasAutofixPr={sessionHasAutofixPr}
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
                      historical ||
                      globalNavigation ||
                      props.hideSessionTimeline
                    }
                    {...(viewport.historical
                      ? {
                          frozenViewport: true,
                          historicalAnchor: anchor,
                          hasOlderHistory: false,
                          onLoadOlderHistory: undefined,
                          historyCapacityReached: false,
                          historyPaginationError: false,
                          loadingOlderHistory: false,
                          onCanScrollToBottomChange: undefined,
                          firstTurnMetrics: undefined,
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
          </SqlDraftSession.Provider>
          {liveSession && !props.hasOlderHistory && (
            <AcpResultShelf
              key={JSON.stringify([props.workspaceCwd, liveSession])}
              sessionId={liveSession}
              syncing={syncing}
              messages={messages}
              list={list}
            />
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
