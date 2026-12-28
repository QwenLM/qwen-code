/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type { ContentGeneratorConfig } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { llmPreparedProviderPin } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type {
  ChatCompressionRecordPayload,
  ChatRecord,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { ResumeTokenCounts } from '@qwen-code/qwen-code-core/services/session-resume-token-counts.js';
import { getUsageOutputTokenCountForPromptEstimate } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';

export interface HostedTurnTokenCounts extends ResumeTokenCounts {
  readonly providerPin: string;
}

export interface HostedSessionTokenCountsAnchor extends HostedTurnTokenCounts {
  readonly lastRecordUuid: string;
}

const NON_HISTORY_SYSTEM_SUBTYPES = new Set([
  'ui_telemetry',
  'attribution_snapshot',
  'input_rejected',
  'turn_attempt',
  'turn_result',
]);

export function findLastHistoryAffectingRecord(
  records: readonly ChatRecord[],
): ChatRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (
      record.type === 'system' &&
      record.subtype !== undefined &&
      NON_HISTORY_SYSTEM_SUBTYPES.has(record.subtype)
    ) {
      continue;
    }
    return record;
  }
  return undefined;
}

/**
 * Resolves a seedable token count for `LlmChat.seedResumeTokenCounts()` when
 * the tail history-affecting record matches either a prior resident-session
 * anchor (for the exact same provider route) or carries authoritative usage /
 * compression counts itself. Returns `undefined` whenever a later
 * history-affecting record invalidates earlier counts.
 */
export function resolveHostedResumeTokenCounts(
  records: readonly ChatRecord[],
  contentGeneratorConfig: ContentGeneratorConfig | undefined,
  anchor: HostedSessionTokenCountsAnchor | undefined,
): ResumeTokenCounts | undefined {
  const tailRecord = findLastHistoryAffectingRecord(records);
  if (!tailRecord) return undefined;

  if (anchor && tailRecord.uuid === anchor.lastRecordUuid) {
    if (
      contentGeneratorConfig !== undefined &&
      anchor.promptTokenCount > 0 &&
      llmPreparedProviderPin(contentGeneratorConfig) === anchor.providerPin
    ) {
      return {
        promptTokenCount: anchor.promptTokenCount,
        outputTokenCount: anchor.outputTokenCount,
        isEstimated: anchor.isEstimated,
      };
    }
    return undefined;
  }

  if (
    tailRecord.type === 'system' &&
    tailRecord.subtype === 'chat_compression'
  ) {
    const payload = tailRecord.systemPayload as
      | ChatCompressionRecordPayload
      | undefined;
    if (
      payload?.info &&
      Number.isFinite(payload.info.newTokenCount) &&
      payload.info.newTokenCount > 0
    ) {
      return {
        promptTokenCount: payload.info.newTokenCount,
        outputTokenCount: 0,
        isEstimated:
          tailRecord.model !== undefined &&
          contentGeneratorConfig?.model !== undefined &&
          tailRecord.model !== contentGeneratorConfig.model
            ? true
            : (payload.info.newTokenCountIsEstimated ?? true),
      };
    }
    return undefined;
  }

  if (tailRecord.type === 'assistant') {
    if (
      tailRecord.model !== undefined &&
      contentGeneratorConfig?.model !== undefined &&
      tailRecord.model !== contentGeneratorConfig.model
    ) {
      return undefined;
    }
    const usage = tailRecord.usageMetadata;
    const candidate = usage?.promptTokenCount ?? usage?.totalTokenCount;
    if (
      typeof candidate === 'number' &&
      Number.isFinite(candidate) &&
      candidate > 0
    ) {
      return {
        promptTokenCount: candidate,
        outputTokenCount: getUsageOutputTokenCountForPromptEstimate(usage),
        isEstimated: false,
      };
    }
  }

  return undefined;
}

export function extractHostedFinalTokenCounts(
  usageMetadata: GenerateContentResponseUsageMetadata | undefined,
  contentGeneratorConfig: ContentGeneratorConfig | undefined,
): HostedTurnTokenCounts | undefined {
  if (!usageMetadata || !contentGeneratorConfig) return undefined;
  const candidate =
    usageMetadata.promptTokenCount ?? usageMetadata.totalTokenCount;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    candidate <= 0
  ) {
    return undefined;
  }
  return {
    providerPin: llmPreparedProviderPin(contentGeneratorConfig),
    promptTokenCount: candidate,
    outputTokenCount: getUsageOutputTokenCountForPromptEstimate(usageMetadata),
    isEstimated: false,
  };
}
