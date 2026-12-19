/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../../../core/contentGenerator.js';
import {
  AMD_TOKENLAB_BASE_URL,
  AMD_TOKENLAB_ENV_KEY,
  amdTokenLabProvider,
} from '../../presets/amd-tokenlab.js';
import {
  ALL_PROVIDERS,
  THIRD_PARTY_PROVIDERS,
  findProviderByCredentials,
  findProviderById,
  getAllProviderBaseUrls,
} from '../../all-providers.js';
import { buildInstallPlan } from '../../provider-config.js';

describe('amdTokenLabProvider', () => {
  it('has correct provider config', () => {
    expect(amdTokenLabProvider).toMatchObject({
      id: 'amd-tokenlab',
      label: 'AMD Token Lab (Global) API Key',
      protocol: AuthType.USE_OPENAI,
      baseUrl: 'https://api.tokenlab.amd.com/v1',
      envKey: 'AMD_TOKENLAB_API_KEY',
      modelNamePrefix: 'AMD Token Lab',
      modelsEditable: true,
      documentationUrl: 'https://notebooks.amd.com/tokenlab',
      uiGroup: 'third-party',
    });
  });

  it('is registered and discoverable in the provider registry', () => {
    expect(findProviderById('amd-tokenlab')).toBe(amdTokenLabProvider);
    expect(ALL_PROVIDERS).toContain(amdTokenLabProvider);
    expect(THIRD_PARTY_PROVIDERS).toContain(amdTokenLabProvider);
    expect(getAllProviderBaseUrls()).toContain(AMD_TOKENLAB_BASE_URL);
  });

  it('is found by its env key + base URL credentials', () => {
    expect(
      findProviderByCredentials(AMD_TOKENLAB_BASE_URL, AMD_TOKENLAB_ENV_KEY)
        ?.id,
    ).toBe('amd-tokenlab');
    expect(
      findProviderByCredentials(
        'https://wrong.example.com/v1',
        AMD_TOKENLAB_ENV_KEY,
      ),
    ).toBeUndefined();
  });

  it('owns models only when both the env key and the Token Lab host match', () => {
    expect(
      amdTokenLabProvider.ownsModel?.({
        id: 'DeepSeek-V4.1-Flash',
        baseUrl: AMD_TOKENLAB_BASE_URL,
        envKey: AMD_TOKENLAB_ENV_KEY,
      }),
    ).toBe(true);
    // A user-added entry on the same host under another key must survive
    // a re-install.
    expect(
      amdTokenLabProvider.ownsModel?.({
        id: 'user-added',
        baseUrl: AMD_TOKENLAB_BASE_URL,
        envKey: 'MY_GATEWAY_KEY',
      }),
    ).toBe(false);
    expect(
      amdTokenLabProvider.ownsModel?.({
        id: 'other-host',
        baseUrl: 'https://api.tokenlab.amd.com.evil.example/v1',
        envKey: AMD_TOKENLAB_ENV_KEY,
      }),
    ).toBe(false);
    expect(
      amdTokenLabProvider.ownsModel?.({
        id: 'no-url',
        envKey: AMD_TOKENLAB_ENV_KEY,
      }),
    ).toBe(false);
    expect(
      amdTokenLabProvider.ownsModel?.({
        id: 'bad-url',
        baseUrl: 'not a url',
        envKey: AMD_TOKENLAB_ENV_KEY,
      }),
    ).toBe(false);
  });

  it('selects DeepSeek-V4.1-Flash by default and omits the 1B vision model', () => {
    const ids = amdTokenLabProvider.models?.map((m) => m.id);
    expect(ids?.[0]).toBe('DeepSeek-V4.1-Flash');
    expect(ids).toContain('Qwen3.8-27B');
    expect(ids).not.toContain('MiniCPM-V-4.7-1B');
  });

  it('declares customHeaders for attribution', () => {
    expect(amdTokenLabProvider.customHeaders).toEqual({
      'X-Source': 'qwen-code',
    });
  });

  it('creates an install plan with per-model metadata for known IDs', () => {
    const plan = buildInstallPlan(amdTokenLabProvider, {
      baseUrl: AMD_TOKENLAB_BASE_URL,
      apiKey: 'tokenlab-key',
      modelIds: ['DeepSeek-V4.1-Flash', 'Qwen3.8-27B', 'MiniCPM5-2B'],
    });

    expect(plan.env).toEqual({ AMD_TOKENLAB_API_KEY: 'tokenlab-key' });
    expect(plan.modelSelection?.modelId).toBe('DeepSeek-V4.1-Flash');

    const models = plan.modelProviders?.[0]?.models;
    expect(models).toHaveLength(3);
    expect(models?.[0]).toMatchObject({
      id: 'DeepSeek-V4.1-Flash',
      name: '[AMD Token Lab] DeepSeek-V4.1-Flash',
      baseUrl: AMD_TOKENLAB_BASE_URL,
      envKey: AMD_TOKENLAB_ENV_KEY,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          disableField: 'reasoning_effort',
        },
      },
      generationConfig: {
        contextWindowSize: 1048576,
        modalities: { image: true },
      },
    });
    expect(models?.[1]).toMatchObject({
      id: 'Qwen3.8-27B',
      name: '[AMD Token Lab] Qwen3.8-27B',
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'medium', 'xhigh'],
          defaultEffort: 'xhigh',
          disableField: 'reasoning_effort',
        },
      },
      generationConfig: {
        contextWindowSize: 262144,
        modalities: { image: true },
      },
    });
    expect(models?.[2]?.generationConfig).toEqual({
      contextWindowSize: 131072,
      customHeaders: { 'X-Source': 'qwen-code' },
    });
    for (const model of models ?? []) {
      expect(model.generationConfig?.extra_body).toBeUndefined();
      expect(model.generationConfig?.customHeaders).toEqual({
        'X-Source': 'qwen-code',
      });
    }
  });

  it('falls back gracefully for unknown model IDs', () => {
    const plan = buildInstallPlan(amdTokenLabProvider, {
      baseUrl: AMD_TOKENLAB_BASE_URL,
      apiKey: 'tokenlab-key',
      modelIds: ['Future-Model'],
    });

    const models = plan.modelProviders?.[0]?.models;
    expect(models?.[0]).toMatchObject({
      id: 'Future-Model',
      name: '[AMD Token Lab] Future-Model',
    });
    expect(models?.[0]?.generationConfig).toEqual({
      customHeaders: { 'X-Source': 'qwen-code' },
    });
  });
});
