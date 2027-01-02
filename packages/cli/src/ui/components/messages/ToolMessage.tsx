/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Box, Text } from 'ink';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import { DiffRenderer } from './DiffRenderer.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { AnsiOutputText, ShellStatsBar } from '../AnsiOutput.js';
import type { ShellStatsBarProps } from '../AnsiOutput.js';
import { MaxSizedBox, MINIMUM_MAX_HEIGHT } from '../shared/MaxSizedBox.js';
import { TodoDisplay } from '../TodoDisplay.js';
import { FindingsDisplay } from '../FindingsDisplay.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  TodoResultDisplay,
  FindingsResultDisplay,
  AgentResultDisplay,
  PlanResultDisplay,
  AnsiOutputDisplay,
  AdvisorDisplay,
  McpToolProgressData,
  FileDiff,
  TerminalImageDisplay,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { AnsiOutput } from '@qwen-code/qwen-code-core/utils/terminalSerializer.js';
import {
  formatVisionBridgeNoticeDisplay,
  isVisionBridgeNoticeDisplay,
} from '@qwen-code/qwen-code-core/services/visionBridge/vision-bridge-service.js';
import { AGENT_TOOL_NAMES } from '../../utils/agent-tool-names.js';
import {
  formatAdvisorDisplay,
  isAdvisorDisplay,
  isTerminalImageDisplay,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { ToolConfirmationMessage } from './ToolConfirmationMessage.js';
import { PlanSummaryDisplay } from '../PlanSummaryDisplay.js';
import { ShellInputPrompt } from '../ShellInputPrompt.js';
import { SHELL_COMMAND_NAME, SHELL_NAME, ICON } from '../../constants.js';
import { isCollapsibleTool } from '../../utils/tool-group-summary.js';
import { t, localizeToolDisplayName } from '../../../i18n/index.js';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { formatDuration, formatTokenCount } from '../../utils/formatters.js';
import { autoApprovalColor, theme } from '../../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../../utils/surface-color.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';

import {
  escapeAnsiCtrlCodes,
  sanitizeTerminalText,
  getCachedStringWidth,
  sanitizeMultilineForDisplay,
  toCodePoints,
  truncateToWidth,
} from '../../utils/textUtils.js';
import {
  autoApprovalDisplay,
  autoApprovalReservesRow,
  autoApprovalReviewDelayMs,
  useClampedAutoApproval,
} from '../../opentui/auto-approval-ui.js';
import { TOOL_DISPLAY_BY_NAME } from '../../utils/tool-display-map.js';
import { toggleKeyHint } from './ConversationMessages.js';

import {
  ToolStatusIndicator,
  STATUS_INDICATOR_WIDTH,
} from '../shared/ToolStatusIndicator.js';
import { ToolElapsedTime } from '../shared/ToolElapsedTime.js';
import { ShimmerText } from '../shared/ShimmerText.js';
import { TerminalImage } from '../TerminalImage.js';
import { formatInlineImageOverflow } from '../../utils/inline-image-parts.js';
import { AdvisorMessage } from './AdvisorMessage.js';

// How many of the subagent's prior tool calls to list above an approval
// prompt — enough to show what led up to the request without pushing the
// confirmation itself off-screen.
const APPROVAL_CONTEXT_CALLS = 3;

const STATIC_HEIGHT = 1;
const RESERVED_LINE_COUNT = 5; // for tool name, status, padding etc.
export const MIN_TOOL_RESULT_HEIGHT = 3; // two lines plus the truncation marker
const DEFAULT_SHELL_OUTPUT_MAX_LINES = 5;

// Large threshold to ensure we don't cause performance issues for very large
// outputs that will get truncated further MaxSizedBox anyway.
const MAXIMUM_RESULT_DISPLAY_CHARACTERS = 1000000;

export type TextEmphasis = 'high' | 'medium' | 'low';
type DiffResultDisplay = Pick<
  FileDiff,
  | 'fileDiff'
  | 'fileName'
  | 'truncatedForSession'
  | 'fileDiffLength'
  | 'fileDiffTruncated'
>;

function sliceTextForMaxHeight(
  text: string,
  maxHeight: number | undefined,
  maxWidth: number,
  trimTrailingNewlines = false,
): {
  text: string;
  hiddenLinesCount: number;
  sourceBoundaries?: Array<{ kind: 'soft' | 'hard'; joiner: string }>;
} {
  // Auto rows already reserve layout height; trailing newline terminators must
  // not consume the last result row on those cards.
  if (trimTrailingNewlines) {
    text = text.replace(/[\r\n]+$/, '');
  }
  if (maxHeight === undefined) {
    return { text, hiddenLinesCount: 0 };
  }

  const targetMaxHeight = Math.max(Math.round(maxHeight), MINIMUM_MAX_HEIGHT);
  const visibleContentHeight = targetMaxHeight - 1;
  const visualWidth = Math.max(1, Math.floor(maxWidth));
  const visibleLines: Array<{
    text: string;
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null;
  }> = [];
  let visualLineCount = 0;
  let currentLine = '';
  let currentLineWidth = 0;

  const appendVisibleLine = (
    line: string,
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null,
  ) => {
    visualLineCount += 1;
    visibleLines.push({ text: line, breakAfter });
    if (visibleLines.length > visibleContentHeight) {
      visibleLines.shift();
    }
  };

  const flushCurrentLine = (
    breakAfter: { kind: 'soft' | 'hard'; joiner: string } | null,
  ) => {
    appendVisibleLine(currentLine, breakAfter);
    currentLine = '';
    currentLineWidth = 0;
  };

  for (const char of toCodePoints(text)) {
    if (char === '\n') {
      flushCurrentLine({ kind: 'hard', joiner: '\n' });
      continue;
    }

    const charWidth = Math.max(getCachedStringWidth(char), 1);
    if (currentLineWidth > 0 && currentLineWidth + charWidth > visualWidth) {
      flushCurrentLine({ kind: 'soft', joiner: '' });
    }

    currentLine += char;
    currentLineWidth += charWidth;
  }

  flushCurrentLine(null);

  if (visualLineCount <= targetMaxHeight) {
    return { text, hiddenLinesCount: 0 };
  }

  const hiddenLinesCount = visualLineCount - visibleContentHeight;
  return {
    text: visibleLines.map((line) => line.text).join('\n'),
    hiddenLinesCount,
    sourceBoundaries: visibleLines
      .slice(0, -1)
      .map((line) => line.breakAfter ?? { kind: 'hard', joiner: '\n' }),
  };
}

type DisplayRendererResult =
  | { type: 'none' }
  | { type: 'todo'; data: TodoResultDisplay }
  | { type: 'findings'; data: FindingsResultDisplay }
  | { type: 'plan'; data: PlanResultDisplay }
  | { type: 'advisor'; data: AdvisorDisplay }
  | { type: 'string'; data: string }
  | { type: 'diff'; data: { fileDiff: string; fileName: string } }
  | { type: 'task'; data: AgentResultDisplay }
  | { type: 'image'; data: TerminalImageDisplay }
  | { type: 'ansi'; data: AnsiOutput; stats?: ShellStatsBarProps };

/**
 * Custom hook to determine the type of result display and return appropriate rendering info
 */
const useResultDisplayRenderer = (
  resultDisplay: unknown,
): DisplayRendererResult =>
  React.useMemo(() => {
    if (!resultDisplay) {
      return { type: 'none' };
    }

    if (isTerminalImageDisplay(resultDisplay)) {
      return { type: 'image', data: resultDisplay };
    }

    if (isAdvisorDisplay(resultDisplay)) {
      return {
        type: 'advisor',
        data: resultDisplay,
      };
    }

    // Check for TodoResultDisplay
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'todo_list'
    ) {
      return {
        type: 'todo',
        data: resultDisplay as TodoResultDisplay,
      };
    }

    // Check for FindingsResultDisplay
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'findings_list'
    ) {
      return {
        type: 'findings',
        data: resultDisplay as FindingsResultDisplay,
      };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'plan_summary'
    ) {
      return {
        type: 'plan',
        data: resultDisplay as PlanResultDisplay,
      };
    }

    // Check for SubagentExecutionResultDisplay (for non-task tools)
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'task_execution'
    ) {
      return {
        type: 'task',
        data: resultDisplay as AgentResultDisplay,
      };
    }

    // Check for FileDiff
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'fileDiff' in resultDisplay
    ) {
      return {
        type: 'diff',
        data: resultDisplay as DiffResultDisplay,
      };
    }

    // Check for McpToolProgressData
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'mcp_tool_progress'
    ) {
      const progress = resultDisplay as McpToolProgressData;
      const msg = progress.message ?? `Progress: ${progress.progress}`;
      const totalStr = progress.total != null ? `/${progress.total}` : '';
      return {
        type: 'string',
        data: `◌ [${progress.progress}${totalStr}] ${msg}`,
      };
    }

    // Check for AnsiOutput
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'ansiOutput' in resultDisplay
    ) {
      const display = resultDisplay as AnsiOutputDisplay;
      return {
        type: 'ansi',
        data: display.ansiOutput,
        stats: {
          totalLines: display.totalLines,
          totalBytes: display.totalBytes,
        },
      };
    }

    // TeamResultDisplay / TaskListResultDisplay — handled by their tools'
    // returnDisplay text; don't render the structured object inline.
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      (resultDisplay.type === 'team_result' ||
        resultDisplay.type === 'task_list')
    ) {
      return { type: 'none' };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      resultDisplay.type === 'mcp_app' &&
      'fallbackText' in resultDisplay &&
      typeof resultDisplay.fallbackText === 'string'
    ) {
      return {
        type: 'string',
        data: resultDisplay.fallbackText,
      };
    }

    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'type' in resultDisplay &&
      (resultDisplay.type === 'ask_user_question_answers' ||
        resultDisplay.type === 'shell_result') &&
      'text' in resultDisplay &&
      typeof resultDisplay.text === 'string'
    ) {
      return { type: 'string', data: resultDisplay.text };
    }

    // Default to string — safeguard against non-string objects
    return {
      type: 'string',
      data:
        typeof resultDisplay === 'string'
          ? resultDisplay
          : JSON.stringify(resultDisplay),
    };
  }, [resultDisplay]);

