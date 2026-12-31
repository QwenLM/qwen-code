/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Box, Text } from 'ink';
import { ToolResultDisplay } from './ToolResultDisplay.js';
import { ToolStatusIndicator } from './ToolShared.js';
import type { ToolMessageProps } from './ToolMessage.js';
import {
  SHELL_COMPACT_FOLD_THRESHOLD_COMPLETED,
  SHELL_COMPACT_MAX_LINES_COMPLETED,
  SHELL_COMPACT_MAX_LINES_EXECUTING,
} from '../../constants.js';
import { useFoldState } from '../../contexts/FoldStateContext.js';
import {
  type Config,
  CoreToolCallStatus,
  SHELL_PROGRESS_THRESHOLD_MS,
} from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { Command } from '../../key/keyBindings.js';
import { ToolContainer } from './ToolContainer.js';
import { FoldLevel, INDENT } from '../../constants/messageLayout.js';
import { formatBytes, formatDuration } from '../../utils/formatters.js';
import { useShellElapsedTime } from '../../hooks/useShellElapsedTime.js';
import stripAnsi from 'strip-ansi';
import { wrapAnsi } from '../../../ink/wrapAnsi.js';

const DESCRIPTION_MAX_LINES = 2;
const DESCRIPTION_MAX_CHARS = 160;
const SHELL_PREVIEW_EXACT_WRAP_MAX_CHARS = 8192;
const SHELL_PREVIEW_EXACT_WRAP_MAX_LINES = 200;
const ESC_CHAR_CODE = 0x1b;
const BEL_CHAR_CODE = 0x07;

function isCsiParamByte(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x3b || // ;
    code === 0x3a || // :
    code === 0x3f // ?
  );
}

/** Trim an incomplete trailing ESC / CSI / OSC sequence left by a raw slice. */
function trimIncompleteAnsiTail(str: string): string {
  const escIdx = str.lastIndexOf('\x1b');
  if (escIdx === -1) return str;
  if (escIdx === str.length - 1) return str.slice(0, escIdx);
  const next = str.charCodeAt(escIdx + 1);
  if (next === 0x5b) {
    // '[' CSI: incomplete if all remaining bytes are param bytes
    for (let i = escIdx + 2; i < str.length; i++) {
      if (!isCsiParamByte(str.charCodeAt(i))) return str;
    }
    return str.slice(0, escIdx);
  }
  if (next === 0x5d) {
    // ']' OSC: incomplete if no BEL terminator appears after ESC ]
    for (let i = escIdx + 2; i < str.length; i++) {
      if (str.charCodeAt(i) === BEL_CHAR_CODE) return str;
    }
    return str.slice(0, escIdx);
  }
  return str;
}

function isIncompleteCsiPrefix(str: string, escIdx: number, end: number): boolean {
  if (escIdx + 1 >= end || str.charCodeAt(escIdx + 1) !== 0x5b) return false;
  for (let i = escIdx + 2; i < end; i++) {
    if (!isCsiParamByte(str.charCodeAt(i))) return false;
  }
  return true;
}

function isIncompleteOscPrefix(str: string, escIdx: number, end: number): boolean {
  if (escIdx + 1 >= end || str.charCodeAt(escIdx + 1) !== 0x5d) return false;
  for (let i = escIdx + 2; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c === BEL_CHAR_CODE || c === ESC_CHAR_CODE) return false;
  }
  return true;
}

function visibleLength(line: string): number {
  return line.includes('\x1b') ? stripAnsi(line).length : line.length;
}

function estimateWrappedLines(lines: readonly string[], width: number): number {
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    const len = visibleLength(lines[i]);
    total += len === 0 ? 1 : Math.max(1, Math.ceil(len / width));
  }
  return total;
}

/**
 * Slice the start of a line up to `maxChars` without splitting a UTF-16
 * surrogate pair or leaving an incomplete ANSI escape sequence at the cut.
 */
function safeSliceAnsiHead(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let cut = maxChars;
  if (cut > 0) {
    const prev = line.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut--;
  }
  let out = line.slice(0, cut);
  if (out.includes('\x1b')) {
    out = trimIncompleteAnsiTail(out) + '\x1b[0m';
  }
  return out;
}

/**
 * Slice the tail of a line up to `maxChars` without splitting a UTF-16
 * surrogate pair or landing mid-way inside an ANSI CSI/OSC escape sequence.
 */
