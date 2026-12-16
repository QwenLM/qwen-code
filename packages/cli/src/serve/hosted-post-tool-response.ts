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

export function buildHostedPostToolHookInputs(options: {
  toolName: string;
  toolInput: Record<string, unknown>;
  earlierToolInput?: Record<string, unknown>;
  toolUseId: string;
  promptId: string;
  permissionMode: string;
  failed: boolean;
  errorText: string;
  response: Record<string, unknown> | undefined;
  mediaParts?: readonly FunctionResponsePart[];
}): {
  fields: Record<string, unknown>;
  earlier: Array<Record<string, unknown>>;
} {
  const build = (
    args: Record<string, unknown>,
    toolResponse: Record<string, unknown> | undefined,
  ): Record<string, unknown> => ({
    tool_name: options.toolName,
    tool_input: args,
    tool_use_id: options.toolUseId,
    ...(options.failed
      ? {
          error: options.errorText,
          is_interrupt: options.response?.['executionStatus'] === 'cancelled',
        }
      : { tool_response: toolResponse }),
    permission_mode: options.permissionMode,
    prompt_id: options.promptId,
  });
  const normalized = options.failed
    ? options.response
    : hostedPostToolResponse(options.response, options.mediaParts);
  const fields = build(options.toolInput, normalized);
  const earlier: Array<Record<string, unknown>> = [];
  if (options.failed) {
    if (options.earlierToolInput)
      earlier.push(build(options.earlierToolInput, options.response));
  } else {
    earlier.push(build(options.toolInput, options.response));
    if (options.earlierToolInput)
      earlier.push(build(options.earlierToolInput, options.response));
  }
  return { fields, earlier };
}