/**
 * Component to render todo list results
 */
const TodoResultRenderer: React.FC<{ data: TodoResultDisplay }> = ({
  data,
}) => {
  if (data.unchanged) {
    return null;
  }
  return <TodoDisplay todos={data.todos} />;
};

const PlanResultRenderer: React.FC<{
  data: PlanResultDisplay;
  availableHeight?: number;
  childWidth: number;
}> = ({ data, availableHeight, childWidth }) => (
  <PlanSummaryDisplay
    data={data}
    availableHeight={availableHeight}
    childWidth={childWidth}
  />
);

/**
 * The subagent's most recent tool calls that lead up to a parked
 * permission request (excluding the call awaiting approval itself,
 * newest last, capped at `APPROVAL_CONTEXT_CALLS`). Each renders as one
 * line above the confirmation prompt, so the caller also uses the count
 * to reserve height for the confirmation.
 */
const priorApprovalCalls = (
  data: AgentResultDisplay,
): NonNullable<AgentResultDisplay['toolCalls']> =>
  // These are not the calls of a nested agent that asks.
  data.pendingConfirmationAgent
    ? []
    : (data.toolCalls ?? [])
        .filter((call) => call.status !== 'awaiting_approval')
        .slice(-APPROVAL_CONTEXT_CALLS);

/**
 * The last few tool calls the subagent made before parking a permission
 * request — rendered between the "Approval requested by" header and the
 * confirmation prompt so the user can judge WHY the agent wants to run
 * this call instead of approving an isolated command blind (the
 * permission-context ask of issue #6569).
 */
