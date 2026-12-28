/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import type { ThoughtSummary } from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';
import { normalizeEscapedNewlines } from '../../utils/textUtils.js';
import { useFoldState } from '../../contexts/FoldStateContext.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { Command } from '../../key/keyBindings.js';
import { wrapAnsi } from '../../../ink/wrapAnsi.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { INDENT } from '../../constants/messageLayout.js';

interface ThinkingMessageProps {
  thought: ThoughtSummary;
  terminalWidth: number;
  isFirstThinking?: boolean;
  /** Force folding even when the surrounding FoldState is FullyExpanded (e.g. older thinking blocks in default Ctrl+O transcript view). */
  forceFold?: boolean;
  /** Shortcut label shown in the folded indicator (defaults to Ctrl+O). */
  expandHintKey?: string;
}

/** Aligns the thinking rail with tool/subagent container borders. */
const THINKING_LEFT_OFFSET = INDENT.FEED_LEFT_OFFSET;
/** Total horizontal chrome consumed before thinking text starts. */
const THINKING_CHROME_WIDTH =
  THINKING_LEFT_OFFSET + FEED_MARKER.thinkingRail.length;

/** Visual rows to show at the top when collapsed */
const THINKING_HEAD_ROWS = 2;
/** Visual rows to show at the bottom when collapsed */
const THINKING_TAIL_ROWS = 3;
const FOLD_THRESHOLD = THINKING_HEAD_ROWS + THINKING_TAIL_ROWS;
const EXPAND_KEY = formatCommand(Command.SHOW_MORE_LINES);

interface VisualWrapResult {
  /** All visual rows after wrapping */
  allRows: string[];
  /** Head rows to show when folded, or null if no fold needed */
  headRows: string[] | null;
  /** Tail rows to show when folded, or null if no fold needed */
  tailRows: string[] | null;
  /** Number of hidden visual rows, 0 if no fold */
  foldedRows: number;
}

/**
 * Pre-wrap text with wrapAnsi to get visual rows, then compute head/tail
 * slices for folding. For large folded thoughts, slice head and tail within
 * a character budget before wrapping so unseen middle rows are never wrapped.
 */
const THINKING_EXACT_WRAP_MAX_CHARS = 4096;

function sliceHeadSafe(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let cut = maxChars;
  if (cut > 0) {
    const prev = line.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) cut--;
  }
  return line.slice(0, cut);
}

function sliceTailSafe(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line;
  let start = line.length - maxChars;
  const code = line.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return line.slice(start);
}

function computeVisualWrap(
  lines: string[],
  contentWidth: number,
  shouldFold: boolean,
): VisualWrapResult {
  if (shouldFold && lines.length > 0) {
    let totalChars = 0;
    for (let i = 0; i < lines.length; i++) {
      totalChars += lines[i].length + 1;
    }
    if (
      lines.length > FOLD_THRESHOLD + 2 ||
      totalChars > THINKING_EXACT_WRAP_MAX_CHARS
    ) {
      const charBudget = Math.max(1024, (FOLD_THRESHOLD + 2) * contentWidth * 4);
      const headCount = Math.min(lines.length, THINKING_HEAD_ROWS + 1);
      const tailStart = Math.max(0, lines.length - (THINKING_TAIL_ROWS + 1));

      const headSlice = lines
        .slice(0, headCount)
        .map((l) => sliceHeadSafe(l, charBudget));
      const tailSlice = lines
        .slice(tailStart)
        .map((l) => sliceTailSafe(l, charBudget));

      const headWrapped = wrapAnsi(headSlice.join('\n'), contentWidth, {
        hard: true,
        trim: true,
      }).split('\n');
      const tailWrapped = wrapAnsi(tailSlice.join('\n'), contentWidth, {
        hard: true,
        trim: true,
      }).split('\n');

      let estimatedTotal = 0;
      for (let i = 0; i < lines.length; i++) {
        const len = lines[i].length;
        estimatedTotal +=
          len === 0 ? 1 : Math.max(1, Math.ceil(len / contentWidth));
      }
      const total = Math.max(
        estimatedTotal,
        headWrapped.length + (tailStart >= headCount ? tailWrapped.length : 0),
      );
      if (total > FOLD_THRESHOLD) {
        return {
          allRows: [],
          headRows: headWrapped.slice(0, THINKING_HEAD_ROWS),
          tailRows: tailWrapped.slice(-THINKING_TAIL_ROWS),
          foldedRows: Math.max(1, total - FOLD_THRESHOLD),
        };
      }
    }
  }

  const joined = lines.join('\n');
  const wrapped = wrapAnsi(joined, contentWidth, {
    hard: true,
    trim: true,
  });
  const allRows = wrapped.split('\n');
  const total = allRows.length;

  if (!shouldFold || total <= FOLD_THRESHOLD) {
    return { allRows, headRows: null, tailRows: null, foldedRows: 0 };
  }

  return {
    allRows,
    headRows: allRows.slice(0, THINKING_HEAD_ROWS),
    tailRows: allRows.slice(-THINKING_TAIL_ROWS),
    foldedRows: total - THINKING_HEAD_ROWS - THINKING_TAIL_ROWS,
  };
}

