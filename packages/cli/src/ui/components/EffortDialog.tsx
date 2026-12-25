/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { reasoningEffortsForCapability } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import type { SubscriptionThinkingStrength } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { formatReasoningEffortBudget } from '../../utils/reasoning-display.js';
import type { ModelReasoningConfiguration } from '../../acp-integration/model-configuration.js';

interface EffortDialogProps {
  /** Callback when a tier is chosen; `undefined` means the dialog was cancelled. */
  onSelect: (effort: ReasoningEffort | undefined) => void;

  /** The currently active effort, used to pre-select the list. */
  currentEffort?: ReasoningEffort;
  effortNote?: string;
  reasoning?: ModelReasoningConfiguration;
  thinkingStrength?: SubscriptionThinkingStrength;
}

const EFFORT_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  low: 'Fastest and cheapest; least reasoning.',
  medium: 'Balanced speed, cost, and reasoning.',
  high: 'Strong reasoning for hard tasks.',
  xhigh: 'Extended reasoning for agentic/coding work.',
  max: 'Maximum reasoning; highest cost and latency.',
};

export function buildEffortPicker(
  currentEffort?: ReasoningEffort,
  reasoning?: ModelReasoningConfiguration,
  thinkingStrength?: SubscriptionThinkingStrength,
  effortNote?: string,
) {
  const defaultEffort = reasoning?.toggleOnly
    ? undefined
    : reasoning?.defaultEffort;
  const tiers = reasoningEffortsForCapability(reasoning);
  const items = tiers.map((tier) => {
    const budget = formatReasoningEffortBudget(tier, thinkingStrength);
    const marker = tier === defaultEffort ? `${t('Default')} — ` : '';
    return {
      label: `${tier} — ${marker}${t(EFFORT_DESCRIPTIONS[tier])}${budget ? ` (${budget})` : ''}`,
      value: tier,
      key: tier,
    };
  });
  const configuredIndex = currentEffort ? tiers.indexOf(currentEffort) : -1;
  const defaultIndex = defaultEffort ? tiers.indexOf(defaultEffort) : -1;
  return {
    items,
    initialIndex:
      configuredIndex >= 0 ? configuredIndex : Math.max(0, defaultIndex),
    noteText: !items.length
      ? t('The current model does not expose reasoning effort tiers.')
      : (effortNote ??
        (configuredIndex >= 0
          ? undefined
          : currentEffort
            ? t(
                '{{effort}} is not available for this model — using the model/provider default.',
                { effort: currentEffort },
              )
            : t('No effort configured — using the model/provider default.'))),
  };
}

export function EffortDialog({
  onSelect,
  currentEffort,
  effortNote,
  reasoning,
  thinkingStrength,
}: EffortDialogProps): React.JSX.Element {
  const { items, initialIndex, noteText } = buildEffortPicker(
    currentEffort,
    reasoning,
    thinkingStrength,
    effortNote,
  );

  const handleSelect = useCallback(
    (effort: ReasoningEffort) => {
      onSelect(effort);
    },
    [onSelect],
  );

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onSelect(undefined);
      }
    },
    { isActive: true },
  );

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>
        {'> '}
        {t('Reasoning Effort')}{' '}
        <Text color={theme.text.secondary}>
          {t('(for the current model, within provider limits)')}
        </Text>
      </Text>
      <Box height={1} />
      {items.length > 0 && (
        <RadioButtonSelect
          items={items}
          initialIndex={initialIndex}
          onSelect={handleSelect}
          isFocused
          showNumbers
        />
      )}
      {noteText && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary} wrap="truncate">
            {noteText}
          </Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text color={theme.text.secondary} wrap="truncate">
          {items.length
            ? t('(Use Enter to select, Esc to cancel)')
            : t('Esc to cancel')}
        </Text>
      </Box>
    </Box>
  );
}
