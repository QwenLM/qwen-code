/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatCompressionInfo } from '@qwen-code/qwen-code-core/core/turn.js';

/** The notice shown when compaction ran before a model request. */
export function formatCompressionDiagnostic(
  info: ChatCompressionInfo,
  model: string,
): string {
  const reasonClause =
    info.triggerReason === 'image_overflow'
      ? `accumulated enough tool screenshots to trigger compaction for ${model}`
      : `approached the input token limit for ${model}`;
  const warningSuffix = info.warning ? `\n⚠️ ${info.warning}` : '';
  // Estimated counts (#9309) get a '~' prefix so the notice doesn't read as an
  // API-reported figure on a different scale than a later banner.
  const formatCount = (count?: number, isEstimated?: boolean) =>
    count === undefined ? 'unknown' : isEstimated ? `~${count}` : String(count);
  if (info.strategy === 'notes') {
    return `Started a new context from local notes (${formatCount(info.originalTokenCount, info.originalTokenCountIsEstimated)} to ${formatCount(info.newTokenCount, info.newTokenCountIsEstimated)} tokens). Earlier evidence remains available in session history.${warningSuffix}`;
  }
  return (
    `IMPORTANT: This conversation ${reasonClause}. ` +
    `A compressed context will be sent for future messages (compressed from: ` +
    `${formatCount(info.originalTokenCount, info.originalTokenCountIsEstimated)} to ` +
    `${formatCount(info.newTokenCount, info.newTokenCountIsEstimated)} tokens).` +
    warningSuffix
  );
}

export function maskApiKeyForDisplay(apiKey: string | undefined): string {
  const trimmed = apiKey?.trim() ?? '';
  if (trimmed.length === 0) return '(not set)';
  if (trimmed.length <= 6) return '***';
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
}