const SubagentApprovalContext: React.FC<{
  data: AgentResultDisplay;
}> = ({ data }) => {
  const priorCalls = priorApprovalCalls(data);
  if (priorCalls.length === 0) return null;
  return (
    <Box flexDirection="column">
      {priorCalls.map((call) => {
        const glyph =
          call.status === 'failed'
            ? '✖'
            : call.status === 'success'
              ? '✔'
              : ICON.CIRCLE_EMPTY;
        const displayName = localizeToolDisplayName(
          TOOL_DISPLAY_BY_NAME[call.name] ?? call.name,
        );
        const desc = (call.description ?? '').replace(/\s*\n\s*/g, ' ').trim();
        const label = desc ? `${displayName} ${desc}` : displayName;
        return (
          <Box key={call.callId}>
            <Text color={theme.text.secondary} wrap="truncate-end">
              {/* sanitizeMultilineForDisplay: bare C0 controls (\r, BS,
                  BEL) pass through the ANSI-sequence escape and this
                  line informs an allow/deny decision. */}
              {`  ${glyph} ${sanitizeMultilineForDisplay(label)}`}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
};

/**
 * Component to render subagent execution results.
 *
 * The verbose inline frame has been retired. Three surfaces remain:
 *
 * - **Running**: nothing inline — `LiveAgentPanel` (the always-on
 *   bottom roster) and `BackgroundTasksDialog` (Down-arrow detail
 *   view) own progress reporting. `ToolGroupMessage` filters
 *   running task entries out of the live phase entirely so the
 *   group container doesn't even attempt to render this renderer.
 * - **Approval prompt (focus-locked)**: full inline approval banner
 *   so the user can answer without context-switching into the dialog;
 *   sibling subagents render a queued marker.
 * - **Terminal (completed / failed / cancelled)**: a single-line
 *   scrollback summary so the conversation history retains a
 *   permanent record after the panel evicts. Fires regardless of
 *   `isPending` — `unregisterForeground`'s post-delete emit drops
 *   the panel snapshot row immediately, so the inline summary is
 *   the only surface that bridges the moment a foreground subagent
 *   finishes mid-parent-turn until the parent commits.
 *   Format: `<icon> <type>: <description> · N tools · Xs · Yk tokens`.
 *
 * `isPending` is no longer used as a render gate here; the live-phase
 * filter in `ToolGroupMessage` handles the running case before this
 * renderer is reached. The prop is kept on the signature for future
 * needs and parity with sibling renderers.
 */
const SubagentExecutionRenderer: React.FC<{
  data: AgentResultDisplay;
  availableHeight?: number;
  childWidth: number;
  config: Config;
  isFocused?: boolean;
  isPending?: boolean;
  // `isPending` stays on the prop signature for parity with sibling
  // renderers and possible future gating, but isn't read here — the
  // live-phase filter in `ToolGroupMessage` already keeps running
  // entries from reaching this renderer (so the terminal-summary path
  // is the only thing left to gate, and it should fire in both phases).
}> = ({ data, availableHeight, childWidth, config, isFocused }) => {
  if (data.pendingConfirmation && isFocused) {
    // `subagentName` is user-authored / model-chosen and may carry
    // ANSI control sequences; escape before rendering into Ink Text
    // (matches LiveAgentPanel + SubagentScrollbackSummary).
    const agentLabel = escapeAnsiCtrlCodes(
      data.pendingConfirmationAgent || data.subagentName || 'agent',
    );
    // Reserve height for everything this component renders above the
    // confirmation prompt — the "Approval requested by" header (1 line)
    // plus one sibling line per prior call — out of the confirmation's
    // budget, so the question and its options never get clipped off-screen
    // in a short terminal. Approving blind is the exact failure this context
    // is meant to prevent, so the confirmation prompt must always win.
    const HEADER_LINES = 1;
    const contextLines = priorApprovalCalls(data).length;
    const confirmationHeight =
      availableHeight !== undefined
        ? Math.max(
            MINIMUM_MAX_HEIGHT,
            availableHeight - contextLines - HEADER_LINES,
          )
        : availableHeight;
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Box>
          <Text color={theme.text.secondary}>Approval requested by </Text>
          <Text bold color={theme.text.accent}>
            {agentLabel}
          </Text>
          <Text color={theme.text.secondary}>:</Text>
        </Box>
        <SubagentApprovalContext data={data} />
        <ToolConfirmationMessage
          // A new prompt starts at its first option.
          key={data.pendingConfirmationKey ?? data.pendingConfirmationCallId}
          confirmationDetails={data.pendingConfirmation}
          isFocused={isFocused}
          availableTerminalHeight={confirmationHeight}
          contentWidth={childWidth - 2}
          compactMode={true}
          config={config}
        />
      </Box>
    );
  }
  if (data.pendingConfirmation) {
    // `subagentName` is user-authored / model-chosen and may carry
    // ANSI control sequences; escape before rendering into Ink Text
    // (matches LiveAgentPanel + SubagentScrollbackSummary).
    const agentLabel = escapeAnsiCtrlCodes(
      data.pendingConfirmationAgent || data.subagentName || 'agent',
    );
    return (
      <Box paddingLeft={1}>
        <Text color={theme.text.secondary} dimColor>
          ◌ Queued approval:{' '}
        </Text>
        <Text dimColor>{agentLabel}</Text>
      </Box>
    );
  }
  // Terminal phase: render a single-line scrollback summary so the
  // conversation history keeps a permanent record. Fires in BOTH
  // live and committed phases — `unregisterForeground`'s post-delete
  // emit drops the panel snapshot row immediately, so without an
  // inline render here a foreground subagent that finishes
  // mid-parent-turn would simply disappear from screen until commit.
  // No duplication risk because the panel never re-resurrects a
  // dropped foreground entry. Skip `running` / `background` since the
  // panel + dialog cover those.
  if (
    data.status === 'completed' ||
    data.status === 'failed' ||
    data.status === 'cancelled'
  ) {
    return <SubagentScrollbackSummary data={data} />;
  }
  return null;
};

/**
 * One-line summary that lands in scrollback when a subagent reaches a
 * terminal state. The verbose 15-row frame is retired (it caused
 * scrollback flicker); this single line preserves the persistent
 * record without re-introducing the flicker.
 *
 *   ✔ researcher: investigate import order · 5 tools · 12s · 2.4k tokens
 */
const SubagentScrollbackSummary: React.FC<{
  data: AgentResultDisplay;
}> = ({ data }) => {
  const { glyph, color } = (() => {
    switch (data.status) {
      case 'completed':
        return { glyph: '✔', color: theme.status.success };
      case 'failed':
        return { glyph: '✖', color: theme.status.error };
      case 'cancelled':
        return { glyph: '✖', color: theme.status.warning };
      default:
        return { glyph: '·', color: theme.text.secondary };
    }
  })();
  const stats = data.executionSummary;
  const parts: string[] = [];
  if (stats?.totalToolCalls !== undefined) {
    parts.push(
      `${stats.totalToolCalls} tool${stats.totalToolCalls === 1 ? '' : 's'}`,
    );
  }
  // Direct children this agent spawned = its successful AgentTool calls
  // (per-tool usage already rides in executionSummary — no extra
  // plumbing). Blocked spawns (depth/fork guards) return an error result
  // and land in `failure`, so they don't count.
  const subagentSpawns = (stats?.toolUsage ?? [])
    .filter((tu) => AGENT_TOOL_NAMES.has(tu.name))
    .reduce((sum, tu) => sum + tu.success, 0);
  if (subagentSpawns > 0) {
    parts.push(`${subagentSpawns} sub-agent${subagentSpawns === 1 ? '' : 's'}`);
  }
  if (stats?.totalDurationMs !== undefined) {
    parts.push(
      formatDuration(stats.totalDurationMs, { hideTrailingZeros: true }),
    );
  }
  if (stats?.outputTokens && stats.outputTokens > 0) {
    parts.push(`${formatTokenCount(stats.outputTokens)} tokens`);
  }
  // Sanitize every user/LLM-controlled string before it reaches Ink.
  // `subagentName` is subagent config (user-authored or model-chosen),
  // `taskDescription` is LLM-generated, `terminateReason` is whatever
  // the agent emitted on failure. All can carry terminal control
  // sequences that would otherwise bleed through Ink's `<Text>` and
  // corrupt scrollback chrome — same threat model as the panel rows
  // and HistoryItemDisplay's user-facing content.
  const tail = parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  const typePrefix = data.subagentName
    ? `${escapeAnsiCtrlCodes(data.subagentName)}: `
    : '';
  const safeDescription = escapeAnsiCtrlCodes(data.taskDescription ?? '');
  const reason =
    data.status !== 'completed' && data.terminateReason
      ? ` · ${escapeAnsiCtrlCodes(data.terminateReason)}`
      : '';
  return (
    <Box paddingLeft={1}>
      <Text wrap="truncate-end">
        <Text color={color}>{`${glyph} `}</Text>
        <Text bold>{typePrefix}</Text>
        <Text color={theme.text.secondary}>{safeDescription}</Text>
        <Text color={theme.text.secondary}>{tail}</Text>
        <Text color={theme.text.secondary}>{reason}</Text>
      </Text>
    </Box>
  );
};

/**
 * Component to render string results (markdown or plain text)
 */
const StringResultRenderer: React.FC<{
  data: string;
  renderAsMarkdown: boolean;
  availableHeight?: number;
  childWidth: number;
  registerOverflow?: boolean;
  trimTrailingNewlines?: boolean;
}> = ({
  data,
  renderAsMarkdown,
  availableHeight,
  childWidth,
  registerOverflow,
  trimTrailingNewlines,
}) => {
  let displayData = data;

  // Truncate if too long
  if (displayData.length > MAXIMUM_RESULT_DISPLAY_CHARACTERS) {
    displayData = '...' + displayData.slice(-MAXIMUM_RESULT_DISPLAY_CHARACTERS);
  }

  if (renderAsMarkdown) {
    return (
      <Box flexDirection="column">
        <MarkdownDisplay
          text={displayData}
          isPending={false}
          availableTerminalHeight={availableHeight}
          contentWidth={childWidth}
        />
      </Box>
    );
  }

  const sliced = sliceTextForMaxHeight(
    displayData,
    availableHeight,
    childWidth,
    trimTrailingNewlines,
  );

  return (
    <MaxSizedBox
      maxHeight={availableHeight}
      maxWidth={childWidth}
      additionalHiddenLinesCount={sliced.hiddenLinesCount}
      sourceBoundaries={sliced.sourceBoundaries}
      registerOverflow={registerOverflow}
    >
      <Box>
        <Text wrap="wrap" color={theme.text.primary}>
          {sliced.text}
        </Text>
      </Box>
    </MaxSizedBox>
  );
};

/**
 * Component to render diff results
 */
const DiffResultRenderer: React.FC<{
  data: DiffResultDisplay;
  availableHeight?: number;
  childWidth: number;
  settings?: LoadedSettings;
}> = ({ data, availableHeight, childWidth, settings }) => {
  const diffHeight =
    data.truncatedForSession && availableHeight !== undefined
      ? Math.max(1, availableHeight - 1)
      : availableHeight;

  return (
    <Box flexDirection="column">
      {data.truncatedForSession && (
        <Text color={theme.status.warning} wrap="wrap">
          {data.fileDiffTruncated
            ? 'Saved session preview only; full diff omitted from JSONL'
            : 'Saved session preview only; full file contents truncated in JSONL'}
          {data.fileDiffTruncated && typeof data.fileDiffLength === 'number'
            ? ` (${data.fileDiffLength} chars).`
            : '.'}
        </Text>
      )}
      <DiffRenderer
        diffContent={data.fileDiff}
        filename={data.fileName}
        availableTerminalHeight={diffHeight}
        contentWidth={childWidth}
        settings={settings}
      />
    </Box>
  );
};

export interface ToolMessageProps extends IndividualToolCallDisplay {
  availableTerminalHeight?: number;
  contentWidth: number;
  emphasis?: TextEmphasis;
  renderOutputAsMarkdown?: boolean;
  activeShellPtyId?: number | null;
  embeddedShellFocused?: boolean;
  config?: Config;
  forceShowResult?: boolean;
  /**
   * Transcript (Ctrl+O) full-detail mode. When true AND this is a collapsible
   * tool (read/search/list) that carries a `detailedDisplay`, the renderer
   * switches its DATA SOURCE from the summary `resultDisplay` to the full
   * `detailedDisplay` (§4.9). Kept separate from `forceShowResult`, which only
   * controls unfold/height — so main-view force scenarios (user-initiated,
   * error, confirming) still render the summary, never the full output.
   */
  fullDetail?: boolean;
  /**
   * `ui.showToolCallArgs`. When true, an extra row under the tool header
   * prints the raw `args` JSON, recovering parameters that
   * `invocation.getDescription()` summarizes away (Edit shows only the
   * filename, Read only the path). Independent of `fullDetail`, which owns
   * result-output expansion; this one only ever adds the args row.
   */
  showToolCallArgs?: boolean;
  inlineArgsLines?: number;
  limitResultToBudget?: boolean;
  trimTrailingNewlines?: boolean;
  /**
   * Whether this subagent owns keyboard input for the inline approval
   * surface — when true the focus-holder banner renders and the
   * underlying ToolConfirmationMessage receives keystrokes; when false
   * sibling subagents render a dim "Queued approval" marker instead.
   */
  isFocused?: boolean;
  /**
   * True while the tool message is rendered inside `pendingHistoryItems`
   * (live area), false (or omitted — undefined is treated as false)
   * once committed to `<Static>`. Forwarded for parity with sibling
   * renderers and possible future gating; currently inert inside this
   * component. The live-phase filter for panel-owned subagent entries
   * lives in `ToolGroupMessage` (the only call site), and the terminal
   * `SubagentScrollbackSummary` fires regardless of `isPending` so the
   * inline path can bridge the gap between `unregisterForeground`'s
   * post-delete panel-snapshot drop and the parent turn committing.
   */
  isPending?: boolean;
  /** Highlight the tool header row on hover. */
  headerHovered?: boolean;
  /** Subtle hint appended next to the tool name when hovered. */
  collapseHint?: string;
}

export const ToolMessage: React.FC<ToolMessageProps> = ({
  name,
  description,
  resultDisplay,
  confirmationDetails,
  images,
  omittedImageCount,
  visionBridgeNotice,
  detailedDisplay,
  status,
  availableTerminalHeight,
  contentWidth,
  emphasis = 'medium',
  renderOutputAsMarkdown = true,
  activeShellPtyId,
  embeddedShellFocused,
  ptyId,
  config,
  forceShowResult,
  fullDetail,
  showToolCallArgs,
  inlineArgsLines,
  limitResultToBudget,
  trimTrailingNewlines,
  args,
  isFocused,
  isPending,
  executionStartTime,
  autoApproval,
  headerHovered = false,
  collapseHint,
}) => {
  const settings = useSettings();
  const [autoApprovalNow, setAutoApprovalNow] = React.useState(() =>
    Date.now(),
  );
  const clampAutoApproval = useClampedAutoApproval();
  const clampedAutoApproval = clampAutoApproval(autoApproval);
  const shouldTrimResultTrailingNewlines =
    trimTrailingNewlines ?? autoApprovalReservesRow(clampedAutoApproval);
  const autoApprovalResult = clampedAutoApproval?.result;
  const autoApprovalStartedAt = clampedAutoApproval?.stages[0]?.startedAt;
  React.useEffect(() => {
    if (autoApprovalResult !== 'reviewing') return;
    const startedAt = autoApprovalStartedAt ?? Date.now();
    const delay = Math.max(
      0,
      autoApprovalReviewDelayMs - (Date.now() - startedAt),
    );
    const timer = setTimeout(() => setAutoApprovalNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [autoApprovalResult, autoApprovalStartedAt]);
  const autoApprovalRow = clampedAutoApproval
    ? autoApprovalDisplay(clampedAutoApproval, autoApprovalNow)
    : undefined;
  const isThisShellFocused =
    (name === SHELL_COMMAND_NAME || name === SHELL_NAME) &&
    status === ToolCallStatus.Executing &&
    ptyId === activeShellPtyId &&
    embeddedShellFocused;

  const [lastUpdateTime, setLastUpdateTime] = React.useState<Date | null>(null);
  const [userHasFocused, setUserHasFocused] = React.useState(false);
  const [showFocusHint, setShowFocusHint] = React.useState(false);

  React.useEffect(() => {
    if (resultDisplay) {
      setLastUpdateTime(new Date());
    }
  }, [resultDisplay]);

  // Shell tools surface their configured timeout via AnsiOutputDisplay as
  // soon as streaming starts. Feed it into ToolElapsedTime so the budget is
  // shown inline (`(elapsed · timeout N)`) instead of in a separate stats
  // row.
  const shellTimeoutMs = React.useMemo(() => {
    if (
      typeof resultDisplay === 'object' &&
      resultDisplay !== null &&
      'ansiOutput' in resultDisplay
    ) {
      return (resultDisplay as AnsiOutputDisplay).timeoutMs;
    }
    return undefined;
  }, [resultDisplay]);

  React.useEffect(() => {
    if (!lastUpdateTime) {
      return;
    }

    const timer = setTimeout(() => {
      setShowFocusHint(true);
    }, 5000);

    return () => clearTimeout(timer);
  }, [lastUpdateTime]);

  React.useEffect(() => {
    if (isThisShellFocused) {
      setUserHasFocused(true);
    }
  }, [isThisShellFocused]);

  const isThisShellFocusable =
    (name === SHELL_COMMAND_NAME || name === SHELL_NAME) &&
    status === ToolCallStatus.Executing &&
    config?.getShouldUseNodePtyShell();

  const shouldShowFocusHint =
    isThisShellFocusable && (showFocusHint || userHasFocused);

  const availableHeight = availableTerminalHeight
    ? Math.max(
        availableTerminalHeight - STATIC_HEIGHT - RESERVED_LINE_COUNT,
        // Auto rows have already been reserved by the group. Leave one line for the header.
        limitResultToBudget
          ? Math.min(
              MIN_TOOL_RESULT_HEIGHT,
              Math.max(1, availableTerminalHeight - 1),
            )
          : MIN_TOOL_RESULT_HEIGHT,
      )
    : undefined;
  const inlineImageHeight =
    availableHeight !== undefined && images?.length
      ? Math.max(1, Math.floor(availableHeight / (images.length + 1)))
      : availableHeight;
  // Cap inline shell output. Applies to both the streaming ANSI display and
  // the completed string display (shell.ts emits the final result as a plain
  // string via `returnDisplayMessage = result.output`). ShellStatsBar surfaces
  // hidden lines via `+N lines` for ANSI; MaxSizedBox handles overflow for string.
  const isShellTool = name === SHELL_COMMAND_NAME || name === SHELL_NAME;
  const rawShellCap =
    settings.merged.ui?.shellOutputMaxLines ?? DEFAULT_SHELL_OUTPUT_MAX_LINES;
  // Defensive: clamp non-negative integers; treat negatives / NaN / fractions
  // as the user's clear intent (0 = disable, otherwise floor to whole rows).
  const shellOutputMaxLines = Math.max(0, Math.floor(rawShellCap || 0));
  const isCappingShell =
    isShellTool &&
    shellOutputMaxLines > 0 &&
    !forceShowResult &&
    !isThisShellFocused;
  const shellCapHeight = isCappingShell
    ? Math.min(
        availableHeight ?? shellOutputMaxLines,
        shellOutputMaxLines,
        limitResultToBudget && availableTerminalHeight
          ? Math.max(1, availableTerminalHeight - 2) // header and overflow banner
          : shellOutputMaxLines,
      )
    : availableHeight;
  // String path: MaxSizedBox reserves one row for its overflow banner when
  // content overflows (see MaxSizedBox.tsx visibleContentHeight = max - 1),
  // so passing the bare cap shows N-1 content rows. ANSI pre-slices to N
  // (no MaxSizedBox overflow) and renders N rows + the ShellStatsBar line.
  // +1 keeps the two paths visually symmetric at N visible content rows.
  const shellStringCapHeight =
    isCappingShell && shellCapHeight !== undefined
      ? shellCapHeight + 1
      : availableHeight;
  // Ctrl+s ("show more lines") lifts height clamps but not the
  // ui.shellOutputMaxLines cap (#10640): when the shell cap is what hides
  // lines, keep them out of the overflow state so the ctrl+s hint does not
  // advertise lines that pressing ctrl+s cannot reveal.
  const shellCapIgnoresShowMore =
    isCappingShell && shellCapHeight === shellOutputMaxLines;
  const innerWidth = contentWidth - STATUS_INDICATOR_WIDTH;

  // Long tool call response in MarkdownDisplay doesn't respect availableTerminalHeight properly,
  // we're forcing it to not render as markdown when the response is too long, it will fallback
  // to render as plain text, which is contained within the terminal using MaxSizedBox.
  // `isCappingShell` keeps the cap honest when ctrl+s has been pressed
  // (#10640): constrainHeight=false drops the height budget (availableHeight
  // above is undefined) but the ui.shellOutputMaxLines cap still binds.
  // Resumed sessions rebuild tool displays without renderOutputAsMarkdown
  // (default true), so without this the capped shell output would escape
  // through the markdown branch, which MaxSizedBox does not contain.
  if (availableHeight || isCappingShell) {
    renderOutputAsMarkdown = false;
  }

  // §4.9: in full-detail mode, collapsible tools (read/search/list)
  // swap the summary `resultDisplay` for the complete `detailedDisplay` derived
  // from the persisted functionResponse. Only a non-empty string detail
  // qualifies; everything else (and all main-view rendering) keeps the summary.
  const usingDetailedDisplay =
    fullDetail &&
    isCollapsibleTool(name) &&
    typeof detailedDisplay === 'string' &&
    detailedDisplay.length > 0;
  // `detailedDisplay` is RAW, un-sanitized tool output (file contents, grep
  // hits, directory listings). A malicious repo could embed terminal control
  // codes that execute when the transcript renders the full content unfiltered.
  // Run it through the shared `sanitizeTerminalText` pipeline (ANSI escape + C0
  // strip + bidi strip), memoized since the content can be ~25K chars and this
  // runs on every render.
  const sanitizedDetailedDisplay = React.useMemo(
    () =>
      usingDetailedDisplay && typeof detailedDisplay === 'string'
        ? sanitizeTerminalText(detailedDisplay)
        : detailedDisplay,
    [detailedDisplay, usingDetailedDisplay],
  );
  const visionBridgeNoticeDisplay = isVisionBridgeNoticeDisplay(resultDisplay)
    ? resultDisplay
    : undefined;
  const visionBridgeNoticeText = [
    visionBridgeNoticeDisplay
      ? formatVisionBridgeNoticeDisplay(visionBridgeNoticeDisplay)
      : undefined,
    visionBridgeNotice,
  ]
    .filter((notice): notice is string => notice !== undefined)
    .map((notice) => sanitizeTerminalText(notice))
    .join('\n');
  const effectiveResultDisplay = usingDetailedDisplay
    ? sanitizedDetailedDisplay
    : visionBridgeNoticeDisplay
      ? undefined
      : ((status === ToolCallStatus.Error
          ? formatSubscriptionQuotaDisplay(resultDisplay, t)
          : undefined) ?? resultDisplay);

  // detailedDisplay is RAW tool output (file content, grep hits, directory
  // listings). Render it as plain text — Markdown formatting would turn the
  // file's own `#`/`*`/`-`/`>` characters into headings/bold/lists. The usual
  // markdown-suppression guard above doesn't catch this because fullDetail
  // lifts the height cap (availableTerminalHeight is undefined in transcript).
  if (usingDetailedDisplay) {
    renderOutputAsMarkdown = false;
  }

  const effectiveDisplayRenderer = useResultDisplayRenderer(
    effectiveResultDisplay,
  );

  // Collapse text/ANSI output for completed collapsible tools (read/search/list)
  // to reduce scrollback noise. Non-collapsible tools (command/edit/agent/MCP/etc.)
  // always show results — their output IS the answer. Canceled tools keep partial
  // output visible. Diff, plan, todo, task results always render regardless.
  const shouldCollapseResult =
    !forceShowResult &&
    status === ToolCallStatus.Success &&
    isCollapsibleTool(name) &&
    (effectiveDisplayRenderer.type === 'string' ||
      effectiveDisplayRenderer.type === 'ansi');

  const inlineToolArgs = React.useMemo(
    () =>
      showToolCallArgs
        ? formatInlineToolArgs(
            args,
            description,
            fullDetail === true,
            // The row renders at `innerWidth` (the header's status-indicator
            // gutter is padding, not content), so that is the width the
            // line cap has to reason about.
            innerWidth > 0 ? innerWidth : undefined,
            inlineArgsLines,
          )
        : undefined,
    [
      showToolCallArgs,
      args,
      description,
      fullDetail,
      innerWidth,
      inlineArgsLines,
    ],
  );

  return (
    <Box paddingY={0} flexDirection="column">
      <Box
        minHeight={1}
        backgroundColor={headerHovered ? getInteractiveSurfaceBg() : undefined}
      >
        <ToolStatusIndicator status={status} name={name} />
        <ToolInfo
          name={name}
          status={status}
          description={description}
          emphasis={emphasis}
          collapseHint={headerHovered ? collapseHint : undefined}
          hideDescription={
            status === ToolCallStatus.Confirming &&
            confirmationDetails?.type === 'info' &&
            confirmationDetails.renderPromptAsPlainText === true &&
            isDescriptionRepeatedInPrompt(
              description,
              confirmationDetails.prompt,
            )
          }
        />
        {shouldShowFocusHint && (
          <Box marginLeft={1} flexShrink={0}>
            <Text color={theme.text.accent}>
              {isThisShellFocused ? '(Focused)' : '(ctrl+f to focus)'}
            </Text>
          </Box>
        )}
        <ToolElapsedTime
          status={status}
          executionStartTime={executionStartTime}
          timeoutMs={shellTimeoutMs}
        />
        {emphasis === 'high' && <TrailingIndicator />}
      </Box>
      {inlineToolArgs !== undefined && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <Text color={theme.text.secondary} wrap="wrap">
            {inlineToolArgs}
          </Text>
        </Box>
      )}
      {autoApprovalRow && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <Text
            color={autoApprovalColor(autoApprovalRow.tone)}
            wrap="truncate-end"
          >
            {truncateToWidth(
              `${autoApprovalRow.label}${autoApprovalRow.detail ? ` · ${autoApprovalRow.detail}` : ''}`,
              Math.max(0, innerWidth),
            )}
          </Text>
        </Box>
      )}
      {visionBridgeNoticeText && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <StringResultRenderer
            data={visionBridgeNoticeText}
            renderAsMarkdown={false}
            childWidth={innerWidth}
          />
        </Box>
      )}
      {effectiveDisplayRenderer.type !== 'none' && !shouldCollapseResult && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} width="100%">
          <Box flexDirection="column">
            {effectiveDisplayRenderer.type === 'todo' && (
              <TodoResultRenderer data={effectiveDisplayRenderer.data} />
            )}
            {effectiveDisplayRenderer.type === 'findings' && (
              <FindingsDisplay data={effectiveDisplayRenderer.data} />
            )}
            {effectiveDisplayRenderer.type === 'plan' && (
              <PlanResultRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
              />
            )}
            {effectiveDisplayRenderer.type === 'advisor' && (
              <AdvisorMessage
                text={formatAdvisorDisplay(effectiveDisplayRenderer.data)}
                model={effectiveDisplayRenderer.data.model ?? description}
                containerWidth={innerWidth}
                availableTerminalHeight={availableHeight}
                isPending={isPending}
              />
            )}
            {effectiveDisplayRenderer.type === 'task' && config && (
              <SubagentExecutionRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
                config={config}
                isFocused={isFocused}
                isPending={isPending}
              />
            )}
            {effectiveDisplayRenderer.type === 'diff' && (
              <DiffResultRenderer
                data={effectiveDisplayRenderer.data}
                availableHeight={availableHeight}
                childWidth={innerWidth}
                settings={settings}
              />
            )}
            {effectiveDisplayRenderer.type === 'ansi' && (
              <>
                <AnsiOutputText
                  data={effectiveDisplayRenderer.data}
                  availableTerminalHeight={shellCapHeight}
                  maxWidth={innerWidth}
                />
                {effectiveDisplayRenderer.stats && (
                  <ShellStatsBar
                    {...effectiveDisplayRenderer.stats}
                    displayHeight={shellCapHeight}
                  />
                )}
              </>
            )}
            {effectiveDisplayRenderer.type === 'image' && config && (
              <TerminalImage
                data={effectiveDisplayRenderer.data}
                config={config}
                contentWidth={innerWidth}
                availableTerminalHeight={availableHeight}
              />
            )}
            {effectiveDisplayRenderer.type === 'string' && (
              <StringResultRenderer
                data={effectiveDisplayRenderer.data}
                renderAsMarkdown={renderOutputAsMarkdown}
                availableHeight={shellStringCapHeight}
                childWidth={innerWidth}
                registerOverflow={!shellCapIgnoresShowMore}
                trimTrailingNewlines={shouldTrimResultTrailingNewlines}
              />
            )}
          </Box>
        </Box>
      )}
      {((images?.length ?? 0) > 0 ||
        (omittedImageCount !== undefined && omittedImageCount > 0)) && (
        <Box
          paddingLeft={STATUS_INDICATOR_WIDTH}
          width="100%"
          flexDirection="column"
        >
          {images?.map((image, index) => (
            <TerminalImage
              key={index}
              image={image}
              contentWidth={innerWidth}
              availableTerminalHeight={inlineImageHeight}
            />
          ))}
          {omittedImageCount !== undefined && omittedImageCount > 0 && (
            <Text dimColor>{formatInlineImageOverflow(omittedImageCount)}</Text>
          )}
        </Box>
      )}
      {isThisShellFocused && config && (
        <Box paddingLeft={STATUS_INDICATOR_WIDTH} marginTop={1}>
          <ShellInputPrompt
            activeShellPtyId={activeShellPtyId ?? null}
            focus={embeddedShellFocused}
          />
        </Box>
      )}
    </Box>
  );
};

/**
 * Absolute column cap for the inline args row in the main view. Generous enough
 * for a real MCP payload, small enough that a WriteFile `content` arg cannot
 * bury the conversation. Applies when the row width is unknown; otherwise
 * whichever of this and `TOOL_ARGS_INLINE_MAX_LINES` is tighter wins. Lifted in
 * full-detail mode — `ui.showToolCallArgs` gives you the args, Ctrl+O gives you
 * everything.
 */
const TOOL_ARGS_INLINE_MAX_CHARS = 1000;

/**
 * Wrapped-row cap for the inline args row.
 *
 * `ToolGroupMessage` budgets terminal height per tool from
 * `availableTerminalHeight - staticHeight - countOneLineToolCalls`, and that
 * budget only ever reaches the result-output renderers — a tool with no
 * `resultDisplay` is counted as exactly one line. The args row sits outside
 * both, so a character-only cap let a single pending batch draw far past the
 * viewport (six calls at the 1000-char cap measured ~72 rows into a 20-row
 * frame). Once the live, non-`<Static>` frame exceeds the terminal height,
 * ink's `shouldClearTerminalForFrame` wipes scrollback on every repaint —
 * exactly the #5798 condition the parallel-agent hand-off above exists to
 * avoid. Bounding the row in *rows* keeps a group's live frame proportional to
 * its tool count; Ctrl+O remains the release valve.
 */
export const TOOL_ARGS_INLINE_MAX_LINES = 2;

/**
 * One-line JSON for the `ui.showToolCallArgs` row, or undefined when there is
 * nothing worth adding. Serializes `args`, then defers to
 * {@link formatInlineToolArgsJson} for the row itself.
 */
export function formatInlineToolArgs(
  args: Record<string, unknown> | undefined,
  description: string,
  uncapped: boolean,
  rowWidth?: number,
  maxLines = TOOL_ARGS_INLINE_MAX_LINES,
): string | undefined {
  if (!args || Object.keys(args).length === 0) {
    return undefined;
  }

  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    // Circular or otherwise unserializable args — the header line is all we
    // can honestly show.
    return undefined;
  }

  return formatInlineToolArgsJson(
    json,
    description,
    uncapped,
    rowWidth,
    maxLines,
  );
}

