/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Candidate,
  Content,
  FinishReason as GenAiFinishReason,
  FunctionCall,
  FunctionCallingConfigMode as GenAiFunctionCallingConfigMode,
  GenerateContentResponse as GenAiGenerateContentResponse,
  GenerateContentResponsePromptFeedback,
  GenerateContentResponseUsageMetadata,
  HttpResponse,
  Part,
  PartListUnion,
} from '@google/genai';

export type FinishReason = GenAiFinishReason;
// Keep runtime values limited to the subset used outside the Gemini SDK adapter.
export const FinishReason = {
  FINISH_REASON_UNSPECIFIED: 'FINISH_REASON_UNSPECIFIED' as GenAiFinishReason,
  STOP: 'STOP' as GenAiFinishReason,
  MAX_TOKENS: 'MAX_TOKENS' as GenAiFinishReason,
  // Content-filter family (mirrors mapLlmFinishReasonToOpenAI's
  // 'content_filter' grouping) — the quiet-completion gate in llmChat
  // must keep all of these fatal.
  SAFETY: 'SAFETY' as GenAiFinishReason,
  RECITATION: 'RECITATION' as GenAiFinishReason,
  BLOCKLIST: 'BLOCKLIST' as GenAiFinishReason,
  PROHIBITED_CONTENT: 'PROHIBITED_CONTENT' as GenAiFinishReason,
  SPII: 'SPII' as GenAiFinishReason,
  IMAGE_SAFETY: 'IMAGE_SAFETY' as GenAiFinishReason,
  IMAGE_RECITATION: 'IMAGE_RECITATION' as GenAiFinishReason,
  IMAGE_PROHIBITED_CONTENT: 'IMAGE_PROHIBITED_CONTENT' as GenAiFinishReason,
  IMAGE_OTHER: 'IMAGE_OTHER' as GenAiFinishReason,
  NO_IMAGE: 'NO_IMAGE' as GenAiFinishReason,
} as const;

export type FunctionCallingConfigMode = GenAiFunctionCallingConfigMode;
export const FunctionCallingConfigMode = {
  ANY: 'ANY' as GenAiFunctionCallingConfigMode,
  NONE: 'NONE' as GenAiFunctionCallingConfigMode,
} as const;

// Content conversion is adapted from @google/genai 2.6.0's `_isPart` and
// `_toParts` helpers (Copyright 2025 Google LLC, Apache-2.0); re-check parity
// on SDK upgrades.
function isPart(value: unknown): value is Part {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('fileData' in value ||
      'text' in value ||
      'functionCall' in value ||
      'functionResponse' in value ||
      'inlineData' in value ||
      'videoMetadata' in value ||
      'codeExecutionResult' in value ||
      'executableCode' in value)
  );
}

function toParts(partOrString: PartListUnion): Part[] {
  if (typeof partOrString === 'string') {
    return [{ text: partOrString }];
  }

  if (isPart(partOrString)) {
    return [partOrString];
  }

  if (!Array.isArray(partOrString)) {
    throw new Error('partOrString must be a Part object, string, or array');
  }

  if (partOrString.length === 0) {
    throw new Error('partOrString cannot be an empty array');
  }

  return partOrString.map((part) => {
    if (typeof part === 'string') {
      return { text: part };
    }
    if (isPart(part)) {
      return part;
    }
    throw new Error('element in PartUnion must be a Part object or string');
  });
}

function createContent(role: 'user' | 'model', value: PartListUnion): Content {
  return { role, parts: toParts(value) };
}

export function createUserContent(value: PartListUnion): Content {
  return createContent('user', value);
}

export function createModelContent(value: PartListUnion): Content {
  return createContent('model', value);
}

/**
 * Provider-level completion facts before compatibility normalization, for
 * callers that must reject coerced normal completions or legacy tool calls.
 * `explicitFinishReason` is provider-shaped: OpenAI Chat requires every raw
 * choice to carry an explicit reason mapping to STOP; OpenAI Responses is true
 * only for `response.completed`; Anthropic is true for any non-empty
 * `stop_reason` (including `max_tokens`). Callers must still gate on the
 * normalized finish reason.
 */
export interface ProviderCompletion {
  explicitFinishReason: boolean;
  toolCallOutput: boolean;
  /**
   * Raw tool-call output present in the provider response that is not
   * represented by the converted first-choice functionCall parts (legacy
   * function_call, extra raw choices, malformed entries, or a tool-call finish
   * reason with no parsed calls).
   */
  hiddenToolCallOutput?: boolean;
  /**
   * A converted first-choice tool call carried non-empty arguments that failed
   * JSON parsing and repair, so the ordinary session path fell back to `{}`.
   * Restricted read-only turns reject this before executing the tool.
   */
  unparsedToolCallArguments?: boolean;
}

// Adapted from @google/genai 2.6.0's `GenerateContentResponse`
// (Copyright 2025 Google LLC, Apache-2.0) so OpenAI/logging paths construct
// normalized responses without eagerly importing @google/genai + google-auth-library.
export class GenerateContentResponse implements GenAiGenerateContentResponse {
  sdkHttpResponse?: HttpResponse;
  candidates?: Candidate[];
  createTime?: string;
  automaticFunctionCallingHistory?: Content[];
  modelVersion?: string;
  promptFeedback?: GenerateContentResponsePromptFeedback;
  responseId?: string;
  usageMetadata?: GenerateContentResponseUsageMetadata;
  /**
   * Provider-level completion facts before compatibility normalization, for
   * callers that must reject coerced normal completions or legacy tool calls.
   */
  providerCompletion?: ProviderCompletion;

  get text(): string | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return undefined;
    }
    let text = '';
    let anyTextPart = false;
    for (const part of parts) {
      if (typeof part.text === 'string' && part.thought !== true) {
        anyTextPart = true;
        text += part.text;
      }
    }
    return anyTextPart ? text : undefined;
  }

  get data(): string | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return undefined;
    }
    let data = '';
    for (const part of parts) {
      if (part.inlineData && typeof part.inlineData.data === 'string') {
        data += atob(part.inlineData.data);
      }
    }
    return data.length > 0 ? btoa(data) : undefined;
  }

  get functionCalls(): FunctionCall[] | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return undefined;
    }
    const functionCalls = parts
      .map((part) => part.functionCall)
      .filter((fc): fc is FunctionCall => Boolean(fc));
    return functionCalls.length > 0 ? functionCalls : undefined;
  }

  get executableCode(): string | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return undefined;
    }
    for (const part of parts) {
      if (part.executableCode) {
        return part.executableCode.code;
      }
    }
    return undefined;
  }

  get codeExecutionResult(): string | undefined {
    const parts = this.candidates?.[0]?.content?.parts;
    if (!parts?.length) {
      return undefined;
    }
    for (const part of parts) {
      if (part.codeExecutionResult) {
        return part.codeExecutionResult.output;
      }
    }
    return undefined;
  }
}
