/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import { ModelsConfig } from './modelsConfig.js';

/**
 * Starts on a runtime model, moves to a registry model with its own value,
 * then returns to the runtime model.
 */
async function returnToRuntimeModel(
  runtimeValue: boolean | undefined,
  registryValue: boolean | undefined,
) {
  const config = new ModelsConfig({
    initialAuthType: AuthType.USE_OPENAI,
    modelProvidersConfig: {
      openai: [
        {
          id: 'registry-model',
          name: 'Registry Model',
          baseUrl: 'https://registry.example.com/v1',
          generationConfig: { supportsForcedToolChoice: registryValue },
        },
      ],
    },
    generationConfig: {
      model: 'runtime-model',
      apiKey: 'runtime-key',
      baseUrl: 'https://runtime.example.com/v1',
      ...(runtimeValue === undefined
        ? {}
        : { supportsForcedToolChoice: runtimeValue }),
    },
    generationConfigSources:
      runtimeValue === undefined
        ? {}
        : { supportsForcedToolChoice: { kind: 'settings', detail: 'runtime' } },
  });
  const snapshotId = config.detectAndCaptureRuntimeModel();
  expect(snapshotId).toBeDefined();

  await config.switchModel(AuthType.USE_OPENAI, 'registry-model');
  expect(config.getGenerationConfig().supportsForcedToolChoice).toBe(
    registryValue,
  );

  await config.switchModel(AuthType.USE_OPENAI, snapshotId!);
  expect(config.getGenerationConfig().model).toBe('runtime-model');
  return config;
}

describe('supportsForcedToolChoice when returning to a runtime model (#13807)', () => {
  it.each([
    [undefined, false],
    [undefined, true],
    [false, undefined],
    [false, true],
  ])(
    'restores %s after a registry model set to %s',
    async (runtimeValue, registryValue) => {
      const config = await returnToRuntimeModel(runtimeValue, registryValue);

      expect(config.getGenerationConfig().supportsForcedToolChoice).toBe(
        runtimeValue,
      );
      expect(
        config.getGenerationConfigSources()['supportsForcedToolChoice'],
      ).toEqual(
        runtimeValue === undefined
          ? undefined
          : { kind: 'settings', detail: 'runtime' },
      );
    },
  );
});
