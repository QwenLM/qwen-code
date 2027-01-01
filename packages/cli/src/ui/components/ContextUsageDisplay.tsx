/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../utils/surface-color.js';
import {
  contextUsageLabel,
  formatPercentageUsed,
} from '../utils/formatters.js';

export const ContextUsageDisplay = ({
  promptTokenCount,
  terminalWidth,
  contextWindowSize,
  hovered = false,
}: {
  promptTokenCount: number;
  terminalWidth: number;
  contextWindowSize: number;
  hovered?: boolean;
}) => {
  if (promptTokenCount === 0) {
    return null;
  }

  const percentage = promptTokenCount / contextWindowSize;
  const percentageUsed = formatPercentageUsed(percentage);
  const isOverLimit = percentage > 1;
  const label = contextUsageLabel(terminalWidth);

  return (
    <Text
      color={
        isOverLimit
          ? theme.status.error
          : hovered
            ? theme.text.primary
            : theme.text.secondary
      }
      underline={hovered}
      backgroundColor={hovered ? getInteractiveSurfaceBg() : undefined}
    >
      {percentageUsed}
      {label}
    </Text>
  );
};
