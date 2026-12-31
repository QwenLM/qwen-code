/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentResponse, Part } from '@google/genai';
import { getStartupContextLength } from './environmentContext.js';
import { clampOutputTokensToWindow } from './tokenLimits.js';
import { CompressionStatus, type ChatCompressionInfo } from './turn.js';
import {
  CHARS_PER_TOKEN,
  CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  estimateContentTokens,
  estimateContextTextTokens,
  estimatePromptTokens,
} from '../services/tokenEstimation.js';
import {
  estimatePartChars,
  isThoughtSignatureSentOnWire,
} from '../services/compactionInputSlimming.js';
import {
  resolveResponsesReasoningReplay,
  resolveResponsesWireDialect,
} from './openaiResponsesContentGenerator/responses-dialect.js';
import { AuthType } from '../utils/auth-type.js';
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
 * under-counted prompt is the one way `prompt + max_tokens` can overflow the
 * window (issue #5950). Sized to the documented worst case; costs nothing on
 * large windows (the output ceiling binds long before the pad matters).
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
  return {
    promptEstimate,
    window,
    ...(repetitiveToolCalls && { maxOutputTokens: outputCeiling }),
  };
}

export function hasReportedPromptUsage(
  chunk: GenerateContentResponse,
): boolean {
  const promptTokens = chunk.usageMetadata?.promptTokenCount;
  return (
    typeof promptTokens === 'number' &&
    Number.isFinite(promptTokens) &&
    promptTokens > 0
  );
}

interface LastAssistantOutputEstimate {
  lowerBound: number;
  conservative: number;
  sentSignatureTokens: number;
}

function estimateResponseOutputTokens(
  parts: Part[],
  imageTokenEstimate: number,
  authType?: AuthType,
  baseUrl?: string,
): LastAssistantOutputEstimate {
  const dialect =
    authType === AuthType.USE_OPENAI_RESPONSES
      ? resolveResponsesWireDialect(baseUrl)
      : undefined;
  let tokens = 0;
  let sentSignatureTokens = 0;
  const withoutSignatures: Part[] = [];
  for (const part of parts) {
    const hasSignature = typeof part.thoughtSignature === 'string';
    const signature =
      typeof part.thoughtSignature === 'string' &&
      part.thoughtSignature.length > 0
        ? part.thoughtSignature
        : undefined;
    const signatureSent =
      signature !== undefined &&
      (dialect
        ? resolveResponsesReasoningReplay(part, dialect).mode !== 'none'
        : isThoughtSignatureSentOnWire(part, authType));
    let conservativePart = part;
    if (hasSignature) {
      const { thoughtSignature: _signature, ...rest } = part;
      withoutSignatures.push(rest);
      if (signatureSent) {
        sentSignatureTokens += estimateContextTextTokens(signature);
      } else {
        conservativePart = rest;
      }
    } else {
      withoutSignatures.push(part);
    }
    if (
      !conservativePart.inlineData &&
      !conservativePart.fileData &&
      typeof conservativePart.text === 'string'
    ) {
      tokens += estimateContextTextTokens(conservativePart.text);
      if (signatureSent) {
        tokens += estimateContextTextTokens(signature);
      }
    } else {
      tokens += Math.ceil(
        estimatePartChars(conservativePart, imageTokenEstimate) /
          CHARS_PER_TOKEN,
      );
    }
  }
  // Signatures are prompt bytes, not generated output tokens, so even
  // wire-forwarded signatures are stripped from the lower bound.
  const lowerBound = estimateContentTokens(
    [{ role: 'model', parts: withoutSignatures }],
    imageTokenEstimate,
  );
  return {
    lowerBound,
    conservative: Math.max(Math.ceil(tokens), lowerBound),
    sentSignatureTokens,
  };
}

function getLastAssistantParts(contents: Content[]): Part[] {
  for (let index = contents.length - 1; index >= 0; index--) {
    const entry = contents[index]!;
    if (entry.role !== 'model' || !entry.parts?.length) continue;
    return entry.parts;
  }
  return [];
}

export function computeRecoveryPromptEstimate(options: {
  recoveryUserContent: Content;
  lastResponseReportedUsage: boolean;
  lastPromptTokenCount: number;
  lastOutputTokenCount: number;
  imageTokenEstimate: number;
  authType?: AuthType;
  baseUrl?: string;
  lastResponseOutputParts?: Part[];
  getRecoveryContents: () => Content[];
}): number {
  const {
    recoveryUserContent,
    lastResponseReportedUsage,
    lastPromptTokenCount,
    lastOutputTokenCount,
    imageTokenEstimate,
    authType,
    baseUrl,
    lastResponseOutputParts,
    getRecoveryContents,
  } = options;
  const countBased =
    lastPromptTokenCount > 0
      ? estimatePromptTokens(
          [],
          recoveryUserContent,
          lastPromptTokenCount,
          lastOutputTokenCount,
          imageTokenEstimate,
          true,
          authType,
          baseUrl,
        )
      : 0;
  // When the immediately preceding truncated response reported fresh
  // authoritative prompt usage, trust it directly instead of letting a local
  // history walk (which can over-bill opaque signatures not tokenized at
  // chars/4) crush max_tokens down to 1. Fall back to max(countBased, walk)
  // only when usage was omitted.
  if (lastResponseReportedUsage && lastPromptTokenCount > 0) {
    // Some streaming backends (e.g. Anthropic message_start) report a
    // placeholder 1 output token at start and omit the final count on
    // message_delta, while prompt-only usage omits output tokens entirely.
    // Price only what THIS response produced (pre-merge continuation parts)
    // so a re-sent transport prefix already inside lastPromptTokenCount does
    // not masquerade as output.
    const lastAssistantOutput = estimateResponseOutputTokens(
      lastResponseOutputParts ?? getLastAssistantParts(getRecoveryContents()),
      imageTokenEstimate,
      authType,
      baseUrl,
    );
    if (lastOutputTokenCount === 0) {
      return estimatePromptTokens(
        [],
        recoveryUserContent,
        lastPromptTokenCount,
        lastAssistantOutput.conservative,
        imageTokenEstimate,
        true,
        authType,
        baseUrl,
      );
    }
    // Only override a reported count that is below the chars/4 lower bound;
    // accurate provider counts (including CJK output) remain authoritative
    // instead of being replaced by the 1.5x CJK heuristic.
    if (lastOutputTokenCount < lastAssistantOutput.lowerBound) {
      return estimatePromptTokens(
        [],
        recoveryUserContent,
        lastPromptTokenCount,
        lastAssistantOutput.conservative,
        imageTokenEstimate,
        true,
        authType,
        baseUrl,
      );
    }
    if (lastAssistantOutput.sentSignatureTokens > 0) {
      return estimatePromptTokens(
        [],
        recoveryUserContent,
        lastPromptTokenCount,
        lastOutputTokenCount + lastAssistantOutput.sentSignatureTokens,
        imageTokenEstimate,
        true,
        authType,
        baseUrl,
      );
    }
    return countBased;
  }
  const walkEstimate =
    estimateContentTokens(
      getRecoveryContents(),
      imageTokenEstimate,
      undefined,
      authType,
      baseUrl,
    ) + ESTIMATE_CLAMP_OVERHEAD_PAD;
  return Math.max(countBased, walkEstimate);
}
