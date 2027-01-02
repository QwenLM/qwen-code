/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transcript renderer for the OpenTUI backend (Batch 6): maps the folded
 * {@link LiveHistoryItem} list onto screen rows, reusing the ink-parity
 * helpers in messages.tsx (glyphs, colors, tail windows, todo/ansi rows) and
 * the native `<markdown>` renderable for assistant bodies.
 *
 * Every history kind renders something — a kind that fell through would be a
 * silent no-op, which the composition-root contract forbids.
 */

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ErrorInfo,
} from 'react';
import { useRenderer } from '@opentui/react';
import type { Renderable, ScrollBoxRenderable } from '@opentui/core';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { autoApprovalToneColor } from '../auto-approval-color.js';
import { C, SYNTAX, SYNTAX_DIM, type Palette } from './theme.js';
import {
  AnsiRows,
  TOOL_CARD_DESCRIPTION_ROWS,
  TodoRows,
  assistantMessageMeta,
  capToolCardDescription,
  hiddenLinesLabel,
  hiddenTailLinesLabel,
  isExpandableConfirmationType,
  maxHistoryItemRows,
  pendingCardMaxRows,
  selectionProps,
  STATUS_INDICATOR_WIDTH,
  tailWindow,
  thinkingMeta,
  toolCardDescription,
  toolCardName,
  toolCardSummarySuffix,
  toolCardText,
  toolStatusMeta,
  truncateResultDisplayChars,
  userMessageMeta,
} from './messages.js';
import {
  describeGoalCard,
  describeLegacyGoalCard,
  type GoalCardColor,
  type LiveGoalLegacyData,
  type LiveHistoryItem,
  type LiveThinkingItem,
  type LiveToolItem,
  type LiveArenaSessionItem,
  type LiveWarningItem,
} from './live-session-model.js';
import { renderDiffBody } from './diff-render.js';
import {
  ESTIMATED_FIRST_ITEM_ROWS,
  ESTIMATED_ITEM_ROWS,
  computeTranscriptWindow,
  itemOffsets,
  type TranscriptWindow,
} from './transcript-window.js';
import { assistantMarkdownForRender } from './markdown-heal.js';
import { wrappedRows } from './dialogs-core.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  ModAssistantMessageInput,
  ModThinkingInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { useModRow } from '../hooks/use-mod-row.js';
import { OpenTuiErrorBoundary } from './opentui-error-boundary.js';
import { formatInlineToolArgsJson } from '../components/messages/ToolMessage.js';
import {
  getCachedStringWidth,
  sanitizeTerminalText,
  truncateToWidth,
} from '../utils/textUtils.js';
import {
  getSystemNoticeGroup,
  isSameContextFileSet,
  parseSystemNotice,
  summarizeStartupWarning,
} from '../utils/system-notice.js';
import { getCompressionStatusText } from '../utils/compression-text.js';
import { ICON } from '../constants.js';
import { formatClockTime, formatDuration } from '../utils/formatters.js';
import { getArenaStatusLabel } from '../utils/displayUtils.js';
import {
  autoApprovalGroupDisplay,
  autoApprovalReservesRow,
  autoApprovalReviewDelayMs,
  useClampedAutoApproval,
  type AutoApprovalDisplay,
} from './auto-approval-ui.js';
import { ToolCallStatus, type ArenaAgentCardData } from '../types.js';
import { isHistoryItemVisibleAfterRestore } from '../types.js';
import { t } from '../../i18n/index.js';
import {
  buildToolSummary,
  isCollapsibleTool,
  isSubagentToolEntry,
} from '../utils/tool-group-summary.js';

/** ink HistoryItemDisplay picks between two hints by whether the card is
 *  clickable; `ui.mouseTracking: false` hands the pointer back to the
 *  terminal, so only the key hint is offered. */
function expandHint(clickable: boolean): string {
  return clickable ? 'click to expand' : 'ctrl+o to expand';
}

function autoApprovalColorForPalette(
  tone: AutoApprovalDisplay['tone'],
): string {
  return autoApprovalToneColor(tone, {
    green: C.green,
    yellow: C.yellow,
    red: C.red,
    secondary: C.secondary ?? C.dim,
  });
}

/** Keys, not colours: `C` is mutated in place when the theme is applied,
 *  which happens after this module is imported. */
const GOAL_COLOR_KEY = {
  accent: 'accent',
  warning: 'yellow',
  error: 'red',
  success: 'green',
  secondary: 'dim',
} as const satisfies Record<GoalCardColor, keyof Palette>;

function goalColor(color: GoalCardColor): string {
  return C[GOAL_COLOR_KEY[color]];
}

export interface TranscriptViewProps {
  screenReader?: boolean;
  items: readonly LiveHistoryItem[];
  /** Width budget for ANSI grids / wrapping (defaults to a safe 80). */
  availableWidth?: number;
  /** Terminal height; per-item row caps follow ink staticAreaMaxItemHeight. */
  availableTerminalHeight?: number;
  /** ink's app-wide ctrl+O toggle: forces every committed thought open. */
  thoughtsExpanded?: boolean;
  /** `ui.showToolCallArgs`: ink draws each call's raw arguments on their own
   * line under the card header. */
  showToolCallArgs?: boolean;
  /** `output.showTimestamps`: ink stamps `[HH:MM:SS]` above each assistant row. */
  showTimestamps?: boolean;
  /** `ui.showToolCallDetails`: false collapses every tool card to its header
   * plus an expand hint, the way ink's CollapsibleToolGroupMessage does. */
  showToolCallDetails?: boolean;
  /** `ui.mouseTracking`: false means the renderer takes no pointer events, so
   * the expand hints must not offer a click. */
  mouseTracking?: boolean;
  /** The call whose confirmation is on screen. ink's trailing marker points at
   * the call the user can answer, and only the waiting queue knows which that
   * is: a PreToolUse `ask` hook re-arms an already approved call by appending it
   * *behind* another waiting call, while its card goes back to pending in place,
   * so transcript order and queue order disagree. */
  awaitingCallId?: string;
  activeShellCallId?: string;
  focusedShellCallId?: string;
  /**
   * Which end of the transcript is on screen before the first frame reports a
   * real scroll position. The app shell pins its scroll region to the bottom,
   * so it wants the tail; the session preview is a clipped, non-scrolling pane
   * that reads from the first turn down.
   */
  initialAnchor?: 'top' | 'bottom';
  /**
   * The main transcript's Mod rows: the config whose Mods may rewrite a
   * complete reply block, and the session the items belong to. Left out by
   * the session preview.
   */
  modRows?: { config: Config; sessionId: string };
  /** Working directory for compact relative labels in system notices. */
  workingDirectory?: string;
  /** Execute a slash command clicked inside an interactive system notice. */
  onRunCommand?: (command: string) => void;
  /** Context file paths already visible in the top banner (dedupes unchanged notices). */
  bannerContextFiles?: readonly string[];
}

/** ink HistoryItemDisplay getHistoryItemMarginTop: conversation turns and the
 * arena cards get a blank row above them; distinct system notice categories
 * also separate with one blank row so status events never glue into a wall. */
function itemMarginTop(
  item: LiveHistoryItem,
  previousItem?: LiveHistoryItem,
): number {
  if (item.kind === 'info') {
    if (!previousItem) return 0;
    const group = getSystemNoticeGroup(item.text);
    if (previousItem.kind === 'info') {
      return getSystemNoticeGroup(previousItem.text) !== group ? 1 : 0;
    }
    if (previousItem.kind === 'warning') {
      return group === 'update' ? 0 : 1;
    }
    if (previousItem.kind === 'user') {
      return 0;
    }
    return 1;
  }
  switch (item.kind) {
    case 'user':
    case 'assistant':
    case 'thinking':
    case 'user-shell':
    case 'arena-agent':
    case 'arena-session':
      return 1;
    default:
      return 0;
  }
}

/** Stands in for "pinned to the last row" before the first frame reports a
 *  real offset; `computeTranscriptWindow` clamps it to the bottom. */
const ANCHOR_BOTTOM = Number.MAX_SAFE_INTEGER;

/** The range row the screen-reader transcript paints below its last item. */
function historyRangeText(start: string, end: string, total: string): string {
  return t('History items {{start}}-{{end}} of {{total}}', {
    start,
    end,
    total,
  });
}

const transcriptLogger = createDebugLogger('OPEN_TUI_TRANSCRIPT');

/**
 * The whole point of a per-item boundary: @opentui/react's own root boundary
 * answers a render error with a red `text` fallback that calls `jsxDEV`, which
 * the bundled CLI does not provide, so the fallback throws too and React
 * unmounts the entire root, leaving a blank screen with no message. An item
 * that renders nothing costs one row of transcript and keeps the banner, the
 * composer and the exit path alive.
 */
function renderNothing(): null {
  return null;
}

