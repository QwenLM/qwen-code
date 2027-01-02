/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoApprovalDisplay } from './opentui/auto-approval-ui.js';

export interface AutoApprovalToneColors {
  green: string;
  yellow: string;
  red: string;
  secondary: string;
}

export function autoApprovalToneColor(
  tone: AutoApprovalDisplay['tone'],
  colors: AutoApprovalToneColors,
): string {
  switch (tone) {
    case 'green':
      return colors.green;
    case 'yellow':
      return colors.yellow;
    case 'red':
      return colors.red;
    default:
      return colors.secondary;
  }
}
