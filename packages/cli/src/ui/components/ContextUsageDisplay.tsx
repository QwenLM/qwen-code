/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  contextUsageLabel,
  formatPercentageUsed,
} from '../utils/formatters.js';

const GAUGE_SEGMENTS = 5;
const MIN_WIDTH_FOR_CONTEXT_GAUGE = 100;

function renderContextGauge(percentage: number): string {
  const clamped = Math.max(0, Math.min(1, percentage));
  const filled = Math.round(clamped * GAUGE_SEGMENTS);
  return '▰'.repeat(filled) + '▱'.repeat(GAUGE_SEGMENTS - filled);
}

export const ContextUsageDisplay = ({
  promptTokenCount,
  terminalWidth,
  contextWindowSize,
}: {
  promptTokenCount: number;
  terminalWidth: number;
  contextWindowSize: number;
}) => {
  if (promptTokenCount === 0) {
    return null;
  }

  const percentage = promptTokenCount / contextWindowSize;
  const percentageUsed = formatPercentageUsed(percentage);
  const isOverLimit = percentage > 1;
  const isHigh = percentage >= 0.85;
  const isMedium = percentage >= 0.65;
  const showGauge = terminalWidth >= MIN_WIDTH_FOR_CONTEXT_GAUGE;
  const gaugePrefix = showGauge ? `${renderContextGauge(percentage)} ` : '';

  const label = contextUsageLabel(terminalWidth);

  const gaugeColor =
    isOverLimit || isHigh
      ? theme.status.error
      : isMedium
        ? theme.status.warning
        : theme.text.accent;

  if (isOverLimit) {
    return (
      <Text color={theme.status.error}>
        {gaugePrefix}
        {percentageUsed}
        {label}
      </Text>
    );
  }

  return (
    <Text>
      {showGauge && <Text color={gaugeColor}>{gaugePrefix}</Text>}
      <Text
        color={
          isHigh
            ? theme.status.error
            : isMedium
              ? theme.status.warning
              : theme.text.secondary
        }
      >
        {percentageUsed}
        {label}
      </Text>
    </Text>
  );
};
