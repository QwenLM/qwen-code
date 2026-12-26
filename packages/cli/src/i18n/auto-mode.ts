/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AutoModeFallbackConfirmation } from '@qwen-code/qwen-code-core';
import {
  AUTO_MODE_MESSAGES,
  formatAutoModeMessage,
} from '@qwen-code/qwen-code-core/permissions/auto-mode-messages.js';
import { t } from './index.js';

// Older peers can send diagnostics only in the message. Never drop them.
export function isStandardAutoModeMessage({
  reason,
  message,
  detail,
}: AutoModeFallbackConfirmation): boolean {
  return (
    Object.hasOwn(AUTO_MODE_MESSAGES, reason) &&
    message === formatAutoModeMessage(reason, detail)
  );
}

export function localizeAutoModeMessage(
  fallback: AutoModeFallbackConfirmation,
): string {
  if (!isStandardAutoModeMessage(fallback)) return fallback.message;
  return t(AUTO_MODE_MESSAGES[fallback.reason], {
    detail: fallback.detail ? ` (${fallback.detail})` : '',
  });
}
