/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AvailableModel, Config } from '@qwen-code/qwen-code-core';
import { readRunBudget, workflowModels } from './workflow-run-budget.js';

function model(
  id: string,
  extra: Partial<AvailableModel> = {},
): AvailableModel {
  return {
    id,
    label: id,
    authType: 'openai',
    registryBaseUrl: 'https://a.invalid',
    ...extra,
  } as AvailableModel;
}

function configWith(
  models: AvailableModel[],
  resolvedUrl: (id: string) => string | undefined = () => 'https://a.invalid',
): Config {
  return {
    getAvailableModels: () => models,
    getModelsConfig: () => ({
      getResolvedModel: (_authType: string, id: string) => {
        const registryBaseUrl = resolvedUrl(id);
        return registryBaseUrl === undefined ? undefined : { registryBaseUrl };
      },
    }),
  } as unknown as Config;
}

describe('workflowModels', () => {
  it('excludes special-purpose, runtime, whitespace, reserved, duplicate and mismatched-route models', () => {
    const config = configWith([
      model('small'),
      model('quick-tier', { fastOnly: true }),
      model('runtime-auto', { isRuntimeModel: true }),
      model(' padded-model '),
      model('voice-tier', { voiceOnly: true }),
      model('vision-tier', { visionOnly: true }),
      model('image-tier', { imageOnly: true }),
      model('inherit'),
      model('dup', { registryBaseUrl: 'https://a.invalid' }),
      model('dup', { registryBaseUrl: 'https://b.invalid' }),
      model('rerouted', { registryBaseUrl: 'https://b.invalid' }),
    ]);

    expect(workflowModels(config)).toEqual(['openai:small']);
    for (const selector of [
      'openai:quick-tier',
      'openai:runtime-auto',
      'openai: padded-model ',
      'openai:voice-tier',
      'openai:vision-tier',
      'openai:image-tier',
      'openai:inherit',
      'openai:dup',
      'openai:rerouted',
    ]) {
      expect(() =>
        readRunBudget({ defaultModel: selector }, config),
      ).toThrowError(/Invalid workflow budget or unavailable default model/);
    }
    expect(readRunBudget({ defaultModel: 'openai:small' }, config)).toEqual({
      defaultModel: 'openai:small',
    });
  });
});
