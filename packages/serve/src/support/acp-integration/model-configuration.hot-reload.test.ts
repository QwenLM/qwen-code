/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  applyHotReloadModelSwitch,
  resolveHotReloadModelSwitch,
} from './model-configuration.js';

describe('hot-reload model switch resolution', () => {
  it('switches when the same model id moves to a different baseUrl', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getAuthType: () => AuthType.USE_GEMINI,
      getModel: () => 'gemini-4-neon-xhigh',
      getCurrentModelRegistryBaseUrl: () => 'http://43.98.173.218:8317',
      switchModel,
    };

    const target = resolveHotReloadModelSwitch(
      new Set(['model']),
      {
        model: {
          name: 'gemini-4-neon-xhigh',
          baseUrl: 'http://47.77.219.17:8317',
        },
        security: { auth: { selectedType: AuthType.USE_GEMINI } },
      },
      config,
    );

    expect(target).toEqual({
      authType: AuthType.USE_GEMINI,
      modelId: 'gemini-4-neon-xhigh',
      baseUrl: 'http://47.77.219.17:8317',
    });
    await applyHotReloadModelSwitch(config, target!);
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_GEMINI,
      'gemini-4-neon-xhigh',
      { baseUrl: 'http://47.77.219.17:8317' },
    );
  });

  it('uses the updated security.auth.selectedType when settings switch across protocols', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getAuthType: () => AuthType.USE_GEMINI,
      getModel: () => 'gemini-4-neon-xhigh',
      getCurrentModelRegistryBaseUrl: () => 'http://47.77.219.17:8317',
      switchModel,
    };

    const target = resolveHotReloadModelSwitch(
      new Set(['model', 'security']),
      {
        model: {
          name: 'qwen4-max',
          baseUrl: 'https://dashscope.example/v1',
        },
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
      },
      config,
    );

    expect(target).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'qwen4-max',
      baseUrl: 'https://dashscope.example/v1',
    });
    await applyHotReloadModelSwitch(config, target!);
    expect(switchModel).toHaveBeenCalledWith(AuthType.USE_OPENAI, 'qwen4-max', {
      baseUrl: 'https://dashscope.example/v1',
    });
  });

  it('calls switchModel with 2 args when reloaded model has no baseUrl and returns undefined when unchanged', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const config = {
      getAuthType: () => AuthType.USE_OPENAI,
      getModel: () => 'qwen3.8-max',
      getCurrentModelRegistryBaseUrl: () => undefined,
      switchModel,
    };

    const target = resolveHotReloadModelSwitch(
      new Set(['model']),
      { model: { name: 'qwen3.7-plus' } },
      config,
    );
    expect(target).toEqual({
      authType: AuthType.USE_OPENAI,
      modelId: 'qwen3.7-plus',
    });
    await applyHotReloadModelSwitch(config, target!);
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'qwen3.7-plus',
    );

    expect(
      resolveHotReloadModelSwitch(
        new Set(['model']),
        { model: { name: 'qwen3.8-max' } },
        config,
      ),
    ).toBeUndefined();
  });

  it('does not spuriously switch when only reasoningEffort changed and baseUrl matches contentGeneratorConfig', () => {
    const config = {
      getAuthType: () => AuthType.USE_GEMINI,
      getModel: () => 'gemini-4-neon-xhigh',
      getCurrentModelRegistryBaseUrl: () => undefined,
      getContentGeneratorConfig: () => ({
        baseUrl: 'http://47.77.219.17:8317',
      }),
    };

    expect(
      resolveHotReloadModelSwitch(
        new Set(['model']),
        {
          model: {
            name: 'gemini-4-neon-xhigh',
            baseUrl: 'http://47.77.219.17:8317',
          },
          security: { auth: { selectedType: AuthType.USE_GEMINI } },
        },
        config,
      ),
    ).toBeUndefined();
  });
});
