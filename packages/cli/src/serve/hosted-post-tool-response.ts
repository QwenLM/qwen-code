/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionResponsePart, Part } from '@google/genai';

export type HostedHookEarlierFields =
  | Record<string, unknown>
  | ReadonlyArray<Record<string, unknown>>;

function isFieldRecordList(
  value: HostedHookEarlierFields,
): value is ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value);
}

export function earlierFieldCandidates(
  earlier?: HostedHookEarlierFields,
): ReadonlyArray<Record<string, unknown>> {
  if (!earlier) return [];
  return isFieldRecordList(earlier) ? earlier : [earlier];
}

function hostedResponseLlmContent(
  response: Record<string, unknown>,
  mediaParts?: readonly FunctionResponsePart[],
): unknown {
  if ('llmContent' in response) return response['llmContent'];
  const nonEmptyMedia =
    mediaParts && mediaParts.length > 0 ? [...mediaParts] : undefined;
  if (typeof response['output'] === 'string') {
    if (!nonEmptyMedia) return response['output'];
    return response['output'].length > 0
      ? [{ text: response['output'] }, ...nonEmptyMedia]
      : nonEmptyMedia;
  }
  if (Array.isArray(response['responseParts'])) {
    const parts = response['responseParts'] as Part[];
    if (parts.length === 0) return '';
    const allText = parts.every(
      (part) =>
        part !== null &&
        typeof part === 'object' &&
        typeof part.text === 'string' &&
        !part.inlineData &&
        !part.fileData,
    );
    if (allText) return parts.map((part) => part.text).join('\n');
    return parts;
  }
  if ('output' in response) return response['output'];
  if (nonEmptyMedia) return nonEmptyMedia;
  return '';
}

/**
 * Aligns Hosted Harness PostToolUse `tool_response` payloads with the core
 * scheduler and ACP `Session` contract (`llmContent` + `returnDisplay`) while
 * preserving existing hosted metadata fields (`output`, `executionStatus`,
 * `capture`, `responseParts`, etc.).
 */
export function hostedPostToolResponse(
  response: Record<string, unknown> | undefined,
  mediaParts?: readonly FunctionResponsePart[],
): Record<string, unknown> | undefined {
  if (!response) return response;
  return {
    ...response,
    llmContent: hostedResponseLlmContent(response, mediaParts),
    returnDisplay: 'returnDisplay' in response ? response['returnDisplay'] : '',
  };
}