/**
 * The `ui.showToolCallArgs` row over an already-serialized `json`, so a renderer
 * that carries the call's arguments as text (OpenTUI's `tool-args` event) draws
 * the same row as this one rather than keeping a second copy of the policy.
 *
 * Skipped when `description` already IS the args JSON: MCP invocations return
 * `safeJsonStringify(params)` from `getDescription()`, so rendering both would
 * print the same payload twice.
 *
 * The result is model- and MCP-controlled text, so it goes through the same
 * `sanitizeTerminalText` pipeline as the other untrusted renders in this
 * component (`detailedDisplay`, the vision-bridge notice). `JSON.stringify`
 * escapes C0 controls and `escapeAnsiCtrlCodes` neutralizes ESC-prefixed
 * sequences, but neither touches Unicode bidi overrides — which would let a
 * malicious arg visually reorder the very payload this row exists to expose
 * (Trojan Source, CVE-2021-42572).
 *
 * Sanitization runs last, on the returned string: the dedup comparison and the
 * `+N chars` accounting below both read the raw `json`, so the hidden-character
 * count stays honest about the actual arguments.
 *
 * `rowWidth` is the width in columns the row renders at (`innerWidth` in the
 * component). When given, the row is bounded to `TOOL_ARGS_INLINE_MAX_LINES`
 * wrapped rows rather than by character count alone — see that constant.
 */
