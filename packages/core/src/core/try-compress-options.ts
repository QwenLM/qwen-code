/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, GenerateContentConfig } from '@google/genai';
import type { CompactTrigger } from '../services/chatCompressionService.js';
import type { RepetitiveCompactionOptions } from './llm-chat-repetitive-recovery.js';

/** Options for `LlmChat.tryCompress`. */
export interface TryCompressOptions extends RepetitiveCompactionOptions {
  stalledTools?: boolean;
  /**
   * Explicit original token count for this attempt, with its provenance.
   * Only a provider-reported count (e.g. `actualTokens` parsed from a
   * context-overflow error) may claim `isEstimated: false`; limit/config/
   * default fallbacks must carry `isEstimated: true` so UIs mark them
   * instead of presenting them as API-reported counts.
   */
  originalTokenCountOverride?: {
    count: number;
    isEstimated: boolean;
  };
  trigger?: CompactTrigger;
  /**
   * Pending user message about to be sent. Threaded through to the
   * compression service's cheap-gate so it can see the real prompt size
   * even when `lastPromptTokenCount === 0` (first send after inherited
   * history). See `estimatePromptTokens` for the fallback math.
   */
  pendingUserMessage?: Content;
  /**
   * Pre-computed all-inclusive effective prompt count from the caller. When
   * set, the cheap-gate uses this instead of recomputing — avoids a second
   * `getHistory(true)` clone per send and prevents provider-reported overflow
   * counts from double-counting the previous model output.
   */
  precomputedEffectiveTokens?: number;
  /**
   * The same estimate without this send's pending content (the pending
   * message plus a memory snapshot sent with it). Compression sizes the
   * compacted count from it, since the post-compaction estimates add the
   * pending content back (#15486). Without it, the pending turn as the
   * request carries it (the message plus that snapshot) is subtracted from
   * `precomputedEffectiveTokens`.
   */
  precomputedBaselineTokens?: number;
  /**
   * Context ceiling the server itself reported when it rejected the request
   * with a context-overflow error (#13432). Forwarded to the compression
   * service so reactive sizing runs against that ceiling instead of the
   * window inferred from the model id, which the error just contradicted.
   * Deliberately not read back through `getObservedServerInputLimit`: that
   * map is informational and is only recorded on the omni-media degrade path,
   * so a plain text session never populates it.
   */
  observedServerCeiling?: number;
  /**
   * Whether `observedServerCeiling` bounds the window (`'total'`) or only the
   * prompt/input allowance (`'input'`), from the wording that reported it.
   * Forwarded so the service can refuse to size an output budget against a
   * bound the server never stated on the window (#13876).
   */
  observedServerCeilingKind?: 'input' | 'total';
  /** Per-request overrides needed to preserve the main request cache prefix. */
  requestGenerationConfig?: GenerateContentConfig;
  /**
   * Route the enclosing send targets. The entry adoption compares against
   * this instead of the active route, so an in-send compression never
   * re-adopts counts the active route retained while the request targets
   * another one (#9506). Omitted by between-sends callers (manual
   * `/compress`), which compress the active route's state. Forwarded to the
   * compression service with `observedServerCeiling` so the ceiling only
   * bounds a side-query that resolves to the route that reported it (#13876).
   */
  requestRouteKey?: string;
  /**
   * Delay writing the compression checkpoint until the caller has run any
   * post-compression guards that may roll the in-memory chat state back.
   */
  deferChatCompressionRecord?: boolean;
  retryOverheadTokens?: number;
  /**
   * Forwarded to the compression side-query system instruction. Sourced from
   * `/compress <text>` invocation arg; appended after the base prompt as
   * an `Additional Instructions:` block so the summary model can focus
   * on the user's stated concern.
   */
  customInstructions?: string;
  /**
   * Set when this compression is triggered by an HTTP 413 request-body
   * overflow instead of a token-count overflow (#10380). The compaction
   * side-query then slims oversized tool-result text so it can itself fit
   * under the same gateway body limit.
   */
  requestPayloadTooLarge?: boolean;
}
