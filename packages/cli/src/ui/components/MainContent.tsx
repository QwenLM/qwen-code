/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Static, type DOMElement } from 'ink';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import {
  isHistoryItemVisibleAfterRestore,
  StreamingState,
  ToolCallStatus,
} from '../types.js';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { ShowMoreLines } from './ShowMoreLines.js';
import { Notifications } from './Notifications.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useAppContext } from '../contexts/AppContext.js';
import { useThoughtExpanded } from '../contexts/ThoughtExpandedContext.js';
import { useToolDetailsExpanded } from '../contexts/ToolDetailsExpandedContext.js';
import {
  projectProcessHistory,
  type ProcessHistoryItem,
} from '../utils/process-history.js';
import { ProcessSummary } from './messages/ProcessSummary.js';
import type { ScrollActions } from '../contexts/ScrollContext.js';
import { AppHeader } from './AppHeader.js';
import { DebugModeNotification } from './DebugModeNotification.js';
import {
  countMarkdownSourceBlocks,
  type MarkdownSourceCopyIndexOffsets,
} from '../utils/MarkdownDisplay.js';
import { buildThoughtHeadIdMap } from '../utils/historyUtils.js';
import {
  ScrollableList,
  SCROLL_TO_ITEM_END,
  type ScrollableListRef,
} from './shared/ScrollableList.js';
import {
  TextSelectionController,
  type SelectionQuery,
} from '../selection/use-text-selection.js';
import { ContentMouseController } from '../context-menu/ContentMouseController.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import { measureElementPosition } from '../utils/measure-element-position.js';

// Limit LLM messages to a very high number of lines to mitigate performance
// issues in the worst case if we somehow get an enormous model response.
// This threshold is arbitrary but should be high enough to never impact normal
// usage.
const MAX_GEMINI_MESSAGE_LINES = 65536;

function isProcessExpanded(
  item: ProcessHistoryItem,
  expandedBatchIds: ReadonlySet<string>,
  expandedHeadIds: ReadonlySet<number>,
): boolean {
  return (
    expandedBatchIds.has(`process:${item.id}`) ||
    item.members.some(
      (member) =>
        ((member.type === 'gemini_thought' ||
          member.type === 'gemini_thought_content') &&
          expandedHeadIds.has(member.thoughtGroupId ?? member.id)) ||
        (member.type === 'tool_group' &&
          member.batchId !== undefined &&
          expandedBatchIds.has(member.batchId)),
    )
  );
}

function createEmptySourceCopyOffsets(): MarkdownSourceCopyIndexOffsets {
  return {
    codeBlockLanguageCounts: new Map<string, number>(),
    mathBlockCount: 0,
  };
}

function cloneSourceCopyOffsets(
  offsets: MarkdownSourceCopyIndexOffsets,
): MarkdownSourceCopyIndexOffsets {
  return {
    codeBlockLanguageCounts: new Map(offsets.codeBlockLanguageCounts),
    mathBlockCount: offsets.mathBlockCount,
  };
}

const MAX_SOURCE_BLOCK_COUNT_CACHE_ENTRIES = 1000;
const sourceBlockCountCache = new Map<
  string,
  ReturnType<typeof countMarkdownSourceBlocks>
>();

function getCachedMarkdownSourceBlockCounts(
  text: string,
): ReturnType<typeof countMarkdownSourceBlocks> {
  const cached = sourceBlockCountCache.get(text);
  if (cached !== undefined) {
    return cached;
  }
  const counts = countMarkdownSourceBlocks(text);
  if (sourceBlockCountCache.size >= MAX_SOURCE_BLOCK_COUNT_CACHE_ENTRIES) {
    const oldestKey = sourceBlockCountCache.keys().next().value;
    if (oldestKey !== undefined) {
      sourceBlockCountCache.delete(oldestKey);
    }
  }
  sourceBlockCountCache.set(text, counts);
  return counts;
}

function addSourceBlockCounts(
  offsets: MarkdownSourceCopyIndexOffsets,
  text: string,
) {
  const counts = getCachedMarkdownSourceBlockCounts(text);
  for (const [lang, count] of counts.codeBlockLanguageCounts) {
    const current = offsets.codeBlockLanguageCounts.get(lang) ?? 0;
    offsets.codeBlockLanguageCounts.set(lang, current + count);
  }
  offsets.mathBlockCount += counts.mathBlockCount;
}

// Issue #3899: Ink's <Static> renders all items synchronously on (re)mount.
// For long histories that's O(N) blocking work — bad on Ctrl+O which clears
// the terminal and forces a full remount. To keep input responsive, we
// progressively grow the slice of history fed to <Static> when the catch-up
// gap is large (initial mount of a resumed session, or post-Ctrl+O remount).
// Below the threshold the slice jumps to full length in one render so normal
// runtime appends are bit-identical to the previous behavior.
//
// TODO(#3899 follow-up): the thresholds below are unbenchmarked. Per-item
// render cost varies hugely (a one-line user message vs. thousands of lines
// of tool stdout), so an item-count budget over-yields for tiny items and
// under-yields for big ones. Consider switching to a *line-budget* per
// chunk once we have telemetry on actual render times.
const PROGRESSIVE_REPLAY_THRESHOLD = 100;
const PROGRESSIVE_REPLAY_CHUNK_SIZE = 50;

