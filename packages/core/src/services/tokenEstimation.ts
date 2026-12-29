/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
  ToolListUnion,
} from '@google/genai';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  TOKEN_TO_CHAR_RATIO,
  estimateContentChars,
} from './compactionInputSlimming.js';

/**
 * Average characters-per-token for char-based token estimation. The inputs
 * are character counts from `estimateContentChars` (i.e. `string.length`),
 * not byte counts — for CJK / multi-byte text the byte/char ratio differs
 * from 1, so a "bytes" name would mislead. Programmatically aliased to
 * compactionInputSlimming.ts's TOKEN_TO_CHAR_RATIO so the auto-compaction
 * trigger and the compression size estimator can never drift on this constant.
 * Matches claude-code's roughTokenCountEstimation default. (review #4168 R3.1)
 */
export const CHARS_PER_TOKEN = TOKEN_TO_CHAR_RATIO;

/**
 * Estimate text tokens for context-usage reporting. This intentionally keeps
 * the CJK-aware `/context` heuristic separate from the conservative
 * compaction estimator below.
 */
export function estimateContextTextTokens(text: string): number {
  if (!text) return 0;

  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 128) {
      asciiChars++;
    } else {
      nonAsciiChars++;
    }
  }

  return Math.ceil(asciiChars / 4 + nonAsciiChars * 1.5);
}

/**
 * Estimate the token count of a list of Content objects via char/4.
 *
 * Reuses `estimateContentChars` so that inlineData / functionCall /
 * functionResponse get the same treatment they receive when computing
 * compression size estimates — keeping the two estimators in sync prevents
 * the auto-compaction trigger and the compressor from disagreeing on size.
 *
 * Intended for the pre-send threshold gate only. char/4 is a conservative
 * lower bound (real tokenizers vary ±30%); using it to TRIGGER compaction
 * earlier is safe (false-positive), using it to SKIP compaction is not.
 */
