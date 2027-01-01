/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CompressionStatus,
  type ChatCompressionInfo,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { META_KEYS } from '@qwen-code/acp-protocol/child/meta-keys.js';

export function buildAutoCompressionMeta(
  info: ChatCompressionInfo,
): Record<string, unknown> | undefined {
  if (
    info.compressionStatus !== CompressionStatus.COMPRESSED ||
    typeof info.originalTokenCount !== 'number' ||
    !Number.isInteger(info.originalTokenCount) ||
    info.originalTokenCount < 0 ||
    typeof info.newTokenCount !== 'number' ||
    !Number.isInteger(info.newTokenCount) ||
    info.newTokenCount < 0
  ) {
    return undefined;
  }
  return {
    [META_KEYS.discreteMessage]: true,
    source: 'chat_compression',
    contextCompression: {
      phase: 'done' as const,
      originalTokenCount: info.originalTokenCount,
      newTokenCount: info.newTokenCount,
      originalTokenCountIsEstimated:
        info.originalTokenCountIsEstimated ?? false,
      newTokenCountIsEstimated: info.newTokenCountIsEstimated ?? false,
      ...(info.warning ? { warning: info.warning } : {}),
    },
  };
}

/** The notice shown when compaction ran before a model request. */
export function formatCompressionDiagnostic(
  info: ChatCompressionInfo,
  model: string,
): string {
  const reasonClause =
    info.triggerReason === 'image_overflow'
      ? `accumulated enough tool screenshots to trigger compaction for ${model}`
      : info.triggerReason === 'payload_overflow'
        ? `exceeded the endpoint request-body limit for ${model}`
        : info.triggerReason === 'stalled_tool_calls'
          ? 'was automatically compacted because repeated tool calls made no progress'
          : info.triggerReason === 'repetitive_tool_calls'
            ? `was rejected for repetitive tool calls by ${model} and was automatically compacted to recover`
            : `approached the input token limit for ${model}`;
  const warningSuffix = info.warning ? `\n⚠️ ${info.warning}` : '';
  // Estimated counts (#9309) get a '~' prefix so the notice doesn't read as an
  // API-reported figure on a different scale than a later banner.
  const formatCount = (count?: number, isEstimated?: boolean) =>
    count === undefined ? 'unknown' : isEstimated ? `~${count}` : String(count);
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
