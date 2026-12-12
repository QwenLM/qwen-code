/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { llmPreparedProviderPin } from '@qwen-code/qwen-code-core/core/llm-chat.js';

export function childModelWithoutConfigSources(
  config: Record<string, unknown>,
) {
  const generation = {
    model: 'child-model',
    authType: AuthType.USE_OPENAI,
    baseUrl: 'https://child.test/v1',
    apiKey: 'synthetic-child-key',
  };
  config['getModel'] = () => generation.model;
  config['getModelsConfig'] = () => ({
    getCurrentAuthType: () => generation.authType,
    getGenerationConfig: () => ({ ...generation }),
  });
  config['getContentGeneratorConfig'] = () => generation;
  config['getAllConfiguredModels'] = () => [
    {
      id: generation.model,
      authType: generation.authType,
      baseUrl: generation.baseUrl,
    },
  ];
  // The fast path production takes here resolves without a `configSources`
  // map. The frame's pre-resolution stub must not survive it, or the turn
  // reports the routed entry's modalities as name-inferred.
  const resolveForModel = vi.fn().mockResolvedValue({
    contentGenerator: {},
    contentGeneratorConfig: generation,
  });
  config['getBaseLlmClient'] = () => ({ resolveForModel });
  const selection = {
    modelSelection: { modelId: generation.model, revision: 1 },
    publicChildModelRoute: {
      authType: 'openai',
      endpointDigest: createHash('sha256')
        .update(generation.baseUrl)
        .digest('hex'),
      providerPin: llmPreparedProviderPin(generation),
      origin: {
        modelId: generation.model,
        authType: 'openai',
        endpointDigest: createHash('sha256')
          .update(generation.baseUrl)
          .digest('hex'),
        providerPin: llmPreparedProviderPin(generation),
      },
    },
  } as const;
  const prepared = {
    request: { model: generation.model, contents: [], config: {} },
    history: [],
    completedToolCallIds: [],
    routeSelector: 'openai:child-model',
    providerPin: llmPreparedProviderPin(generation),
    promptTokensForClamp: 0,
  };
  return { prepared, selection };
}
