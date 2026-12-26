/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import type { LoadedSettings } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { modelCommand } from './modelCommand.js';

describe('modelCommand runtime model snapshots', () => {
  const SNAPSHOT_ID = `$runtime|${AuthType.USE_OPENAI}|runtime-model`;

  /** Starts on a runtime model, then switches to a registry model. */
  async function createSwitchedContext(merged: Record<string, unknown> = {}) {
    vi.stubEnv('REGISTRY_API_KEY', 'registry-key');
    const modelsConfig = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: {
        [AuthType.USE_ANTHROPIC]: [
          {
            id: 'registry-model',
            envKey: 'REGISTRY_API_KEY',
            baseUrl: 'https://registry.example.com',
          },
        ],
      },
      generationConfig: {
        model: 'runtime-model',
        apiKey: 'runtime-key',
        baseUrl: 'https://runtime.example.com/v1',
      },
    });
    expect(modelsConfig.detectAndCaptureRuntimeModel()).toBe(SNAPSHOT_ID);
    await modelsConfig.switchModel(AuthType.USE_ANTHROPIC, 'registry-model');

    const setValue = vi.fn();
    const context = createMockCommandContext({
      services: {
        config: {
          getModelsConfig: () => modelsConfig,
          getContentGeneratorConfig: () => ({
            ...modelsConfig.getGenerationConfig(),
            authType: modelsConfig.getCurrentAuthType(),
          }),
          getAvailableModelsForAuthType: (authType: AuthType) =>
            modelsConfig.getAvailableModelsForAuthType(authType),
          switchModel: (...args: Parameters<ModelsConfig['switchModel']>) =>
            modelsConfig.switchModel(...args),
        } as unknown as Config,
        settings: {
          user: { settings: {}, originalSettings: {} },
          workspace: { settings: {}, originalSettings: {} },
          forScope: () => ({ settings: {}, originalSettings: {} }),
          isTrusted: false,
          setValue,
          merged,
        } as unknown as LoadedSettings,
      },
    });
    return { context, modelsConfig, setValue };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['the documented ID', SNAPSHOT_ID],
    ['the ID listed over ACP', `${SNAPSHOT_ID}(${AuthType.USE_OPENAI})`],
  ])('switches back to a runtime model by %s', async (_name, args) => {
    const { context, modelsConfig, setValue } = await createSwitchedContext();

    const result = await modelCommand.action!(context, args);

    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Model: runtime-model',
    });
    expect(modelsConfig.getCurrentAuthType()).toBe(AuthType.USE_OPENAI);
    expect(modelsConfig.getGenerationConfig()).toMatchObject({
      model: 'runtime-model',
      apiKey: 'runtime-key',
      baseUrl: 'https://runtime.example.com/v1',
    });
    // The snapshot ID only lives in memory, so it must not reach settings.
    expect(setValue.mock.calls.map(([, key, value]) => [key, value])).toEqual([
      ['security.auth.selectedType', AuthType.USE_OPENAI],
      ['model.name', 'runtime-model'],
      ['model.baseUrl', ''],
    ]);
  });

  it('reports an unknown snapshot as unavailable', async () => {
    const { context, modelsConfig, setValue } = await createSwitchedContext();

    const result = await modelCommand.action!(
      context,
      `$runtime|${AuthType.USE_OPENAI}|missing-model`,
    );

    expect(result).toMatchObject({
      messageType: 'error',
      content: expect.stringContaining('is not available for auth type'),
    });
    expect(modelsConfig.getModel()).toBe('registry-model');
    expect(setValue).not.toHaveBeenCalled();
  });

  it('applies the auth policy to the snapshot auth type', async () => {
    const { context, modelsConfig, setValue } = await createSwitchedContext({
      security: { auth: { enforcedType: AuthType.USE_ANTHROPIC } },
    });

    const result = await modelCommand.action!(context, SNAPSHOT_ID);

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Authentication is restricted by policy.',
    });
    expect(modelsConfig.getModel()).toBe('registry-model');
    expect(setValue).not.toHaveBeenCalled();
  });

  it('does not run an inline prompt on a runtime model', async () => {
    const { context, modelsConfig } = await createSwitchedContext();

    const result = await modelCommand.action!(context, `${SNAPSHOT_ID} hi`);

    expect(result).toMatchObject({
      messageType: 'error',
      content: expect.stringContaining(`run '/model ${SNAPSHOT_ID}' first`),
    });
    expect(modelsConfig.getModel()).toBe('registry-model');
  });
});
