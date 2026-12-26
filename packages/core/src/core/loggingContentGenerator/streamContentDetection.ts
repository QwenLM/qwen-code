/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponse } from '@google/genai';
import { getToolCallPreparations } from '../tool-call-preparation.js';
import { parseResponsesReasoningSignature } from '../../utils/thoughtUtils.js';

/**
 * Detects whether a streaming chunk contains user-visible model output.
 *
 * Used by the LoggingContentGenerator stream wrapper to identify the first
 * output chunk for TTFT (`ttft_ms`) and `gen_ai.response.time_to_first_chunk`.
 *
 * A chunk carries model output if it carries a tool-call preparation, or if any
 * normalized Part in any candidate's content.parts is one of:
 *   - text with a non-empty string
 *   - functionCall (tool use — even tool-call-only responses count)
 *   - inlineData / fileData (image, audio, binary blob, or media file reference)
 *   - executableCode / codeExecutionResult (sandbox / code-execution responses)
 *   - thought / reasoning content (including opaque encrypted reasoning payloads,
 *     but excluding signature-only thought parts with no text or encrypted payload)
 *
 * The OpenAI and Anthropic generators emit the functionCall part only once the
 * call's arguments are complete, but announce the call earlier as a
 * preparation, which ACP already shows as a preparing tool call. Counting the
 * preparation keeps TTFT from spanning the whole tool-call-only response.
 *
 * Chunks containing only role metadata, only usageMetadata (final summary
 * chunk), finish reasons, signature-only parts, or empty non-thought parts are
 * NOT output chunks — neither TTFT nor `gen_ai.response.time_to_first_chunk`
 * should fire on these. A `thought: true` part with no text is the deliberate
 * exception: providers open a reasoning channel with an empty first delta
 * (Anthropic's `<thinking>`, OpenAI Responses `reasoning_text.delta` /
 * `reasoning_summary_text.delta`), and D1 counts reasoning as output.
 *
 * Centralised here (single predicate over the normalized GenerateContentResponse
 * shape) so the four provider generators (Anthropic / OpenAI / Gemini / Qwen)
 * don't each need their own first-token logic. Each provider already normalizes
 * its native chunk shape to GenerateContentResponse before LoggingContentGenerator
 * sees it (see loggingContentGenerator.ts generateContentStream).
 */
export function hasUserVisibleContent(chunk: GenerateContentResponse): boolean {
  if (getToolCallPreparations(chunk).length > 0) return true;
  return (
    chunk.candidates?.some((candidate) =>
      candidate?.content?.parts?.some(isUserVisiblePart),
    ) ?? false
  );
}

function isUserVisiblePart(part: unknown): boolean {
  if (part === null || typeof part !== 'object') return false;
  const p = part as {
    text?: unknown;
    functionCall?: unknown;
    inlineData?: unknown;
    fileData?: unknown;
    executableCode?: unknown;
    codeExecutionResult?: unknown;
    thought?: unknown;
    thoughtSignature?: unknown;
  };
  if (typeof p.text === 'string' && p.text.length > 0) return true;
  if (p.functionCall != null) return true;
  if (p.inlineData != null) return true;
  if (p.fileData != null) return true;
  if (p.executableCode != null) return true;
  if (p.codeExecutionResult != null) return true;
  // `thought` is a boolean flag in this codebase — `true` means the part
  // carries reasoning content, false / absent means none (see loggingContentGenerator.ts
  // where `part.thought ? {...} : {}` is the canonical pattern). Match strict `=== true`
  // rather than checking presence — `thought: false` parts are explicitly NOT user-visible.
  // A thought part without text that carries only a signature (e.g., Anthropic
  // `signature_delta` or OpenAI Responses plaintext replay signature) is not new
  // output, unless the signature wraps an opaque encrypted reasoning payload.
  if (p.thought === true) {
    if (p.thoughtSignature === undefined) return true;
    const payload = parseResponsesReasoningSignature(p.thoughtSignature);
    return (
      payload !== undefined &&
      'encrypted_content' in payload &&
      payload.encrypted_content.length > 0
    );
  }
  return false;
}
