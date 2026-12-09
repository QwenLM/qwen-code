/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CompressionStatus,
  isCompressionFailureStatus,
  type ChatCompressionInfo,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { t } from '../../i18n/index.js';

export const formatCompressionTokenCount = (
  count: number,
  isEstimated?: boolean,
) => (isEstimated ? `~${count}` : String(count));

export interface CompressionStatusTextOptions {
  strategy?: 'summary' | 'notes';
  isPending?: boolean;
  originalTokenCount?: number | null;
  newTokenCount?: number | null;
  compressionStatus?: CompressionStatus | null;
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
}

export function getCompressionStatusText({
  strategy,
  isPending,
  originalTokenCount,
  newTokenCount,
  compressionStatus,
  originalTokenCountIsEstimated,
  newTokenCountIsEstimated,
}: CompressionStatusTextOptions) {
  if (isPending) {
    return t('Compressing chat history');
  }

  const originalTokens = originalTokenCount ?? 0;
  const newTokens = newTokenCount ?? 0;

  switch (compressionStatus) {
    case CompressionStatus.COMPRESSED:
      return t(
        strategy === 'notes'
          ? 'Started a new context from local notes: {{originalTokens}} to {{newTokens}} tokens.'
          : 'Chat history compressed from {{originalTokens}} to {{newTokens}} tokens.',
        {
          originalTokens: formatCompressionTokenCount(
            originalTokens,
            originalTokenCountIsEstimated,
          ),
          newTokens: formatCompressionTokenCount(
            newTokens,
            newTokenCountIsEstimated,
          ),
        },
      );
    case CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT:
      // For smaller histories (< 50k tokens), compression overhead likely exceeds benefits.
      if (originalTokens < 50000) {
        return t('Compression was not beneficial for this history size.');
      }
      return t(
        'Chat history compression did not reduce size. This may indicate issues with the compression prompt.',
      );
    case CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR:
      return t(
        'Could not compress chat history due to a token counting error.',
      );
    case CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY:
      return t(
        'Could not compress chat history because the compression summary was empty.',
      );
    case CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED:
      return t(
        'Could not compress chat history because the compression summary was truncated.',
      );
    case CompressionStatus.COMPRESSION_FAILED_API_ERROR:
      return t('Could not compress chat history due to an API error.');
    case CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE:
      return t(
        'Could not compress chat history because it is too large for the context window.',
      );
    case CompressionStatus.NOOP:
      return 'Nothing to compress.';
    default:
      return '';
  }
}

export function getCompressionFailureStatusText(
  options: CompressionStatusTextOptions,
) {
  if (!isCompressionFailureStatus(options.compressionStatus)) {
    return t('Failed to compress chat history.');
  }

  return (
    getCompressionStatusText({
      ...options,
      isPending: false,
    }) || t('Failed to compress chat history.')
  );
}

export function formatChatCompressionNotice(
  info: ChatCompressionInfo | null,
  model: string,
): string {
  // Mark estimated counts so they aren't confused with API-reported figures.
  const formatCount = (count?: number, isEstimated?: boolean) =>
    count === undefined
      ? 'unknown'
      : formatCompressionTokenCount(count, isEstimated);
  const original = formatCount(
    info?.originalTokenCount,
    info?.originalTokenCountIsEstimated,
  );
  const next = formatCount(info?.newTokenCount, info?.newTokenCountIsEstimated);
  if (info?.strategy === 'notes') {
    return `Started a new context from local notes (${original} to ${next} tokens). Earlier evidence remains available in session history.`;
  }

  const reason =
    info?.triggerReason === 'image_overflow'
      ? `accumulated enough tool screenshots to trigger compaction for ${model}`
      : info?.triggerReason === 'payload_overflow'
        ? `exceeded the endpoint request-body limit for ${model}`
        : `approached the input token limit for ${model}`;
  const warning = info?.warning ? `\n⚠️ ${info.warning}` : '';
  return (
    `IMPORTANT: This conversation ${reason}. ` +
    `A compressed context will be sent for future messages (compressed from: ${original} to ${next} tokens).` +
    warning
  );
}