function safeSliceAnsiTail(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let start = line.length - maxChars;
  const code = line.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;

  const lookbackStart = Math.max(0, start - 64);
  const escIdx = line.lastIndexOf('\x1b', start - 1);
  if (escIdx >= lookbackStart) {
    if (isIncompleteCsiPrefix(line, escIdx, start)) {
      // Advance past the CSI final byte (0x40..0x7e)
      let i = start;
      while (i < line.length) {
        const c = line.charCodeAt(i);
        i++;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      start = i;
    } else if (isIncompleteOscPrefix(line, escIdx, start)) {
      const bel = line.indexOf('\x07', start);
      const st = line.indexOf('\x1b\\', start);
      if (bel !== -1 && (st === -1 || bel < st)) {
        start = bel + 1;
      } else if (st !== -1) {
        start = st + 2;
      }
    }
  }
  return line.slice(start);
}

function computeCompactShellPreview(
  resultDisplay: string,
  contentWidth: number,
  isExecuting: boolean,
  progressTotalLines: number | undefined,
): { lines: string[]; hidden: number } {
  const rawLines = resultDisplay.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const needsPreslice =
    resultDisplay.length > SHELL_PREVIEW_EXACT_WRAP_MAX_CHARS ||
    rawLines.length > SHELL_PREVIEW_EXACT_WRAP_MAX_LINES;

  let wrappedLines: string[];
  let totalVisualLines: number;

  if (!needsPreslice) {
    wrappedLines = wrapAnsi(resultDisplay, contentWidth, {
      hard: true,
      wordWrap: false,
      trim: false,
    }).split('\n');
    if (wrappedLines.length > 0 && wrappedLines[wrappedLines.length - 1] === '') {
      wrappedLines.pop();
    }
    totalVisualLines = wrappedLines.length;
  } else {
    const charBudget = Math.max(
      2048,
      (Math.max(
        SHELL_COMPACT_FOLD_THRESHOLD_COMPLETED,
        SHELL_COMPACT_MAX_LINES_EXECUTING,
      ) +
        2) *
        contentWidth *
        4,
    );
    const previewRawCount = isExecuting
      ? SHELL_COMPACT_MAX_LINES_EXECUTING + 1
      : SHELL_COMPACT_FOLD_THRESHOLD_COMPLETED + 1;
    const sliceStart = isExecuting
      ? Math.max(0, rawLines.length - previewRawCount)
      : 0;
    const sliceEnd = isExecuting
      ? rawLines.length
      : Math.min(rawLines.length, previewRawCount);

    let extraOmittedVisual = 0;
    const boundedPreview = rawLines.slice(sliceStart, sliceEnd).map((line) => {
      if (line.length <= charBudget) return line;
      const sliced = isExecuting
        ? safeSliceAnsiTail(line, charBudget)
        : safeSliceAnsiHead(line, charBudget);
      const omittedVisible = Math.max(
        0,
        visibleLength(line) - visibleLength(sliced),
      );
      extraOmittedVisual += Math.ceil(omittedVisible / contentWidth);
      return sliced;
    });

    wrappedLines = wrapAnsi(boundedPreview.join('\n'), contentWidth, {
      hard: true,
      wordWrap: false,
      trim: false,
    }).split('\n');

    const unseenEstimated = isExecuting
      ? sliceStart > 0
        ? estimateWrappedLines(rawLines.slice(0, sliceStart), contentWidth)
        : 0
      : sliceEnd < rawLines.length
        ? estimateWrappedLines(rawLines.slice(sliceEnd), contentWidth)
        : 0;
    totalVisualLines =
      wrappedLines.length + extraOmittedVisual + unseenEstimated;
  }

  if (!isExecuting) {
    // Keep a four-line completed result intact. Longer results use the
    // three-line preview, with the final result as the source of truth for
    // the hidden count rather than potentially stale live progress.
    const shouldCollapse =
      totalVisualLines > SHELL_COMPACT_FOLD_THRESHOLD_COMPLETED;
    return {
      lines: shouldCollapse
        ? wrappedLines.slice(0, SHELL_COMPACT_MAX_LINES_COMPLETED)
        : wrappedLines,
      hidden: shouldCollapse
        ? Math.max(1, totalVisualLines - SHELL_COMPACT_MAX_LINES_COMPLETED)
        : 0,
    };
  }

  // A running result only contains a bounded tail window, so progress is
  // the authoritative source for the total line count in this state.
  const effectiveTotal = Math.max(totalVisualLines, progressTotalLines ?? 0);
  return {
    lines: wrappedLines.slice(-SHELL_COMPACT_MAX_LINES_EXECUTING),
    hidden: Math.max(0, effectiveTotal - SHELL_COMPACT_MAX_LINES_EXECUTING),
  };
}

const backgroundKey = formatCommand(Command.TOGGLE_BACKGROUND_SHELL);
const expandKey = formatCommand(Command.SHOW_MORE_LINES);

/** Truncate text by line count and character length, appending '…' if truncated. */
function truncateHeaderText(text: string): string {
  const lines = text.split('\n');
  const needsLineTruncation = lines.length > DESCRIPTION_MAX_LINES;
  const needsCharTruncation = text.length > DESCRIPTION_MAX_CHARS;
  if (!needsLineTruncation && !needsCharTruncation) {
    return text;
  }
  let truncated = needsLineTruncation
    ? lines.slice(0, DESCRIPTION_MAX_LINES).join('\n')
    : text;
  if (truncated.length > DESCRIPTION_MAX_CHARS) {
    truncated = truncated.slice(0, DESCRIPTION_MAX_CHARS);
  }
  return truncated.trim() + '…';
}

function getResultColor(status: CoreToolCallStatus): string {
  if (status === CoreToolCallStatus.Success) return theme.status.success;
  if (status === CoreToolCallStatus.Error) return theme.status.error;
  return theme.text.secondary;
}

/** True when the tool is still in-flight or awaiting user action. */
function isActiveStatus(status: CoreToolCallStatus): boolean {
  return (
    status === CoreToolCallStatus.Executing ||
    status === CoreToolCallStatus.Validating ||
    status === CoreToolCallStatus.AwaitingApproval ||
    status === CoreToolCallStatus.Scheduled
  );
}

export interface ShellToolMessageProps extends ToolMessageProps {
  config?: Config;
  isExpandable?: boolean;
}

interface ShellExecutionStatusProps {
  elapsedSeconds: number;
  showDetails: boolean;
  shellProgress: ShellToolMessageProps['shellProgress'];
  showBackgroundHint: boolean;
  hasOutput: boolean;
  hiddenLineCount: number;
  showOutputBytes?: boolean;
}

export const ShellExecutionStatus: React.FC<ShellExecutionStatusProps> = ({
  elapsedSeconds,
  showDetails,
  shellProgress,
  showBackgroundHint,
  hasOutput,
  hiddenLineCount,
  showOutputBytes = true,
}) => {
  const showOutputMetadata = showDetails && hasOutput;
  const elapsedLabel =
    elapsedSeconds < 60
      ? `${elapsedSeconds}s`
      : formatDuration(elapsedSeconds * 1000);
  const lineSummary = shellProgress?.totalLines
    ? `~${shellProgress.totalLines} lines`
    : !shellProgress && hiddenLineCount > 0
      ? `+${hiddenLineCount} lines`
      : null;
  const metadata = [
    lineSummary,
    `(${elapsedLabel})`,
    showOutputBytes && shellProgress && shellProgress.totalBytes > 0
      ? formatBytes(shellProgress.totalBytes)
      : null,
  ].filter((value): value is string => value !== null);

  return (
    <>
      <Box>
        <Text color={theme.text.secondary}>
          {showOutputMetadata
            ? metadata.join(' ')
            : `Running…${showDetails ? ` (${elapsedLabel})` : ''}`}
        </Text>
      </Box>
      {showBackgroundHint && (
        <Box>
          <Text color={theme.text.secondary}>
            ({backgroundKey} to run in background)
          </Text>
        </Box>
      )}
    </>
  );
};

export const ShellToolMessage: React.FC<ShellToolMessageProps> = ({
  name,
  description,
  displayTitle,
  resultDisplay,
  status,
  availableTerminalHeight,
  terminalWidth,
  executionId,
  config: _config,
  isExpandable = true,
  isClientInitiated,
  originalRequestName,
  shellProgress,
  startedAt,
}) => {
  const { globalFoldLevel } = useFoldState();
  const isExpanded = globalFoldLevel === FoldLevel.FullyExpanded;

  const headerText = displayTitle ?? description ?? '';
  const displayDesc = isExpanded
    ? headerText
    : truncateHeaderText(headerText);

  const resultColor = getResultColor(status);
  const isExecuting = status === CoreToolCallStatus.Executing;
  const { elapsedMs, elapsedSeconds } = useShellElapsedTime(
    startedAt,
    isExecuting,
  );
  const showRunningDetails =
    isExecuting && elapsedMs >= SHELL_PROGRESS_THRESHOLD_MS;

  const outputInfo = React.useMemo(() => {
    if (!resultDisplay || isExpanded) {
      return { lines: null, hidden: 0 };
    }

    if (typeof resultDisplay === 'string') {
      const contentWidth = Math.max(1, terminalWidth - INDENT.TOOL_PAYLOAD);
      return computeCompactShellPreview(
        resultDisplay,
        contentWidth,
        isExecuting,
        shellProgress?.totalLines,
      );
    }

    return { lines: null, hidden: 0 };
  }, [
    resultDisplay,
    isExpanded,
    shellProgress,
    isExecuting,
    terminalWidth,
  ]);

  const hasCompactOutput =
    outputInfo.lines !== null && outputInfo.lines.length > 0;
  // Exclude empty string — that case is handled by the no-output indicator
  const useToolResultFallback =
    !isExpanded &&
    resultDisplay != null &&
    resultDisplay !== '' &&
    outputInfo.lines === null;

  const hasNoOutput = resultDisplay == null || resultDisplay === '';
  const inFlight = isActiveStatus(status);
  const canBackground = isExecuting && executionId != null;
  const showBackgroundHint =
    canBackground && showRunningDetails && !isExpanded;
  const showRunningOnly = isExecuting && !showRunningDetails;
  const hasVisibleOutput =
    (isExpanded && !hasNoOutput) ||
    (!isExpanded &&
      !showRunningOnly &&
      (hasCompactOutput || useToolResultFallback));
  const hasContent =
    isExecuting ||
    (!isExpanded && hasCompactOutput) ||
    useToolResultFallback ||
    (isExpanded && !hasNoOutput) ||
    (hasNoOutput && !inFlight);

  const headerRow = (
    <Box flexDirection="row">
      <ToolStatusIndicator status={status} isFocused={false} />
      <Text wrap="wrap">
        <Text color={theme.text.primary} bold>
          {name}
        </Text>
        {displayDesc ? (
          <Text color={theme.text.response}>({displayDesc})</Text>
        ) : null}
        {originalRequestName && originalRequestName !== name ? (
          <Text color={theme.ui.comment} italic>
            {' '}
            from {originalRequestName}
          </Text>
        ) : null}
      </Text>
    </Box>
  );

  const content = (
    <>
      {/* ── Compact output (default view) ── */}
      {!isExpanded && hasCompactOutput && !showRunningOnly && (
        <Box flexDirection="column">
          {outputInfo.lines.map((line: string, i: number) => (
            <Box key={i} overflow="hidden" height={1}>
              <Text wrap="truncate" color={theme.text.secondary}>
                {line}
              </Text>
            </Box>
          ))}
          {outputInfo.hidden > 0 && !isExecuting && (
            <Box>
              <Text color={theme.text.secondary}>
                &hellip; +{outputInfo.hidden} lines
                {isExpandable ? ` (${expandKey} to expand)` : ''}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {/* ── Compact fallback for structured results ── */}
      {useToolResultFallback && !showRunningOnly && (
        <ToolResultDisplay
          resultDisplay={resultDisplay}
          availableTerminalHeight={availableTerminalHeight}
          terminalWidth={terminalWidth}
          renderOutputAsMarkdown={true}
          hasFocus={false}
          maxLines={SHELL_COMPACT_MAX_LINES_COMPLETED}
        />
      )}

      {/* ── Expanded output (ctrl+o) ── */}
      {isExpanded && !hasNoOutput && (
        <>
          <ToolResultDisplay
            resultDisplay={resultDisplay}
            availableTerminalHeight={availableTerminalHeight}
            terminalWidth={terminalWidth}
            renderOutputAsMarkdown={true}
            hasFocus={false}
          />
        </>
      )}

      {isExecuting && (
        <ShellExecutionStatus
          elapsedSeconds={elapsedSeconds}
          showDetails={showRunningDetails}
          shellProgress={shellProgress}
          showBackgroundHint={showBackgroundHint}
          hasOutput={hasVisibleOutput}
          hiddenLineCount={isExpanded ? 0 : outputInfo.hidden}
          showOutputBytes={!isClientInitiated}
        />
      )}

      {/* ── No output indicator (both views) ── */}
      {hasNoOutput && !inFlight && (
        <Text color={resultColor}>(no output)</Text>
      )}
    </>
  );

  return (
    <ToolContainer header={headerRow} terminalWidth={terminalWidth}>
      {hasContent ? content : null}
    </ToolContainer>
  );
};
