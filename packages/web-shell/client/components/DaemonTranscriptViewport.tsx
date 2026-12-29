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
import { turnLabel } from '../daemon/session/turn-navigation-store';
import type { Message } from '../adapters/types';
import { useChatNavigationVisible } from '../hooks/useChatNavigationVisible';
import { useI18n } from '../i18n';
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
  readingLine,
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

// The virtualizer remounts its rows after a seek or a resize, and a
// measurement can land on that empty moment. Re-measure for a bounded
// number of frames afterwards: without it the follow state (and the
// pinned pill) would wait for an unrelated scroll to be recomputed.
const EMPTY_MEASURE_RETRIES = 10;
// The virtualizer also mounts its overscan rows a few frames after a seek
// settles; re-measure while the mounted row set is still changing so the
// late rows (the prompt row that feeds the pill's label) are not missed.
const ROW_SETTLE_RETRIES = 8;

// The prompt text of a user row by the shapes the transcript adapter emits:
// a plain prompt (attachment-only prompts keep an empty string), a `!cmd`
// shell prompt whose text lives in `command`, and a mid-turn insertion,
// which the adapter emits as a system message with its text in `content`.
const userText = (message: Message): string | undefined =>
  message.role === 'user'
    ? message.content
    : message.role === 'user_shell'
      ? message.command
      : message.role === 'system' &&
          message.source === 'mid_turn_message_injected'
        ? message.content
        : undefined;

const sameSourceBlockIds = (previous: Message, next: Message): boolean => {
  const before = previous.sourceBlockIds;
  const after = next.sourceBlockIds;
  if (before === after) return true;
  if (!before || !after || before.length !== after.length) return false;
  return before.every((id, index) => after[index] === id);
};

// The tail-rebuild predicates are module-level (not inline arrows in the
// render body) so they keep a stable identity across renders:
// useStableBlockMap re-runs its memo only when the messages or the key
// actually change, not on every identical re-render.
const turnOrdinalRebuilds = (previous: Message, next: Message): boolean =>
  !sameSourceBlockIds(previous, next);
const userTextRebuilds = (previous: Message, next: Message): boolean => {
  const text = userText(next);
  return (
    userText(previous) !== text ||
    (text !== undefined &&
      (previous.role !== next.role || !sameSourceBlockIds(previous, next)))
  );
};

interface BlockMapCache<V> {
  key: unknown;
  source: Message[];
  map: Map<string, V>;
}

