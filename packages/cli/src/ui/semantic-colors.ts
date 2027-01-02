/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from './themes/theme-manager.js';
import type { SemanticColors } from './themes/semantic-tokens.js';
import type { AutoApprovalDisplay } from './opentui/auto-approval-ui.js';
import { autoApprovalToneColor } from './auto-approval-color.js';

export function autoApprovalColor(tone: AutoApprovalDisplay['tone']) {
  return autoApprovalToneColor(tone, {
    green: theme.status.success,
    yellow: theme.status.warning,
    red: theme.status.error,
    secondary: theme.text.secondary,
  });
}

export const theme: SemanticColors = {
  get text() {
    return themeManager.getSemanticColors().text;
  },
  get background() {
    return themeManager.getSemanticColors().background;
  },
  get border() {
    return themeManager.getSemanticColors().border;
  },
  get ui() {
    return themeManager.getSemanticColors().ui;
  },
  get status() {
    return themeManager.getSemanticColors().status;
  },
};
