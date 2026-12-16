/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { getStartupContextLength } from './environmentContext.js';
import { recompressedRetryOutputTokens } from './llm-chat-repetitive-recovery.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';
import {
  CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  estimateContentTokens,
} from '../services/tokenEstimation.js';
import type { ContextLengthExceededInfo } from '../utils/contextLengthError.js';

/**
 * Pad added when sizing the output clamp from an estimate-derived prompt
 * count. This includes a fresh session (`lastPromptTokenCount === 0`) and
 * counts propagated through compression or resume before provider usage is
 * available. A history-derived count can miss the system prompt, tool
 * definitions, and skill content — estimatePromptTokens documents this as
 * "typically ~15-20K of under-estimate" — so pad conservatively until
 * provider usage arrives. Counts derived from an API baseline may already
 * preserve some non-visible overhead; double-counting it is accepted because
 * the error direction is safe and provider usage self-corrects it. An
 * under-counted prompt is one way `prompt + max_tokens` can overflow the
 * window (issue #5950). The other is the output floor, which a count-based
 * estimate caps without this pad (#15486), by at most
 * MIN_CLAMPED_OUTPUT_TOKENS. Sized to the documented worst case; costs
 * nothing on large windows (the output ceiling binds long before the pad
 * matters).
 */
export const ESTIMATE_CLAMP_OVERHEAD_PAD = 20_000;

export function shouldStopAfterHardRescue(
  shouldForceFromHard: boolean,
  hardLimit: number,
  localPromptTokensAfterCompression: number,
): boolean {
  return shouldForceFromHard && localPromptTokensAfterCompression >= hardLimit;
}

export function getHardRescueFailureMessage(
  effectiveTokens: number,
  hardLimit: number,
  compressionInfo: ChatCompressionInfo,
  localPromptTokensAfterCompression: number,
): string {
  const compressionStatus =
    CompressionStatus[compressionInfo.compressionStatus] ??
    String(compressionInfo.compressionStatus);
  const tokenCount =
    compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
      ? Math.max(
          compressionInfo.newTokenCount,
          localPromptTokensAfterCompression,
        )
      : Math.max(effectiveTokens, localPromptTokensAfterCompression);
  return (
    `Context is too large to send safely after automatic compression. ` +
    `Estimated prompt tokens: ${tokenCount}; hard limit: ${hardLimit}; ` +
    `compression status: ${compressionStatus}. ` +
    `Start a new session or reduce the resumed history before continuing.`
  );
}

export interface WindowBudget {
  /** Prompt tokens before any restored startup context, without the pad. */
  promptEstimate: number;
  window: number;
  estimationPad?: number;
  /** The output cap to clamp instead of the request's current one. */
  maxOutputTokens?: number;
}

/**
 * Fits the startup context that the compaction event's consumer put back
 * into the request that follows, and clamps the output cap to the prompt
 * that is sent. When the window has no room for the startup context, the
 * request leaves it out and the live history keeps it for later requests.
 */
export function fitRestoredStartupContext(
  history: readonly Content[],
  startupContextWasMissing: boolean,
  currentMaxOutputTokens: number,
  { promptEstimate, window, estimationPad = 0, maxOutputTokens }: WindowBudget,
): { startupContextLengthToSkip: number; maxOutputTokens: number } {
  const startupContextLength = startupContextWasMissing
    ? getStartupContextLength(history)
    : 0;
  const restoredStartupTokens = Math.ceil(
    estimateContentTokens(history.slice(0, startupContextLength)) *
      CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  );
  const promptWithStartup = Math.max(0, promptEstimate + restoredStartupTokens);
  const promptForClamp = promptWithStartup + estimationPad;
  // An estimation pad can exceed the window even when the request fits.
  const promptForDeferral =
    promptEstimate + estimationPad < window
      ? promptForClamp
      : promptWithStartup;
  const startupContextLengthToSkip =
    promptForDeferral >= window ? startupContextLength : 0;
  return {
    startupContextLengthToSkip,
    maxOutputTokens: clampOutputTokensToWindow(
      maxOutputTokens ?? currentMaxOutputTokens,
      window,
      startupContextLengthToSkip
        ? Math.max(0, promptEstimate) + estimationPad
        : promptForClamp,
    ),
  };
}

export function reactiveRetryBudget(
  info: ChatCompressionInfo,
  promptTokens: number,
  contextWindow: number,
  overflow: ContextLengthExceededInfo,
  repetitiveToolCalls: boolean,
  outputCeiling: number,
): WindowBudget {
  const compactedPromptEstimate =
    promptTokens - info.originalTokenCount + info.newTokenCount;
  const window =
    overflow.limitKind === 'total'
      ? Math.min(contextWindow, overflow.limitTokens ?? contextWindow)
      : contextWindow;
  return repetitiveToolCalls
    ? {
        promptEstimate: compactedPromptEstimate,
        window,
        maxOutputTokens: recompressedRetryOutputTokens(
          outputCeiling,
          contextWindow,
          promptTokens,
          info,
        ),
      }
    : {
        promptEstimate: Math.max(compactedPromptEstimate, info.newTokenCount),
        window,
      };
}