// The streamed fast path hands a new array for the transcript on every chunk,
// replacing a single message: normally the tail, but
// projectStreamingTailMessages also rewinds past trailing mod_log/status rows
// to replace the streaming assistant message at a non-final index. Reusing
// the previous map when everything else is reference-equal keeps the Map (and
// every consumer keyed on its identity) stable across streamed renders, so
// follow scheduling and the scroller's ResizeObserver are not rewired on
// every chunk. The one differing message still goes through the caller's
// predicate: a changed sourceBlockIds or user text forces a rebuild.
function useStableBlockMap<V>(
  enabled: boolean,
  key: unknown,
  messages: Message[],
  rebuild: (source: Message[]) => Map<string, V>,
  tailRebuilds: (previous: Message, next: Message) => boolean,
): Map<string, V> | undefined {
  const cache = useRef<BlockMapCache<V> | undefined>(undefined);
  return useMemo(() => {
    if (!enabled) {
      cache.current = undefined;
      return undefined;
    }
    const previous = cache.current;
    let differing = -1;
    let multipleChanges = false;
    for (let index = 0; index < messages.length; index += 1) {
      if (previous?.source[index] === messages[index]) continue;
      if (differing !== -1) {
        multipleChanges = true;
        break;
      }
      differing = index;
    }
    const reusable =
      previous !== undefined &&
      previous.key === key &&
      !multipleChanges &&
      previous.source.length === messages.length &&
      (differing === -1 ||
        !tailRebuilds(previous.source[differing], messages[differing]));
    const map = reusable ? previous.map : rebuild(messages);
    cache.current = { key, source: messages, map };
    return map;
  }, [enabled, key, messages, rebuild, tailRebuilds]);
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
  // The prompt row of a long turn can leave the virtualizer's overscan, so the
  // mounted rows alone cannot say which turn they belong to.
  const rebuildTurnOrdinal = useCallback(
    (source: Message[]) => {
      const map = new Map<string, number>();
      let ordinal: number | undefined;
      for (const message of source) {
        const ids = message.sourceBlockIds ?? [];
        for (const id of ids) ordinal = blockOrdinal?.get(id) ?? ordinal;
        if (ordinal !== undefined) for (const id of ids) map.set(id, ordinal);
      }
      return map;
    },
    [blockOrdinal],
  );
  const turnOrdinal = useStableBlockMap(
    blockOrdinal !== undefined,
    blockOrdinal,
    messages,
    rebuildTurnOrdinal,
    turnOrdinalRebuilds,
  );
  // The virtualizer can evict a clarification while its answer remains
  // visible. Carry it forward only within the same turn. Keep the actual
  // prompt row distinct so output never counts as a visible prompt.
  const rebuildUserText = useCallback(
    (source: Message[]) => {
      const map = new Map<string, { text: string; inherited: boolean }>();
      let insertion: { text: string; inherited: boolean } | undefined;
      let ordinal: number | undefined;
      for (const message of source) {
        const text = userText(message);
        for (const id of message.sourceBlockIds ?? []) {
          const current = turnOrdinal?.get(id);
          if (current !== ordinal) insertion = undefined;
          ordinal = current;
          if (text !== undefined) {
            map.set(id, { text, inherited: false });
            insertion =
              message.role === 'system' && current !== undefined
                ? { text, inherited: true }
                : undefined;
          } else if (insertion) {
            map.set(id, insertion);
          }
        }
      }
      return map;
    },
    [turnOrdinal],
  );
  const userTextByBlock = useStableBlockMap(
    Boolean(pinnedPrompt && turnNavigation),
    turnOrdinal,
    messages,
    rebuildUserText,
    userTextRebuilds,
  );
  const [follow, setFollow] = useState<
    | (TurnFollowRange & {
        promptInView: boolean;
        lastUserText?: string;
      })
    | undefined
  >(undefined);
  const followFrame = useRef<number | undefined>(undefined);
  const emptyMeasureStreak = useRef(0);
  const lastRowSignature = useRef<string | undefined>(undefined);
  const settleStreak = useRef(0);
  const updateFollow = useCallback(() => {
    const scroll = scroller();
    if (
      !scroll ||
      !blockOrdinal ||
      !turnOrdinal ||
      !(navigationVisible || pinnedPrompt)
    ) {
      setFollow(undefined);
      return;
    }
    const rect = scroll.getBoundingClientRect();
    const domRows = rows();
    // The virtualizer mounts its overscan rows a few frames after a seek
    // settles, so the row set can still be changing when the last scroll
    // event's measurement runs. A signature change (count or end rows)
    // marks the set as unsettled; the caller reschedules a bounded number
    // of settle passes until it is stable.
    const rowSignature = `${domRows.length}:${
      domRows[0]?.dataset.sourceBlockIds ?? ''
    }:${domRows[domRows.length - 1]?.dataset.sourceBlockIds ?? ''}`;
    const rowsSettled = rowSignature === lastRowSignature.current;
    lastRowSignature.current = rowSignature;
    const measured = domRows.map((row) => {
      const ids = row.dataset.sourceBlockIds?.split(',') ?? [];
      let ordinal: number | undefined;
      for (const id of ids) {
        const mapped = turnOrdinal.get(id);
        if (mapped !== undefined && (ordinal === undefined || mapped < ordinal))
          ordinal = mapped;
      }
      const bounds = row.getBoundingClientRect();
      return {
        top: bounds.top,
        bottom: bounds.bottom,
        ordinal,
        // A turn's collapse and outputs rows carry its prompt's block id too.
        prompts: row.dataset.messageRowKey?.startsWith('msg:')
          ? ids.map((id) => blockOrdinal.get(id))
          : [],
        prompt:
          row.dataset.messageRowKey?.startsWith('msg:') && userTextByBlock
            ? ids
                .map((id) => userTextByBlock.get(id))
                .find((text) => text !== undefined)
            : undefined,
      };
    });
    // The virtualizer remounts its rows after a resize, a seek, or a
    // pagination catch-up; an empty measurement is transient, so keep the
    // previous follow instead of clearing it. Rows remounting fires no
    // scroll event, so re-measure for a bounded number of frames: a
    // settled transcript remounts within a few, and the streak stops the
    // loop once rows come back (or gives up on a genuinely empty list).
    if (measured.length === 0) {
      if (
        followFrame.current === undefined &&
        emptyMeasureStreak.current < EMPTY_MEASURE_RETRIES
      ) {
        emptyMeasureStreak.current += 1;
        followFrame.current = requestAnimationFrame(() => {
          followFrame.current = undefined;
          if (!restoring.current) updateFollowRef.current();
        });
      }
      return;
    }
    emptyMeasureStreak.current = 0;
    const range = followRangeFromRows(measured, rect.top, rect.bottom);
    // The label is the last user message (mid-turn insertions included) whose
    // row starts at or above the reading line — the same anchor the current
    // turn is measured at. Only the current turn's own user row may supply
    // the text, or a skipped prompt shape would print the previous turn's
    // prompt under this turn's number.
    const line = readingLine(rect.top, rect.bottom);
    const prompts = measured.filter(
      (row) => row.prompt && row.top <= line && row.ordinal === range?.current,
    );
    const lastUser =
      prompts.filter((row) => !row.prompt?.inherited).pop() ?? prompts.at(-1);
    const next = range && {
      ...range,
      promptInView:
        measured.some(
          (row) =>
            row.prompts.includes(range.current) &&
            row.bottom > rect.top &&
            row.top < rect.bottom,
        ) ||
        Boolean(
          lastUser &&
            !lastUser.prompt?.inherited &&
            lastUser.bottom > rect.top &&
            lastUser.top < rect.bottom,
        ),
      lastUserText: lastUser?.prompt?.text || undefined,
    };
    setFollow((previous) =>
      previous &&
      next &&
      previous.start === next.start &&
      previous.end === next.end &&
      previous.current === next.current &&
      previous.promptInView === next.promptInView &&
      previous.lastUserText === next.lastUserText
        ? previous
        : next,
    );
    // Re-measure for a bounded number of frames while the row set is still
    // settling: the late-mounted rows above the viewport (the prompt row
    // that feeds the label) would otherwise wait for an unrelated scroll.
    if (
      !rowsSettled &&
      followFrame.current === undefined &&
      settleStreak.current < ROW_SETTLE_RETRIES
    ) {
      settleStreak.current += 1;
      followFrame.current = requestAnimationFrame(() => {
        followFrame.current = undefined;
        if (!restoring.current) updateFollowRef.current();
      });
    } else {
      settleStreak.current = 0;
    }
  }, [
    scroller,
    rows,
    blockOrdinal,
    turnOrdinal,
    userTextByBlock,
    navigationVisible,
    pinnedPrompt,
  ]);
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
  }, [scheduleFollow, messages, blockOrdinal, updateFollow]);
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
    if (changedView) {
      anchor.current = undefined;
      // The navigation swapped views; clear the old view's follow so the
      // pill cannot paint its prompt over the new one until the restore
      // loop finishes and re-derives it.
      setFollow(undefined);
    }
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

  const pinnedLabel =
    pinnedPrompt && follow && !follow.promptInView
      ? (follow.lastUserText ?? turnLabel(viewport.navigation, follow.current))
      : undefined;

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
          {pinnedLabel && (
            <div
              className={`${styles.pinnedPrompt} ${
                loading || viewport.error ? styles.pinnedPromptLowered : ''
              }`}
              aria-hidden="true"
            >
              <div
                className={styles.pinnedPromptText}
                data-pinned-turn-prompt={follow?.current}
              >
                {pinnedLabel}
              </div>
            </div>
          )}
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
