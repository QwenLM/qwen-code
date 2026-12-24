/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stateless, tool-free generation for the daemon request-scoped SSE endpoint.
 * It deliberately bypasses LlmChat so neither history nor recording is
 * read or mutated.
 */
import { RequestError } from '@agentclientprotocol/sdk';
import type { BridgeWorkspaceGenerationOptions } from '@qwen-code/acp-bridge/bridgeTypes';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  createContentGenerator,
  type ContentGeneratorConfig,
} from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { resolveReasoningForModel } from '@qwen-code/qwen-code-core/core/reasoning-overrides.js';
import { getResponseText } from '@qwen-code/qwen-code-core/utils/partUtils.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { GENERATION_PROMPT_PREFIX } from '@qwen-code/qwen-code-core/utils/internalPromptIds.js';
import { retryContext } from '@qwen-code/qwen-code-core/utils/retryContext.js';
import { runAsSideRequest } from '@qwen-code/qwen-code-core/utils/side-request-context.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  getModelConfiguration,
  isReasoningSelectionSupported,
  parseReasoningSelection,
} from './model-configuration.js';

export const GENERATION_MAX_PROMPT_BYTES = 32 * 1024;
export const GENERATION_TIMEOUT_MS = 60_000;

export const GENERATION_PREFLIGHT_ERRORS = {
  fast_model_unavailable: 'No fast model is available for this workspace',
  reasoning_not_supported:
    'The selected model does not support this reasoning effort',
} as const;

export function parseWorkspaceGenerationOptions(
  params: Record<string, unknown>,
): BridgeWorkspaceGenerationOptions | null {
  const modelPolicy = params['modelPolicy'];
  const requestedEffort = params['reasoningEffort'];
  const reasoningEffort = parseReasoningSelection(requestedEffort);
  if (
    (modelPolicy !== undefined && modelPolicy !== 'fast-only') ||
    (requestedEffort !== undefined &&
      (reasoningEffort === undefined || reasoningEffort === 'default'))
  ) {
    return null;
  }
  return {
    ...(modelPolicy !== undefined && { modelPolicy }),
    ...(reasoningEffort !== undefined &&
      reasoningEffort !== 'default' && { reasoningEffort }),
  };
}

export interface GenerationStartedEvent {
  type: 'started';
  model: string;
  modelSource: 'fast' | 'main';
}

export interface GenerationDeltaEvent {
  type: 'delta';
  seq: number;
  text: string;
}

export interface GenerationThinkingEvent {
  type: 'thinking';
}

export type GenerationEvent =
  | GenerationStartedEvent
  | GenerationThinkingEvent
  | GenerationDeltaEvent;

export interface GenerationResult {
  model: string;
  modelSource: 'fast' | 'main';
  inputTokens?: number;
  outputTokens?: number;
}

function generationPreflightError(
  errorKind: keyof typeof GENERATION_PREFLIGHT_ERRORS,
): RequestError {
  return new RequestError(-32000, GENERATION_PREFLIGHT_ERRORS[errorKind], {
    errorKind,
  });
}

function withoutReasoningOverrides<T extends Record<string, unknown>>(
  layer: T | undefined,
): T | undefined {
  if (!layer) return undefined;
  const next = { ...layer };
  delete next['reasoning'];
  delete next['reasoning_effort'];
  delete next['enable_thinking'];
  delete next['thinking_budget'];
  delete next['thinking'];
  return next;
}

export function executeGeneration(
  config: Config,
  requestId: string,
  prompt: string,
  signal: AbortSignal,
  emit: (event: GenerationEvent) => Promise<void>,
  options: BridgeWorkspaceGenerationOptions = {},
): Promise<GenerationResult> {
  const generate = () =>
    streamGeneration(config, requestId, prompt, signal, emit, options);
  if (
    options.modelPolicy === 'fast-only' ||
    options.reasoningEffort !== undefined
  ) {
    // Keep provider overrides from replacing the model or adding tools.
    return retryContext.run(
      {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
        ...(options.reasoningEffort === undefined && {
          requiredThinking: 'retry',
        }),
        ...(options.reasoningEffort === 'none' && {
          requiredThinking: 'preserve-disable',
        }),
      },
      generate,
    );
  }
  return generate();
}

