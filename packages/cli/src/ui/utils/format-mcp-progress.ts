/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpToolProgressData } from '@qwen-code/qwen-code-core/tools/tools.js';
import { t } from '../../i18n/index.js';

/**
 * Formats MCP progress for human display, without the spinner prefix.
 *
 * `progress` is a machine value that may carry float noise, and the MCP spec
 * assigns human-readable text to `message`, not to `progress`.
 */
export function formatMcpProgressLabel(
  data: Pick<McpToolProgressData, 'progress' | 'total' | 'message'>,
): string {
  const { progress, total } = data;
  const rawMessage = data.message?.trim() ?? '';
  // A purely numeric message just echoes the machine progress value.
  const message =
    rawMessage.length > 0 && Number.isNaN(Number(rawMessage)) ? rawMessage : '';
  if (typeof total === 'number' && total > 0) {
    const percent = Math.round(
      Math.min(1, Math.max(0, progress / total)) * 100,
    );
    return message ? `${message} (${percent}%)` : `${percent}%`;
  }
  if (message) {
    return message;
  }
  return Number.isFinite(progress)
    ? t('Processing… {{value}}', {
        value: String(Number(progress.toFixed(2))),
      })
    : t('Processing…');
}
