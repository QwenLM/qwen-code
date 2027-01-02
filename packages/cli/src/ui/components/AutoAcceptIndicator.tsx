/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { getInteractiveSurfaceBg } from '../utils/surface-color.js';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  getApprovalModeCycleHint,
  getApprovalModeIndicatorColor,
  getApprovalModeLabel,
} from './approvalModeVisuals.js';

interface AutoAcceptIndicatorProps {
  approvalMode: ApprovalMode;
  showCycleHint?: boolean;
  hovered?: boolean;
}

export const AutoAcceptIndicator: React.FC<AutoAcceptIndicatorProps> = ({
  approvalMode,
  showCycleHint = true,
  hovered = false,
}) => {
  const textColor = getApprovalModeIndicatorColor(approvalMode) ?? '';
  const textContent = getApprovalModeLabel(approvalMode);

  return (
    <Text
      color={hovered ? theme.text.primary : textColor}
      underline={hovered}
      backgroundColor={hovered ? getInteractiveSurfaceBg() : undefined}
    >
      {textContent}
      {showCycleHint && (
        <Text
          color={theme.text.secondary}
          underline={false}
          backgroundColor={undefined}
        >
          {textContent && ' '}
          {getApprovalModeCycleHint()}
        </Text>
      )}
    </Text>
  );
};
