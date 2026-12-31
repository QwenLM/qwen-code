/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { ToolCallStatus } from '../../types.js';
import { RespondingSpinner } from '../RespondingSpinner.js';
import {
  TOOL_STATUS,
  SHELL_COMMAND_NAME,
  SHELL_NAME,
} from '../../constants.js';
import { theme } from '../../semantic-colors.js';
import { themeManager } from '../../themes/theme-manager.js';
import {
  getSettleColor,
  SETTLE_EASE_OUT,
  SETTLE_FRAME_MS,
  shouldUseMotionTransitions,
} from '../../utils/working-cadence.js';

// One column for the status glyph plus one trailing column so the tool
// name never sits flush against the indicator. Paired with flexShrink={0}
// on the indicator Box so the reservation survives a tight header row.
// The fixed 2-col width ensures both 1-col and 2-col glyphs push text
// to the same start position.
export const STATUS_INDICATOR_WIDTH = 2;

type ToolStatusIndicatorProps = {
  status: ToolCallStatus;
  name: string;
};

export const ToolStatusIndicator: React.FC<ToolStatusIndicatorProps> = ({
  status,
  name,
}) => {
  const isShell = name === SHELL_COMMAND_NAME || name === SHELL_NAME;
  const statusColor = isShell ? theme.ui.symbol : theme.status.warning;

  const activeTheme = themeManager.getActiveTheme();
  const isLight = activeTheme.type === 'light';
  const motionEnabled =
    activeTheme.name !== 'NoColor' && shouldUseMotionTransitions();

  const prevStatusRef = useRef(status);
  const [settleStep, setSettleStep] = useState(-1);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;

    if (!motionEnabled) {
      setSettleStep(-1);
      return;
    }

    const wasActive =
      prev === ToolCallStatus.Executing || prev === ToolCallStatus.Pending;
    const isTerminal =
      status === ToolCallStatus.Success || status === ToolCallStatus.Error;
    if (wasActive && isTerminal) {
      setSettleStep(0);
    } else if (!isTerminal) {
      setSettleStep(-1);
    }
  }, [status, motionEnabled]);

  useEffect(() => {
    if (settleStep < 0 || !motionEnabled) return;
    if (settleStep >= SETTLE_EASE_OUT.length - 1) {
      setSettleStep(-1);
      return;
    }
    const timer = setTimeout(() => {
      setSettleStep((s) => s + 1);
    }, SETTLE_FRAME_MS);
    return () => clearTimeout(timer);
  }, [settleStep, motionEnabled]);

  const successColor =
    settleStep >= 0
      ? (getSettleColor(
          settleStep,
          theme.status.success,
          isLight ? '#15803D' : '#D1FAE5',
        ) ?? theme.status.success)
      : theme.status.success;

  const errorColor =
    settleStep >= 0
      ? (getSettleColor(
          settleStep,
          theme.status.error,
          isLight ? '#B91C1C' : '#FECACA',
        ) ?? theme.status.error)
      : theme.status.error;

  return (
    // minWidth (not width) so the box can grow for wider content like the
    // tmux spinner frames or test mocks; all production glyphs are ≤2 cols.
    <Box minWidth={STATUS_INDICATOR_WIDTH} flexShrink={0}>
      {status === ToolCallStatus.Pending && (
        <Text color={theme.status.success}>{TOOL_STATUS.PENDING}</Text>
      )}
      {status === ToolCallStatus.Executing && (
        <RespondingSpinner
          spinnerType="dots"
          phase="tool"
          nonRespondingDisplay={TOOL_STATUS.EXECUTING}
        />
      )}
      {status === ToolCallStatus.Success && (
        <Text color={successColor} aria-label={'Success:'}>
          {TOOL_STATUS.SUCCESS}
        </Text>
      )}
      {status === ToolCallStatus.Confirming && (
        <Text color={statusColor} aria-label={'Confirming:'}>
          {TOOL_STATUS.CONFIRMING}
        </Text>
      )}
      {status === ToolCallStatus.Canceled && (
        <Text color={statusColor} aria-label={'Canceled:'} bold>
          {TOOL_STATUS.CANCELED}
        </Text>
      )}
      {status === ToolCallStatus.Error && (
        <Text color={errorColor} aria-label={'Error:'} bold>
          {TOOL_STATUS.ERROR}
        </Text>
      )}
    </Box>
  );
};
