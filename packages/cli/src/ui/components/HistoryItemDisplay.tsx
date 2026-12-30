/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DOMElement } from 'ink';
import {
  escapeAnsiCtrlCodes,
  sanitizeSensitiveText,
} from '../utils/textUtils.js';
import { ToolCallStatus, type HistoryItem } from '../types.js';
import {
  UserMessage,
  UserShellMessage,
  AssistantMessage,
  AssistantMessageContent,
  ThinkMessage,
  ThinkMessageContent,
} from './messages/ConversationMessages.js';
import { ToolGroupMessage } from './messages/ToolGroupMessage.js';
import { CompactToolCallList } from './messages/CompactToolGroupDisplay.js';
import { isProcessToolGroup } from '../utils/process-history.js';
import { CompressionMessage } from './messages/CompressionMessage.js';
import { SummaryMessage } from './messages/SummaryMessage.js';
import {
  InfoMessage,
  WarningMessage,
  ErrorMessage,
  RetryCountdownMessage,
  VisionNoticeMessage,
  SuccessMessage,
  AwayRecapMessage,
} from './messages/StatusMessages.js';
import { Box, Text, getFrameController, useStdout } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  MarkdownDisplay,
  type MarkdownSourceCopyIndexOffsets,
} from '../utils/MarkdownDisplay.js';
import { AboutBox } from './AboutBox.js';
import { StatsDisplay } from './StatsDisplay.js';
import { ModelStatsDisplay } from './ModelStatsDisplay.js';
import { ToolStatsDisplay } from './ToolStatsDisplay.js';
import { SkillStatsDisplay } from './SkillStatsDisplay.js';
import { SessionSummaryDisplay } from './SessionSummaryDisplay.js';
import { Help } from './Help.js';
import type { SlashCommand } from '../commands/types.js';
import { ExtensionsList } from './views/ExtensionsList.js';
import { getMCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { SkillsList } from './views/SkillsList.js';
import { ToolsList } from './views/ToolsList.js';
import { McpStatus } from './views/McpStatus.js';
import { ContextUsage } from './views/ContextUsage.js';
import { DoctorReport } from './views/DoctorReport.js';
import { ArenaAgentCard, ArenaSessionCard } from './arena/ArenaCards.js';
import { InsightProgressMessage } from './messages/InsightProgressMessage.js';
import { BtwMessage } from './messages/BtwMessage.js';
import { AdvisorMessage } from './messages/AdvisorMessage.js';
import { MemorySavedMessage } from './messages/MemorySavedMessage.js';
import { DiffStatsDisplay } from './messages/DiffStatsDisplay.js';
import { GoalStatusMessage } from './messages/GoalStatusMessage.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { useModRow } from '../hooks/use-mod-row.js';
import type {
  ModAssistantMessageInput,
  ModThinkingInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { useThoughtExpanded } from '../contexts/ThoughtExpandedContext.js';
import { useToolDetailsExpanded } from '../contexts/ToolDetailsExpandedContext.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import { useMouseTrackingEnabled } from '../hooks/use-mouse-tracking-enabled.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import type { MouseEvent } from '../utils/mouse.js';
import { hyperlinkAtCell } from '../utils/hyperlink-at.js';
import { getScreenBuffer } from '../selection/screen-buffer.js';
import { terminalToGrid, snapWideChar } from '../selection/selection-coords.js';
import { MULTI_CLICK_MS } from '../selection/use-text-selection.js';
import {
  measureElementPosition,
  layoutRowForEvent,
} from '../utils/measure-element-position.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { ICON } from '../constants.js';
import { getSystemNoticeGroup } from '../utils/system-notice.js';

interface HistoryItemDisplayProps {
  item: HistoryItem;
  previousItem?: HistoryItem;
  followsBanner?: boolean;
  availableTerminalHeight?: number;
  terminalWidth: number;
  mainAreaWidth?: number;
  isPending: boolean;
  isFocused?: boolean;
  commands?: readonly SlashCommand[];
  activeShellPtyId?: number | null;
  embeddedShellFocused?: boolean;
  availableTerminalHeightLlm?: number;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  /** Force thinking blocks expanded (e.g. in SessionPreview). */
  thoughtExpanded?: boolean;
  /**
   * Full-detail mode (Ctrl+O). When true, collapse is lifted:
   * thinking blocks render expanded and tool groups force `forceExpandAll`
   * + `forceShowResult` (every tool with its full, untruncated result).
   * Default false (main view stays at the #5661 partition baseline).
   */
  fullDetail?: boolean;
  isProcessMember?: boolean;
  /**
   * Head id of the thought group this item belongs to (the `gemini_thought`
   * head id for both the head and its `gemini_thought_content` continuations).
   * Used to expand/collapse the whole group as a unit on click.
   */
  thoughtHeadId?: number;
  /**
   * The session owning the committed main transcript this row comes from.
   * Set only where a committed item can be drawn again.
   */
  modSessionId?: string;
  isInViewport?: boolean;
}

/**
 * Wraps ThinkMessage with mouse click-to-open handling.
 * Extracted so that non-thought HistoryItemDisplay instances
 * don't pay the useMouseEvents/useRef/useCallback hook cost.
 */
const ClickableThinkMessage: React.FC<{
  text: string;
  isPending: boolean;
  isFocused: boolean;
  expanded: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  durationMs?: number;
  onToggle: () => void;
}> = ({
  text,
  isPending,
  isFocused,
  expanded,
  availableTerminalHeight,
  contentWidth,
  durationMs,
  onToggle,
}) => {
  const ref = useRef<DOMElement>(null);
  const pressRef = useRef<{ col: number; row: number } | null>(null);
  const { rows: terminalHeight } = useTerminalSize();
  const { stdout } = useStdout();
  const settings = useSettings();
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const clickable =
    useVirtualViewport(settings.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  // Quiet while the context menu owns the pointer so a click on the menu
  // overlay can't also toggle the thought underneath it.
  const { menu: contextMenu } = useContextMenu();
  const [hovered, setHovered] = useState(false);
  const isActive = !isPending && isFocused && contextMenu === null;

  useEffect(() => {
    if (!isActive || !clickable) setHovered(false);
  }, [isActive, clickable]);

  useMouseEvents(
    useCallback(
      (event: MouseEvent) => {
        if (!ref.current) return;
        const metrics = measureElementPosition(ref.current);
        const col = event.col - 1;
        const row = layoutRowForEvent(ref.current, event.row, terminalHeight);
        const isInside =
          col >= metrics.x &&
          col < metrics.x + metrics.width &&
          row >= metrics.y &&
          row < metrics.y + metrics.height;
        if (event.name === 'move') {
          setHovered((prev) => (prev === isInside ? prev : isInside));
          if (
            pressRef.current &&
            (event.col !== pressRef.current.col ||
              event.row !== pressRef.current.row)
          ) {
            pressRef.current = null;
          }
          return;
        }
        if (event.name !== 'left-press' && event.name !== 'left-release') {
          pressRef.current = null;
          return;
        }
        if (event.name === 'left-press') {
          pressRef.current = isInside
            ? { col: event.col, row: event.row }
            : null;
          return;
        }
        const press = pressRef.current;
        pressRef.current = null;
        if (
          isInside &&
          press?.col === event.col &&
          press.row === event.row &&
          !getFrameController(stdout)?.getSelection()
        ) {
          // 鼠标事件广播给所有订阅者：单击落在 OSC 8 链接上时，
          // ContentMouseController 负责打开链接，这里不再切换折叠，
          // 否则一次单击会既折叠思考块又打开链接。
          const url = hyperlinkAtCell(
            getScreenBuffer(stdout)?.frame ?? null,
            col,
            row,
          );
          if (!url) {
            onToggle();
          }
        }
      },
      [onToggle, terminalHeight, stdout],
    ),
    { isActive, tracking: 'any' },
  );

  return (
    <Box
      ref={isActive ? ref : undefined}
      backgroundColor={
        hovered && clickable ? theme.background.surface : undefined
      }
    >
      <ThinkMessage
        text={text}
        isPending={isPending}
        expanded={expanded}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={contentWidth}
        durationMs={durationMs}
        clickable={clickable}
      />
    </Box>
  );
};

function mustShowToolDetails(
  props: React.ComponentProps<typeof ToolGroupMessage>,
): boolean {
  if (props.isUserInitiated) return true;
  if (
    props.embeddedShellFocused &&
    props.toolCalls.some(
      (tool) =>
        tool.ptyId === props.activeShellPtyId &&
        tool.status === ToolCallStatus.Executing,
    )
  ) {
    return true;
  }

  return props.toolCalls.some((tool) => {
    if (
      tool.status === ToolCallStatus.Confirming ||
      tool.status === ToolCallStatus.Error ||
      tool.status === ToolCallStatus.Canceled ||
      tool.images?.length ||
      tool.omittedImageCount ||
      tool.visionBridgeNotice
    ) {
      return true;
    }
    const display = tool.resultDisplay;
    return (
      typeof display === 'object' &&
      display !== null &&
      'type' in display &&
      display.type === 'task_execution' &&
      'pendingConfirmation' in display &&
      display.pendingConfirmation !== undefined
    );
  });
}

type CollapsibleToolGroupMessageProps = React.ComponentProps<
  typeof ToolGroupMessage
> & {
  expansionKey?: string;
};

export const CollapsibleToolGroupMessage: React.FC<
  CollapsibleToolGroupMessageProps
> = ({ expansionKey, ...props }) => {
  const settings = useSettings();
  const [locallyExpanded, setLocallyExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const { expandedBatchIds, toggleBatch } = useToolDetailsExpanded();
  const ref = useRef<DOMElement>(null);
  const pressRef = useRef<{ col: number; row: number } | null>(null);
  const lastClickRef = useRef<{
    col: number;
    row: number;
    time: number;
    count: number;
  } | null>(null);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { rows: terminalHeight } = useTerminalSize();
  const { stdout } = useStdout();
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const { menu: contextMenu } = useContextMenu();
  const clickable =
    useVirtualViewport(settings.merged.ui?.useTerminalBuffer) &&
    mouseTrackingEnabled;
  const canToggle =
    settings.merged.ui?.showToolCallDetails === false &&
    !props.fullDetail &&
    !mustShowToolDetails(props);
  const isActive =
    canToggle && contextMenu === null && props.isFocused !== false;
  const expanded = expansionKey
    ? expandedBatchIds.has(expansionKey)
    : locallyExpanded;
  const collapsed = canToggle && !expanded;
  const toggleExpanded = useCallback(() => {
    if (expansionKey) {
      toggleBatch(expansionKey);
    } else {
      setLocallyExpanded((value) => !value);
    }
  }, [expansionKey, toggleBatch]);
  const canCollapse = isActive && clickable && expanded && !props.isPending;
  const collapseStateRef = useRef({ canCollapse, expansionKey, toggleBatch });
  collapseStateRef.current = { canCollapse, expansionKey, toggleBatch };
  const cancelPendingCollapse = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);
  const armPendingCollapse = useCallback(() => {
    cancelPendingCollapse();
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null;
      const current = collapseStateRef.current;
      if (!current.canCollapse || current.expansionKey !== expansionKey) return;
      if (expansionKey) {
        current.toggleBatch(expansionKey);
      } else {
        setLocallyExpanded(false);
      }
    }, MULTI_CLICK_MS);
  }, [cancelPendingCollapse, expansionKey]);

  useEffect(
    () => cancelPendingCollapse,
    [cancelPendingCollapse, canCollapse, expansionKey],
  );

  useMouseEvents(
    useCallback(
      (event: MouseEvent) => {
        if (
          event.name.startsWith('scroll-') ||
          (event.name.endsWith('-press') && event.name !== 'left-press')
        ) {
          cancelPendingCollapse();
          pressRef.current = null;
          lastClickRef.current = null;
          return;
        }
        if (!canToggle || !ref.current) return;
        if (event.name === 'move') {
          const metrics = measureElementPosition(ref.current);
          const hoverCol = event.col - 1;
          const hoverRow = layoutRowForEvent(
            ref.current,
            event.row,
            terminalHeight,
          );
          const insideHeader =
            hoverCol >= metrics.x &&
            hoverCol < metrics.x + metrics.width &&
            (collapsed
              ? hoverRow >= metrics.y && hoverRow < metrics.y + metrics.height
              : hoverRow === metrics.y);
          setHovered((prev) => (prev === insideHeader ? prev : insideHeader));
          if (event.button === 'none') return;
          cancelPendingCollapse();
          if (lastClickRef.current?.count === 1) {
            lastClickRef.current = null;
          }
          if (!pressRef.current) return;
        }
        const col = event.col - 1;
        const row = layoutRowForEvent(ref.current, event.row, terminalHeight);
        const buffer = getScreenBuffer(stdout);
        const point = snapWideChar(
          buffer?.frame,
          buffer
            ? terminalToGrid(
                event.col,
                event.row,
                stdout.rows ?? buffer.dimensions.height,
                buffer.dimensions.height,
              )
            : { x: col, y: row },
        );
        if (event.name === 'move') {
          if (
            pressRef.current &&
            (point.x !== pressRef.current.col ||
              point.y !== pressRef.current.row)
          ) {
            pressRef.current = null;
          }
          return;
        }
        if (event.name !== 'left-press' && event.name !== 'left-release') {
          pressRef.current = null;
          lastClickRef.current = null;
          return;
        }
        const metrics = measureElementPosition(ref.current);
        const isInsideBounds =
          col >= metrics.x &&
          col < metrics.x + metrics.width &&
          row >= metrics.y &&
          row < metrics.y + metrics.height;
        const isInside = isInsideBounds && (collapsed || row === metrics.y);
        if (event.name === 'left-press') {
          if (isInsideBounds) cancelPendingCollapse();
          if (!isInside) {
            pressRef.current = null;
            lastClickRef.current = null;
            return;
          }
          pressRef.current = { col: point.x, row: point.y };
          const now = Date.now();
          const previous = lastClickRef.current;
          const near =
            previous !== null &&
            previous.row === point.y &&
            Math.abs(previous.col - point.x) <= 1 &&
            now - previous.time < MULTI_CLICK_MS;
          lastClickRef.current = {
            col: point.x,
            row: point.y,
            time: now,
            count: near ? Math.min(previous.count + 1, 3) : 1,
          };
          return;
        }
        const press = pressRef.current;
        pressRef.current = null;
        if (isInside && press?.col === point.x && press.row === point.y) {
          if (lastClickRef.current?.count !== 1) return;
          if (getFrameController(stdout)?.getSelection()) {
            lastClickRef.current = null;
            return;
          }
          if (props.isPending && expanded) return;
          const url = hyperlinkAtCell(
            getScreenBuffer(stdout)?.frame ?? null,
            col,
            row,
          );
          if (url) return;
          if (collapsed) {
            toggleExpanded();
          } else {
            armPendingCollapse();
          }
        }
      },
      [
        armPendingCollapse,
        canToggle,
        cancelPendingCollapse,
        collapsed,
        terminalHeight,
        props.isPending,
        stdout,
        expanded,
        toggleExpanded,
      ],
    ),
    { isActive: isActive && clickable, tracking: 'any' },
  );

  useEffect(() => {
    if (!isActive || !clickable) setHovered(false);
  }, [isActive, clickable]);

  const compact =
    canToggle &&
    isProcessToolGroup({
      id: props.groupId,
      type: 'tool_group',
      tools: props.toolCalls,
      isUserInitiated: props.isUserInitiated,
    });

  return (
    <Box ref={!collapsed && isActive ? ref : undefined} flexDirection="column">
      <ToolGroupMessage
        {...props}
        hideDetails={collapsed || compact}
        headerHovered={hovered && clickable}
        expandHint={
          collapsed
            ? clickable
              ? 'click to expand'
              : 'ctrl+o to expand'
            : compact
              ? clickable
                ? 'click to collapse · ctrl+o for details'
                : 'ctrl+o for details'
              : undefined
        }
        summaryRef={collapsed ? ref : undefined}
      />
      {compact && expanded && (
        <Box paddingLeft={2}>
          <CompactToolCallList
            toolCalls={props.toolCalls}
            contentWidth={Math.max(1, props.contentWidth - 2)}
          />
        </Box>
      )}
    </Box>
  );
};

function getHistoryItemMarginTop(
  item: HistoryItem,
  previousItem?: HistoryItem,
  followsBanner = false,
): number {
  if (item.type === 'info') {
    const group = getSystemNoticeGroup(item.text);
    if (previousItem) {
      if (previousItem.type === 'info') {
        return getSystemNoticeGroup(previousItem.text) !== group ? 1 : 0;
      }
      if (previousItem.type === 'warning') {
        return group === 'update' ? 0 : 1;
      }
      if (previousItem.type === 'user') {
        return 0;
      }
      return 1;
    }
    if (followsBanner && group !== 'update' && group !== 'context') {
      return 1;
    }
    return 0;
  }
  switch (item.type) {
    case 'gemini':
    case 'gemini_thought':
      return 1;
    case 'gemini_content':
    case 'gemini_thought_content':
    case 'success':
    case 'warning':
    case 'error':
    case 'retry_countdown':
    case 'memory_saved':
    case 'tool_group':
    case 'tool_use_summary':
    case 'notification':
    case 'compression':
    case 'summary':
    case 'insight_progress':
    case 'btw':
    case 'advisor':
    case 'away_recap':
    case 'user':
    case 'user_prompt_submit_blocked':
    case 'stop_hook_loop':
    case 'stop_hook_system_message':
    case 'goal_status':
    case 'goal_state':
    case 'vision_notice':
      return 0;
    default:
      return 1;
  }
}

const HistoryItemDisplayComponent: React.FC<HistoryItemDisplayProps> = ({
  item,
  previousItem,
  followsBanner = false,
  availableTerminalHeight,
  terminalWidth,
  mainAreaWidth,
  isPending,
  commands,
  isFocused = true,
  activeShellPtyId,
  embeddedShellFocused,
  availableTerminalHeightLlm,
  sourceCopyIndexOffsets,
  thoughtExpanded,
  fullDetail = false,
  isProcessMember = false,
  thoughtHeadId,
  modSessionId,
  isInViewport = false,
}) => {
  const compactProcessMember = isProcessMember && !fullDetail;
  const marginTop = getHistoryItemMarginTop(item, previousItem, followsBanner);
  const {
    allExpanded,
    expandedHeadIds,
    toggle: toggleThought,
  } = useThoughtExpanded();
  // A thought spans the `gemini_thought` head plus its trailing
  // `gemini_thought_content` items; all of them key off the head id so one
  // click expands the whole group. Continuations receive the head id via
  // `thoughtHeadId`; the head itself falls back to its own id.
  const thoughtGroupId =
    item.type === 'gemini_thought' || item.type === 'gemini_thought_content'
      ? item.thoughtGroupId
      : undefined;
  const thoughtGroupHeadId = thoughtGroupId ?? thoughtHeadId ?? item.id;
  // Ctrl+O full-detail forces every thought open; otherwise honor an explicit
  // `thoughtExpanded` prop, then the global Alt+T toggle / per-group click set.
  const resolvedThoughtExpanded =
    fullDetail ||
    (thoughtExpanded ??
      (allExpanded || expandedHeadIds.has(thoughtGroupHeadId)));
  // A committed reply block, or an expanded block of thinking, is offered to
  // the Mods, which may rewrite the text it shows; the stored item keeps its
  // own.
  const config = useContext(ConfigContext);
  const isThought =
    item.type === 'gemini_thought' || item.type === 'gemini_thought_content';
  const thoughtText = isThought ? item.text.trimEnd() : '';
  const modInput = useMemo<
    ModAssistantMessageInput | ModThinkingInput | undefined
  >(() => {
    if (modSessionId === undefined || isPending) return undefined;
    if (item.type === 'gemini' || item.type === 'gemini_content')
      return {
        surface: 'terminal',
        component: 'AssistantMessage',
        requestId: String(item.id),
        props: { text: item.text, isFirstOfReply: item.type === 'gemini' },
      };
    if (isThought && resolvedThoughtExpanded && thoughtText.trim())
      return {
        surface: 'terminal',
        component: 'Thinking',
        requestId: String(item.id),
        props: { text: thoughtText },
      };
    return undefined;
  }, [
    modSessionId,
    isPending,
    item,
    isThought,
    resolvedThoughtExpanded,
    thoughtText,
  ]);
  const modProps = useModRow(
    config,
    modSessionId,
    modInput,
    !isThought || isInViewport,
  );
  const settings = useSettings();
  const showTimestamps = settings.merged.output?.showTimestamps === true;

  const sourceCopyText =
    modProps && (item.type === 'gemini' || item.type === 'gemini_content')
      ? item.text
      : undefined;
  const itemForDisplay = useMemo(
    () =>
      escapeAnsiCtrlCodes(
        modProps &&
          (item.type === 'gemini' ||
            item.type === 'gemini_content' ||
            isThought)
          ? { ...item, text: modProps.text }
          : item,
      ),
    [item, modProps, isThought],
  );
  const contentWidth = terminalWidth - (compactProcessMember ? 6 : 4);
  const boxWidth = mainAreaWidth || contentWidth;

  return (
    <Box
      flexDirection="column"
      key={itemForDisplay.id}
      marginTop={compactProcessMember ? 0 : marginTop}
      marginLeft={compactProcessMember ? 4 : 2}
      marginRight={2}
    >
      {/* Render standard message types */}
      {itemForDisplay.type === 'user' && (
        <UserMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'notification' && (
        <InfoMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'user_shell' && (
        <UserShellMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'gemini' && (
        <>
          {showTimestamps && itemForDisplay.timestamp != null && (
            <Text dimColor>
              [
              {new Date(itemForDisplay.timestamp).toLocaleTimeString('en-US', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
              ]
            </Text>
          )}
          <AssistantMessage
            text={itemForDisplay.text}
            images={itemForDisplay.images}
            omittedImageCount={itemForDisplay.omittedImageCount}
            isPending={isPending}
            availableTerminalHeight={
              availableTerminalHeightLlm ?? availableTerminalHeight
            }
            contentWidth={contentWidth}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            sourceCopyText={sourceCopyText}
          />
        </>
      )}
      {itemForDisplay.type === 'gemini_content' && (
        <AssistantMessageContent
          text={itemForDisplay.text}
          images={itemForDisplay.images}
          omittedImageCount={itemForDisplay.omittedImageCount}
          isPending={isPending}
          availableTerminalHeight={
            availableTerminalHeightLlm ?? availableTerminalHeight
          }
          contentWidth={contentWidth}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          sourceCopyText={sourceCopyText}
        />
      )}
      {itemForDisplay.type === 'gemini_thought' &&
        (!compactProcessMember || resolvedThoughtExpanded) && (
          <ClickableThinkMessage
            text={itemForDisplay.text.trimEnd()}
            isFocused={isFocused}
            isPending={isPending && itemForDisplay.isStreaming !== false}
            expanded={resolvedThoughtExpanded}
            availableTerminalHeight={
              availableTerminalHeightLlm ?? availableTerminalHeight
            }
            contentWidth={contentWidth}
            durationMs={itemForDisplay.durationMs}
            onToggle={() => toggleThought(thoughtGroupHeadId)}
          />
        )}
      {itemForDisplay.type === 'gemini_thought_content' &&
        (!compactProcessMember || resolvedThoughtExpanded) && (
          <ThinkMessageContent
            text={itemForDisplay.text.trimEnd()}
            isPending={isPending && itemForDisplay.isStreaming !== false}
            expanded={resolvedThoughtExpanded}
            availableTerminalHeight={
              availableTerminalHeightLlm ?? availableTerminalHeight
            }
            contentWidth={contentWidth}
          />
        )}
      {itemForDisplay.type === 'info' && (
        <InfoMessage
          text={itemForDisplay.text}
          linkUrl={itemForDisplay.linkUrl}
          linkText={itemForDisplay.linkText}
          presentation={itemForDisplay.presentation}
        />
      )}
      {itemForDisplay.type === 'success' && (
        <SuccessMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'warning' && (
        <WarningMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'error' && (
        <ErrorMessage text={itemForDisplay.text} hint={itemForDisplay.hint} />
      )}
      {itemForDisplay.type === 'retry_countdown' && (
        <RetryCountdownMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'vision_notice' && (
        <VisionNoticeMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'about' && (
        <AboutBox {...itemForDisplay.systemInfo} width={boxWidth} />
      )}
      {itemForDisplay.type === 'help' && commands && (
        <Help commands={commands} width={boxWidth} />
      )}
      {itemForDisplay.type === 'stats' && (
        <StatsDisplay duration={itemForDisplay.duration} width={boxWidth} />
      )}
      {itemForDisplay.type === 'diff_stats' && (
        <DiffStatsDisplay model={itemForDisplay.model} />
      )}
      {itemForDisplay.type === 'model_stats' && (
        <ModelStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'tool_stats' && (
        <ToolStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'skill_stats' && (
        <SkillStatsDisplay width={boxWidth} />
      )}
      {itemForDisplay.type === 'quit' && (
        <SessionSummaryDisplay
          duration={itemForDisplay.duration}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'tool_group' &&
        (compactProcessMember ? (
          <CompactToolCallList
            toolCalls={itemForDisplay.tools}
            contentWidth={contentWidth}
          />
        ) : (
          <CollapsibleToolGroupMessage
            toolCalls={itemForDisplay.tools}
            groupId={itemForDisplay.id}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={contentWidth}
            isFocused={isFocused}
            isPending={isPending}
            activeShellPtyId={activeShellPtyId}
            embeddedShellFocused={embeddedShellFocused}
            memoryWriteCount={itemForDisplay.memoryWriteCount}
            memoryReadCount={itemForDisplay.memoryReadCount}
            isUserInitiated={itemForDisplay.isUserInitiated}
            fullDetail={fullDetail}
            expansionKey={itemForDisplay.batchId}
          />
        ))}
      {itemForDisplay.type === 'tool_use_summary' && (
        <Box flexDirection="row">
          <Box width={2} flexShrink={0}>
            <Text dimColor>{ICON.CIRCLE_FILLED}</Text>
          </Box>
          <Text dimColor>{itemForDisplay.summary}</Text>
        </Box>
      )}
      {itemForDisplay.type === 'compression' && (
        <CompressionMessage compression={itemForDisplay.compression} />
      )}
      {itemForDisplay.type === 'summary' && (
        <SummaryMessage summary={itemForDisplay.summary} />
      )}
      {itemForDisplay.type === 'extensions_list' && <ExtensionsList />}
      {itemForDisplay.type === 'tools_list' && (
        <ToolsList
          contentWidth={contentWidth}
          tools={itemForDisplay.tools}
          showDescriptions={itemForDisplay.showDescriptions}
        />
      )}
      {itemForDisplay.type === 'skills_list' && (
        <SkillsList skills={itemForDisplay.skills} />
      )}
      {itemForDisplay.type === 'mcp_status' && (
        <McpStatus {...itemForDisplay} serverStatus={getMCPServerStatus} />
      )}
      {itemForDisplay.type === 'context_usage' && (
        <ContextUsage
          modelName={itemForDisplay.modelName}
          totalTokens={itemForDisplay.totalTokens}
          contextWindowSize={itemForDisplay.contextWindowSize}
          breakdown={itemForDisplay.breakdown}
          builtinTools={itemForDisplay.builtinTools}
          mcpTools={itemForDisplay.mcpTools}
          instructionFiles={itemForDisplay.instructionFiles}
          memoryFiles={itemForDisplay.memoryFiles}
          skills={itemForDisplay.skills}
          isEstimated={itemForDisplay.isEstimated}
          showDetails={itemForDisplay.showDetails}
        />
      )}
      {itemForDisplay.type === 'doctor' && (
        <DoctorReport
          checks={itemForDisplay.checks}
          summary={itemForDisplay.summary}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'arena_agent_complete' && (
        <ArenaAgentCard agent={itemForDisplay.agent} width={boxWidth} />
      )}
      {itemForDisplay.type === 'arena_session_complete' && (
        <ArenaSessionCard
          sessionStatus={itemForDisplay.sessionStatus}
          task={itemForDisplay.task}
          totalDurationMs={itemForDisplay.totalDurationMs}
          agents={itemForDisplay.agents}
          width={boxWidth}
        />
      )}
      {itemForDisplay.type === 'insight_progress' && (
        <InsightProgressMessage progress={itemForDisplay.progress} />
      )}
      {itemForDisplay.type === 'btw' && itemForDisplay.btw && (
        <BtwMessage btw={itemForDisplay.btw} containerWidth={contentWidth} />
      )}
      {itemForDisplay.type === 'advisor' && (
        <AdvisorMessage
          text={itemForDisplay.text}
          model={itemForDisplay.model}
          containerWidth={contentWidth}
        />
      )}
      {itemForDisplay.type === 'user_prompt_submit_blocked' && (
        <Box flexDirection="column">
          <Text color={theme.status.warning}>
            {`✕ UserPromptSubmit operation blocked by hook:\n${itemForDisplay.reason}\n\nOriginal prompt: ${sanitizeSensitiveText(itemForDisplay.originalPrompt)}`}
          </Text>
        </Box>
      )}
      {itemForDisplay.type === 'stop_hook_loop' && (
        <InfoMessage
          text={`Ran ${itemForDisplay.stopHookCount} stop hooks\n  ⎿  Stop hook error: ${itemForDisplay.reasons[itemForDisplay.reasons.length - 1]}`}
        />
      )}
      {itemForDisplay.type === 'stop_hook_system_message' && (
        <Box flexDirection="column">
          <Text color={theme.text.primary}> ⎿ Stop says:</Text>
          <Box marginLeft={4} flexDirection="column">
            <MarkdownDisplay
              text={itemForDisplay.message}
              isPending={false}
              contentWidth={contentWidth - 4}
            />
          </Box>
        </Box>
      )}
      {itemForDisplay.type === 'memory_saved' && (
        <MemorySavedMessage item={itemForDisplay} />
      )}
      {itemForDisplay.type === 'away_recap' && (
        <AwayRecapMessage text={itemForDisplay.text} />
      )}
      {itemForDisplay.type === 'goal_status' && (
        <GoalStatusMessage
          kind={itemForDisplay.kind}
          condition={itemForDisplay.condition}
          iterations={itemForDisplay.iterations}
          durationMs={itemForDisplay.durationMs}
          lastReason={itemForDisplay.lastReason}
        />
      )}
      {itemForDisplay.type === 'goal_state' && (
        <GoalStatusMessage
          snapshot={itemForDisplay.snapshot}
          cause={itemForDisplay.cause}
        />
      )}
    </Box>
  );
};

// Memoized so the Ctrl+O transcript — which re-renders on every scroll tick —
// skips re-rendering frozen-snapshot items whose props are shallowly unchanged.
// The transcript hands stable `item` references (from the freeze snapshot), so
// the default shallow compare is effective. Harmless for the main view, whose
// items live in Ink's `<Static>` and render once anyway.
const HistoryItemDisplay = memo(HistoryItemDisplayComponent);
HistoryItemDisplay.displayName = 'HistoryItemDisplay';

export { HistoryItemDisplay };
