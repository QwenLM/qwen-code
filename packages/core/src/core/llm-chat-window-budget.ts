/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentConfig } from '@google/genai';
import { getStartupContextLength } from './environmentContext.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';
import {
  CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  estimateContentTokens,
  estimateSystemInstructionTokens,
  estimateToolTokens,
} from '../services/tokenEstimation.js';
import type { ContextLengthExceededInfo } from '../utils/contextLengthError.js';
import {
  authorizedMemoryCatalog,
  getAutoMemorySnapshot,
  projectMemoryCatalogHistory,
  type CatalogConfig,
} from '../memory/request-context.js';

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

/**
 * How much of the pad a count-based estimate keeps off the output floor
 * (#15486). The pad stands for the system instruction and tool declarations
 * an estimate can miss: a count carries them when it started from provider
 * usage, not when it was compacted from a history walk. So the floor never
 * assumes a smaller prompt than the request visibly carries — its contents,
 * system instruction and tools, measured as side-query budgets do (#13208).
 */
export function floorPadExclusionFor(
  unpaddedPrompt: number,
  contents: Content[],
  config: GenerateContentConfig,
  imageTokenEstimate: number,
): number {
  const visiblePrompt =
    estimateContentTokens(contents, imageTokenEstimate) +
    estimateSystemInstructionTokens(config.systemInstruction) +
    estimateToolTokens(config.tools);
  return Math.max(
    0,
    ESTIMATE_CLAMP_OVERHEAD_PAD - Math.max(0, visiblePrompt - unpaddedPrompt),
  );
}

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
  const detail = compressionInfo.apiErrorDetail
    ? ` (${compressionInfo.apiErrorDetail})`
    : '';
  return (
    `Context is too large to send safely after automatic compression. ` +
    `Estimated prompt tokens: ${tokenCount}; hard limit: ${hardLimit}; ` +
    `compression status: ${compressionStatus}${detail}. ` +
    `Start a new session or reduce the resumed history before continuing.`
  );
}

export interface WindowBudget {
  /** Prompt tokens before any restored startup context, without the pad. */
  promptEstimate: number;
  window: number;
  estimationPad?: number;
  /**
   * The pad in the clamped prompt that must not cap the output floor: the
   * first send's choice for a count-based estimate (#15486), or 0 to keep
   * the padded floor.
   */
  floorPadExclusion: number;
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
  {
    promptEstimate,
    window,
    estimationPad = 0,
    floorPadExclusion,
    maxOutputTokens,
  }: WindowBudget,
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
  const promptSent = startupContextLengthToSkip
    ? Math.max(0, promptEstimate) + estimationPad
    : promptForClamp;
  return {
    startupContextLengthToSkip,
    maxOutputTokens: clampOutputTokensToWindow(
      maxOutputTokens ?? currentMaxOutputTokens,
      window,
      promptSent,
      Math.max(0, promptSent - floorPadExclusion),
    ),
  };
}

export function fitCatalogAfterCompaction(
  config: CatalogConfig,
  history: Content[],
  startupContextWasMissing: boolean,
  outputCap: number,
  budget: WindowBudget,
): ReturnType<typeof fitRestoredStartupContext> {
  const catalog = authorizedMemoryCatalog(config);
  const snapshotTokens = (skip = 0) => {
    const part = getAutoMemorySnapshot(
      projectMemoryCatalogHistory(config, history, catalog, skip),
      catalog,
    );
    return part ? estimateContentTokens([{ role: 'user', parts: [part] }]) : 0;
  };
  const reseedTokens = snapshotTokens();
  const fit = fitRestoredStartupContext(
    history,
    startupContextWasMissing,
    outputCap,
    {
      ...budget,
      promptEstimate: budget.promptEstimate + reseedTokens,
    },
  );
  const skip = fit.startupContextLengthToSkip;
  return skip
    ? {
        ...fit,
        maxOutputTokens: fitRestoredStartupContext(history, false, outputCap, {
          ...budget,
          promptEstimate: budget.promptEstimate + snapshotTokens(skip),
        }).maxOutputTokens,
      }
    : fit;
}

export function reactiveRetryBudget(
  info: ChatCompressionInfo,
  promptTokens: number,
  contextWindow: number,
  overflow: ContextLengthExceededInfo,
  repetitiveToolCalls: boolean,
  outputCeiling: number,
  floorPadExclusion: number,
): WindowBudget {
  // A local history estimate can exceed the previous provider count.
  // Only a positive remainder represents system and tool overhead.
  const promptEstimate =
    info.newTokenCount + Math.max(0, promptTokens - info.originalTokenCount);
  const window =
    overflow.limitKind === 'total'
      ? Math.min(contextWindow, overflow.limitTokens ?? contextWindow)
      : contextWindow;
  // fitRestoredStartupContext clamps once, after it knows what will be sent.
  return repetitiveToolCalls
    ? {
        promptEstimate,
        window,
        floorPadExclusion,
        maxOutputTokens: outputCeiling,
      }
    : {
        promptEstimate,
        window,
        // A size rejection means the provider counted more than this
        // request's estimate: the under-count the pad insures against, so
        // the pad still caps the floor here.
        floorPadExclusion: 0,
      };
}
