/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  type ContentGeneratorConfig,
} from '../core/contentGenerator.js';
import { MODEL_GENERATION_CONFIG_FIELDS } from './constants.js';
import { ModelsConfig } from './modelsConfig.js';
import type { ModelGenerationConfig } from './types.js';

type Field = (typeof MODEL_GENERATION_CONFIG_FIELDS)[number];

const REGISTRY_VALUE = 'from-registry-model';
const RUNTIME_VALUE = 'from-runtime-model';
const RUNTIME_SOURCE = { kind: 'settings', detail: 'runtime' } as const;

/**
 * Starts on a runtime model, moves to a registry model that sets every field,
 * then returns to the runtime model. The values are opaque markers: this only
 * checks which model each one came from.
 */
async function returnToRuntimeModel(own?: Field) {
  const registryValues = Object.fromEntries(
    MODEL_GENERATION_CONFIG_FIELDS.map((field) => [field, REGISTRY_VALUE]),
  ) as unknown as ModelGenerationConfig;
  const runtimeValues = (own
    ? { [own]: RUNTIME_VALUE }
    : {}) as unknown as Partial<ContentGeneratorConfig>;
  const config = new ModelsConfig({
    initialAuthType: AuthType.USE_OPENAI,
    modelProvidersConfig: {
      openai: [
        {
          id: 'registry-model',
          name: 'Registry Model',
          envKey: 'REGISTRY_API_KEY',
          baseUrl: 'https://registry.example.com/v1',
          generationConfig: registryValues,
        },
      ],
    },
    generationConfig: {
      model: 'runtime-model',
      apiKey: 'runtime-key',
      baseUrl: 'https://runtime.example.com/v1',
      ...runtimeValues,
    },
    generationConfigSources: own ? { [own]: RUNTIME_SOURCE } : {},
  });
  const snapshotId = config.detectAndCaptureRuntimeModel();
  expect(snapshotId).toBeDefined();

  await config.switchModel(AuthType.USE_OPENAI, 'registry-model');
  expect(config.getGenerationConfig()).toMatchObject({
    ...registryValues,
    apiKey: 'registry-key',
    apiKeyEnvKey: 'REGISTRY_API_KEY',
  });

  await config.switchModel(AuthType.USE_OPENAI, snapshotId!);
  expect(config.getGenerationConfig()).toMatchObject({
    model: 'runtime-model',
    apiKey: 'runtime-key',
    baseUrl: 'https://runtime.example.com/v1',
  });
  return {
    values: config.getGenerationConfig(),
    sources: config.getGenerationConfigSources(),
  };
}

describe('returning to a runtime model from a registry model', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['apiKeyEnvKey', ...MODEL_GENERATION_CONFIG_FIELDS] as const)(
    'drops the registry %s when the runtime model never set one',
    async (field) => {
      vi.stubEnv('REGISTRY_API_KEY', 'registry-key');
      const { values, sources } = await returnToRuntimeModel();

      expect(values[field]).toBeUndefined();
      expect(sources[field]).toBeUndefined();
    },
  );

  it.each(MODEL_GENERATION_CONFIG_FIELDS)(
    'restores the runtime %s and its source',
    async (field) => {
      vi.stubEnv('REGISTRY_API_KEY', 'registry-key');
      const { values, sources } = await returnToRuntimeModel(field);

      expect(values[field]).toBe(RUNTIME_VALUE);
      expect(sources[field]).toEqual(RUNTIME_SOURCE);
    },
  );

  it('keeps the registry model intact when the switch back fails', async () => {
    vi.stubEnv('REGISTRY_API_KEY', 'registry-key');
    const onModelChange = vi.fn().mockResolvedValue(undefined);
    const config = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: {
        openai: [
          {
            id: 'registry-model',
            name: 'Registry Model',
            envKey: 'REGISTRY_API_KEY',
            baseUrl: 'https://registry.example.com/v1',
            generationConfig: { customHeaders: { 'X-Registry': '1' } },
          },
        ],
      },
      generationConfig: {
        model: 'runtime-model',
        apiKey: 'runtime-key',
        baseUrl: 'https://runtime.example.com/v1',
      },
      onModelChange,
    });
    const snapshotId = config.detectAndCaptureRuntimeModel();
    await config.switchModel(AuthType.USE_OPENAI, 'registry-model');
    const values = structuredClone(config.getGenerationConfig());
    const sources = structuredClone(config.getGenerationConfigSources());

    onModelChange.mockRejectedValueOnce(new Error('refresh failed'));
    await expect(
      config.switchModel(AuthType.USE_OPENAI, snapshotId!),
    ).rejects.toThrow('refresh failed');

    expect(config.getGenerationConfig()).toEqual(values);
    expect(config.getGenerationConfigSources()).toEqual(sources);
  });
});
