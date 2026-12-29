/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '../../../core/contentGenerator.js';
import { buildInstallPlan, shouldShowStep } from '../../provider-config.js';
import {
  CUSTOM_API_KEY_ENV_PREFIX,
  customProvider,
  generateCustomEnvKey,
} from '../../presets/custom-provider.js';

describe('generateCustomEnvKey', () => {
  it('preserves the hash and leaves room for the purpose on long endpoints', () => {
    const base = 'https://example.org/' + 'x'.repeat(150);
    const key = generateCustomEnvKey(AuthType.USE_OPENAI, base);
    expect(key + '_AUXILIARY').toHaveLength(128);
    expect(key).toMatch(/_[A-F0-9]{12}$/);
    expect(generateCustomEnvKey(AuthType.USE_OPENAI, base + '2')).not.toBe(key);
  });
  it('produces a deterministic URL-based key with a stable hash suffix', () => {
    const key1 = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com/v1',
    );
    const key2 = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com/v1',
    );
    expect(key1).toBe(key2);
    // Readable prefix + 6-hex-char SHA-256 suffix.
    expect(key1).toMatch(
      new RegExp(
        `^${CUSTOM_API_KEY_ENV_PREFIX}OPENAI_HTTPS_API_EXAMPLE_COM_V1_[0-9A-F]{12}$`,
      ),
    );
  });

  it('produces different keys for different protocols', () => {
    const k1 = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com',
    );
    const k2 = generateCustomEnvKey(
      AuthType.USE_ANTHROPIC,
      'https://api.example.com',
    );
    expect(k1).not.toBe(k2);
  });

  it('produces different keys for different base URLs', () => {
    const k1 = generateCustomEnvKey(AuthType.USE_OPENAI, 'https://api.a.com');
    const k2 = generateCustomEnvKey(AuthType.USE_OPENAI, 'https://api.b.com');
    expect(k1).not.toBe(k2);
  });

  it('disambiguates structurally distinct URLs that normalize identically', () => {
    // Pre-fix bug: `api.example.com`, `api-example.com`, `api_example.com`
    // all collapsed to `API_EXAMPLE_COM`, so two different custom providers
    // would overwrite each other's API key. The hash suffix prevents that.
    const dotted = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api.example.com',
    );
    const dashed = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api-example.com',
    );
    const underscored = generateCustomEnvKey(
      AuthType.USE_OPENAI,
      'https://api_example.com',
    );
    expect(dotted).not.toBe(dashed);
    expect(dotted).not.toBe(underscored);
    expect(dashed).not.toBe(underscored);
  });

  it('normalizes special characters to underscores in the readable part', () => {
    const k1 = generateCustomEnvKey(AuthType.USE_OPENAI, 'http://api.a-b.com');
    // Readable prefix matches; trailing 6-hex suffix is separate.
    expect(k1).toMatch(
      new RegExp(
        `^${CUSTOM_API_KEY_ENV_PREFIX}OPENAI_HTTP_API_A_B_COM_[0-9A-F]{12}$`,
      ),
    );
  });

  it('handles empty strings', () => {
    const key = generateCustomEnvKey('' as AuthType, '');
    expect(key).toMatch(new RegExp(`^${CUSTOM_API_KEY_ENV_PREFIX}`));
  });
});

