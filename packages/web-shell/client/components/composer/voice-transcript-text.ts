/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function formatVoiceTranscript(
  existing: string,
  transcript: string,
): string {
  const separator = existing && !/\s$/.test(existing) ? ' ' : '';
  return `${separator}${transcript} `;
}