function initialReplayCount(length: number): number {
  return length <= PROGRESSIVE_REPLAY_THRESHOLD
    ? length
    : Math.min(PROGRESSIVE_REPLAY_CHUNK_SIZE, length);
}

// Memoized wrapper used only by the virtual scroll path. Prevents re-rendering
// stable completed items when unrelated UIState fields change during streaming.
const VirtualHistoryItem = memo(HistoryItemDisplay);

// Banner sentinel injected as the first virtual-scroll item so it scrolls with
// content instead of being pinned at the top (saves vertical space on small
// terminals).
type VpBannerItem = { type: 'vp-banner'; id: number };
type VpItem = HistoryItem | VpBannerItem | ProcessHistoryItem;
const VP_BANNER_ID = Number.MIN_SAFE_INTEGER;
const VP_BANNER_ITEM: VpBannerItem = { type: 'vp-banner', id: VP_BANNER_ID };

// Pure functions with no closure deps — defined outside the component so they
// are stable references and never trigger useMemo/useCallback invalidation.
const virtualKeyExtractor = (item: VpItem) =>
  item.type === 'vp-banner'
    ? 'vp-banner'
    : item.type === 'process'
      ? `process-${item.id}`
      : item.id >= 0
        ? `h-${item.id}`
        : `p-${-item.id - 1}`;
const virtualHeightCacheKey = (item: VpItem): string | undefined => {
  if (item.type === 'vp-banner' || item.type === 'process') return undefined;
  if (item.type === 'tool_group') {
    return item.batchId ? `tool_group:${item.batchId}` : undefined;
  }
  if (
    item.type === 'gemini' ||
    item.type === 'gemini_content' ||
    item.type === 'gemini_thought' ||
    item.type === 'gemini_thought_content' ||
    item.type === 'user'
  ) {
    const text = item.text;
    return `${item.type}:${text.length}:${text.slice(0, 48)}:${text.slice(-48)}`;
  }
  return undefined;
};
const virtualIsStaticItem = (item: VpItem) =>
  item.type === 'vp-banner' || item.id > 0;

function estimateVpItemHeight(item: VpItem | undefined, width: number): number {
  if (!item) return 3;
  if (item.type === 'vp-banner') return 10;
  if (item.type === 'process') return 2;
  if (
    item.type === 'gemini' ||
    item.type === 'gemini_content' ||
    item.type === 'user'
  ) {
    const wrapCols = Math.max(20, width - 6);
    const lines = item.text.split('\n');
    let rows = item.type === 'gemini' ? 1 : 0;
    for (const line of lines) {
      rows += Math.max(1, Math.ceil(Math.max(1, line.length) / wrapCols));
    }
    return rows;
  }
  if (
    item.type === 'gemini_thought' ||
    item.type === 'gemini_thought_content'
  ) {
    return item.type === 'gemini_thought' ? 2 : 0;
  }
  return 3;
}

interface MainContentProps {
  footerRef?: RefObject<DOMElement | null>;
  scrollActionsRef?: React.MutableRefObject<ScrollActions | null>;
  freezeViewport?: boolean;
  suggestionsOverlayOpen?: boolean;
}