export function estimateContentTokens(
  contents: Content[],
  imageTokenEstimate: number = DEFAULT_IMAGE_TOKEN_ESTIMATE,
  imageTokenFloor?: number,
): number {
  let totalChars = 0;
  for (const content of contents) {
    totalChars += estimateContentChars(
      content,
      imageTokenEstimate,
      imageTokenFloor,
    );
  }
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/**
 * Estimate the tokens a `systemInstruction` occupies on the wire. It travels
 * with the request but is not part of `contents`, so a room term that measures
 * only `contents` over-budgets by exactly this much (#13208). Callers pass a
 * bare string, a `Part`, a `Part[]` or a `Content`, so normalize by shape
 * before reusing the `contents` estimator.
 */
export function estimateSystemInstructionTokens(
  systemInstruction: GenerateContentConfig['systemInstruction'],
): number {
  if (!systemInstruction) return 0;
  const value = systemInstruction as Content | Part | Part[] | string;
  if (typeof value === 'string') {
    return Math.ceil(value.length / CHARS_PER_TOKEN);
  }
  // Same shape-narrowing order `appendSystemInstruction` uses: a bare `Part`
  // has every field optional, so `'parts' in value` alone cannot tell it apart
  // from a `Content` — the array check on `.parts` is what decides.
  let parts: Part[];
  if (Array.isArray(value)) {
    parts = value;
  } else if (
    typeof value === 'object' &&
    'parts' in value &&
    Array.isArray(value.parts)
  ) {
    parts = value.parts;
  } else {
    parts = [value as Part];
  }
  return estimateContentTokens([{ role: 'user', parts }]);
}

/**
 * Estimate the tokens a `tools` payload occupies on the wire. `generateJson`
 * sends the `respond_in_schema` declaration whose `parameters` is the
 * caller's whole schema — an arbitrarily large object — so a room term that
 * prices only `contents` and `systemInstruction` exact-fits the window and
 * leaves zero slack for the declaration riding along on the same request,
 * which is the unretried 400 the budget exists to prevent (#13208). The wire
 * form of a declaration is JSON whichever provider format it is translated
 * to, so charge its serialized size at the same ratio as the other terms.
 */
export function estimateToolTokens(tools: ToolListUnion | undefined): number {
  if (!tools || tools.length === 0) return 0;
  return Math.ceil(JSON.stringify(tools).length / CHARS_PER_TOKEN);
}

/**
 * Compute an effective prompt-token count for the auto-compaction gate.
 *
 * `lastPromptTokenCount` (from the previous turn's usage metadata) lacks
 * three things: the current user message, the previous model response that
 * was appended to local history after that prompt count was reported, and
 * any initial value on the very first send. This helper closes those gaps via
 * local estimation plus `lastOutputTokenCount` when available.
 *
 * WARNING: like estimateContentTokens, this is a conservative lower
 * bound. Use it to TRIGGER earlier, never to SKIP — the fallback path
 * (lastPromptTokenCount === 0) returns a pure estimate with no API-
 * authoritative anchor.
 */
/**
 * Multiplier applied to the char/4 estimate of NEWLY-added content when
 * `conservative` is set. char/4 is documented (see file header) as varying
 * ±30% against real tokenizers, but that band was measured against mixed
 * English-heavy content; two independent real production failures
 * (chatCompressionService's 400-overflow root cause doc and a main-turn
 * `prompt + max_tokens > window` overflow, both 2026-07-28) traced back to
 * char/4 under-counting CJK-dense tool output (design docs, large file
 * reads) by 39-54% — beyond the documented band. 1.5x covers both observed
 * cases with headroom without materially eating into the output budget for
 * ordinary (non-CJK-heavy) content, since it only scales the incremental
 * new-content term, not the API-authoritative running total.
 */
export const CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR = 1.5;

export function estimatePromptTokens(
  history: Content[],
  userMessage: Content | Content[],
  lastPromptTokenCount: number,
  lastOutputTokenCount: number = 0,
  imageTokenEstimate: number = DEFAULT_IMAGE_TOKEN_ESTIMATE,
  conservative: boolean = false,
): number {
  const newContent = Array.isArray(userMessage) ? userMessage : [userMessage];
  if (lastPromptTokenCount > 0) {
    const newContentTokens = estimateContentTokens(
      newContent,
      imageTokenEstimate,
    );
    return (
      lastPromptTokenCount +
      lastOutputTokenCount +
      (conservative
        ? Math.ceil(newContentTokens * CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR)
        : newContentTokens)
    );
  }
  // First-send fallback (no API data yet): estimate from `history + userMessage`
  // only. This MISSES the system prompt (~8-15K), tool definitions (~5K),
  // skill content, and cache headers — typically ~15-20K of under-estimate.
  // The reactive overflow handler is the safety net if the hard-tier rescue
  // misses for that reason. See review #4168 R3.3.
  return estimateContentTokens([...history, ...newContent], imageTokenEstimate);
}

export function getUsageOutputTokenCountForPromptEstimate(
  usage: GenerateContentResponseUsageMetadata | undefined,
): number {
  if (usage?.promptTokenCount === undefined) {
    return 0;
  }
  if (usage.totalTokenCount !== undefined) {
    return Math.max(0, usage.totalTokenCount - usage.promptTokenCount);
  }
  const candidates = Math.max(0, usage.candidatesTokenCount ?? 0);
  const thoughts = Math.max(0, usage.thoughtsTokenCount ?? 0);
  // Some OpenAI-compatible providers include reasoning tokens inside
  // candidatesTokenCount when totalTokenCount is unavailable. If candidates
  // strictly dominates thoughts, treat thoughts as potentially overlapping;
  // otherwise add the larger reasoning-only count so long-thinking responses
  // still advance the steady-state prompt estimate.
  return candidates > thoughts ? candidates : candidates + thoughts;
}
