/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from './themes/theme-manager.js';
import type { SemanticColors } from './themes/semantic-tokens.js';
import type { AutoApprovalDisplay } from './opentui/auto-approval-ui.js';

export function autoApprovalColor(tone: AutoApprovalDisplay['tone']) {
  switch (tone) {
    case 'green':
      return theme.status.success;
    case 'yellow':
      return theme.status.warning;
    case 'red':
      return theme.status.error;
    default:
      return theme.text.secondary;
  }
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
