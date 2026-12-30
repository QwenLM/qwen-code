/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GenerateContentResponse,
  type Candidate,
  type GenerateContentParameters,
  type GenerateContentResponseUsageMetadata,
  type Part,
} from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ContentGenerator } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { isContextLengthExceededError } from '@qwen-code/qwen-code-core/utils/contextLengthError.js';
import { getErrorStatus } from '@qwen-code/qwen-code-core/utils/errors.js';

function isPureTextPart(part: Part): boolean {
  if (typeof part.text !== 'string') return false;
  for (const [key, value] of Object.entries(part)) {
    if (value === undefined) continue;
    if (key !== 'text' && key !== 'thought') return false;
  }
  return true;
}

function appendPart(parts: Part[], part: Part): void {
  const prev = parts[parts.length - 1];
  if (
    prev &&
    isPureTextPart(prev) &&
    isPureTextPart(part) &&
    Boolean(prev.thought) === Boolean(part.thought)
  ) {
    prev.text = `${prev.text}${part.text}`;
    return;
  }
  parts.push({ ...part });
}

async function collectGenerateContentStream(
  stream: AsyncGenerator<GenerateContentResponse>,
  abortSignal?: AbortSignal,
): Promise<GenerateContentResponse> {
  const parts: Part[] = [];
  let finishReason: Candidate['finishReason'];
  let usageMetadata: GenerateContentResponseUsageMetadata | undefined;
  let responseId: string | undefined;
  let modelVersion: string | undefined;

  try {
    abortSignal?.throwIfAborted();
    for await (const chunk of stream) {
      abortSignal?.throwIfAborted();
      const candidate = chunk.candidates?.[0];
      if (candidate?.content?.parts) {
        for (const part of candidate.content.parts) {
          appendPart(parts, part);
        }
      }
      if (candidate?.finishReason) {
        finishReason = candidate.finishReason;
      }
      if (chunk.usageMetadata) {
        usageMetadata = chunk.usageMetadata;
      }
      if (chunk.responseId) {
        responseId = chunk.responseId;
      }
      if (chunk.modelVersion) {
        modelVersion = chunk.modelVersion;
      }
    }
  } finally {
    await stream.return?.(undefined).catch(() => undefined);
  }

  const response = new GenerateContentResponse();
  response.candidates = [
    {
      content: { role: 'model', parts },
      ...(finishReason ? { finishReason } : {}),
    },
  ];
  if (usageMetadata) response.usageMetadata = usageMetadata;
  if (responseId) response.responseId = responseId;
  if (modelVersion) response.modelVersion = modelVersion;
  return response;
}

/**
 * Falls back to aggregating `generateContentStream` when a streaming-only
 * managed model proxy rejects `stream: false` with HTTP 400.
 */
export async function generateContentWithStreamFallback(
  generator: ContentGenerator,
  request: GenerateContentParameters,
  userPromptId: string,
): Promise<GenerateContentResponse> {
  try {
    return await generator.generateContent(request, userPromptId);
  } catch (error) {
    if (
      request.config?.abortSignal?.aborted ||
      getErrorStatus(error) !== 400 ||
      isContextLengthExceededError(error) ||
      typeof generator.generateContentStream !== 'function'
    ) {
      throw error;
    }
    const stream = await generator.generateContentStream(request, userPromptId);
    return collectGenerateContentStream(stream, request.config?.abortSignal);
  }
}

function wrapGeneratorWithStreamFallback(
  generator: ContentGenerator,
): ContentGenerator {
  return new Proxy(generator, {
    get(target, property) {
      if (property === 'generateContent') {
        return (request: GenerateContentParameters, userPromptId: string) =>
          generateContentWithStreamFallback(target, request, userPromptId);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function withHostedStreamingFallback(config: Config): Config {
  return new Proxy(config, {
    get(target, property) {
      if (property === 'getContentGenerator') {
        return () => {
          const generator = target.getContentGenerator();
          return generator
            ? wrapGeneratorWithStreamFallback(generator)
            : generator;
        };
      }
      if (property === 'getBaseLlmClient') {
        return () => {
          const baseClient = target.getBaseLlmClient();
          if (!baseClient) return baseClient;
          return new Proxy(baseClient, {
            get(clientTarget, clientProperty, receiver) {
              if (clientProperty === 'resolveForModel') {
                return async (
                  ...args: Parameters<typeof baseClient.resolveForModel>
                ) => {
                  const resolved = await clientTarget.resolveForModel(...args);
                  return {
                    ...resolved,
                    contentGenerator: resolved.contentGenerator
                      ? wrapGeneratorWithStreamFallback(
                          resolved.contentGenerator,
                        )
                      : resolved.contentGenerator,
                  };
                };
              }
              const val: unknown = Reflect.get(
                clientTarget,
                clientProperty,
                receiver,
              );
              return typeof val === 'function' ? val.bind(receiver) : val;
            },
          });
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
