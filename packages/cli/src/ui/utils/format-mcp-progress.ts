/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { McpToolProgressData } from '@qwen-code/qwen-code-core/tools/tools.js';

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
  // A message that only repeats the number adds no information.
  const message =
    rawMessage.length > 0 && Number(rawMessage) !== progress ? rawMessage : '';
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
    ? `Processing… ${Number(progress.toFixed(2))}`
    : 'Processing…';
}