export function formatInlineToolArgsJson(
  json: string,
  description: string,
  uncapped: boolean,
  rowWidth?: number,
  maxLines = TOOL_ARGS_INLINE_MAX_LINES,
): string | undefined {
  const trimmedDescription = description.trim();
  if (trimmedDescription.startsWith('{')) {
    try {
      if (
        JSON.stringify(JSON.parse(trimmedDescription) as unknown) === json ||
        trimmedDescription === json
      ) {
        return undefined;
      }
    } catch {
      // Only looks like JSON — fall through and render the args row.
    }
  }

  if (uncapped) {
    return sanitizeTerminalText(json);
  }

  // Whichever bound is tighter. Without a known row width the column cap is all
  // we have; with one, `TOOL_ARGS_INLINE_MAX_LINES` rows is the real ceiling.
  const budget =
    rowWidth !== undefined && rowWidth > 0
      ? Math.min(TOOL_ARGS_INLINE_MAX_CHARS, Math.floor(rowWidth) * maxLines)
      : TOOL_ARGS_INLINE_MAX_CHARS;

  // Reserve the marker's own columns inside the budget — otherwise the
  // `+N chars` tail is precisely what spills onto the row after the last one we
  // are allowed to draw. `json.length` is an upper bound on the digit count.
  const markerWidth = `… +${json.length} chars (${toggleKeyHint})`.length;
  const headBudget = Math.max(1, budget - markerWidth);

  // Walk code points, measuring columns. Two reasons not to `slice` code units:
  // a raw cut can land between the halves of a surrogate pair (an emoji or a
  // supplementary-plane CJK char in an argument) and leave an orphan the
  // terminal draws as a replacement glyph; and columns, not code units, are
  // what decide where ink wraps — a full-width CJK argument fills the row in
  // half the characters.
  let columns = 0;
  let cut = -1;
  for (let i = 0; i < json.length; ) {
    const unit = json.charCodeAt(i);
    const size =
      unit >= 0xd800 && unit <= 0xdbff && i + 1 < json.length ? 2 : 1;
    const width = Math.max(getCachedStringWidth(json.slice(i, i + size)), 1);
    if (columns + width > headBudget) {
      cut = i;
      break;
    }
    columns += width;
    i += size;
  }

  if (cut < 0) {
    return sanitizeTerminalText(json);
  }

  // `+N chars` counts code points, matching the rest of this file's
  // `toCodePoints` accounting: a code-unit count over-reports by one per astral
  // character, so a payload of emoji would advertise twice what Ctrl+O reveals.
  let hidden = 0;
  for (let i = cut; i < json.length; ) {
    const unit = json.charCodeAt(i);
    i += unit >= 0xd800 && unit <= 0xdbff && i + 1 < json.length ? 2 : 1;
    hidden++;
  }
  return sanitizeTerminalText(
    `${json.slice(0, cut)}… +${hidden} chars (${toggleKeyHint})`,
  );
}

