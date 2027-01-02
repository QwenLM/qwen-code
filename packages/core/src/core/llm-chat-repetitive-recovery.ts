/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { createUserContent } from './genai-compat.js';
import {
  createUserPromptSubmitContextPart,
  hasUserPromptSubmitContext,
} from '../hooks/user-prompt-submit-context.js';
import {
  getRepetitiveToolCallsErrorInfo,
  type RepetitiveToolCallsErrorInfo,
} from '../utils/errorParsing.js';
import type { Config } from '../config/config.js';
import { resolveSlimmingConfig } from '../services/compactionInputSlimming.js';
import { DEFAULT_TOKEN_LIMIT } from './tokenLimits.js';
import { estimateContentTokens } from '../services/tokenEstimation.js';
import type { AuthType } from '../utils/auth-type.js';
import { CompressionStatus } from './compression-status.js';
import type { ChatCompressionInfo } from './turn.js';

export const REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT =
  'Continue from the summarized context above using the latest completed tool results without repeating completed tool calls.';

export const REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS =
  'This compaction was triggered because the model provider rejected the request for repetitive tool calls in the conversation history. ' +
  'Preserve the original user goal, key state transitions, errors, and latest completed tool results. ' +
  'Explicitly record which tool-call pattern repeated without making progress and any remaining blocker so the assistant does not resume the same loop after compaction.';

export const REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER =
  '<system-reminder>\n' +
  'The model provider rejected the previous request because repetitive tool calls were detected in the conversation history, so the session was automatically compacted and completed tool calls were folded into the summary above. ' +
  'Review the summary and latest results before acting. Do not repeat completed tool calls or resume the same tool-call pattern without making progress. ' +
  'If the previous approach is stuck, try a different approach or explain the blocker to the user.\n' +
  '</system-reminder>';

export interface RepetitiveCompactionOptions {
  repetitiveToolCalls?: boolean;
  customInstructions?: string;
  preserveTrailingUserContent?: Content;
  trailingNonToolPartsAfterRepetitiveCompaction?: Part[];
}

function hasRecoveryReminder(parts: readonly Part[] | undefined): boolean {
  return Boolean(
    parts?.some((part) =>
      part.text?.includes(REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER),
    ),
  );
}

