/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { RespondingSpinner } from './RespondingSpinner.js';
import { ShimmerText } from './shared/ShimmerText.js';
import { WAITING_SPINNER_FRAME } from '../constants.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useAnimationFrame } from '../hooks/useAnimationFrame.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { t } from '../../i18n/index.js';

interface LoadingIndicatorProps {
  currentLoadingPhrase?: string;
  elapsedTime: number;
  showCancelHint?: boolean;
  rightContent?: React.ReactNode;
  candidatesTokens?: number;
  taskStartTokens?: number;
  taskStartStreamingChars?: number;
  /**
   * Live-updating character counter for the streaming response. When provided
   * together with `isStreaming`, the indicator animates a token estimate
   * (chars / 4) internally, so the animation never re-renders `Composer` or
   * the input prompt.
   */
  streamingCharsRef?: React.RefObject<number>;
  /** Whether to poll `streamingCharsRef` (true during Responding/WaitingForConfirmation). */
  isStreaming?: boolean;
  /** Show live response speed next to the token counter. */
  showResponseTokensPerSecond?: boolean;
  /**
   * True when receiving content (shows ↓ arrow), false when waiting for API
   * response (shows ↑ arrow).
   * @default true
   */
  isReceivingContent?: boolean;
}

export const LoadingIndicator: React.FC<LoadingIndicatorProps> = ({
  currentLoadingPhrase,
  elapsedTime,
  showCancelHint = true,
  rightContent,
  candidatesTokens,
  taskStartTokens = 0,
  taskStartStreamingChars = 0,
  streamingCharsRef,
  isStreaming,
  showResponseTokensPerSecond = false,
  isReceivingContent = true,
}) => {
  const streamingState = useStreamingContext();
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);

  // Animate the streaming-chars counter locally so only this component
  // re-renders on each animation frame (100ms ≈ spinner cadence). Siblings
  // like InputPrompt / Footer stay static, which eliminates terminal flicker
  // during streaming output.
  const fallbackRef = useRef(0);
  const animatedChars = useAnimationFrame(
    streamingCharsRef ?? fallbackRef,
    streamingCharsRef && isStreaming ? 100 : null,
  );

  if (streamingState === StreamingState.Idle) {
    return null;
  }

  // The spinner row shows status only: phrase, timer, token estimate, and the
  // cancel affordance. Model reasoning lives in the collapsible thinking block
  // in history, not here.
  const primaryText = currentLoadingPhrase;

  const streamingTokens = streamingCharsRef ? Math.round(animatedChars / 4) : 0;
  const outputTokens = (candidatesTokens ?? 0) + streamingTokens;
  const taskStartStreamingTokens = streamingCharsRef
    ? Math.round(taskStartStreamingChars / 4)
    : 0;
  const outputTokensSinceTimerStart = Math.max(
    0,
    outputTokens - taskStartTokens - taskStartStreamingTokens,
  );
  const showTokens = !isNarrow && outputTokens > 0;
  const tokenArrow = isReceivingContent ? '↓' : '↑';

  // Keep the timer's sub-second precision for rate calculations, but display
  // only completed whole seconds in the status line.
  const timeStr =
    elapsedTime < 60
      ? `${Math.floor(Math.max(0, elapsedTime))}s`
      : formatDuration(elapsedTime * 1000);

  const tokenStr = showTokens
    ? ` · ${tokenArrow} ${formatTokenCount(outputTokens)} tokens`
    : '';
  const tokenRateStr =
    showTokens &&
    showResponseTokensPerSecond &&
    isReceivingContent &&
    elapsedTime > 0
      ? ` · ${formatTokensPerSecond(outputTokensSinceTimerStart / elapsedTime)}`
      : '';

  const tokens = `${tokenStr}${tokenRateStr}`;
  const timerContent = showCancelHint
    ? t('({{time}}{{tokens}} · esc to cancel)', { time: timeStr, tokens })
    : `(${timeStr}${tokens})`;
  const cancelAndTimerContent =
    streamingState !== StreamingState.WaitingForConfirmation
      ? timerContent
      : null;
  const stackCancelAndTimer = isNarrow && Boolean(primaryText);

  const renderTimerText = (leadingSpace: boolean) => {
    if (!cancelAndTimerContent) return null;
    if (!showTokens) {
      return (
        <Text color={theme.text.secondary}>
          {leadingSpace ? ` ${cancelAndTimerContent}` : cancelAndTimerContent}
        </Text>
      );
    }
    const arrowIdx = cancelAndTimerContent.indexOf(tokenArrow);
    if (arrowIdx < 0) {
      return (
        <Text color={theme.text.secondary}>
          {leadingSpace ? ` ${cancelAndTimerContent}` : cancelAndTimerContent}
        </Text>
      );
    }
    const before = cancelAndTimerContent.slice(0, arrowIdx);
    const after = cancelAndTimerContent.slice(arrowIdx + tokenArrow.length);
    const arrowColor = isReceivingContent ? theme.text.code : theme.text.accent;
    return (
      <Text color={theme.text.secondary}>
        {leadingSpace ? ` ${before}` : before}
        <Text color={arrowColor}>{tokenArrow}</Text>
        {after}
      </Text>
    );
  };

  return (
    <Box paddingLeft={2} flexDirection="column">
      {/* Main loading line */}
      <Box
        width="100%"
        flexDirection={isNarrow ? 'column' : 'row'}
        alignItems={isNarrow ? 'flex-start' : 'center'}
      >
        <Box>
          <Box marginRight={1}>
            <RespondingSpinner
              phase={
                streamingState === StreamingState.WaitingForConfirmation
                  ? 'waiting'
                  : isReceivingContent
                    ? 'streaming'
                    : 'thinking'
              }
              nonRespondingDisplay={
                streamingState === StreamingState.WaitingForConfirmation
                  ? WAITING_SPINNER_FRAME
                  : ''
              }
            />
          </Box>
          {primaryText && (
            <ShimmerText
              text={primaryText}
              active={streamingState === StreamingState.Responding}
              color={theme.text.secondary}
              wrap="truncate-end"
            />
          )}
          {!stackCancelAndTimer && renderTimerText(Boolean(primaryText))}
        </Box>
        {!isNarrow && <Box flexGrow={1}>{/* Spacer */}</Box>}
        {!isNarrow && rightContent && <Box>{rightContent}</Box>}
      </Box>
      {stackCancelAndTimer && cancelAndTimerContent && (
        <Box>{renderTimerText(false)}</Box>
      )}
      {isNarrow && rightContent && <Box>{rightContent}</Box>}
    </Box>
  );
};

function formatTokensPerSecond(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return '0 t/s';
  }

  const rounded =
    tokensPerSecond >= 10
      ? Math.round(tokensPerSecond).toString()
      : tokensPerSecond.toFixed(1);

  return `${rounded} t/s`;
}
