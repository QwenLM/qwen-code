/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  FinishReason,
  GenerateContentParameters,
  Part,
} from '@google/genai';
import type { Config } from '../../config/config.js';
import type {
  ContentGeneratorConfig,
  ContentGeneratorConfigSourceKind,
  InputModalities,
} from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';
import type { OpenAIResponseParsingOptions } from './responseParsingOptions.js';
import type { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { TaggedThinkingParser } from './taggedThinkingParser.js';
import type { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

export interface StreamingTextDeltaState {
  /**
   * Rolling baseline used for prefix/exact-repeat detection. Once the stream
   * has been classified as incremental and the buffer reaches
   * CUMULATIVE_DETECTION_WINDOW_BYTES bytes it is frozen at the cap to bound
   * memory; the true emitted total is tracked separately in `emittedLength`.
   * In cumulative mode this always reflects the full accumulated text.
   */
  emittedText: string;
  /**
   * Monotonic count of user-visible bytes already emitted on this channel.
   * Diverges from `emittedText.length` only on long incremental streams where
   * `emittedText` is capped at CUMULATIVE_DETECTION_WINDOW_BYTES. Used to slice
   * the correct suffix when an incremental-then-cumulative hybrid stream
   * transitions into cumulative mode after the cap (otherwise the suffix would
   * re-include bytes between the cap and the true emitted length, producing
   * visible duplication).
   */
  emittedLength: number;
  /** Integer token-estimate units accumulated from normalized emitted text. */
  emittedTokenUnits?: number;
  cumulativeMode: boolean;
}

export interface RequestContext {
  model: string;
  modalities: InputModalities;
  /**
   * Source the resolved `modalities` came from, when known. A media refusal
   * names it, because a value guessed from the model name and one the user
   * declared need different next steps (QwenLM/qwen-code#16178).
   */
  modalitiesSourceKind?: ContentGeneratorConfigSourceKind;
  /**
   * Indirect source behind `modalitiesSourceKind`, when the value was derived
   * through another one. A `computed` value routed through `modelProviders`
   * ignores the top-level `model.generationConfig`, so a refusal must not
   * offer that key as the fix (QwenLM/qwen-code#16178).
   */
  modalitiesSourceViaKind?: ContentGeneratorConfigSourceKind;
  /**
   * Set on a 400-media recovery retry so the converter degrades only the
   * rejected media part(s) (or all media parts when `degradedParts` is
   * omitted) to an actionable placeholder carrying the provider's 400 reason,
   * instead of claiming the model does not support that modality
   * (QwenLM/qwen-code#20115).
   */
  mediaRejection?: {
    reason: string;
    degradedParts?: ReadonlySet<Part>;
    /** Reason for the remaining parts if the targeted retry also failed. */
    fallbackReason?: string;
  };
  // Optional `detail` stamped on each image_url part (see ContentGeneratorConfig).
  imageDetail?: 'low' | 'high' | 'auto';
  startTime: number;
  /**
   * Effective output-token ceiling sent on the wire (`max_tokens` or a
   * provider-specific budget key), set by the pipeline once the request is
   * built. The converter cross-checks it against reported usage before
   * treating incomplete tool-call JSON as max_tokens truncation
   * (QwenLM/qwen-code#12970).
   */
  maxOutputTokens?: number;
  /**
   * Set by the converter when it rewrites a provider-reported finish_reason to
   * "length" on incomplete tool-call JSON while that chunk's own usage could
   * not decide whether the response really hit the output limit. The pipeline
   * requests `stream_options.include_usage`, and under that convention usage
   * arrives on a *later* `choices: []` chunk, so the parked finish response is
   * where the delayed evidence first exists: the pipeline settles the rewrite
   * there, before yielding, and restores the provider's own reason when the
   * merged totals disprove truncation (QwenLM/qwen-code#12970).
   *
   * One-shot: set on this stream's own finish chunk and consumed by
   * `settleParkedTruncationOverride` before that response is yielded. Nothing
   * clears it at stream start — a stale park is unreachable only because a
   * RequestContext is fresh per `executeWithErrorHandling` call and the
   * streaming executor returns a lazy generator, so no `executeAttempt` retry
   * can run after the converter has parked one. If that ever changes, this
   * field needs an explicit per-attempt reset.
   */
  pendingTruncationOverride?: { finishReason: FinishReason };
  toolCallParser?: StreamingToolCallParser;
  responseParsingOptions?: OpenAIResponseParsingOptions;
  taggedThinkingParser?: TaggedThinkingParser;
  // When true, media parts in tool-result messages are split into a follow-up
  // user message for strict OpenAI-compat servers. See ContentGeneratorConfig
  // for details.
  splitToolMedia?: boolean;
  // Default keeps tool result text as content parts; "string" is an opt-in
  // compatibility mode for older OpenAI-compatible tool templates.
  toolResultContentFormat?: ContentGeneratorConfig['toolResultContentFormat'];
  // Controls whether `input_audio.data` uses DashScope Data URI encoding
  // (`data:audio/...;base64,...`) or standard OpenAI raw base64. Computed
  // automatically in pipeline.ts from the endpoint (DashScope/Qwen OAuth =>
  // true; standard OpenAI / SGLang / others => false). Defaults to true when
  // omitted so direct converter callers retain existing behavior.
  useAudioDataUri?: boolean;
  /**
   * Per-stream mutable state for cumulative-delta normalization on the visible
   * content channel. Initialised lazily on first use. Must NOT be shared or
   * reused across requests — stale state will silently corrupt text output.
   */
  textDeltaState?: StreamingTextDeltaState;
  trailingThinkingTagFilter?: TrailingThinkingTagFilter;
  /**
   * Same as textDeltaState but for the reasoning/thinking content channel.
   * The two channels are tracked independently so interleaved chunks on each
   * channel are deduplicated correctly.
   */
  reasoningDeltaState?: StreamingTextDeltaState;
  /**
   * Tracks whether tagged-thinking parsing has emitted a thought part in the
   * current stream. Once true, separate reasoning_content deltas are considered
   * duplicate reasoning and are suppressed.
   */
  hasTaggedThinkingThought?: boolean;
  /**
   * Buffered reasoning_content for tagged-thinking streams until we know
   * whether visible content will emit tagged thought parts.
   */
  pendingReasoningText?: string;
  /**
   * Visible content buffered behind pending reasoning_content so it can be
   * emitted after the reasoning thought if no tagged thought appears.
   */
  pendingContentParts?: Part[];
  /** Tool IDs whose preparing metadata has already been emitted in this stream. */
  preparedToolCallIds?: Set<string>;
  pendingUntrustedResponseParts?: Part[];
  hasStructuredReasoningContent?: boolean;
  hasThinkingTagInReasoning?: boolean;
  hasVisibleContent?: boolean;
  atVisibleLineStart?: boolean;
  pendingThinkingTagCandidate?: {
    text: string;
    closingTagName?: 'think' | 'thinking';
  };
  protocolTagSanitized?: {
    tagName: 'think' | 'thinking';
    toolCallCount: number;
  };
}

export interface ErrorHandler {
  handle(
    error: unknown,
    context: RequestContext,
    request: GenerateContentParameters,
  ): never;
  shouldSuppressErrorLogging(
    error: unknown,
    request: GenerateContentParameters,
  ): boolean;
}

export interface PipelineConfig {
  cliConfig: Config;
  provider: OpenAICompatibleProvider;
  contentGeneratorConfig: ContentGeneratorConfig;
  errorHandler: ErrorHandler;
}