export const MainContent = ({
  footerRef,
  scrollActionsRef,
  freezeViewport = false,
  suggestionsOverlayOpen = false,
}: MainContentProps) => {
  const { version } = useAppContext();
  const uiState = useUIState();
  const transcriptSessionId = uiState.historyManager.sessionId;
  const {
    allExpanded: fullDetail,
    expandedHeadIds,
    toggle: toggleThought,
  } = useThoughtExpanded();
  const { expandedBatchIds, toggleBatch } = useToolDetailsExpanded();
  const streamingState = uiState.streamingState;
  const streamingActiveRef = useRef(streamingState !== StreamingState.Idle);
  streamingActiveRef.current = streamingState !== StreamingState.Idle;
  const showScrollbar = uiState.showScrollbar ?? true;
  const {
    pendingHistoryItems,
    terminalWidth,
    mainAreaWidth,
    staticAreaMaxItemHeight,
    availableTerminalHeight,
    historyRemountKey,
  } = uiState;

  // Filter out items whose display is suppressed (e.g. /history collapse).
  const visibleHistory = useMemo(
    () => uiState.history.filter(isHistoryItemVisibleAfterRestore),
    [uiState.history],
  );

  // Virtual viewport path short-circuits below before any of the
  // <Static>-only machinery is needed. The offsets / progressive-replay
  // state still computes because it lives at the top of the component, but
  // useMemo keeps it cheap when nothing changes.
  const useVirtualScroll = uiState.useTerminalBuffer;
  const scrollRef = useRef<ScrollableListRef<VpItem>>(null);
  const selectionQueryRef = useRef<SelectionQuery | null>(null);
  const { menu: contextMenuOpen } = useContextMenu();

  // Expose the transcript's scroll controls to sibling components (e.g.
  // InputPrompt) so bare Up/Down keys can scroll the conversation in VP mode
  // when the input is empty. The ref is populated here but the
  // ScrollContext.Provider lives in DefaultAppLayout so it wraps both
  // MainContent and Composer.
  useEffect(() => {
    if (!scrollActionsRef) return;
    scrollActionsRef.current = {
      scrollBy: (delta: number) => scrollRef.current?.scrollBy(delta),
      hasScrollableTranscript: () => {
        const state = scrollRef.current?.getScrollState();
        // innerHeight is 0 until the viewport has been measured.
        return (
          !!state &&
          state.innerHeight > 0 &&
          state.scrollHeight > state.innerHeight
        );
      },
    };
    return () => {
      scrollActionsRef.current = null;
    };
  }, [scrollActionsRef]);

  const { historyItemsWithSourceCopyOffsets, pendingStartSourceCopyOffsets } =
    useMemo(() => {
      let runningOffsets = createEmptySourceCopyOffsets();

      const items = visibleHistory.map((item) => {
        if (item.type === 'gemini') {
          runningOffsets = createEmptySourceCopyOffsets();
          const offsets = cloneSourceCopyOffsets(runningOffsets);
          addSourceBlockCounts(runningOffsets, item.text);
          return { item, sourceCopyIndexOffsets: offsets };
        }

        if (item.type === 'gemini_content') {
          const offsets = cloneSourceCopyOffsets(runningOffsets);
          addSourceBlockCounts(runningOffsets, item.text);
          return { item, sourceCopyIndexOffsets: offsets };
        }

        // Steer items (sentToModel === false) are mid-turn injections, not turn
        // boundaries; don't reset code-block copy numbering on them.
        if (item.type === 'user' && item.sentToModel !== false) {
          runningOffsets = createEmptySourceCopyOffsets();
        }

        return { item, sourceCopyIndexOffsets: undefined };
      });

      return {
        historyItemsWithSourceCopyOffsets: items,
        pendingStartSourceCopyOffsets: cloneSourceCopyOffsets(runningOffsets),
      };
    }, [visibleHistory]);

  const pendingHistoryItemsWithSourceCopyOffsets = useMemo(() => {
    let runningOffsets = cloneSourceCopyOffsets(pendingStartSourceCopyOffsets);

    return pendingHistoryItems.map((item) => {
      // Stabilize the `id: 0` wrapper per pendingHistoryItems entry so memoized
      // HistoryItemDisplay and escapeAnsiCtrlCodes don't invalidate on unrelated
      // parent re-renders (e.g. typing or timer ticks).
      const displayItem: HistoryItem = { ...item, id: 0 };
      if (item.type === 'gemini') {
        runningOffsets = createEmptySourceCopyOffsets();
        const offsets = cloneSourceCopyOffsets(runningOffsets);
        addSourceBlockCounts(runningOffsets, item.text);
        return { item: displayItem, sourceCopyIndexOffsets: offsets };
      }

      if (item.type === 'gemini_content') {
        const offsets = cloneSourceCopyOffsets(runningOffsets);
        addSourceBlockCounts(runningOffsets, item.text);
        return { item: displayItem, sourceCopyIndexOffsets: offsets };
      }

      // Steer items (sentToModel === false) are mid-turn injections, not turn
      // boundaries; don't reset code-block copy numbering on them.
      if (item.type === 'user' && item.sentToModel !== false) {
        runningOffsets = createEmptySourceCopyOffsets();
      }

      return { item: displayItem, sourceCopyIndexOffsets: undefined };
    });
  }, [pendingHistoryItems, pendingStartSourceCopyOffsets]);

  // Progressive Static replay (issue #3899). `replayCount` is the number of
  // history items currently passed to <Static>. It catches up to
  // visibleHistory.length either in one shot (small lag) or chunk-by-chunk
  // through setImmediate (large lag, e.g., post-Ctrl+O remount of a 500-item
  // session).
  //
  // Note: source-copy offsets are computed across the FULL visibleHistory
  // above so each code block keeps its stable copy index even when only a
  // prefix is visible; we slice the post-offset array here.
  const [replayCount, setReplayCount] = useState(() =>
    initialReplayCount(visibleHistory.length),
  );
  const visibleHistoryLengthRef = useRef(visibleHistory.length);
  visibleHistoryLengthRef.current = visibleHistory.length;

  // The reset MUST happen during render (not in an effect): historyRemountKey
  // also drives the <Static> key below, and Ink remounts Static synchronously
  // on its first render with the new key. If we reset replayCount in a
  // useEffect, that first render would already feed the full history to the
  // new <Static> and we'd hit the freeze the PR is trying to avoid. The
  // canonical "store previous prop in state" pattern queues a re-render
  // that discards this one before commit, so <Static> never sees the
  // stale full slice. Refs alone won't work — they don't trigger a re-render.
  // See: https://react.dev/reference/react/useState#storing-information-from-previous-renders
  const [lastRemountKey, setLastRemountKey] = useState(historyRemountKey);
  if (lastRemountKey !== historyRemountKey) {
    setLastRemountKey(historyRemountKey);
    // VP path consumes the full `allVirtualItems` array and never reads
    // `replayCount` / `visibleHistoryItemsWithSourceCopyOffsets`. Skip the
    // chunked-replay reset for VP users so a Ctrl+O / model-change bump
    // doesn't trigger ~M/CHUNK_SIZE extra setImmediate-scheduled
    // re-renders (M = visibleHistory.length) that the VP path discards.
    if (!useVirtualScroll) {
      setReplayCount(initialReplayCount(visibleHistoryLengthRef.current));
    }
  }

  useEffect(() => {
    if (useVirtualScroll) return;
    if (replayCount >= visibleHistory.length) return;
    const remaining = visibleHistory.length - replayCount;
    if (remaining <= PROGRESSIVE_REPLAY_CHUNK_SIZE) {
      setReplayCount(visibleHistory.length);
      return;
    }
    const handle = setImmediate(() => {
      setReplayCount((c) =>
        Math.min(
          c + PROGRESSIVE_REPLAY_CHUNK_SIZE,
          visibleHistoryLengthRef.current,
        ),
      );
    });
    return () => clearImmediate(handle);
  }, [useVirtualScroll, replayCount, visibleHistory.length]);

  // Render the full list when the tail gap is small (≤ CHUNK_SIZE). This
  // covers the normal append path: a pending item finalizes, replayCount is
  // already close to the new length, so we skip one useless slice frame.
  // Without this, a just-finalized item could briefly disappear for one tick
  // because it is gone from pendingHistoryItems but not yet in the Static
  // slice. Chunked replay is still used for large remount gaps (Ctrl+O on a
  // long session) where the gap is >> CHUNK_SIZE.
  const visibleHistoryItemsWithSourceCopyOffsets =
    historyItemsWithSourceCopyOffsets.length - replayCount <=
    PROGRESSIVE_REPLAY_CHUNK_SIZE
      ? historyItemsWithSourceCopyOffsets
      : historyItemsWithSourceCopyOffsets.slice(0, replayCount);

  // Ink's <Static> slices `items.slice(index)` where `index` tracks the last
  // committed `items.length`. When in-memory history evicts older items from
  // the front (window cap) or middle (`compactOldItems`), `items.length` no
  // longer advances past `index`, which would silently drop newly appended
  // items. Detect any removal of previously-emitted items and bump an eviction
  // epoch so a fresh <Static> emits only items strictly newer than the last
  // committed ID without reprinting the header or earlier scrollback.
  const staticBaseKey = `${historyRemountKey}-${uiState.currentModel}`;
  const [staticEviction, setStaticEviction] = useState(() => ({
    baseKey: staticBaseKey,
    epoch: 0,
    watermarkId: -Infinity,
  }));
  const committedStaticRef = useRef({
    baseKey: staticBaseKey,
    epoch: 0,
    count: 0,
    maxId: -Infinity,
  });

  if (!useVirtualScroll && staticEviction.baseKey !== staticBaseKey) {
    setStaticEviction({
      baseKey: staticBaseKey,
      epoch: 0,
      watermarkId: -Infinity,
    });
  }

  const effectiveStaticEviction =
    staticEviction.baseKey === staticBaseKey
      ? staticEviction
      : { baseKey: staticBaseKey, epoch: 0, watermarkId: -Infinity };

  const staticHistoryItems =
    effectiveStaticEviction.epoch === 0
      ? visibleHistoryItemsWithSourceCopyOffsets
      : visibleHistoryItemsWithSourceCopyOffsets.filter(
          ({ item }) => item.id > effectiveStaticEviction.watermarkId,
        );

  if (
    !useVirtualScroll &&
    staticEviction.baseKey === staticBaseKey &&
    committedStaticRef.current.baseKey === staticBaseKey &&
    committedStaticRef.current.epoch === staticEviction.epoch &&
    committedStaticRef.current.count > 0
  ) {
    let newCount = 0;
    for (const { item } of staticHistoryItems) {
      if (item.id > committedStaticRef.current.maxId) {
        newCount++;
      }
    }
    if (
      staticHistoryItems.length <
      committedStaticRef.current.count + newCount
    ) {
      setStaticEviction({
        baseKey: staticBaseKey,
        epoch: staticEviction.epoch + 1,
        watermarkId: committedStaticRef.current.maxId,
      });
    }
  }

  useLayoutEffect(() => {
    if (useVirtualScroll) return;
    let maxId = effectiveStaticEviction.watermarkId;
    for (const { item } of staticHistoryItems) {
      if (item.id > maxId) {
        maxId = item.id;
      }
    }
    committedStaticRef.current = {
      baseKey: staticBaseKey,
      epoch: effectiveStaticEviction.epoch,
      count: staticHistoryItems.length,
      maxId,
    };
  }, [
    useVirtualScroll,
    staticBaseKey,
    effectiveStaticEviction.epoch,
    effectiveStaticEviction.watermarkId,
    staticHistoryItems,
  ]);

  // Combine completed history + live pending items for the virtualized list.
  // The banner sentinel is prepended so it scrolls with content (not pinned).
  // Pending items get negative IDs (-(i+1)) so renderItem can tell them apart.
  const allVirtualItems = useMemo((): VpItem[] => {
    const combined: HistoryItem[] = [
      ...visibleHistory,
      ...pendingHistoryItems.map((item, i) => ({ ...item, id: -(i + 1) })),
    ];
    // Collapse duplicate tool_group rows (#9420): the same in-flight batch
    // renders from both committed history and the live pending list between
    // the onComplete commit and the scheduler clearing its display state.
    // Continuation thought/content items can land between the copies, so
    // match across the whole list — never by adjacency — on the scheduler-
    // minted batchId stamped on both copies of one batch, and only when a
    // live pending counterpart exists (it keeps updating, so it wins).
    // callIds are NOT an identity (ids are re-minted after core-history
    // compaction and providers can reuse wire ids), so unrelated batches
    // whose callIds collide keep rendering. Groups without a batchId
    // (adapters) are never collapsed; restored-history ids are unique per
    // mount, so they can never match a live pending batch either.
    const livePendingBatchIds = new Set<string>();
    for (const item of pendingHistoryItems) {
      if (item.type === 'tool_group' && item.batchId !== undefined) {
        livePendingBatchIds.add(item.batchId);
      }
    }
    const dropped = new Set<HistoryItem>();
    const committedByBatchId = new Map<string, HistoryItem>();
    // Same batch twice within the pending list: keep the latest copy only.
    const keptPendingByBatchId = new Map<string, HistoryItem>();
    for (const item of combined) {
      if (
        item.type !== 'tool_group' ||
        item.batchId === undefined ||
        !livePendingBatchIds.has(item.batchId)
      ) {
        continue;
      }
      if (item.id > 0) {
        committedByBatchId.set(item.batchId, item);
      } else {
        const kept = keptPendingByBatchId.get(item.batchId);
        if (kept) dropped.add(kept);
        keptPendingByBatchId.set(item.batchId, item);
      }
    }
    for (const item of committedByBatchId.values()) dropped.add(item);
    const deduplicated = combined.filter((item) => !dropped.has(item));
    const projected = fullDetail
      ? deduplicated
      : projectProcessHistory(deduplicated).flatMap<
          HistoryItem | ProcessHistoryItem
        >((item) => {
          if (item.type !== 'process') return [item];
          return isProcessExpanded(item, expandedBatchIds, expandedHeadIds)
            ? [item, ...item.members]
            : [item];
        });
    return [VP_BANNER_ITEM, ...projected];
  }, [
    visibleHistory,
    pendingHistoryItems,
    fullDetail,
    expandedHeadIds,
    expandedBatchIds,
  ]);
  const expandedMembers = useMemo(
    () =>
      new Set<HistoryItem>(
        allVirtualItems.flatMap((item) =>
          item.type === 'process' &&
          isProcessExpanded(item, expandedBatchIds, expandedHeadIds)
            ? item.members
            : [],
        ),
      ),
    [allVirtualItems, expandedBatchIds, expandedHeadIds],
  );
  const allVirtualItemsRef = useRef(allVirtualItems);
  const terminalWidthRef = useRef(terminalWidth);
  terminalWidthRef.current = terminalWidth;
  const virtualEstimatedItemHeight = useCallback(
    (index: number) =>
      estimateVpItemHeight(
        allVirtualItemsRef.current[index],
        terminalWidthRef.current,
      ),
    [],
  );

  // Source-copy index offsets propagation. The legacy <Static> path threads
  // per-item offsets so `/copy mermaid N` / `/copy latex N` hints under each
  // diagram stay stable across continuation messages. Build lookup tables so
  // the VP renderItem can attach the same offsets without changing the
  // VirtualizedList API.
  //   - Static items: look up by HistoryItem reference (visibleHistory items
  //     are passed by ref, so identity-keyed lookup is stable).
  //   - Pending items: look up by pending-array index (the spread
  //     `{...item, id: -(i+1)}` creates a new object every render, so the
  //     index is the only stable handle).
  const sourceCopyOffsetsByHistoryItem = useMemo(() => {
    const map = new Map<
      HistoryItem | HistoryItemWithoutId,
      MarkdownSourceCopyIndexOffsets
    >();
    for (const {
      item,
      sourceCopyIndexOffsets,
    } of historyItemsWithSourceCopyOffsets) {
      if (sourceCopyIndexOffsets) {
        map.set(item, sourceCopyIndexOffsets);
      }
    }
    return map;
  }, [historyItemsWithSourceCopyOffsets]);

  const thoughtHeadIdByItem = useMemo(
    () => buildThoughtHeadIdMap(visibleHistory),
    [visibleHistory],
  );
  const thoughtHeadIdByItemRef = useRef(thoughtHeadIdByItem);
  thoughtHeadIdByItemRef.current = thoughtHeadIdByItem;

  const pendingSourceCopyOffsetsByIndex = useMemo(
    () =>
      pendingHistoryItemsWithSourceCopyOffsets.map(
        ({ sourceCopyIndexOffsets }) => sourceCopyIndexOffsets,
      ),
    [pendingHistoryItemsWithSourceCopyOffsets],
  );

  // Refs for streaming-only UI state (activePtyId, embeddedShellFocused,
  // isEditorDialogOpen) AND for pending source-copy offsets. Reading these
  // via refs inside `renderVirtualItem` keeps the callback identity stable
  // when they change mid-stream (a shell tool starts/stops, a new pending
  // chunk lands). Without the refs, every change would rebuild
  // `renderVirtualItem`, invalidate `VirtualizedList.renderedItems`'s
  // useMemo, and rebuild JSX for every visible item — defeating
  // `StaticRender`/`memo(HistoryItemDisplay)`'s skip. Pending items are
  // still correctly re-rendered because their `item` reference changes
  // per tick, so the per-item render is called fresh and reads the latest
  // ref values.
  const pendingStateRef = useRef({
    activePtyId: uiState.activePtyId,
    embeddedShellFocused: uiState.embeddedShellFocused,
    isEditorDialogOpen: uiState.isEditorDialogOpen,
  });
  pendingStateRef.current = {
    activePtyId: uiState.activePtyId,
    embeddedShellFocused: uiState.embeddedShellFocused,
    isEditorDialogOpen: uiState.isEditorDialogOpen,
  };
  const liveScrollContainerHeight = Math.max(0, availableTerminalHeight ?? 0);
  const frozenViewportRef = useRef<{
    items: VpItem[];
    scrollContainerHeight: number;
    hasPending: boolean;
    sourceCopyOffsetsByHistoryItem: typeof sourceCopyOffsetsByHistoryItem;
    terminalWidth: number;
    terminalHeight: number;
  } | null>(null);
  if (
    !freezeViewport ||
    !frozenViewportRef.current ||
    frozenViewportRef.current.terminalWidth !== terminalWidth ||
    frozenViewportRef.current.terminalHeight !== uiState.terminalHeight
  ) {
    frozenViewportRef.current = {
      items: allVirtualItems,
      scrollContainerHeight: liveScrollContainerHeight,
      hasPending: pendingHistoryItems.length > 0,
      sourceCopyOffsetsByHistoryItem,
      terminalWidth,
      terminalHeight: uiState.terminalHeight,
    };
  }
  const displayVirtualItems = freezeViewport
    ? frozenViewportRef.current.items
    : allVirtualItems;
  const displayScrollContainerHeight = freezeViewport
    ? frozenViewportRef.current.scrollContainerHeight
    : liveScrollContainerHeight;
  const displayHasPending = freezeViewport
    ? frozenViewportRef.current.hasPending
    : pendingHistoryItems.length > 0;
  const displaySourceCopyOffsets = freezeViewport
    ? frozenViewportRef.current.sourceCopyOffsetsByHistoryItem
    : sourceCopyOffsetsByHistoryItem;
  allVirtualItemsRef.current = displayVirtualItems;

  const pendingAvailableTerminalHeight =
    displayHasPending && uiState.constrainHeight
      ? displayScrollContainerHeight
      : undefined;
  const hasPendingPlainTextConfirmation = pendingHistoryItems.some(
    (item) =>
      item.type === 'tool_group' &&
      item.tools.some(
        (tool) =>
          tool.status === ToolCallStatus.Confirming &&
          tool.confirmationDetails?.type === 'info' &&
          tool.confirmationDetails.renderPromptAsPlainText === true,
      ),
  );
  const pendingSourceCopyOffsetsRef = useRef(pendingSourceCopyOffsetsByIndex);
  pendingSourceCopyOffsetsRef.current = pendingSourceCopyOffsetsByIndex;

  // Stable renderItem: deps shrink to inputs that legitimately change the
  // render output for a given item identity (terminalWidth, slashCommands,
  // static-history source-copy offsets).
  // Streaming-only state — including pending source-copy offsets — is read
  // from refs so callback identity is stable.
  const renderVirtualItem = useCallback(
    ({
      item,
      index,
      isInViewport,
    }: {
      item: VpItem;
      index: number;
      isInViewport: boolean;
    }) => {
      const prevVpItem =
        index > 0 ? allVirtualItemsRef.current[index - 1] : undefined;
      const followsBanner = prevVpItem?.type === 'vp-banner';
      const previousHistoryItem =
        prevVpItem &&
        prevVpItem.type !== 'vp-banner' &&
        prevVpItem.type !== 'process'
          ? prevVpItem
          : undefined;
      if (item.type === 'vp-banner') {
        return (
          <Box flexDirection="column">
            <AppHeader version={version} />
            <DebugModeNotification />
            <Notifications />
          </Box>
        );
      }
      if (item.type === 'process') {
        const expansionKey = `process:${item.id}`;
        const expanded = isProcessExpanded(
          item,
          expandedBatchIds,
          expandedHeadIds,
        );
        return (
          <ProcessSummary
            item={item}
            width={Math.max(1, terminalWidth - 4)}
            expanded={expanded}
            interactive={!uiState.dialogsVisible}
            justAbsorbed={streamingActiveRef.current}
            onToggle={() => {
              if (!expanded) {
                toggleBatch(expansionKey);
                return;
              }
              const batches = new Set([expansionKey]);
              const thoughts = new Set<number>();
              for (const member of item.members) {
                if (
                  member.type === 'tool_group' &&
                  member.batchId !== undefined
                ) {
                  batches.add(member.batchId);
                } else if (
                  member.type === 'gemini_thought' ||
                  member.type === 'gemini_thought_content'
                ) {
                  thoughts.add(member.thoughtGroupId ?? member.id);
                }
              }
              for (const id of batches) {
                if (expandedBatchIds.has(id)) toggleBatch(id);
              }
              for (const id of thoughts) {
                if (expandedHeadIds.has(id)) toggleThought(id);
              }
            }}
          />
        );
      }
      const isPending = item.id < 0;
      const sourceCopyIndexOffsets = isPending
        ? pendingSourceCopyOffsetsRef.current[-item.id - 1]
        : displaySourceCopyOffsets.get(item);
      if (isPending) {
        const ps = pendingStateRef.current;
        return (
          <VirtualHistoryItem
            terminalWidth={terminalWidth}
            mainAreaWidth={mainAreaWidth}
            availableTerminalHeight={pendingAvailableTerminalHeight}
            availableTerminalHeightLlm={
              uiState.constrainHeight ? MAX_GEMINI_MESSAGE_LINES : undefined
            }
            item={{ ...item, id: 0 }}
            previousItem={previousHistoryItem}
            followsBanner={followsBanner}
            isPending={true}
            isFocused={!ps.isEditorDialogOpen && !uiState.dialogsVisible}
            activeShellPtyId={ps.activePtyId}
            embeddedShellFocused={ps.embeddedShellFocused}
            commands={uiState.slashCommands}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            fullDetail={fullDetail}
          />
        );
      }
      return (
        <VirtualHistoryItem
          terminalWidth={terminalWidth}
          mainAreaWidth={mainAreaWidth}
          availableTerminalHeight={
            uiState.constrainHeight ? staticAreaMaxItemHeight : undefined
          }
          availableTerminalHeightLlm={
            uiState.constrainHeight ? MAX_GEMINI_MESSAGE_LINES : undefined
          }
          item={item}
          previousItem={previousHistoryItem}
          followsBanner={followsBanner}
          isPending={false}
          isFocused={!uiState.dialogsVisible}
          commands={uiState.slashCommands}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          thoughtHeadId={thoughtHeadIdByItemRef.current.get(item)}
          fullDetail={fullDetail}
          isProcessMember={expandedMembers.has(item)}
          modSessionId={transcriptSessionId}
          isInViewport={isInViewport}
        />
      );
    },
    [
      version,
      terminalWidth,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      uiState.slashCommands,
      displaySourceCopyOffsets,
      fullDetail,
      expandedMembers,
      expandedBatchIds,
      toggleBatch,
      expandedHeadIds,
      toggleThought,
      uiState.dialogsVisible,
      pendingAvailableTerminalHeight,
      uiState.constrainHeight,
      transcriptSessionId,
    ],
  );

  if (useVirtualScroll) {
    const scrollContainerHeight = displayScrollContainerHeight;
    // While the context menu is open it owns the pointer and keyboard: the
    // scroll list goes quiet so clicks/keys don't leak into the content under
    // the menu. The selection controller only PAUSES (it must keep the current
    // selection — the menu's Copy Selection offers it — and clearing it the
    // instant the menu opens would hide what is about to be copied).
    // While the /btw answer panel is open it owns keyboard and wheel
    // scrolling: it renders its own viewport in the bottom controls region, so
    // leaving this list subscribed too would scroll both surfaces on every
    // keypress and wheel tick. A pending answer has no viewport yet — the
    // panel only mounts its scroller once the answer arrives — so during that
    // window the transcript keeps the keys instead of nothing owning them.
    const btwPanelOwnsViewport =
      uiState.btwItem !== null && !uiState.btwItem.btw.isPending;
    const viewportInteractive =
      (!uiState.dialogsVisible ||
        uiState.confirmationRequest?.allowHistoryScroll === true) &&
      contextMenuOpen === null &&
      !btwPanelOwnsViewport &&
      !suggestionsOverlayOpen;

    return (
      <OverflowProvider>
        <ScrollableList
          ref={scrollRef}
          hasFocus={viewportInteractive}
          data={displayVirtualItems}
          renderItem={renderVirtualItem}
          estimatedItemHeight={virtualEstimatedItemHeight}
          keyExtractor={virtualKeyExtractor}
          heightCacheKey={virtualHeightCacheKey}
          initialScrollIndex={
            displayVirtualItems.length <= 1 ? 0 : SCROLL_TO_ITEM_END
          }
          isStaticItem={virtualIsStaticItem}
          containerHeight={scrollContainerHeight}
          measureAtFullHeight={hasPendingPlainTextConfirmation}
          showScrollbar={showScrollbar}
        />
        <TextSelectionController
          isActive={!uiState.dialogsVisible && !suggestionsOverlayOpen}
          eventsPaused={contextMenuOpen !== null}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          getAdditionalSelectableRects={() =>
            footerRef?.current
              ? [measureElementPosition(footerRef.current)]
              : []
          }
          getScrollState={() =>
            scrollRef.current?.getScrollState() ?? {
              scrollTop: 0,
              scrollHeight: 0,
              innerHeight: 0,
            }
          }
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
          selectionQueryRef={selectionQueryRef}
        />
        <ContentMouseController
          isActive={!uiState.dialogsVisible && !suggestionsOverlayOpen}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
          selectionQueryRef={selectionQueryRef}
        />
        <ShowMoreLines constrainHeight={uiState.constrainHeight} />
      </OverflowProvider>
    );
  }

  return (
    <>
      {/*
        renderMode is intentionally omitted here. AppContainer calls
        refreshStatic() when renderMode changes, which updates
        historyRemountKey; including both would remount Static twice.
      */}
      <Static
        key={
          effectiveStaticEviction.epoch === 0
            ? staticBaseKey
            : `${staticBaseKey}-${effectiveStaticEviction.epoch}`
        }
        items={[
          ...(effectiveStaticEviction.epoch === 0
            ? [
                <AppHeader key="app-header" version={version} />,
                <DebugModeNotification key="debug-notification" />,
                <Notifications key="notifications" />,
              ]
            : []),
          ...staticHistoryItems.map(
            ({ item: h, sourceCopyIndexOffsets }, idx) => (
              <HistoryItemDisplay
                terminalWidth={terminalWidth}
                mainAreaWidth={mainAreaWidth}
                availableTerminalHeight={staticAreaMaxItemHeight}
                availableTerminalHeightLlm={MAX_GEMINI_MESSAGE_LINES}
                key={h.id}
                item={h}
                previousItem={
                  idx > 0 ? staticHistoryItems[idx - 1]?.item : undefined
                }
                followsBanner={idx === 0 && effectiveStaticEviction.epoch === 0}
                isPending={false}
                commands={uiState.slashCommands}
                sourceCopyIndexOffsets={sourceCopyIndexOffsets}
                thoughtHeadId={thoughtHeadIdByItem.get(h)}
                fullDetail={fullDetail}
              />
            ),
          ),
        ]}
      >
        {(item) => item}
      </Static>
      <OverflowProvider>
        <Box flexDirection="column">
          {/*
            Hard Ink backstop on the live (non-<Static>) pending region. The
            estimator's source-line slice (MarkdownDisplay's fitPendingSlice) is
            the primary bound, but it is disabled whenever availableTerminalHeight
            is undefined — which is exactly what happens when constrainHeight is
            off (ctrl-s "show more lines"). A tall pending item (e.g. a long
            vertical-fallback table) then renders past the viewport, Ink cannot
            update incrementally and clears the terminal, redrawing from the top
            on every repaint — the "scroll-to-top lock". Capping this region at
            availableTerminalHeight (which already excludes the footer/controls)
            keeps its measured height within the viewport so Ink never trips that
            path. While constrained the estimator keeps content well under this,
            so the clamp is a no-op there and only engages on residual overflow.
            ShowMoreLines stays OUTSIDE the clamp; it only renders while
            constrained (so the clamp is inert) and must not be clipped.

            The clamp engages while constrained OR while the model is actively
            streaming (Responding) — i.e. the case that trips the scroll-to-top
            lock. It is deliberately dropped in "show more lines" mode
            (constrainHeight off) once streaming has settled to a static
            confirmation (WaitingForConfirmation): a tall edit/write_file diff
            preview must render every row so the user can scroll the terminal
            scrollback and review the full change before approving (#6809). A
            static confirmation is a single render, so it does not trip Ink's
            from-top full-redraw path the way a streaming table does.
          */}
          <Box
            flexDirection="column"
            flexShrink={0}
            maxHeight={
              uiState.constrainHeight ||
              streamingState === StreamingState.Responding
                ? availableTerminalHeight || undefined
                : undefined
            }
            overflow="hidden"
          >
            {pendingHistoryItemsWithSourceCopyOffsets.map(
              ({ item, sourceCopyIndexOffsets }, i) => (
                <HistoryItemDisplay
                  key={i}
                  availableTerminalHeight={
                    uiState.constrainHeight
                      ? availableTerminalHeight
                      : undefined
                  }
                  terminalWidth={terminalWidth}
                  mainAreaWidth={mainAreaWidth}
                  item={item}
                  isPending={true}
                  isFocused={!uiState.isEditorDialogOpen}
                  activeShellPtyId={uiState.activePtyId}
                  embeddedShellFocused={uiState.embeddedShellFocused}
                  sourceCopyIndexOffsets={sourceCopyIndexOffsets}
                  fullDetail={fullDetail}
                />
              ),
            )}
          </Box>
          <ShowMoreLines constrainHeight={uiState.constrainHeight} />
        </Box>
      </OverflowProvider>
    </>
  );
};
