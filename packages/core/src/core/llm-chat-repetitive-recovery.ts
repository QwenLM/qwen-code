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
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';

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

export function prepareUserContentAfterDeferredRepetitiveCompaction(
  userContent: Content,
): Content {
  const parts = userContent.parts ?? [];
  const hasFunctionResponse = parts.some((part) =>
    Boolean(part.functionResponse),
  );
  if (!hasFunctionResponse) {
    return appendRecoveryReminder(userContent);
  }
  const nonToolParts = parts.filter((part) => !part.functionResponse);
  return appendRecoveryReminder({
    ...userContent,
    parts:
      nonToolParts.length > 0
        ? nonToolParts
        : [{ text: REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT }],
  });
}

export function isLoopRecoveryTriggerReason(
  triggerReason: ChatCompressionInfo['triggerReason'],
): boolean {
  return (
    triggerReason === 'stalled_tool_calls' ||
    triggerReason === 'repetitive_tool_calls'
  );
}

export function buildPreSendLoopCompactionOptions(
  stallInstructions: string | undefined,
  deferredRepetitiveCompaction: boolean,
): { stalledTools: boolean; customInstructions: string | undefined } {
  return {
    stalledTools:
      stallInstructions !== undefined || deferredRepetitiveCompaction,
    customInstructions:
      stallInstructions ??
      (deferredRepetitiveCompaction
        ? REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS
        : undefined),
  };
}

export class RepetitiveRecoveryState {
  /** Recovery latch. `setHistory` does not clear it; see the #20673 design. */
  private blocked = false;
  /** One-shot deferred compaction armed when a mid-stream narration rejection skips in-place retry (#23738). */
  private pendingCompaction = false;

  reset(): void {
    this.blocked = false;
    this.pendingCompaction = false;
  }

  onSuccess(exactRoute: unknown): void {
    this.blocked = false;
    if (!exactRoute) {
      this.pendingCompaction = false;
    }
  }

  isBlocked(triggerReason?: ChatCompressionInfo['triggerReason']): boolean {
    return this.blocked || isLoopRecoveryTriggerReason(triggerReason);
  }

  consumeDeferred(eligible: boolean): boolean {
    if (!eligible || !this.pendingCompaction) {
      return false;
    }
    this.pendingCompaction = false;
    return true;
  }

  applyDeferredResult(
    compressionInfo: ChatCompressionInfo,
    userContent: Content,
  ): Content {
    if (compressionInfo.compressionStatus === CompressionStatus.COMPRESSED) {
      compressionInfo.triggerReason = 'repetitive_tool_calls';
      return prepareUserContentAfterDeferredRepetitiveCompaction(userContent);
    }
    this.blocked = true;
    return userContent;
  }

  rollbackInflatedDeferred(
    canRollback: boolean,
    compressionInfo: ChatCompressionInfo,
    localPromptTokensAfterCompression: number,
    hard: number,
    restoreState: () => void,
  ): ChatCompressionInfo | undefined {
    if (
      !canRollback ||
      compressionInfo.compressionStatus !== CompressionStatus.COMPRESSED ||
      localPromptTokensAfterCompression < hard
    ) {
      return undefined;
    }
    restoreState();
    this.blocked = true;
    return {
      ...compressionInfo,
      newTokenCount: localPromptTokensAfterCompression,
      newTokenCountIsEstimated: true,
      compressionStatus:
        CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
    };
  }

  handleRejection(params: {
    repetitiveToolCalls: RepetitiveToolCallsErrorInfo;
    error: unknown;
    reactiveInfo: ChatCompressionInfo | undefined;
    canAttemptReactive: boolean;
    safeRepetitiveRetry: boolean;
    streamYieldedFunctionCall: boolean;
    triggerReason: ChatCompressionInfo['triggerReason'];
    reactiveCompressionAttempted: boolean;
  }): Error {
    const alreadyCompactedForLoop = isLoopRecoveryTriggerReason(
      params.triggerReason,
    );
    const deferCompaction = canArmDeferredRepetitiveCompaction({
      exactRoute: undefined,
      isRepetitiveToolCalls: params.repetitiveToolCalls.isRepetitiveToolCalls,
      safeRepetitiveRetry: params.safeRepetitiveRetry,
      streamYieldedFunctionCall: params.streamYieldedFunctionCall,
      recoveryBlocked: this.blocked || alreadyCompactedForLoop,
      reactiveCompressionAttempted: params.reactiveCompressionAttempted,
    });
    if (deferCompaction) {
      this.pendingCompaction = true;
    } else if (params.safeRepetitiveRetry || alreadyCompactedForLoop) {
      this.blocked = true;
    }
    return createRepetitiveRecoveryError(
      params.repetitiveToolCalls,
      params.error,
      params.reactiveInfo,
      params.canAttemptReactive,
      params.safeRepetitiveRetry,
      deferCompaction,
    );
  }
}

export function canArmDeferredRepetitiveCompaction(params: {
  exactRoute: unknown;
  isRepetitiveToolCalls: boolean;
  safeRepetitiveRetry: boolean;
  streamYieldedFunctionCall: boolean;
  recoveryBlocked: boolean;
  reactiveCompressionAttempted: boolean;
}): boolean {
  return (
    !params.exactRoute &&
    params.isRepetitiveToolCalls &&
    !params.safeRepetitiveRetry &&
    !params.streamYieldedFunctionCall &&
    !params.recoveryBlocked &&
    !params.reactiveCompressionAttempted
  );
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

export function createRepetitiveRecoveryError(
  info: RepetitiveToolCallsErrorInfo,
  cause: unknown,
  reactiveInfo: ChatCompressionInfo | undefined,
  attemptedRecovery: boolean,
  safeToRetry: boolean,
  deferredToNextSend = false,
): Error {
  const detail =
    reactiveInfo?.hookBlockReason !== undefined
      ? `Automatic session compaction was blocked by a PreCompact hook: ${reactiveInfo.hookBlockReason}`
      : deferredToNextSend
        ? 'Automatic session compaction was skipped for this attempt because partial output was already delivered, and will run before the next send.'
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
