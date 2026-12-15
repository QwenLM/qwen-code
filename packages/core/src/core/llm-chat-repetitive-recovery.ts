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
  const preserveTrailingUserContent =
    currentUserContent &&
    !hasFunctionResponse &&
    history.at(-1) === currentUserContent
      ? currentUserContent
      : undefined;
  const trailingNonToolPartsAfterRepetitiveCompaction =
    hasFunctionResponse && currentUserContent?.parts
      ? currentUserContent.parts.filter((part) => !part.functionResponse)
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
  const actionableError = new Error(`${info.message} ${detail}`, { cause });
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