describe('customProvider', () => {
  it('has correct config shape', () => {
    expect(customProvider).toMatchObject({
      id: 'custom-openai-compatible',
      protocol: AuthType.USE_OPENAI,
      baseUrl: undefined,
      models: undefined,
      showAdvancedConfig: true,
      uiGroup: 'custom',
    });
  });

  it('offers multiple protocol options', () => {
    expect(customProvider.protocolOptions).toEqual([
      AuthType.USE_OPENAI,
      AuthType.USE_ANTHROPIC,
      AuthType.USE_GEMINI,
    ]);
  });

  it('links the model providers documentation', () => {
    expect(customProvider.documentationUrl).toBe(
      'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/',
    );
  });

  it('builds an OpenAI Responses install plan', () => {
    const plan = buildInstallPlan(customProvider, {
      protocol: AuthType.USE_OPENAI,
      wireApi: 'responses',
      baseUrl: 'https://api.example.com',
      apiKey: 'sk-responses',
      modelIds: ['gpt-5'],
    });

    expect(plan.authType).toBe(AuthType.USE_OPENAI_RESPONSES);
    expect(plan.modelProviders?.[0]?.authType).toBe(AuthType.USE_OPENAI);
    expect(plan.modelProviders?.[0]?.models[0]?.wireApi).toBe('responses');
  });

  it('shares new credentials between both OpenAI APIs', () => {
    const inputs = {
      protocol: AuthType.USE_OPENAI,
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'shared-key',
      modelIds: ['model'],
    };
    const chat = buildInstallPlan(customProvider, {
      ...inputs,
      wireApi: 'chat-completions',
    });
    const responses = buildInstallPlan(customProvider, {
      ...inputs,
      wireApi: 'responses',
    });
    expect(chat.env).toEqual(responses.env);
    expect(responses.modelProviders?.[0]?.models[0]).toMatchObject({
      wireApi: 'responses',
    });
    expect(chat.modelProviders?.[0]?.models[0]).toMatchObject({
      wireApi: 'chat-completions',
    });
    expect(responses.authType).toBe(AuthType.USE_OPENAI_RESPONSES);
  });

  it('keeps custom ownership detection but merges installs by model identity', () => {
    expect(customProvider.ownsModel).toBeTypeOf('function');
    expect(
      customProvider.ownsModel?.({
        id: 'whatever',
        envKey: `${CUSTOM_API_KEY_ENV_PREFIX}OPENAI_HTTPS_API_FOO_COM_ABCDEF`,
      }),
    ).toBe(true);
    expect(
      customProvider.ownsModel?.({
        id: 'preset-model',
        envKey: 'DEEPSEEK_API_KEY',
      }),
    ).toBe(false);
    expect(customProvider.mergeModelsByIdentity).toBe(true);

    const plan = buildInstallPlan(customProvider, {
      protocol: AuthType.USE_OPENAI,
      baseUrl: 'https://my-proxy.com/v1',
      apiKey: 'sk-my-key',
      modelIds: ['model-a'],
    });

    expect(plan.modelProviders?.[0]?.ownsModel).toBeUndefined();
    expect(plan.modelSelection).toEqual({
      modelId: 'model-a',
      baseUrl: 'https://my-proxy.com/v1',
    });
  });

  it('shows protocol, baseUrl, models, and advancedConfig steps', () => {
    expect(shouldShowStep(customProvider, 'protocol')).toBe(true);
    expect(shouldShowStep(customProvider, 'baseUrl')).toBe(true);
    expect(shouldShowStep(customProvider, 'apiKey')).toBe(true);
    expect(shouldShowStep(customProvider, 'models')).toBe(true);
    expect(shouldShowStep(customProvider, 'advancedConfig')).toBe(true);
  });

  it('creates an install plan with custom inputs', () => {
    const plan = buildInstallPlan(customProvider, {
      protocol: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://my-proxy.com/v1',
      apiKey: 'sk-my-key',
      modelIds: ['claude-3'],
      advancedConfig: { enableThinking: true, maxTokens: 8192 },
    });

    expect(plan.authType).toBe(AuthType.USE_ANTHROPIC);
    const envKey = Object.keys(plan.env ?? {})[0]!;
    expect(envKey).toMatch(new RegExp(`^${CUSTOM_API_KEY_ENV_PREFIX}`));
    expect(plan.env?.[envKey]).toBe('sk-my-key');
    expect(plan.modelProviders?.[0]?.authType).toBe(AuthType.USE_ANTHROPIC);

    const models = plan.modelProviders?.[0]?.models;
    expect(models?.[0]).toMatchObject({ id: 'claude-3' });
    expect(models?.[0]?.generationConfig?.extra_body).toEqual({
      enable_thinking: true,
    });
    expect(models?.[0]?.generationConfig?.samplingParams).toEqual({
      max_tokens: 8192,
    });
  });
});
