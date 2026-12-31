/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { RequestError } from '@agentclientprotocol/sdk';
import type { ServeWorkflowActionInput } from '@qwen-code/acp-protocol/child/families/tasks.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { validateBareModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';

export type RunBudget = NonNullable<ServeWorkflowActionInput['budget']>;

export function workflowModels(config: Config): string[] {
  const models = config.getAvailableModels();
  // Subagent selectors carry auth type and model ID, not an endpoint.
  const unique = new Map<string, boolean>();
  for (const model of models) unique.set(model.id, !unique.has(model.id));
  return models
    .filter(
      (m) =>
        unique.get(m.id) &&
        !m.voiceOnly &&
        !m.visionOnly &&
        !m.imageOnly &&
        !m.fastOnly &&
        !m.isRuntimeModel &&
        m.id === m.id.trim() &&
        validateBareModelId(m.id) === undefined,
    )
    .filter((m) => {
      // Hidden media routes still participate in endpoint-free agent lookup.
      const route = config.getModelsConfig().getResolvedModel(m.authType, m.id);
      return route !== undefined && route.registryBaseUrl === m.registryBaseUrl;
    })
    .map((m) => `${m.authType}:${m.id}`);
}

export function readRunBudget(value: unknown, config: Config): RunBudget {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.keys(value).length
  ) {
    throw RequestError.invalidParams(
      { errorKind: 'workflow_invalid_params' },
      'Expected a non-empty workflow budget',
    );
  }
  const budget: RunBudget = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      key === 'defaultModel' &&
      typeof item === 'string' &&
      workflowModels(config).includes(item)
    ) {
      budget.defaultModel = item;
    } else if (
      (key === 'maxAgents' ||
        key === 'concurrency' ||
        key === 'maxOutputTokens') &&
      typeof item === 'number' &&
      Number.isSafeInteger(item) &&
      item > 0
    ) {
      budget[key] = item;
    } else {
      throw RequestError.invalidParams(
        { errorKind: 'workflow_invalid_params' },
        'Invalid workflow budget or unavailable default model',
      );
    }
  }
  return budget;
}
