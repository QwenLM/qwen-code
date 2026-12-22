/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function formatManagedChannelReadyLine(
  label: string | undefined,
  channelName: string,
  generation: number | undefined,
): string {
  const safeLabel =
    typeof label === 'string'
      ? label.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim() || 'Channel'
      : 'Channel';
  if (
    typeof generation === 'number' &&
    Number.isSafeInteger(generation) &&
    generation >= 0
  ) {
    return `Managed ${safeLabel} channel "${channelName}" is running (generation ${generation}).`;
  }
  return `Managed ${safeLabel} channel "${channelName}" is running.`;
}
