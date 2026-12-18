/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { createUserContent } from './genai-compat.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import {
  createUserPromptSubmitContextPart,
  hasUserPromptSubmitContext,
} from '../hooks/user-prompt-submit-context.js';
import {
  getRepetitiveToolCallsErrorInfo,
  type RepetitiveToolCallsErrorInfo,
} from '../utils/errorParsing.js';
import type { ChatCompressionInfo } from './turn.js';

export const REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT =
  'Continue from the summarized context above using the latest completed tool results without repeating completed tool calls.';

export interface RepetitiveCompactionOptions {
  repetitiveToolCalls?: boolean;
  preserveTrailingUserContent?: Content;
  trailingNonToolPartsAfterRepetitiveCompaction?: Part[];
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
    return options.preserveTrailingUserContent;
  }
  const trailingParts = options?.trailingNonToolPartsAfterRepetitiveCompaction;
  if (options?.repetitiveToolCalls && trailingParts !== undefined) {
    if (trailingParts.length > 0) return createUserContent(trailingParts);
    if (newHistory.at(-1)?.role === 'model') {
      return createUserContent([
        { text: REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT },
      ]);
    }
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
  const trailingUser = resolveRepetitiveCompactionTrailingUser(
    newHistory,
    options,
    excludeTrailingUser,
  );
  const committedHistory = trailingUser
    ? [...newHistory, trailingUser]
    : newHistory;
  const recordedHistory =
    trailingUser || !options?.pendingUserMessage
      ? committedHistory
      : [...newHistory, options.pendingUserMessage];
  return { committedHistory, recordedHistory };
}

export function canAttemptReactiveCompaction(params: {
  exactRoute: unknown;
  reactiveCompressionAttempted: boolean;
  isRepetitiveToolCalls: boolean;
  recoveryBlocked: boolean;
  safeRepetitiveRetry: boolean;
}): boolean {
  return (
    !params.exactRoute &&
    !params.reactiveCompressionAttempted &&
    (!params.isRepetitiveToolCalls ||
      (!params.recoveryBlocked && params.safeRepetitiveRetry))
  );
}

/**
 * Re-derives the `prompt + max_tokens <= window` clamp (#5950) for the retry
 * that follows a repetitive-tool-call compaction. Unlike the 413 and
 * context-overflow reactive paths, this trigger admits a summary that merely
 * fits the main model's window rather than one that shrinks the history, so
 * the rebuilt prompt can be larger than the rejected one and the clamp sized
 * for that prompt can overflow. Shifting the first-send estimate by the
 * compaction delta keeps the system/tool overhead it already accounted for
 * instead of re-estimating it from a bare history walk.
 */
export function recompressedRetryOutputTokens(
  outputCeiling: number,
  contextWindow: number,
  firstSendPromptEstimate: number,
  compression: ChatCompressionInfo,
  floorPadExclusion: number,
): number {
  const prompt = Math.max(
    0,
    firstSendPromptEstimate -
      compression.originalTokenCount +
      compression.newTokenCount,
  );
  return clampOutputTokensToWindow(
    outputCeiling,
    contextWindow,
    prompt,
    Math.max(0, prompt - floorPadExclusion),
  );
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