function appendRecoveryReminder(content: Content): Content {
  if (hasRecoveryReminder(content.parts)) {
    return content;
  }
  return {
    ...content,
    parts: [
      ...(content.parts ?? []),
      { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
    ],
  };
}

export function detectRepetitiveToolCallsRejection(
  error: unknown,
  isLocalStreamError: boolean,
): RepetitiveToolCallsErrorInfo {
  return isLocalStreamError
    ? { isRepetitiveToolCalls: false, message: '' }
    : getRepetitiveToolCallsErrorInfo(error);
}

export function buildRepetitiveCompactionOptions(
  isRepetitiveToolCalls: boolean,
  currentUserContent: Content | undefined,
  history: readonly Content[],
): RepetitiveCompactionOptions {
  if (!isRepetitiveToolCalls) return {};
  const hasFunctionResponse =
    currentUserContent?.parts?.some((part) => Boolean(part.functionResponse)) ??
    false;
  // The send path replaces the trailing user `Content` whenever it appends a
  // request-only memory-catalog or permission snapshot, so identity against
  // `currentUserContent` does not survive to the rejection handler. Match the
  // retained prompt parts instead and keep the live tail as it actually
  // stands, snapshots included.
  const tail = history.at(-1);
  const promptParts = currentUserContent?.parts;
  const tailCarriesPendingPrompt =
    tail?.role === 'user' &&
    promptParts !== undefined &&
    promptParts.length > 0 &&
    promptParts.every((part) => tail.parts?.includes(part));
  const preserveTrailingUserContent =
    !hasFunctionResponse && tailCarriesPendingPrompt ? tail : undefined;
  const trailingNonToolPartsAfterRepetitiveCompaction =
    hasFunctionResponse && promptParts
      ? promptParts.filter((part) => !part.functionResponse)
      : undefined;
  return {
    repetitiveToolCalls: true,
    customInstructions: REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
    preserveTrailingUserContent,
    trailingNonToolPartsAfterRepetitiveCompaction,
  };
}

export function shouldExcludeTrailingUserForCompaction(
  history: readonly Content[],
  options: RepetitiveCompactionOptions | undefined,
): boolean {
  return Boolean(
    options?.preserveTrailingUserContent &&
      history.at(-1) === options.preserveTrailingUserContent,
  );
}

export function resolveRepetitiveCompactionTrailingUser(
  newHistory: Content[],
  options: RepetitiveCompactionOptions | undefined,
  excludeTrailingUser: boolean,
): Content | undefined {
  if (excludeTrailingUser && options?.preserveTrailingUserContent) {
    return options.repetitiveToolCalls
      ? appendRecoveryReminder(options.preserveTrailingUserContent)
      : options.preserveTrailingUserContent;
  }
  if (!options?.repetitiveToolCalls) {
    return undefined;
  }
  const trailingParts = options.trailingNonToolPartsAfterRepetitiveCompaction;
  if (trailingParts !== undefined && trailingParts.length > 0) {
    return appendRecoveryReminder(createUserContent(trailingParts));
  }
  if (newHistory.at(-1)?.role === 'model') {
    return createUserContent([
      { text: REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT },
      { text: REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER },
    ]);
  }
  return undefined;
}

export function buildRepetitiveHistoryCommit(
  newHistory: Content[],
  options:
    | (RepetitiveCompactionOptions & { pendingUserMessage?: Content })
    | undefined,
  excludeTrailingUser: boolean,
): { committedHistory: Content[]; recordedHistory: Content[] } {
  // A pre-send recovery has its own pending turn. The caller pushes it
  // after the budget check, so never synthesize a continuation here.
  if (options?.pendingUserMessage && options.repetitiveToolCalls) {
    return {
      committedHistory: newHistory,
      recordedHistory: [...newHistory, options.pendingUserMessage],
    };
  }
  const trailingUser = resolveRepetitiveCompactionTrailingUser(
    newHistory,
    options,
    excludeTrailingUser,
  );
  let committedHistory: Content[];
  if (trailingUser) {
    committedHistory = [...newHistory, trailingUser];
  } else if (
    options?.repetitiveToolCalls &&
    newHistory.at(-1)?.role === 'user'
  ) {
    committedHistory = [
      ...newHistory.slice(0, -1),
      appendRecoveryReminder(newHistory.at(-1)!),
    ];
  } else {
    committedHistory = newHistory;
  }
  const recordedHistory =
    trailingUser || !options?.pendingUserMessage
      ? committedHistory
      : [...committedHistory, options.pendingUserMessage];
  return { committedHistory, recordedHistory };
}

export function checkSummaryBudget(
  config: Config,
  info: ChatCompressionInfo,
  history: Content[],
  overhead = 0,
  authType?: AuthType,
  baseUrl?: string,
): ChatCompressionInfo | undefined {
  info.newTokenCount = Math.max(
    info.newTokenCount,
    estimateContentTokens(
      history,
      resolveSlimmingConfig(config.getChatCompression()).imageTokenEstimate,
      undefined,
      authType,
      baseUrl,
    ),
  );
  const window =
    config.getContentGeneratorConfig().contextWindowSize ?? DEFAULT_TOKEN_LIMIT;
  if (info.newTokenCount + overhead >= window) {
    return {
      originalTokenCount: info.originalTokenCount,
      originalTokenCountIsEstimated: info.originalTokenCountIsEstimated,
      newTokenCount: info.newTokenCount,
      newTokenCountIsEstimated: true,
      compressionStatus:
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    };
  }
  return undefined;
}

export function prepareDeferredCompaction(
  pending: Content,
  estimatePendingPrompt: (content: Content) => number,
  imageTokenEstimate: number,
  authType?: AuthType,
  baseUrl?: string,
) {
  // The summary includes pending tool results. Keep the rest of the prompt
  // and reserve its budget separately so the send counts it only once.
  const turn = appendRecoveryReminder({
    ...pending,
    parts: pending.parts?.filter((part) => !part.functionResponse),
  });
  return {
    pendingTurn: (info: ChatCompressionInfo) =>
      info.compressionStatus === CompressionStatus.COMPRESSED ? turn : pending,
    options: {
      repetitiveToolCalls: true,
      customInstructions: REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS,
      precomputedEffectiveTokens: estimatePendingPrompt({
        role: 'user',
        parts: [],
      }),
      retryOverheadTokens: estimateContentTokens(
        [turn],
        imageTokenEstimate,
        undefined,
        authType,
        baseUrl,
      ),
    },
  };
}

// Restored context is already in the summary token count. Merge it with the
// pending turn after sizing, first on the checkpoint copy and then on live history.
export function restoredContextMerger(
  history: readonly Content[],
  info: ChatCompressionInfo,
  deferred: boolean,
) {
  const restored =
    deferred && info.compressionStatus === CompressionStatus.COMPRESSED
      ? history.at(-1)
      : undefined;
  if (restored?.role === 'user') info.summaryPrefixLength = history.length - 1;
  return (prefix: Content[], pending: Content): Content => {
    if (restored?.role !== 'user') return pending;
    prefix.pop();
    return {
      ...pending,
      parts: [...(restored.parts ?? []), ...(pending.parts ?? [])],
    };
  };
}

export function recoveryDecision(params: {
  exactRoute: unknown;
  reactiveCompressionAttempted: boolean;
  isRepetitiveToolCalls: boolean;
  recoveryBlocked: boolean;
  triggerReason: ChatCompressionInfo['triggerReason'];
  streamYieldedContentChunk: boolean;
  streamYieldedFunctionCall: boolean;
  transportContinuationText: string;
  transportAttemptParts: readonly Part[];
}) {
  const continued = params.transportContinuationText.trim().length > 0;
  const safeToRetry =
    !params.streamYieldedContentChunk &&
    !params.streamYieldedFunctionCall &&
    !continued;
  const alreadyCompacted = params.triggerReason === 'repetitive_tool_calls';
  const blocked =
    params.recoveryBlocked ||
    params.triggerReason === 'stalled_tool_calls' ||
    alreadyCompacted;
  const eligible = !params.exactRoute && !params.reactiveCompressionAttempted;
  return {
    canAttemptReactive:
      eligible && (!params.isRepetitiveToolCalls || (!blocked && safeToRetry)),
    safeToRetry,
    blockOnRejection: safeToRetry || alreadyCompacted,
    defer:
      eligible &&
      params.isRepetitiveToolCalls &&
      !blocked &&
      !safeToRetry &&
      !params.streamYieldedFunctionCall &&
      (params.transportAttemptParts.length > 0 || continued),
  };
}

export function createRepetitiveRecoveryError(
  info: RepetitiveToolCallsErrorInfo,
  cause: unknown,
  reactiveInfo: ChatCompressionInfo | undefined,
  attemptedRecovery: boolean,
  safeToRetry: boolean,
): Error {
  const detail =
    reactiveInfo?.hookBlockReason !== undefined
      ? `Automatic session compaction was blocked by a PreCompact hook: ${reactiveInfo.hookBlockReason}`
      : !safeToRetry
        ? 'Automatic session compaction was skipped because partial output or tool calls were already delivered for this attempt.'
        : attemptedRecovery
          ? 'Automatic session compaction did not recover the session.'
          : 'Automatic session compaction already ran or failed for this history; stopping to prevent recursive recovery.';
  const detailSuffix = reactiveInfo?.apiErrorDetail
    ? ` (${reactiveInfo.apiErrorDetail})`
    : '';
  const actionableError = new Error(
    `${info.message} ${detail}${detailSuffix}`,
    {
      cause,
    },
  );
  if (info.status !== undefined) {
    Object.assign(actionableError, { status: info.status });
  }
  return actionableError;
}

export function restoreReactiveCompressionNotices(
  history: Content[],
  manualPlanExitNoticeText?: string,
  suppressedHookContext?: string,
): void {
  if (
    manualPlanExitNoticeText &&
    !history.some((content) =>
      content.parts?.some((part) =>
        part.text?.includes(manualPlanExitNoticeText),
      ),
    )
  ) {
    const lastContent = history.at(-1);
    if (lastContent?.role === 'user') {
      lastContent.parts = [
        ...(lastContent.parts ?? []),
        { text: manualPlanExitNoticeText },
      ];
    } else {
      history.push(createUserContent([{ text: manualPlanExitNoticeText }]));
    }
  }

  if (
    suppressedHookContext &&
    !history.some((content) =>
      hasUserPromptSubmitContext(content, suppressedHookContext),
    )
  ) {
    const lastContent = history.at(-1);
    const hookContextPart = createUserPromptSubmitContextPart(
      suppressedHookContext,
    );
    if (lastContent?.role === 'user') {
      lastContent.parts = [...(lastContent.parts ?? []), hookContextPart];
    } else {
      history.push(createUserContent([hookContextPart]));
    }
  }
}
