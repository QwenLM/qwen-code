/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function formatManagedChannelReadyLine(
  label: string,
  channelName: string,
  generation: number | undefined,
): string {
  return `Managed ${label} channel "${channelName}" is running (generation ${generation}).`;
}