async function streamGeneration(
  config: Config,
  requestId: string,
  prompt: string,
  signal: AbortSignal,
  emit: (event: GenerationEvent) => Promise<void>,
  options: BridgeWorkspaceGenerationOptions,
): Promise<GenerationResult> {
  const fastOnly = options.modelPolicy === 'fast-only';
  const { reasoningEffort } = options;
  signal.throwIfAborted();
  const client = config.getBaseLlmClient();
  let modelSource: 'fast' | 'main' = 'main';
  let resolved;
  try {
    const fastModel = config.getFastModel({ requirePinnedEndpoint: fastOnly });
    if (fastModel) {
      resolved = await client.resolveForModel(fastModel, {
        failClosed: true,
        ...(fastOnly && { isolatedRoute: true }),
      });
      modelSource = 'fast';
    }
  } catch {
    signal.throwIfAborted();
  }
  if (fastOnly && !resolved) {
    throw generationPreflightError('fast_model_unavailable');
  }
  resolved ??= await client.resolveForModel(config.getModel(), {
    failClosed: true,
  });
  signal.throwIfAborted();
  const { model, contentGeneratorConfig } = resolved;
  let { contentGenerator } = resolved;
  let thinkingOff = reasoningEffort === undefined || reasoningEffort === 'none';
  if (reasoningEffort !== undefined) {
    const reasoning = resolveReasoningForModel(
      config,
      contentGeneratorConfig,
      model,
    );
    const capability = getModelConfiguration(model, reasoning)?.reasoning;
    if (
      reasoningEffort === 'none'
        ? contentGeneratorConfig.thinkingMandatory ||
          capability?.canDisable === false
        : !isReasoningSelectionSupported(
            model,
            reasoningEffort,
            false,
            reasoning,
          )
    ) {
      throw generationPreflightError('reasoning_not_supported');
    }

    // Responses can default to thinking when the reasoning field is omitted.
    const responsesOff =
      reasoningEffort === 'none' &&
      contentGeneratorConfig.authType === AuthType.USE_OPENAI_RESPONSES &&
      (capability !== undefined || Boolean(contentGeneratorConfig.reasoning));
    if (reasoningEffort !== 'none' || responsesOff) {
      const requestConfig: ContentGeneratorConfig = {
        ...contentGeneratorConfig,
        reasoning:
          reasoningEffort === 'none' ? false : { effort: reasoningEffort },
        samplingParams: withoutReasoningOverrides(
          contentGeneratorConfig.samplingParams,
        ),
        extra_body: withoutReasoningOverrides(
          contentGeneratorConfig.extra_body,
        ),
      };
      if (responsesOff) {
        requestConfig.extra_body = {
          ...requestConfig.extra_body,
          reasoning: { effort: 'none' },
        };
        thinkingOff = false;
      }
      try {
        contentGenerator = await createContentGenerator(
          requestConfig,
          config,
          true,
        );
      } catch (error) {
        signal.throwIfAborted();
        if (fastOnly) throw generationPreflightError('fast_model_unavailable');
        throw error;
      }
    }
  }
  signal.throwIfAborted();
  await emit({ type: 'started', model, modelSource });
  signal.throwIfAborted();

  const stream = await runAsSideRequest(() =>
    contentGenerator.generateContentStream(
      {
        model,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          abortSignal: signal,
          tools: [],
          ...(thinkingOff && {
            thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
          }),
          temperature: 0.2,
        },
      },
      `${GENERATION_PROMPT_PREFIX}${requestId}`,
    ),
  );

  let seq = 0;
  let thinkingEmitted = false;
  let usage: GenerateContentResponseUsageMetadata | undefined;
  for await (const chunk of stream) {
    if (
      !thinkingEmitted &&
      reasoningEffort !== 'none' &&
      chunk.candidates?.some((candidate) =>
        candidate.content?.parts?.some((part) => part.thought === true),
      )
    ) {
      thinkingEmitted = true;
      await emit({ type: 'thinking' });
    }
    const text = getResponseText(chunk) ?? '';
    if (text) {
      await emit({ type: 'delta', seq: seq++, text });
    }
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
  }

  return {
    model,
    modelSource,
    ...(usage?.promptTokenCount !== undefined
      ? { inputTokens: usage.promptTokenCount }
      : {}),
    ...(usage?.candidatesTokenCount !== undefined
      ? { outputTokens: usage.candidatesTokenCount }
      : {}),
  };
}
