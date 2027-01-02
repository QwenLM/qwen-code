/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { AuthType } from '../../utils/auth-type.js';
import {
  isThoughtSignatureCompatibleWithWire,
  parseResponsesReasoningSignature,
} from '../../utils/thoughtUtils.js';
import { resolveResponsesBaseUrl } from '../openaiContentGenerator/constants.js';
import { isDashScopeProvider } from '../openaiContentGenerator/provider/dashscope-detection.js';

export type ResponsesWireDialectName = 'openai' | 'dashscope';

export type ResponsesInlineAudioEncoding = 'raw_base64' | 'data_uri';

/**
 * Pure declarative wire-capability descriptor for an OpenAI Responses API
 * endpoint. Keeps `responses-converter.ts` free of vendor-name conditionals
 * and allows future Responses endpoints (e.g. vLLM, SGLang, Azure, xAI) to
 * declare their wire quirks without an OOP provider hierarchy.
 */
export interface ResponsesWireDialect {
  readonly name: ResponsesWireDialectName;
  /**
   * Wire encoding for inline `input_audio.data`:
   * - `'raw_base64'`: standard OpenAI Responses API (no `data:` URI prefix)
   * - `'data_uri'`: DashScope-compatible Responses API (`data:<mime>;base64,...`)
   */
  readonly inlineAudioEncoding: ResponsesInlineAudioEncoding;
  /**
   * Audio format tokens accepted on `input_audio.format` (validated on inline
   * audio and, when `supportsFileAudio` is true, on `fileData` audio parts).
   */
  readonly inlineAudioFormats: ReadonlySet<string>;
  /**
   * Whether `fileData` audio references may be serialized as `input_audio`
   * (`audio_url` or `data:` URI).
   */
  readonly supportsFileAudio: boolean;
  /**
   * Whether inline and `fileData` video parts may be serialized as
   * `input_video`.
   */
  readonly supportsInputVideo: boolean;
  /**
   * Whether unsigned plaintext reasoning items (`{ id, plaintext: true }`) may
   * be replayed directly as `type: 'reasoning'` items instead of degrading to
   * a plain assistant message.
   */
  readonly supportsPlaintextReasoningReplay: boolean;
  /**
   * Whether `tool_choice: 'required'` must be downgraded to `'auto'` when
   * reasoning is active for Qwen-family wire models.
   */
  readonly downgradeRequiredToolChoiceOnReasoning: boolean;
  /**
   * Whether the endpoint supports the `x-dashscope-ossresourceresolve: enable`
   * header to resolve `oss://` media URIs.
   */
  readonly supportsOssResourceResolveHeader: boolean;
}

const OPENAI_INLINE_AUDIO_FORMATS: ReadonlySet<string> = new Set([
  'wav',
  'mp3',
]);

const DASHSCOPE_INLINE_AUDIO_FORMATS: ReadonlySet<string> = new Set([
  'wav',
  'mp3',
  'aac',
  'flac',
  'ogg',
  'm4a',
]);

/**
 * Strict OpenAI Responses API dialect (`api.openai.com` and default for
 * unknown/generic Responses endpoints).
 */
export const OPENAI_RESPONSES_DIALECT: ResponsesWireDialect = Object.freeze({
  name: 'openai',
  inlineAudioEncoding: 'raw_base64',
  inlineAudioFormats: OPENAI_INLINE_AUDIO_FORMATS,
  supportsFileAudio: false,
  supportsInputVideo: false,
  supportsPlaintextReasoningReplay: false,
  downgradeRequiredToolChoiceOnReasoning: false,
  supportsOssResourceResolveHeader: false,
});

/**
 * DashScope-compatible Responses API dialect (DashScope regional hosts,
 * Model Studio / QwenCloud MaaS, and configured `DASHSCOPE_PROXY_BASE_URL`).
 */
export const DASHSCOPE_RESPONSES_DIALECT: ResponsesWireDialect = Object.freeze({
  name: 'dashscope',
  inlineAudioEncoding: 'data_uri',
  inlineAudioFormats: DASHSCOPE_INLINE_AUDIO_FORMATS,
  supportsFileAudio: true,
  supportsInputVideo: true,
  supportsPlaintextReasoningReplay: true,
  downgradeRequiredToolChoiceOnReasoning: true,
  supportsOssResourceResolveHeader: true,
});

/**
 * Resolve the immutable `ResponsesWireDialect` for a target Responses `baseUrl`
 * (honoring `DASHSCOPE_PROXY_BASE_URL` via `isDashScopeProvider()`).
 *
 * An unset/empty `baseUrl` still honors the proxy environment, matching Chat
 * Completions' provider selection.
 */
export function resolveResponsesWireDialect(
  baseUrl?: string,
): ResponsesWireDialect {
  const effectiveBaseUrl = resolveResponsesBaseUrl(baseUrl);
  if (!effectiveBaseUrl) {
    return OPENAI_RESPONSES_DIALECT;
  }
  return isDashScopeProvider({
    authType: AuthType.USE_OPENAI_RESPONSES,
    baseUrl: effectiveBaseUrl,
  })
    ? DASHSCOPE_RESPONSES_DIALECT
    : OPENAI_RESPONSES_DIALECT;
}

export type ResponsesReasoningReplay =
  | { mode: 'encrypted'; payload: { id: string; encrypted_content: string } }
  | { mode: 'plaintext'; payload: { id: string; plaintext: true } }
  | { mode: 'none' };

/**
 * Single source of truth for how a prior-turn thoughts part is replayed on a
 * Responses wire: both the request converter and token estimation / compaction
 * slimming call this so the replay rule and its wire cost cannot drift.
 */
export function resolveResponsesReasoningReplay(
  part: Pick<Part, 'thought' | 'text' | 'thoughtSignature' | 'partMetadata'>,
  dialect: ResponsesWireDialect = OPENAI_RESPONSES_DIALECT,
): ResponsesReasoningReplay {
  if (!part.thought) return { mode: 'none' };
  if (!isThoughtSignatureCompatibleWithWire(part, 'openai-responses')) {
    return { mode: 'none' };
  }
  const payload = parseResponsesReasoningSignature(part.thoughtSignature);
  if (!payload) return { mode: 'none' };
  if ('encrypted_content' in payload) {
    return { mode: 'encrypted', payload };
  }
  if (
    'plaintext' in payload &&
    dialect.supportsPlaintextReasoningReplay &&
    typeof part.text === 'string' &&
    part.text.length > 0
  ) {
    return { mode: 'plaintext', payload };
  }
  return { mode: 'none' };
}