export function normalizeThoughtLines(thought: ThoughtSummary): string[] {
  const subject = normalizeEscapedNewlines(thought.subject).trim();
  const description = normalizeEscapedNewlines(thought.description).trim();

  const isNoise = (text: string) => {
    const trimmed = text.trim();
    return !trimmed || /^\.+$/.test(trimmed);
  };

  const lines: string[] = [];

  if (subject && !isNoise(subject)) {
    lines.push(subject);
  }

  if (description) {
    const descriptionLines = description
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !isNoise(line));
    lines.push(...descriptionLines);
  }

  return lines;
}

export function hasRenderableThought(thought: ThoughtSummary): boolean {
  return normalizeThoughtLines(thought).length > 0;
}

/**
 * Renders a model's thought as a quiet side-channel rail.
 */
export const ThinkingMessage: React.FC<ThinkingMessageProps> = ({
  thought,
  terminalWidth,
  isFirstThinking,
  forceFold = false,
  expandHintKey = EXPAND_KEY,
}) => {
  const fullLines = useMemo(() => normalizeThoughtLines(thought), [thought]);
  const { constrainHeight } = useFoldState();
  const shouldFold = constrainHeight || forceFold;

  const contentWidth = Math.max(1, terminalWidth - THINKING_CHROME_WIDTH);
  const wrap = useMemo(
    () => computeVisualWrap(fullLines, contentWidth, shouldFold),
    [fullLines, contentWidth, shouldFold],
  );
  const isFolded = wrap.headRows !== null;

  if (fullLines.length === 0) {
    return null;
  }

  return (
    <Box width={terminalWidth} flexDirection="column">
      {isFirstThinking && (
        <Box paddingLeft={THINKING_LEFT_OFFSET}>
          <Text color={theme.text.primary} italic>
            {FEED_MARKER.thinkingHeader}
          </Text>
        </Box>
      )}

      <Box flexDirection="column">
        {isFolded ? (
          <>
            {wrap.headRows!.map((row, index) => (
              <Box key={`row-${index}`} paddingLeft={THINKING_LEFT_OFFSET}>
                <Text color={theme.border.default}>
                  {FEED_MARKER.thinkingRail}
                </Text>
                <Text color={theme.text.secondary} italic>
                  {row}
                </Text>
              </Box>
            ))}
            <Box paddingLeft={THINKING_LEFT_OFFSET}>
              <Text color={theme.border.default}>
                {FEED_MARKER.thinkingRail}
              </Text>
              <Text color={theme.border.default}>
                {`… +${wrap.foldedRows} rows (${expandHintKey})`}
              </Text>
            </Box>
            {wrap.tailRows!.map((row, index) => (
              <Box
                key={`row-${THINKING_HEAD_ROWS + 1 + index}`}
                paddingLeft={THINKING_LEFT_OFFSET}
              >
                <Text color={theme.border.default}>
                  {FEED_MARKER.thinkingRail}
                </Text>
                <Text color={theme.text.secondary} italic>
                  {row}
                </Text>
              </Box>
            ))}
          </>
        ) : (
          wrap.allRows.map((row, index) => (
            <Box key={`row-${index}`} paddingLeft={THINKING_LEFT_OFFSET}>
              <Text color={theme.border.default}>
                {FEED_MARKER.thinkingRail}
              </Text>
              <Text color={theme.text.secondary} italic>
                {row}
              </Text>
            </Box>
          ))
        )}
      </Box>
    </Box>
  );
};