function logItemFailure(
  error: Error,
  item: LiveHistoryItem,
  info: ErrorInfo,
): void {
  transcriptLogger.error(
    `[TRANSCRIPT_ITEM_ERROR] kind=${item.kind} id=${item.id} ` +
      `${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
  );
}

function findScrollHost(node: Renderable | null): ScrollBoxRenderable | null {
  for (
    let cur: Renderable | null = node;
    cur;
    cur = cur.parent as Renderable | null
  ) {
    const host = cur as unknown as Partial<ScrollBoxRenderable>;
    if (
      typeof host.scrollTop === 'number' &&
      host.content &&
      host.viewport &&
      host.verticalScrollBar
    ) {
      return cur as unknown as ScrollBoxRenderable;
    }
  }
  return null;
}

function sameWindow(
  a: TranscriptWindow,
  b: TranscriptWindow,
  screenReader: boolean,
): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.topPad === b.topPad &&
    a.bottomPad === b.bottomPad &&
    // Only the screen-reader announcement reads the span, so comparing it in
    // graphical mode re-renders the mounted slice on scroll steps that leave
    // the mount itself unchanged.
    (!screenReader ||
      (a.visibleStart === b.visibleStart && a.visibleEnd === b.visibleEnd))
  );
}

/** The model's own item identity, and the one `findToolIndex` uses: a subagent
 *  call mints a tool card and a task card from one call id, so `id` alone is
 *  not unique among live items and two of them would share one height slot. */
function itemKey(item: LiveHistoryItem): string {
  return `${item.kind}:${item.id}${item.kind === 'tool' && item.renderId ? `:${item.renderId}` : ''}`;
}

interface MountedNode {
  item: LiveHistoryItem;
  node: Renderable;
}

interface ThoughtVisibility {
  visible: ReadonlySet<ModThinkingInput>;
  register: (input: ModThinkingInput) => () => void;
}

/** The rows Yoga laid out, or `undefined` for a node not laid out yet.
 *  `Renderable.height` is clamped to at least one row, so reading it back would
 *  charge a row to an item that paints nothing — which `renderNothing` and a
 *  hidden goal card both are. Reading Yoga instead is what ink's own
 *  virtualized list does (`VirtualizedList.tsx`, `getComputedHeight()`). */
function laidOutRows(node: Renderable): number | undefined {
  if (!(node.height > 0)) return undefined;
  const { yogaNode } = node as unknown as {
    yogaNode: { getComputedHeight(): number };
  };
  return yogaNode.getComputedHeight();
}

/**
 * Row-budgeted windowing: only the items near the viewport are mounted, and
 * spacers stand in for the rest so the scroll geometry still spans the whole
 * transcript. See ./transcript-window.ts for why mounting everything blanks the
 * screen on a long session.
 *
 * Two signals, because they fire at the two moments that matter. The scroll
 * bar's `change` event is emitted synchronously as the position moves, before
 * the renderer paints, so an absolute jump — a track click or a thumb drag,
 * which can land anywhere in the transcript — still gets a window that covers
 * it in the same frame. The renderer's `frame` event fires after layout, which
 * is the only moment an item's real row count can be read. Both recompute the
 * window; only the frame measures. Idle costs nothing: neither event fires.
 */
function useTranscriptWindow(
  items: readonly LiveHistoryItem[],
  availableTerminalHeight: number,
  initialAnchor: 'top' | 'bottom',
  trackThinkingVisibility: boolean,
  screenReader: boolean,
  trailingRows: number,
) {
  const renderer = useRenderer();
  const rootRef = useRef<Renderable | null>(null);
  /** Measured rows per item identity, kept after the item scrolls out of the
   *  window so an estimate is never re-applied to something already measured. A
   *  resize does not clear it: the mounted items are re-measured on the next
   *  frame, and dropping the whole table would renumber every row offset
   *  underneath a scroll position that is itself counted in rows. */
  const heightsRef = useRef(new Map<string, number>());
  /** The laid-out node per mounted item identity, written by the item's own ref
   *  callback and dropped when it unmounts. Measuring through this rather than
   *  through the root's child list keeps the JSX child order out of the
   *  arithmetic — the spacers and the error boundary already have to sit
   *  exactly where they do for that order to name an item. */
  const nodesRef = useRef(new Map<string, MountedNode>());
  /** Rows the table charged each item an upward window move pulled in above the
   *  viewport, keyed by identity and dropped once the item is measured. Keyed by
   *  identity rather than index because `task-end` splices the task card out by
   *  index, shifting every index above it. The top spacer is short by whatever
   *  these turn out to cost. */
  const enteredRef = useRef(new Map<string, number>());
  const offsetsRef = useRef<number[]>([0]);
  const itemsRef = useRef(items);
  const trailingRowsRef = useRef(trailingRows);
  const mountedRef = useRef<TranscriptWindow>({
    start: 0,
    end: 0,
    topPad: 0,
    bottomPad: 0,
    visibleStart: 0,
    visibleEnd: 0,
  });
  /** `rows: 0` means no scroll host has reported a viewport yet, so the height
   *  prop is the fallback — read every render, which keeps a host-less pane
   *  (the session preview) in step across a resize. */
  const scrollRef = useRef({
    top: initialAnchor === 'bottom' ? ANCHOR_BOTTOM : 0,
    rows: 0,
  });
  const [revision, setRevision] = useState(0);
  const expandedThoughts = useRef(new Map<string, ModThinkingInput>());
  const [visibleThoughts, setVisibleThoughts] = useState<
    ReadonlySet<ModThinkingInput>
  >(() => new Set());
  const registerThought = useCallback(
    (input: ModThinkingInput) => {
      const expanded = expandedThoughts.current;
      expanded.set(input.requestId, input);
      renderer?.requestRender();
      return () => {
        if (expanded.get(input.requestId) === input)
          expanded.delete(input.requestId);
      };
    },
    [renderer],
  );

  const offsets = useMemo(() => {
    const measured = heightsRef.current;
    return itemOffsets(
      items.map(
        (item, index) =>
          measured.get(itemKey(item)) ??
          (index === 0 ? ESTIMATED_FIRST_ITEM_ROWS : ESTIMATED_ITEM_ROWS),
      ),
    );
    // Measured heights live in a ref that the frame handler mutates, so
    // `revision` is what tells this memo one of them changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, revision]);

  itemsRef.current = items;
  offsetsRef.current = offsets;
  trailingRowsRef.current = trailingRows;

  const win = computeTranscriptWindow({
    itemCount: items.length,
    offsets,
    scrollTop: scrollRef.current.top,
    viewportRows: scrollRef.current.rows || availableTerminalHeight,
    trailingRows,
  });
  // Recorded here rather than in the frame handler: the render body is what
  // mounts a window, so it is also what can say which items the move pulled in
  // above the viewport.
  const pulledIn = enteredRef.current;
  const painted = mountedRef.current;
  if (win.end > painted.start && win.start < painted.end) {
    // These were spacer rows charged at whatever the table said, which for an
    // item that was never mounted is the estimate. What they turn out to cost
    // is settled on the frame that measures them.
    for (let index = win.start; index < painted.start; index++) {
      const key = itemKey(items[index]);
      // An identity the previous commit already mounted is not a pull-in: its
      // rows are painted, not charged to a spacer. Skipping it is what keeps a
      // `task-end` splice above the window — which shifts the index space this
      // loop walks — from charging items that never left the screen.
      if (nodesRef.current.has(key) || pulledIn.has(key)) continue;
      pulledIn.set(key, (offsets[index + 1] ?? 0) - (offsets[index] ?? 0));
    }
  } else {
    // A jump lands somewhere the painted state says nothing about, so there is
    // no reading position to carry over and nothing left to settle.
    pulledIn.clear();
  }
  mountedRef.current = win;

  useEffect(() => {
    if (!renderer?.on) return;
    let bar: ScrollBoxRenderable['verticalScrollBar'] | null = null;

    const locate = () => {
      const root = rootRef.current;
      if (!root) return null;
      const host = findScrollHost(root);
      return host ? { root, host } : null;
    };

    /** Samples the host's real position for the render body to read back, and
     *  reports whether it implies a window other than the mounted one. */
    const syncWindow = (root: Renderable, host: ScrollBoxRenderable) => {
      // `y` is absolute, so the difference is the offset inside the scroll
      // content and cancels the translation the scroll position applies.
      const top =
        Math.round(host.scrollTop) - Math.round(root.y - host.content.y);
      const rows = Math.max(1, Math.round(host.viewport.height));
      scrollRef.current = { top, rows };
      // Compared against the painted window rather than adopted here: the
      // render body is what mounts a window, so it is also what records which
      // items the move pulled in.
      const next = computeTranscriptWindow({
        itemCount: itemsRef.current.length,
        offsets: offsetsRef.current,
        scrollTop: top,
        viewportRows: rows,
        trailingRows: trailingRowsRef.current,
      });
      return !sameWindow(next, mountedRef.current, screenReader);
    };

    // The mounted window includes overscan. Use the laid-out rows to decide
    // which thoughts may start a Mod render, even when scrolling leaves the
    // mounted window unchanged.
    const syncVisibleThoughts = (
      host: ScrollBoxRenderable,
      afterLayout: boolean,
    ) => {
      if (!trackThinkingVisibility) return;
      const top = host.viewport.y;
      const bottom = top + (laidOutRows(host.viewport) ?? 0);
      const next = new Set<ModThinkingInput>();
      if (bottom > top) {
        for (const { item, node } of nodesRef.current.values()) {
          if (item.kind !== 'thinking') continue;
          const input = expandedThoughts.current.get(item.id);
          if (!input) continue;
          const height = laidOutRows(node) ?? 0;
          if (height > 0 && node.y < bottom && node.y + height > top) {
            next.add(input);
          }
        }
      }
      setVisibleThoughts((previous) => {
        // A scrollbar change can use the previous layout to withdraw rows.
        // Only a frame can confirm that a newly expanded row is visible.
        const visible = afterLayout
          ? next
          : new Set([...previous].filter((input) => next.has(input)));
        return previous.size === visible.size &&
          [...visible].every((input) => previous.has(input))
          ? previous
          : visible;
      });
    };

    const onScroll = () => {
      const found = locate();
      if (!found) return;
      if (syncWindow(found.root, found.host)) setRevision((value) => value + 1);
      syncVisibleThoughts(found.host, false);
    };

    const onFrame = () => {
      const root = rootRef.current;
      if (!root) return;

      const measured = heightsRef.current;
      const entered = enteredRef.current;
      let revised = false;
      let owed = 0;
      const currentItems = itemsRef.current;
      const indexByKey = new Map<string, number>();
      for (let i = 0; i < currentItems.length; i++) {
        indexByKey.set(itemKey(currentItems[i]!), i);
      }
      for (const { item, node } of nodesRef.current.values()) {
        const laidOut = laidOutRows(node);
        if (laidOut === undefined) continue;
        const key = itemKey(item);
        const itemIndex = indexByKey.get(key) ?? -1;
        const prevItem =
          itemIndex > 0 ? currentItems[itemIndex - 1] : undefined;
        const rows = Math.round(laidOut) + itemMarginTop(item, prevItem);
        // Consumed on every measurement, not only the first: a height recorded
        // before the item left the window can go stale while it is unmounted (a
        // resize, or ctrl+O flipping every card at once), so what says the
        // spacer above the reader was charged wrong is the charge itself.
        const charged = entered.get(key);
        if (charged !== undefined) {
          entered.delete(key);
          // The spacer rows this item replaced, minus the rows it paints.
          owed += charged - rows;
        }
        const known = measured.get(key);
        if (known === rows) continue;
        measured.set(key, rows);
        revised = true;
      }

      // Measuring needs only the root; the settlement and the window sync need
      // a host. Splitting them is what lets the session preview — which mounts
      // outside the shell's scrollbox, so `findScrollHost` never matches —
      // record real heights instead of staying sized from estimates for its
      // whole life.
      const found = locate();
      let changed = revised;
      if (found) {
        const { host } = found;
        if (bar !== host.verticalScrollBar) {
          bar?.off('change', onScroll);
          bar = host.verticalScrollBar;
          bar.on('change', onScroll);
        }
        if (owed !== 0) {
          // Measuring an item that was already mounted owes nothing: it is
          // painted at the height just read, and both spacers come from offsets
          // a change inside the window leaves alone. An item the window pulled
          // in above the viewport is different — the spacer rows it replaced
          // were charged at the estimate, which is the only number that exists
          // before it is laid out, so the table under it shrank by the
          // difference and the reader is now that many rows away from the
          // content they were on. Settling it into the scroll position is what
          // makes a three-row wheel tick travel three rows over one-row turns
          // instead of one. See Decision 5.
          const rows = Math.max(1, Math.round(host.viewport.height));
          const tail = Math.max(0, host.scrollHeight - rows);
          const from = Math.round(host.scrollTop);
          const to = Math.max(0, from - owed);
          // The setter recomputes `_hasManualScroll` from wherever the write
          // lands, and a position one row off the tail takes the shell's bottom
          // pin off for the rest of the session — that was R1-4. Settle only
          // where the reader's own scrolling has already gone, and never onto
          // the tail, so the write cannot change what the pin is doing.
          if (from < tail && to < tail) host.scrollTop = to;
        }
        changed = syncWindow(found.root, host) || changed;
        syncVisibleThoughts(host, true);
      }
      if (changed) setRevision((value) => value + 1);
    };

    renderer.on('frame', onFrame);
    return () => {
      renderer.off('frame', onFrame);
      bar?.off('change', onScroll);
    };
  }, [renderer, trackThinkingVisibility, screenReader]);

  const thoughtVisibility = useMemo<ThoughtVisibility>(
    () => ({
      visible: visibleThoughts,
      register: registerThought,
    }),
    [visibleThoughts, registerThought],
  );
  return { rootRef, nodesRef, win, thoughtVisibility };
}

type ToolPresentationRow = Extract<LiveHistoryItem, { kind: 'tool' }>;

type CompactToolPresentation = ToolPresentationRow & {
  compactToolSummary?: string;
  compactApprovalCalls?: ReadonlyArray<{
    autoApproval?: ToolPresentationRow['autoApproval'];
  }>;
};

function projectCompactToolGroups(
  items: readonly LiveHistoryItem[],
  fullDetail: boolean,
  showToolCallArgs: boolean,
  showToolCallDetails: boolean,
): readonly LiveHistoryItem[] {
  if (fullDetail || !showToolCallDetails) return items;
  const projected: LiveHistoryItem[] = [];
  for (let index = 0; index < items.length; ) {
    const first = items[index];
    const group = first.canonicalHistoryItem;
    if (first.kind !== 'tool' || group?.type !== 'tool_group') {
      projected.push(first);
      index++;
      continue;
    }
    const rows: ToolPresentationRow[] = [];
    let end = index;
    while (end < items.length) {
      const row = items[end];
      if (row.kind !== 'tool' || row.canonicalHistoryItem?.id !== group.id)
        break;
      rows.push(row);
      end++;
    }
    const completeGroup =
      rows.length === group.tools.length &&
      rows.every((row, position) => row.id === group.tools[position].callId);
    const forceIndividual =
      group.isUserInitiated ||
      group.tools.some(
        (tool) => isSubagentToolEntry(tool) || tool.ptyId !== undefined,
      ) ||
      (group.memoryReadCount ?? 0) > 0 ||
      (group.memoryWriteCount ?? 0) > 0 ||
      rows.some(
        (row) => !row.done || row.confirm === 'pending' || row.canonicalPending,
      ) ||
      group.tools.some(
        (tool) =>
          tool.status !== ToolCallStatus.Success &&
          tool.status !== ToolCallStatus.Canceled,
      ) ||
      (showToolCallArgs &&
        group.tools.some(
          (tool) => tool.args != null && Object.keys(tool.args).length > 0,
        ));
    const compact = group.tools.filter(
      (tool) =>
        tool.status === ToolCallStatus.Success &&
        isCollapsibleTool(tool.name) &&
        !tool.images?.length &&
        !tool.omittedImageCount,
    );
    if (!completeGroup || forceIndividual || compact.length === 0) {
      projected.push(...rows);
      index = end;
      continue;
    }
    const compactIds = new Set(compact.map((tool) => tool.callId));
    const compactRows = rows.filter((row) => compactIds.has(row.id));
    const summaryRow = compactRows[0];
    const presentation: CompactToolPresentation = {
      ...summaryRow,
      autoApproval:
        compactRows.length === 1 ? summaryRow.autoApproval : undefined,
      compactApprovalCalls:
        compactRows.length > 1
          ? compactRows.map(({ autoApproval }) => ({ autoApproval }))
          : undefined,
      renderId: `${summaryRow.renderId ?? summaryRow.id}:compact-${group.id}`,
      compactToolSummary: buildToolSummary(compact, false),
    };
    projected.push(presentation);
    projected.push(...rows.filter((row) => !compactIds.has(row.id)));
    index = end;
  }
  return projected;
}

export function OpenTuiTranscriptView({
  screenReader = false,
  items,
  availableWidth = 80,
  availableTerminalHeight = 24,
  thoughtsExpanded = false,
  showToolCallArgs = false,
  showTimestamps = false,
  showToolCallDetails = true,
  mouseTracking = true,
  awaitingCallId,
  activeShellCallId,
  focusedShellCallId,
  initialAnchor = 'bottom',
  modRows,
  workingDirectory,
  onRunCommand,
  bannerContextFiles,
}: TranscriptViewProps) {
  const visibleItems = useMemo(
    () =>
      screenReader
        ? items.filter(
            (item) =>
              !item.canonicalOnly && isHistoryItemVisibleAfterRestore(item),
          )
        : projectCompactToolGroups(
            items.filter(
              (item) =>
                !item.canonicalOnly && isHistoryItemVisibleAfterRestore(item),
            ),
            thoughtsExpanded,
            showToolCallArgs,
            showToolCallDetails,
          ),
    [
      items,
      thoughtsExpanded,
      showToolCallArgs,
      showToolCallDetails,
      screenReader,
    ],
  );
  const maxRows = maxHistoryItemRows(availableTerminalHeight);
  const awaitingItem =
    awaitingCallId === undefined
      ? undefined
      : visibleItems.findLast(
          (item) =>
            item.kind === 'tool' &&
            item.confirm === 'pending' &&
            !item.done &&
            item.id === awaitingCallId,
        );
  const helpText = t(
    'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.',
  );
  // The range and help rows share the scroll content the sticky pin rests at
  // the end of, so the bottom clamp pays for the rows they actually paint at
  // the content budget. The range row's own numbers come out of the window, so
  // its widest form — every number as wide as the total — pays for its wrap.
  const total = String(visibleItems.length);
  const trailingRows =
    screenReader && visibleItems.length > 0
      ? wrappedRows(historyRangeText(total, total, total), availableWidth) +
        wrappedRows(helpText, availableWidth)
      : 0;
  const { rootRef, nodesRef, win, thoughtVisibility } = useTranscriptWindow(
    visibleItems,
    availableTerminalHeight,
    initialAnchor,
    modRows !== undefined,
    screenReader,
    trailingRows,
  );
  return (
    <box
      flexDirection="column"
      marginLeft={2}
      marginRight={2}
      ref={(el) => {
        rootRef.current = el as Renderable | null;
      }}
    >
      <box height={win.topPad} flexShrink={0} />
      {visibleItems.slice(win.start, win.end).map((item, sliceIdx) => {
        const key = itemKey(item);
        const globalIdx = win.start + sliceIdx;
        const prevItem =
          globalIdx > 0 ? visibleItems[globalIdx - 1] : undefined;
        return (
          <box
            key={key}
            id={screenReader ? `screen-reader-item-${key}` : undefined}
            flexDirection="column"
            marginTop={itemMarginTop(item, prevItem)}
            ref={(el) => {
              if (el) {
                nodesRef.current.set(key, { item, node: el as Renderable });
              } else {
                nodesRef.current.delete(key);
              }
            }}
          >
            <OpenTuiErrorBoundary
              fallback={renderNothing}
              onError={(error, info) => logItemFailure(error, item, info)}
            >
              <MemoTranscriptItem
                item={item}
                maxRows={maxRows}
                terminalHeight={availableTerminalHeight}
                width={availableWidth}
                thoughtsExpanded={thoughtsExpanded}
                thoughtVisibility={thoughtVisibility}
                showToolCallArgs={showToolCallArgs}
                showTimestamps={showTimestamps}
                showToolCallDetails={showToolCallDetails}
                mouseTracking={mouseTracking}
                awaitingApproval={item === awaitingItem}
                modRows={modRows}
                screenReader={screenReader}
                workingDirectory={workingDirectory}
                onRunCommand={onRunCommand}
                bannerContextFiles={bannerContextFiles}
                shellFocus={
                  item.kind === 'tool' &&
                  !item.done &&
                  item.id === activeShellCallId
                    ? item.id === focusedShellCallId
                      ? 'focused'
                      : 'available'
                    : undefined
                }
              />
            </OpenTuiErrorBoundary>
          </box>
        );
      })}
      <box height={win.bottomPad} flexShrink={0} />
      {screenReader && visibleItems.length > 0 && (
        <>
          <text id="screen-reader-history-window">
            {historyRangeText(
              String(win.visibleStart + 1),
              String(win.visibleEnd),
              total,
            )}
          </text>
          <text id="screen-reader-history-help">{helpText}</text>
        </>
      )}
    </box>
  );
}

const MemoTranscriptItem = memo(TranscriptItem);

function TranscriptItem({
  item,
  maxRows,
  terminalHeight,
  width,
  thoughtsExpanded,
  thoughtVisibility,
  showToolCallArgs,
  showTimestamps,
  showToolCallDetails,
  mouseTracking,
  awaitingApproval,
  shellFocus,
  modRows,
  screenReader,
  workingDirectory,
  onRunCommand,
  bannerContextFiles,
}: {
  item: LiveHistoryItem;
  maxRows: number;
  terminalHeight: number;
  width: number;
  thoughtsExpanded: boolean;
  thoughtVisibility: ThoughtVisibility;
  showToolCallArgs: boolean;
  showTimestamps: boolean;
  showToolCallDetails: boolean;
  mouseTracking: boolean;
  awaitingApproval: boolean;
  shellFocus?: 'available' | 'focused';
  modRows?: TranscriptViewProps['modRows'];
  screenReader?: boolean;
  workingDirectory?: string;
  onRunCommand?: (command: string) => void;
  bannerContextFiles?: readonly string[];
}) {
  switch (item.kind) {
    case 'user':
      return <UserRow text={item.text} />;
    case 'assistant':
      return (
        <AssistantRow
          id={item.id}
          text={item.text}
          streaming={item.streaming}
          timestamp={showTimestamps ? item.timestamp : undefined}
          isFirstOfReply={item.canonicalHistoryItem?.type !== 'gemini_content'}
          modRows={modRows}
        />
      );
    case 'thinking':
      return (
        <ThinkingRow
          item={item}
          allExpanded={thoughtsExpanded}
          mouseTracking={mouseTracking}
          modRows={modRows}
          thoughtVisibility={thoughtVisibility}
        />
      );
    case 'tool':
      return (
        <ToolCard
          item={item}
          maxRows={maxRows}
          terminalHeight={terminalHeight}
          width={width}
          fullDetail={thoughtsExpanded}
          showToolCallArgs={showToolCallArgs}
          showToolCallDetails={showToolCallDetails}
          mouseTracking={mouseTracking}
          awaitingApproval={awaitingApproval}
          shellFocus={shellFocus}
        />
      );
    case 'task':
      return <TaskCard item={item} />;
    case 'image':
      return (
        <text fg={C.dim} {...selectionProps()}>
          {`[inline image: ${item.mimeType}]`}
        </text>
      );
    case 'compaction':
      return <CompactionRow compression={item.compression} />;
    case 'info':
      return (
        <InfoRow
          text={item.text}
          presentation={item.presentation}
          screenReader={screenReader}
          workingDirectory={workingDirectory}
          onRunCommand={onRunCommand}
          bannerContextFiles={bannerContextFiles}
        />
      );
    case 'error':
      return (
        <ErrorRow
          text={
            item.text ===
            'Your login credentials are no longer valid. Run /auth to sign in again.'
              ? t(item.text)
              : item.text
          }
          hint={item.hint}
        />
      );
    case 'warning':
      return (
        <WarningRow
          text={item.text}
          presentation={item.presentation}
          screenReader={screenReader}
        />
      );
    case 'retry':
      return (
        <RetryRows
          message={item.message}
          attempt={item.attempt}
          maxRetries={item.maxRetries}
          delayMs={item.delayMs}
          startedAt={item.startedAt}
        />
      );
    case 'stop-hook':
      return <StopHookRow message={item.message} />;
    case 'goal':
      return <GoalCard item={item} />;
    case 'away-recap':
      return <AwayRecapRow text={item.text} />;
    case 'user-shell':
      return <UserShellRow text={item.text} />;
    case 'advisor':
      return <AdvisorRow text={item.text} model={item.model} />;
    case 'arena-agent':
      return <ArenaAgentRow agent={item.agent} />;
    case 'arena-session':
      return <ArenaSessionRow item={item} />;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

function UserRow({ text }: { text: string }) {
  const meta = userMessageMeta();
  const userBarBg = C.text === '' ? undefined : C.bg ? '#F1F1F4' : '#222226';
  return (
    <box flexDirection="column" marginBottom={1}>
      <box
        flexDirection="row"
        paddingLeft={1}
        paddingRight={1}
        backgroundColor={userBarBg}
      >
        {/* A trailing space in the glyph's own text node is squeezed out as soon
            as the sibling needs the full width, so the gap is structural. */}
        <box width={STATUS_INDICATOR_WIDTH} flexShrink={0}>
          <text fg={meta.color}>{meta.glyph}</text>
        </box>
        <box flexGrow={1} flexShrink={1}>
          <text fg={C.text} {...selectionProps()}>
            {sanitizeTerminalText(text)}
          </text>
        </box>
      </box>
    </box>
  );
}

function AssistantRow({
  id,
  text,
  streaming,
  timestamp,
  isFirstOfReply,
  modRows,
}: {
  id: string;
  text: string;
  streaming: boolean;
  timestamp?: number;
  isFirstOfReply: boolean;
  modRows?: TranscriptViewProps['modRows'];
}) {
  const meta = assistantMessageMeta();
  // The Mods can rewrite how a complete, nonblank block is drawn. The item
  // keeps its original text.
  const modInput = useMemo<ModAssistantMessageInput | undefined>(
    () =>
      modRows && !streaming && text.trim().length > 0
        ? {
            surface: 'terminal',
            component: 'AssistantMessage',
            requestId: id,
            props: { text, isFirstOfReply },
          }
        : undefined,
    [modRows, streaming, id, text, isFirstOfReply],
  );
  const modProps = useModRow(modRows?.config, modRows?.sessionId, modInput);
  const content = sanitizeTerminalText(
    assistantMarkdownForRender(modProps?.text ?? text, streaming),
  );
  // The two shapes differ, and `output.showTimestamps` is a setting the dialog
  // can flip mid-session: without keys the stamped branch's second child would
  // reuse the unstamped one's and keep the flexGrow it was given (Decision 11).
  const row = (
    <box key="bare" flexDirection="row">
      {meta.glyph ? (
        <box width={STATUS_INDICATOR_WIDTH}>
          <text fg={meta.color}>{meta.glyph}</text>
        </box>
      ) : null}
      <box flexGrow={1}>
        <markdown
          content={content}
          syntaxStyle={SYNTAX}
          fg={C.markdownFg}
          streaming={streaming}
        />
      </box>
    </box>
  );
  if (timestamp === undefined) return row;
  return (
    <box key="stamped" flexDirection="column">
      <text fg={C.dim}>{formatClockTime(timestamp)}</text>
      {row}
    </box>
  );
}

function InfoRow({
  text,
  presentation,
  screenReader,
  workingDirectory,
  onRunCommand,
  bannerContextFiles,
}: {
  text: string;
  presentation?: string;
  screenReader?: boolean;
  workingDirectory?: string;
  onRunCommand?: (command: string) => void;
  bannerContextFiles?: readonly string[];
}) {
  const [dismissed, setDismissed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [contextHovered, setContextHovered] = useState(false);
  const [actionHovered, setActionHovered] = useState(false);
  const [dismissHovered, setDismissHovered] = useState(false);

  if (dismissed) return null;

  if (presentation === 'subscription-success') {
    return (
      <box flexDirection="column">
        {text.split('\n').map((line, index) =>
          index < 2 ? (
            <box key={index} flexDirection="row">
              <text fg={C.green} flexShrink={0}>
                {'✓ '}
              </text>
              <text fg={C.text} {...selectionProps()}>
                {sanitizeTerminalText(line.slice(2))}
              </text>
            </box>
          ) : (
            <box key={index} paddingLeft={2}>
              <text fg={C.dim} {...selectionProps()}>
                {sanitizeTerminalText(line.trimStart())}
              </text>
            </box>
          ),
        )}
      </box>
    );
  }

  if (screenReader) {
    return (
      <box>
        <text fg={C.secondary ?? C.dim} {...selectionProps()}>
          {sanitizeTerminalText(text)}
        </text>
      </box>
    );
  }

  const parsed = parseSystemNotice(text, workingDirectory);

  if (parsed.kind === 'context-files') {
    if (
      bannerContextFiles &&
      isSameContextFileSet(parsed.files, bannerContextFiles)
    ) {
      return null;
    }
    const summary = parsed.shortLabels.join(' · ');
    return (
      <box flexDirection="column">
        <box
          flexDirection="row"
          backgroundColor={contextHovered ? C.hover : undefined}
          onMouseOver={() => setContextHovered(true)}
          onMouseOut={() => setContextHovered(false)}
          onMouseUp={() => setExpanded((v) => !v)}
        >
          <box width={8} flexShrink={0}>
            <text fg={C.dim}>context</text>
          </box>
          <box flexShrink={1}>
            <text
              fg={contextHovered ? C.text : (C.secondary ?? C.dim)}
              wrapMode="none"
              {...selectionProps()}
            >
              {sanitizeTerminalText(summary)}
            </text>
          </box>
          <text fg={contextHovered ? C.accent : C.dim} flexShrink={0}>
            {expanded ? '  ▾' : '  ▸'}
          </text>
        </box>
        {expanded &&
          parsed.files.map((filePath) => (
            <box key={filePath} paddingLeft={8}>
              <text fg={C.dim} {...selectionProps()}>
                {sanitizeTerminalText(filePath)}
              </text>
            </box>
          ))}
      </box>
    );
  }

  if (parsed.kind === 'model-switch') {
    const detailRows: Array<{ label: string; value: string }> = [];
    if (parsed.baseUrl) {
      detailRows.push({ label: 'Base URL', value: parsed.baseUrl });
    }
    if (parsed.apiKey) {
      detailRows.push({ label: 'API key', value: parsed.apiKey });
    }
    const hasDetails = detailRows.length > 0;
    const providerMeta = [
      parsed.authType,
      parsed.provider ? `(${parsed.provider})` : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    const runtimeLabel = parsed.isRuntime ? 'runtime ' : '';

    return (
      <box flexDirection="column">
        <box
          flexDirection="row"
          backgroundColor={hasDetails && contextHovered ? C.hover : undefined}
          onMouseOver={hasDetails ? () => setContextHovered(true) : undefined}
          onMouseOut={hasDetails ? () => setContextHovered(false) : undefined}
          onMouseUp={hasDetails ? () => setExpanded((v) => !v) : undefined}
        >
          <box width={8} flexShrink={0}>
            <text fg={C.dim}>model</text>
          </box>
          <box flexShrink={1} flexDirection="row">
            <text fg={C.secondary ?? C.dim} wrapMode="none">
              {`Switched to ${runtimeLabel}`}
            </text>
            <text fg={C.text} wrapMode="none" {...selectionProps()}>
              {sanitizeTerminalText(parsed.model)}
            </text>
            {parsed.scopeSuffix ? (
              <text fg={C.dim} wrapMode="none">
                {` ${sanitizeTerminalText(parsed.scopeSuffix)}`}
              </text>
            ) : null}
            {providerMeta ? (
              <text fg={C.dim} wrapMode="none">
                {` · ${sanitizeTerminalText(providerMeta)}`}
              </text>
            ) : null}
          </box>
          {hasDetails ? (
            <text fg={contextHovered ? C.accent : C.dim} flexShrink={0}>
              {expanded ? '   ▾' : '   ▸'}
            </text>
          ) : null}
        </box>
        {expanded &&
          detailRows.map((row) => (
            <box key={row.label} paddingLeft={8} flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.dim}>{row.label}</text>
              </box>
              <box flexShrink={1}>
                <text
                  fg={C.secondary ?? C.dim}
                  wrapMode="none"
                  {...selectionProps()}
                >
                  {sanitizeTerminalText(row.value)}
                </text>
              </box>
            </box>
          ))}
      </box>
    );
  }

  if (parsed.kind === 'app-update') {
    const summaryText = parsed.actionHint
      ? `${parsed.summary} (${parsed.actionHint})`
      : parsed.summary;
    return (
      <box flexDirection="row">
        <box width={8} flexShrink={0}>
          <text fg={C.yellow}>update</text>
        </box>
        <box flexShrink={1}>
          <text fg={C.secondary ?? C.dim} wrapMode="none" {...selectionProps()}>
            {sanitizeTerminalText(summaryText)}
          </text>
        </box>
        {parsed.command ? (
          <>
            <text flexShrink={0}>{'   '}</text>
            <box
              flexShrink={0}
              backgroundColor={actionHovered ? C.hover : undefined}
              onMouseOver={() => setActionHovered(true)}
              onMouseOut={() => setActionHovered(false)}
              onMouseUp={() => onRunCommand?.(parsed.command!)}
            >
              <text
                fg={actionHovered ? C.text : C.accent}
                attributes={actionHovered ? 8 : 0}
              >
                {parsed.command}
              </text>
            </box>
          </>
        ) : null}
        <text flexShrink={0}>{'   '}</text>
        <box
          flexShrink={0}
          backgroundColor={dismissHovered ? C.hover : undefined}
          onMouseOver={() => setDismissHovered(true)}
          onMouseOut={() => setDismissHovered(false)}
          onMouseUp={() => setDismissed(true)}
        >
          <text fg={dismissHovered ? C.text : C.dim}>×</text>
        </box>
      </box>
    );
  }

  if (parsed.kind === 'extension-update' || parsed.kind === 'command-notice') {
    const tag = parsed.kind === 'extension-update' ? 'update' : parsed.tag;
    const tagColor = parsed.kind === 'extension-update' ? C.yellow : C.accent;
    const summary =
      parsed.kind === 'extension-update' ? parsed.summary : parsed.body;
    return (
      <box flexDirection="row">
        <box width={8} flexShrink={0}>
          <text fg={tagColor}>{tag}</text>
        </box>
        <box flexShrink={1}>
          <text fg={C.secondary ?? C.dim} wrapMode="none" {...selectionProps()}>
            {sanitizeTerminalText(summary)}
          </text>
        </box>
        <text flexShrink={0}>{'   '}</text>
        <box
          flexShrink={0}
          backgroundColor={actionHovered ? C.hover : undefined}
          onMouseOver={() => setActionHovered(true)}
          onMouseOut={() => setActionHovered(false)}
          onMouseUp={() => onRunCommand?.(parsed.command)}
        >
          <text
            fg={actionHovered ? C.text : C.accent}
            attributes={actionHovered ? 8 : 0}
          >
            {parsed.command}
          </text>
        </box>
        <text flexShrink={0}>{'   '}</text>
        <box
          flexShrink={0}
          backgroundColor={dismissHovered ? C.hover : undefined}
          onMouseOver={() => setDismissHovered(true)}
          onMouseOut={() => setDismissHovered(false)}
          onMouseUp={() => setDismissed(true)}
        >
          <text fg={dismissHovered ? C.text : C.dim}>×</text>
        </box>
      </box>
    );
  }

  if (parsed.kind === 'tagged-info') {
    return (
      <box flexDirection="row">
        <box width={8} flexShrink={0}>
          <text fg={C.dim}>{parsed.tag}</text>
        </box>
        <box flexGrow={1} flexShrink={1}>
          <text fg={C.secondary ?? C.dim} {...selectionProps()}>
            {sanitizeTerminalText(parsed.body)}
          </text>
        </box>
      </box>
    );
  }

  // Multi-line command reports render naturally at the standard 2-col baseline
  // without squeezing the body into the 8-col status tag gutter.
  if (text.trim().includes('\n')) {
    const reportLines = text.split('\n');
    const firstNonEmpty = reportLines.findIndex((line) => line.trim() !== '');
    const hasHeading =
      firstNonEmpty >= 0 &&
      !reportLines[firstNonEmpty]!.startsWith(' ') &&
      reportLines[firstNonEmpty]!.trim().length <= 80;
    return (
      <box flexDirection="column">
        {reportLines.map((line, idx) =>
          idx === firstNonEmpty && hasHeading ? (
            <text key={idx} fg={C.text} attributes={1} {...selectionProps()}>
              {sanitizeTerminalText(line)}
            </text>
          ) : (
            <text key={idx} fg={C.secondary ?? C.dim} {...selectionProps()}>
              {sanitizeTerminalText(line)}
            </text>
          ),
        )}
      </box>
    );
  }

  return (
    <box flexDirection="row">
      <box width={8} flexShrink={0}>
        <text fg={C.dim}>info</text>
      </box>
      <box flexGrow={1} flexShrink={1}>
        <text fg={C.secondary ?? C.dim} {...selectionProps()}>
          {sanitizeTerminalText(text)}
        </text>
      </box>
    </box>
  );
}

function WarningRow({
  text,
  presentation,
  screenReader,
}: {
  text: string;
  presentation?: LiveWarningItem['presentation'];
  screenReader?: boolean;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [rowHovered, setRowHovered] = useState(false);
  const [dismissHovered, setDismissHovered] = useState(false);

  if (dismissed) return null;

  if (screenReader) {
    return (
      <box>
        <text fg={C.yellow} {...selectionProps()}>
          {sanitizeTerminalText(text)}
        </text>
      </box>
    );
  }

  if (presentation !== 'startup-warning') {
    const body = sanitizeTerminalText(text);
    return (
      <box flexDirection="row">
        {body.startsWith('✕') ? null : (
          <text fg={C.yellow} flexShrink={0}>{`${ICON.TRIANGLE} `}</text>
        )}
        <text fg={C.yellow} {...selectionProps()}>
          {body}
        </text>
      </box>
    );
  }

  const { summary, hasMore } = summarizeStartupWarning(text);
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <box
          flexDirection="row"
          flexGrow={1}
          flexShrink={1}
          backgroundColor={rowHovered && hasMore ? C.hover : undefined}
          onMouseOver={() => {
            if (hasMore) setRowHovered(true);
          }}
          onMouseOut={() => setRowHovered(false)}
          onMouseUp={() => {
            if (hasMore) setExpanded((v) => !v);
          }}
        >
          <box width={8} flexShrink={0}>
            <text fg={C.yellow}>warn</text>
          </box>
          <box flexShrink={1}>
            <text
              fg={rowHovered && hasMore ? C.text : (C.secondary ?? C.dim)}
              wrapMode="none"
              {...selectionProps()}
            >
              {sanitizeTerminalText(summary)}
            </text>
          </box>
          {hasMore ? (
            <text fg={rowHovered ? C.accent : C.dim} flexShrink={0}>
              {expanded ? '  ▾' : '  ▸'}
            </text>
          ) : null}
        </box>
        <text flexShrink={0}>{'   '}</text>
        <box
          flexShrink={0}
          backgroundColor={dismissHovered ? C.hover : undefined}
          onMouseOver={() => setDismissHovered(true)}
          onMouseOut={() => setDismissHovered(false)}
          onMouseUp={() => setDismissed(true)}
        >
          <text fg={dismissHovered ? C.text : C.dim}>×</text>
        </box>
      </box>
      {expanded && hasMore ? (
        <box paddingLeft={8}>
          <text fg={C.dim} {...selectionProps()}>
            {sanitizeTerminalText(text)}
          </text>
        </box>
      ) : null}
    </box>
  );
}

function ThinkingRow({
  item,
  allExpanded,
  mouseTracking,
  modRows,
  thoughtVisibility: { register, visible },
}: {
  item: LiveThinkingItem;
  allExpanded: boolean;
  mouseTracking: boolean;
  modRows?: TranscriptViewProps['modRows'];
  thoughtVisibility: ThoughtVisibility;
}) {
  const renderer = useRenderer();
  const [clickedOpen, setClickedOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  // ink resolves a thought as the global ctrl+O toggle or its own clicked-open
  // head id, so switching the global back off leaves a hand-opened thought open.
  const expanded = allExpanded || clickedOpen;
  // A live thought has no stamped duration yet; ink re-derives the elapsed
  // time on every render so the pending label carries it.
  const durationMs =
    item.durationMs ??
    (item.startedAt === undefined ? undefined : Date.now() - item.startedAt);
  const meta = thinkingMeta(item.done, expanded, durationMs, mouseTracking);
  const text = item.text.trimEnd();
  // The Mods can rewrite how a complete, expanded block is drawn. The item
  // keeps its original text. Ctrl+O needs a fresh visibility sample even
  // when a clicked-open thought stays expanded, since its neighbors can grow.
  const modInput = useMemo<ModThinkingInput | undefined>(
    () =>
      modRows && item.done && (allExpanded || clickedOpen) && text.trim()
        ? {
            surface: 'terminal',
            component: 'Thinking',
            requestId: item.id,
            props: { text },
          }
        : undefined,
    [modRows, item.done, item.id, allExpanded, clickedOpen, text],
  );
  useLayoutEffect(
    () => (modInput ? register(modInput) : undefined),
    [modInput, register],
  );
  const modProps = useModRow(
    modRows?.config,
    modRows?.sessionId,
    modInput,
    modInput !== undefined && visible.has(modInput),
  );
  const body = modProps?.text ?? text;
  return (
    <box
      flexDirection="column"
      onMouseOver={() => {
        if (item.done) setHovered(true);
      }}
      onMouseOut={() => setHovered(false)}
      onMouseDown={(event?: { button?: number; x?: number; y?: number }) => {
        if (!item.done) return;
        if (event && event.button !== undefined && event.button !== 0) {
          pressRef.current = null;
          return;
        }
        pressRef.current =
          event && typeof event.x === 'number' && typeof event.y === 'number'
            ? { x: event.x, y: event.y }
            : { x: -1, y: -1 };
      }}
      onMouseUp={(event?: {
        button?: number;
        x?: number;
        y?: number;
        isDragging?: boolean;
      }) => {
        const press = pressRef.current;
        pressRef.current = null;
        if (!item.done) return;
        if (event) {
          if (event.button !== undefined && event.button !== 0) return;
          if (event.isDragging) return;
          if (
            press &&
            press.x >= 0 &&
            typeof event.x === 'number' &&
            typeof event.y === 'number' &&
            (event.x !== press.x || event.y !== press.y)
          ) {
            return;
          }
        }
        if ((renderer as { hasSelection?: boolean } | null)?.hasSelection) {
          return;
        }
        setClickedOpen((v) => !v);
      }}
    >
      <box
        flexDirection="row"
        backgroundColor={hovered && item.done ? C.hover : undefined}
      >
        <text fg={hovered && item.done ? C.text : meta.color}>
          {meta.icon} {meta.label}
          {meta.hint ? ` ${meta.hint}` : ''}
        </text>
      </box>
      {!meta.collapsed && body ? (
        <box flexDirection="row">
          <box width={STATUS_INDICATOR_WIDTH} />
          <box flexGrow={1}>
            <markdown
              content={sanitizeTerminalText(body)}
              syntaxStyle={SYNTAX_DIM}
              streaming={!item.done}
              fg={C.dim}
            />
          </box>
        </box>
      ) : null}
    </box>
  );
}

function ToolCard({
  item,
  maxRows,
  terminalHeight,
  width,
  fullDetail,
  showToolCallArgs,
  showToolCallDetails,
  mouseTracking,
  awaitingApproval,
  shellFocus,
}: {
  item: CompactToolPresentation;
  maxRows: number;
  terminalHeight: number;
  width: number;
  fullDetail: boolean;
  showToolCallArgs: boolean;
  showToolCallDetails: boolean;
  mouseTracking: boolean;
  awaitingApproval: boolean;
  shellFocus?: 'available' | 'focused';
}) {
  const renderer = useRenderer();
  const [clickedOpen, setClickedOpen] = useState(false);
  const [tick, refresh] = useReducer((n: number) => n + 1, 0);
  const clampAutoApproval = useClampedAutoApproval();
  const autoApprovalCalls = useMemo(
    () =>
      item.compactApprovalCalls
        ? item.compactApprovalCalls.map(({ autoApproval }) => ({
            autoApproval: clampAutoApproval(autoApproval),
          }))
        : item.autoApproval
          ? [{ autoApproval: clampAutoApproval(item.autoApproval) }]
          : [],
    [item.autoApproval, item.compactApprovalCalls, clampAutoApproval],
  );
  const now = Date.now();
  let next = Infinity;
  for (const { autoApproval } of autoApprovalCalls) {
    if (autoApproval?.result !== 'reviewing') continue;
    const started = autoApproval.stages[0]?.startedAt;
    if (started === undefined) continue;
    const due = started + autoApprovalReviewDelayMs;
    if (due > now) next = Math.min(next, due);
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(refresh, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next, tick]);
  const autoApproval = autoApprovalGroupDisplay(autoApprovalCalls, now);
  const [headerHovered, setHeaderHovered] = useState(false);
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const status = toolStatusMeta(item);
  if (item.compactToolSummary !== undefined) {
    return (
      <box flexDirection="column" height={autoApproval ? 2 : 1}>
        <box flexDirection="row" height={1}>
          <box width={STATUS_INDICATOR_WIDTH}>
            <text fg={status.color}>{status.glyph}</text>
          </box>
          <text fg={C.dim} flexGrow={1} wrapMode="none" {...selectionProps()}>
            {item.compactToolSummary}
          </text>
        </box>
        {autoApproval ? (
          <box paddingLeft={STATUS_INDICATOR_WIDTH}>
            <text
              fg={autoApprovalColorForPalette(autoApproval.tone)}
              wrapMode="none"
              {...selectionProps()}
            >
              {truncateToWidth(
                `${autoApproval.label}${autoApproval.detail ? ` · ${autoApproval.detail}` : ''}`,
                Math.max(0, width - STATUS_INDICATOR_WIDTH),
              )}
            </text>
          </box>
        ) : null}
      </box>
    );
  }
  const name = toolCardName(item.tool);
  // ink's CollapsibleToolGroupMessage keeps a call open while it needs an
  // answer: the card is the only surface carrying the payload being approved.
  const canToggle =
    !showToolCallDetails && !fullDetail && item.confirm !== 'pending';
  const collapsed = canToggle && !clickedOpen;
  const description =
    item.description ?? toolCardDescription(item.tool, item.args);
  // Measure on the same basis the render uses: a live description (e.g. a
  // shell command) can carry newlines that each become a physical row while
  // costing zero columns in the cap math, so fold them first like the
  // fallback path does (R6-2).
  const text = toolCardText(description);
  // The description stays visible while a call awaits approval: an MCP
  // confirmation body shows only the server and tool names, so the card is
  // the only surface carrying the arguments (R5-9) — the settled 5-row cap
  // would hide the tail of exactly the payload being approved. The pending
  // budget stays viewport-aware (pendingCardMaxRows), and only yields extra
  // rows for ctrl-s expansion when the confirmation kind renders an expandable
  // TextBody (info / plan — e.g. a hook-forced confirmation that duplicates
  // the payload). Non-expandable kinds (mcp / exec / edit / ask_user_question)
  // keep the full collapsed budget.
  const cap = capToolCardDescription(
    text,
    name,
    width,
    item.confirm === 'pending' && !item.done
      ? pendingCardMaxRows(
          terminalHeight,
          getCachedStringWidth(text),
          width,
          isExpandableConfirmationType(item.confirmType),
        )
      : TOOL_CARD_DESCRIPTION_ROWS,
  );
  const suffix = toolCardSummarySuffix(item.done, item.summary);
  // ink measures the args row against the header's own inner width (the status
  // glyph's columns are not available to it), so the wrapped-row cap bounds
  // what actually reaches the screen.
  const innerWidth = width - STATUS_INDICATOR_WIDTH;
  const argsRow =
    showToolCallArgs && item.args
      ? formatInlineToolArgsJson(
          item.args,
          description,
          fullDetail,
          innerWidth > 0 ? innerWidth : undefined,
        )
      : undefined;
  // Both states share one tree shape. @opentui/react never clears a prop that a
  // re-render drops, so a collapsed branch of its own shape would leave its
  // glyph box's width stuck on the reconciled header row and clip the title.
  return (
    <box
      flexDirection="column"
      onMouseOver={() => {
        if (canToggle) setHeaderHovered(true);
      }}
      onMouseOut={() => setHeaderHovered(false)}
      onMouseDown={(event?: { button?: number; x?: number; y?: number }) => {
        if (!canToggle) return;
        if (event && event.button !== undefined && event.button !== 0) {
          pressRef.current = null;
          return;
        }
        pressRef.current =
          event && typeof event.x === 'number' && typeof event.y === 'number'
            ? { x: event.x, y: event.y }
            : { x: -1, y: -1 };
      }}
      onMouseUp={(event?: {
        button?: number;
        x?: number;
        y?: number;
        isDragging?: boolean;
      }) => {
        const press = pressRef.current;
        pressRef.current = null;
        if (!canToggle) return;
        if (event) {
          if (event.button !== undefined && event.button !== 0) return;
          if (event.isDragging) return;
          if (
            press &&
            press.x >= 0 &&
            typeof event.x === 'number' &&
            typeof event.y === 'number' &&
            (event.x !== press.x || event.y !== press.y)
          ) {
            return;
          }
        }
        if ((renderer as { hasSelection?: boolean } | null)?.hasSelection) {
          return;
        }
        setClickedOpen((v) => !v);
      }}
    >
      <box
        flexDirection="row"
        backgroundColor={headerHovered && canToggle ? C.hover : undefined}
      >
        <box width={STATUS_INDICATOR_WIDTH}>
          <text fg={status.color} attributes={status.strikethrough ? 128 : 0}>
            {status.glyph}
          </text>
        </box>
        {collapsed ? (
          <>
            <text
              key="name"
              fg={C.text}
              attributes={status.strikethrough ? 129 : 1}
            >
              {name}
            </text>
            <text
              key="hint"
              fg={headerHovered && canToggle ? C.accent : C.dim}
            >{` · ${expandHint(mouseTracking)}`}</text>
          </>
        ) : (
          // ink wraps the name and the description as one block, so the
          // continuation rows align under the name and the trailing arrow ends
          // up after the last character. Separate flex siblings cannot do
          // that: they also drop the description's leading space.
          <text key="header" flexGrow={1} {...selectionProps()}>
            <span fg={C.text} attributes={status.strikethrough ? 129 : 1}>
              {name}
            </span>
            {headerHovered && canToggle && mouseTracking ? (
              <span fg={C.accent}>{' · click to collapse'}</span>
            ) : null}
            {cap.description ? (
              <span fg={C.dim}>
                {` ${sanitizeTerminalText(cap.description)}`}
              </span>
            ) : null}
            {suffix ? (
              <span fg={C.dim}>{sanitizeTerminalText(suffix)}</span>
            ) : null}
            {awaitingApproval ? (
              // ink's TrailingIndicator: a primary-coloured arrow at the end of
              // the awaiting call's own row, not a row of its own.
              <span fg={C.text}>{' ←'}</span>
            ) : null}
          </text>
        )}
        {shellFocus ? (
          <text fg={C.accent} flexShrink={0}>
            {shellFocus === 'focused' ? ' (Focused)' : ' (ctrl+f to focus)'}
          </text>
        ) : null}
      </box>
      {autoApproval ? (
        <box paddingLeft={STATUS_INDICATOR_WIDTH}>
          <text
            fg={autoApprovalColorForPalette(autoApproval.tone)}
            wrapMode="none"
            {...selectionProps()}
          >
            {truncateToWidth(
              `${autoApproval.label}${autoApproval.detail ? ` · ${autoApproval.detail}` : ''}`,
              Math.max(0, width - STATUS_INDICATOR_WIDTH),
            )}
          </text>
        </box>
      ) : null}
      {collapsed ? null : (
        <>
          {cap.hiddenRows > 0 && (
            <text fg={C.dim}>{hiddenTailLinesLabel(cap.hiddenRows)}</text>
          )}
          {argsRow ? (
            <box paddingLeft={STATUS_INDICATOR_WIDTH}>
              <text fg={C.dim} {...selectionProps()}>
                {argsRow}
              </text>
            </box>
          ) : null}
          <ToolCardBody
            item={
              fullDetail && item.detailedDisplay
                ? {
                    ...item,
                    output: sanitizeTerminalText(item.detailedDisplay),
                    diff: undefined,
                    todos: undefined,
                    ansi: undefined,
                    subagentSummary: undefined,
                  }
                : item
            }
            maxRows={maxRows}
            width={width}
            trimTrailingNewlines={autoApprovalCalls.some(({ autoApproval }) =>
              autoApprovalReservesRow(autoApproval),
            )}
          />
        </>
      )}
    </box>
  );
}

function ToolCardBody({
  item,
  maxRows,
  width,
  trimTrailingNewlines,
}: {
  item: LiveToolItem;
  maxRows: number;
  width: number;
  trimTrailingNewlines: boolean;
}) {
  if (item.todos) {
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH}>
        <TodoRows todos={item.todos} />
      </box>
    );
  }
  if (item.ansi) {
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH}>
        <AnsiRows
          grid={item.ansi.grid}
          maxWidth={width - STATUS_INDICATOR_WIDTH}
          totalLines={item.ansi.totalLines}
          totalBytes={item.ansi.totalBytes}
        />
      </box>
    );
  }
  if (item.subagentSummary) {
    const summary = item.subagentSummary;
    const toneColor =
      summary.tone === 'success'
        ? C.green
        : summary.tone === 'error'
          ? C.red
          : C.yellow;
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH + 1} flexDirection="row">
        <text fg={toneColor}>{`${summary.glyph} `}</text>
        <text fg={C.text} attributes={1}>
          {sanitizeTerminalText(summary.prefix)}
        </text>
        <text fg={C.dim} {...selectionProps()}>
          {sanitizeTerminalText(truncateResultDisplayChars(summary.rest))}
        </text>
      </box>
    );
  }
  if (item.diff) {
    const lines = renderDiffBody(item.diff.fileDiff);
    const window = tailWindow(lines, maxRows);
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH} flexDirection="column">
        {window.hiddenCount > 0 && (
          <text fg={C.dim}>{hiddenLinesLabel(window.hiddenCount)}</text>
        )}
        {window.visible.map((line, i) => (
          <box key={`${i}`} flexDirection="row">
            {line.map((span, j) => (
              <text key={`${j}`} fg={span.color} {...selectionProps()}>
                {span.text}
              </text>
            ))}
          </box>
        ))}
      </box>
    );
  }
  const output = truncateResultDisplayChars(item.output);
  if (!output) return null;
  const sanitizedOutput = sanitizeTerminalText(output);
  const lines = (
    trimTrailingNewlines
      ? sanitizedOutput.replace(/[\r\n]+$/, '')
      : sanitizedOutput
  ).split('\n');
  const window = tailWindow(lines, maxRows);
  return (
    <box paddingLeft={STATUS_INDICATOR_WIDTH} flexDirection="column">
      {window.hiddenCount > 0 && (
        <text fg={C.dim}>{hiddenLinesLabel(window.hiddenCount)}</text>
      )}
      {window.visible.map((line, i) => (
        <text key={`${i}`} fg={C.text} {...selectionProps()}>
          {line}
        </text>
      ))}
      {item.visionBridgeNotice ? (
        <text fg={C.dim}>{sanitizeTerminalText(item.visionBridgeNotice)}</text>
      ) : null}
    </box>
  );
}

function TaskCard({
  item,
}: {
  item: Extract<LiveHistoryItem, { kind: 'task' }>;
}) {
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={C.text} attributes={1}>
          {TOOL_GLYPH_RUNNING}
        </text>
        <text fg={C.text} attributes={1}>
          {` ${sanitizeTerminalText(item.name)}`}
        </text>
        {item.description ? (
          <text fg={C.dim}> {sanitizeTerminalText(item.description)}</text>
        ) : null}
      </box>
      {item.progress.map((line, i) => (
        <text key={`${i}`} fg={C.dim} {...selectionProps()}>
          {sanitizeTerminalText(line)}
        </text>
      ))}
    </box>
  );
}

const TOOL_GLYPH_RUNNING = ICON.CIRCLE_LEFT_HALF;

function CompactionRow({
  compression,
}: {
  compression: Extract<LiveHistoryItem, { kind: 'compaction' }>['compression'];
}) {
  const text = getCompressionStatusText({
    isPending: compression.isPending,
    originalTokenCount: compression.originalTokenCount,
    newTokenCount: compression.newTokenCount,
    compressionStatus: compression.compressionStatus,
    originalTokenCountIsEstimated: compression.originalTokenCountIsEstimated,
    newTokenCountIsEstimated: compression.newTokenCountIsEstimated,
    apiErrorDetail: compression.apiErrorDetail,
  });
  const color = compression.isPending ? C.dim : C.green;
  return (
    <box flexDirection="row">
      <box width={2}>
        <text fg={color}>{compression.isPending ? '…' : ICON.CHECK}</text>
      </box>
      <text fg={color} {...selectionProps()}>
        {text}
      </text>
    </box>
  );
}

function ErrorRow({ text, hint }: { text: string; hint?: string }) {
  return (
    <box flexDirection="row">
      {/* Parity with ink ErrorMessage's clean geometric cross prefix. */}
      <text fg={C.red} flexShrink={0}>
        {'× '}
      </text>
      <text fg={C.red} {...selectionProps()}>
        {sanitizeTerminalText(text)}
        {hint ? (
          <span fg={C.dim}>{` (${sanitizeTerminalText(hint)})`}</span>
        ) : null}
      </text>
    </box>
  );
}

function RetryRows({
  message,
  attempt,
  maxRetries,
  delayMs,
  startedAt,
}: {
  message?: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  startedAt: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remainingSec = Math.max(
    0,
    Math.ceil((delayMs - (now - startedAt)) / 1000),
  );
  return (
    <box flexDirection="column">
      <text fg={C.red} {...selectionProps()}>
        {sanitizeTerminalText(
          message ?? t('Rate limit exceeded. Please wait and try again.'),
        )}
      </text>
      <text fg={C.yellow}>
        {`↻ ${t(
          'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})',
          {
            seconds: String(remainingSec),
            attempt: String(attempt),
            maxRetries: String(maxRetries),
          },
        )}`}
      </text>
    </box>
  );
}

function StopHookRow({ message }: { message: string }) {
  return (
    <box flexDirection="column">
      <text fg={C.accent}>{'⎿ Stop says:'}</text>
      <text fg={C.text} {...selectionProps()}>
        {`  ${sanitizeTerminalText(message)}`}
      </text>
    </box>
  );
}

function GoalCard({
  item,
}: {
  item: Extract<LiveHistoryItem, { kind: 'goal' }>;
}) {
  if (item.legacy) {
    return <LegacyGoalCard legacy={item.legacy} />;
  }
  const view = describeGoalCard(item.snapshot, item.cause);
  if (view.state === 'hidden') return null;
  if (view.state === 'cleared') {
    return <text fg={C.dim}>Goal cleared</text>;
  }
  const color = goalColor(view.color);
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={color}>
          {view.icon} {view.title}
        </text>
        {view.subtitle ? <text fg={C.dim}>{` · ${view.subtitle}`}</text> : null}
      </box>
      <text fg={C.text} {...selectionProps()}>
        {`  ${sanitizeTerminalText(view.objective)}`}
      </text>
      {view.reason ? (
        <text fg={C.dim} {...selectionProps()}>
          {`  ${sanitizeTerminalText(view.reason)}`}
        </text>
      ) : null}
    </box>
  );
}

function LegacyGoalCard({ legacy }: { legacy: LiveGoalLegacyData }) {
  const view = describeLegacyGoalCard(legacy);
  if (view.state === 'hidden') return null;
  if (view.state === 'checking') {
    return (
      <box flexDirection="column">
        <text fg={C.yellow}>{view.title}</text>
        <text fg={C.dim}>{`  ${sanitizeTerminalText(view.condition)}`}</text>
        {view.judgeReason ? (
          <text
            fg={C.dim}
          >{`  ${sanitizeTerminalText(view.judgeReason)}`}</text>
        ) : null}
      </box>
    );
  }
  const color = goalColor(view.color);
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={color}>
          {view.icon} {view.title}
        </text>
        {view.subtitle ? <text fg={C.dim}>{` · ${view.subtitle}`}</text> : null}
      </box>
      <text fg={C.dim}>{`  ${sanitizeTerminalText(view.condition)}`}</text>
      {view.lastCheck ? (
        <text fg={C.dim}>{`  ${sanitizeTerminalText(view.lastCheck)}`}</text>
      ) : null}
    </box>
  );
}

// ink AwayRecapMessage parity: `※` gutter + "recap:" label, all dim; the
// recap scrolls with the conversation instead of pinning above the input.
function AwayRecapRow({ text }: { text: string }) {
  return (
    <box flexDirection="row">
      <text fg={C.dim} flexShrink={0}>{`${ICON.REFERENCE} `}</text>
      <text fg={C.dim} attributes={1} flexShrink={0}>
        {'recap: '}
      </text>
      <text fg={C.dim} attributes={4} {...selectionProps()}>
        {sanitizeTerminalText(text)}
      </text>
    </box>
  );
}

// ink UserShellMessage parity: `$ ` prefix (ink's link color → accent) +
// the command text in the primary color.
function UserShellRow({ text }: { text: string }) {
  return (
    <box flexDirection="row">
      <text fg={C.accent}>{'$ '}</text>
      <text fg={C.text} {...selectionProps()}>
        {sanitizeTerminalText(text)}
      </text>
    </box>
  );
}

// ink AdvisorMessage parity: `/advisor · model` header + the review body as
// markdown. The ink card's border is dropped — the transcript's other cards
// separate with indentation, not boxes.
function AdvisorRow({ text, model }: { text: string; model: string }) {
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={C.accent} attributes={1}>
          {'/advisor'}
        </text>
        <text fg={C.accent}>{` · ${sanitizeTerminalText(model)}`}</text>
      </box>
      <box paddingLeft={2}>
        <markdown
          content={sanitizeTerminalText(text)}
          syntaxStyle={SYNTAX}
          fg={C.markdownFg}
          streaming={false}
        />
      </box>
    </box>
  );
}

// ink getArenaStatusLabel colors mapped onto the live palette (the helper
// returns ink theme hexes, which would not track the OpenTUI theme swap).
function arenaStatusColor(status: AgentStatus): string {
  switch (status) {
    case AgentStatus.IDLE:
    case AgentStatus.COMPLETED:
      return C.green;
    case AgentStatus.CANCELLED:
      return C.yellow;
    case AgentStatus.FAILED:
      return C.red;
    default:
      return C.dim;
  }
}

// ink ArenaAgentCard parity: status line + tokens + tool calls (+ error).
function ArenaAgentRow({ agent }: { agent: ArenaAgentCardData }) {
  const { icon, text } = getArenaStatusLabel(agent.status);
  const failed = agent.failedToolCalls > 0;
  return (
    <box flexDirection="column">
      <text fg={arenaStatusColor(agent.status)}>
        {`${icon} ${sanitizeTerminalText(agent.label)} · ${text} · ${formatDuration(agent.durationMs)}`}
      </text>
      <text fg={C.dim}>
        {`  Tokens: ${agent.totalTokens.toLocaleString()} (in ${agent.inputTokens.toLocaleString()}, out ${agent.outputTokens.toLocaleString()})`}
      </text>
      <text fg={C.dim}>
        {`  Tool Calls: ${agent.toolCalls}`}
        {failed ? ' (' : null}
        {failed ? (
          <span fg={C.green}>{`● ${agent.successfulToolCalls}`}</span>
        ) : null}
        {failed ? (
          <span fg={C.red}>{` × ${agent.failedToolCalls}`}</span>
        ) : null}
        {failed ? ')' : null}
      </text>
      {agent.error ? (
        <text fg={C.red}>{`  ${sanitizeTerminalText(agent.error)}`}</text>
      ) : null}
    </box>
  );
}

// ink ArenaSessionCard parity, mirrored helpers (the ink component keeps
// them module-private): diff counts, file lists, and the common/label-only
// file groups compared across agents.
function arenaDiffStats(agent: ArenaAgentCardData): {
  additions: number;
  deletions: number;
} {
  if (agent.diffSummary) {
    return {
      additions: agent.diffSummary.additions,
      deletions: agent.diffSummary.deletions,
    };
  }
  if (!agent.diff) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of agent.diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

function arenaAgentFiles(agent: ArenaAgentCardData): string[] {
  return (
    agent.modifiedFiles ?? agent.diffSummary?.files.map((f) => f.path) ?? []
  );
}

const ARENA_MAX_FILE_ITEMS = 4;

function arenaFileList(files: string[]): string {
  if (files.length === 0) return 'none';
  const visible = files.slice(0, ARENA_MAX_FILE_ITEMS);
  const suffix =
    files.length > ARENA_MAX_FILE_ITEMS
      ? `, +${files.length - ARENA_MAX_FILE_ITEMS} more`
      : '';
  return `${visible.join(', ')}${suffix}`;
}

function arenaFileGroups(
  agents: ArenaAgentCardData[],
): Array<{ label: string; files: string[] }> {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    for (const file of new Set(arenaAgentFiles(agent))) {
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  const common = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([file]) => file)
    .sort();
  const groups = [{ label: 'common', files: common }];
  for (const agent of agents) {
    const unique = arenaAgentFiles(agent)
      .filter((file) => counts.get(file) === 1)
      .sort();
    if (unique.length > 0) {
      groups.push({ label: `${agent.label}-only`, files: unique });
    }
  }
  return groups;
}

function ArenaSessionRow({ item }: { item: LiveArenaSessionItem }) {
  const { sessionStatus, agents } = item;
  const comparing = sessionStatus === 'idle' || sessionStatus === 'completed';
  const title = comparing
    ? 'Arena Comparison Summary'
    : sessionStatus === 'cancelled'
      ? 'Arena Cancelled'
      : 'Arena Failed';
  const branch = (index: number, total: number) =>
    index === total - 1 ? '└─' : '├─';
  return (
    <box flexDirection="column">
      <text fg={C.text} attributes={1}>
        {title}
      </text>
      {comparing ? (
        <>
          <text fg={C.text} attributes={1}>
            {'Status Summary:'}
          </text>
          {agents.map((agent, index) => {
            const { text } = getArenaStatusLabel(agent.status);
            return (
              <text key={agent.label} fg={C.dim}>
                {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: `}
                <span fg={arenaStatusColor(agent.status)}>{text}</span>
              </text>
            );
          })}
          <text fg={C.text} attributes={1}>
            {'Files Modified:'}
          </text>
          {arenaFileGroups(agents).map((group, index, groups) => (
            <text key={group.label} fg={C.dim}>
              {`  ${branch(index, groups.length)} ${sanitizeTerminalText(group.label)}: `}
              <span fg={C.text}>
                {sanitizeTerminalText(arenaFileList(group.files))}
              </span>
            </text>
          ))}
          <text fg={C.text} attributes={1}>
            {'Approach Summary:'}
          </text>
          {agents.map((agent, index) => {
            const stats = arenaDiffStats(agent);
            const files = arenaAgentFiles(agent).length;
            const summary =
              agent.approachSummary ?? 'No approach summary available.';
            return (
              <text key={agent.label} fg={C.text}>
                {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: ${sanitizeTerminalText(summary)} `}
                <span fg={C.dim}>
                  {`(${files} ${files === 1 ? 'file' : 'files'}, `}
                </span>
                <span fg={C.green}>{`+${stats.additions}`}</span>
                <span fg={C.dim}> </span>
                <span fg={C.red}>{`-${stats.deletions}`}</span>
                <span fg={C.dim}>{' lines, '}</span>
                <span fg={C.accent}>{agent.toolCalls}</span>
                <span fg={C.dim}>
                  {agent.toolCalls === 1 ? ' tool call)' : ' tool calls)'}
                </span>
              </text>
            );
          })}
          <text fg={C.text} attributes={1}>
            {'Token Efficiency:'}
          </text>
          {agents.map((agent, index) => (
            <text key={agent.label} fg={C.dim}>
              {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: `}
              <span fg={C.text}>
                {`${agent.outputTokens.toLocaleString()} tokens · runtime ${formatDuration(agent.durationMs)}`}
              </span>
            </text>
          ))}
        </>
      ) : null}
      {comparing ? (
        <text fg={C.dim}>
          {'Run '}
          <span fg={C.accent}>{'/arena select'}</span>
          {sessionStatus === 'idle'
            ? ' to view detailed diff or pick a winner.'
            : ' to pick a winner.'}
        </text>
      ) : null}
    </box>
  );
}