function isDescriptionRepeatedInPrompt(
  description: string,
  prompt: string,
): boolean {
  try {
    const parsed: unknown = JSON.parse(description);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return false;
    }
    const values = Object.values(parsed);
    if (
      values.length === 0 ||
      !values.every((value): value is string => typeof value === 'string')
    ) {
      return false;
    }
    const promptValues = prompt.split('\n').flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line);
        return typeof value === 'string' ? [value] : [];
      } catch {
        return [];
      }
    });
    return values.every((value) => promptValues.includes(value));
  } catch {
    return false;
  }
}

type ToolInfo = {
  name: string;
  description: string;
  status: ToolCallStatus;
  emphasis: TextEmphasis;
  hideDescription?: boolean;
  collapseHint?: string;
};
const ToolInfo: React.FC<ToolInfo> = ({
  name,
  description,
  status,
  emphasis,
  hideDescription,
  collapseHint,
}) => {
  const nameColor = React.useMemo<string>(() => {
    switch (emphasis) {
      case 'high':
        return theme.text.primary;
      case 'medium':
        return theme.text.primary;
      case 'low':
        return theme.text.secondary;
      default: {
        const exhaustiveCheck: never = emphasis;
        return exhaustiveCheck;
      }
    }
  }, [emphasis]);
  return (
    <Box flexGrow={1}>
      <Text wrap="wrap" strikethrough={status === ToolCallStatus.Canceled}>
        <ShimmerText
          text={localizeToolDisplayName(name)}
          active={status === ToolCallStatus.Executing}
          color={nameColor}
          bold
        />
        {collapseHint && (
          <Text color={theme.text.accent}>{` · ${collapseHint}`}</Text>
        )}
        {!hideDescription && (
          <>
            {' '}
            <Text color={theme.text.secondary}>{description}</Text>
          </>
        )}
      </Text>
    </Box>
  );
};

const TrailingIndicator: React.FC = () => (
  <Text color={theme.text.primary} wrap="truncate">
    {' '}
    ←
  </Text>
);
