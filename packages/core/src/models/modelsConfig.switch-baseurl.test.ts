/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import {
  ModelsConfig,
  type ModelBaseUrlOverrideLayers,
} from './modelsConfig.js';
import { resolveModelConfig } from './modelConfigResolver.js';

const gateway = 'https://gateway.example/v1';

afterEach(() => {
  vi.unstubAllEnvs();
});

function configFor(
  providers: Array<{ id: string; baseUrl?: string; envKey?: string }>,
  initialModel: string,
  env: Record<string, string | undefined> = {},
  baseUrlOverrideLayers?: ModelBaseUrlOverrideLayers,
) {
  const modelProvider = providers.find((entry) => entry.id === initialModel);
  const resolved = resolveModelConfig({
    authType: AuthType.USE_OPENAI,
    env,
    modelProvider,
    settings: { model: initialModel },
  });
  return new ModelsConfig({
    initialAuthType: AuthType.USE_OPENAI,
    modelProvidersConfig: { openai: providers },
    generationConfig: resolved.config,
    generationConfigSources: resolved.sources,
    baseUrlOverrideLayers,
  });
}

describe('ModelsConfig.switchModel baseUrl overrides', () => {
  it.each(['same', 'different'])(
    'preserves an env baseUrl override when switching (%s model)',
    async (target) => {
      vi.stubEnv('OPENAI_BASE_URL', gateway);
      const models = configFor([{ id: 'alpha' }, { id: 'beta' }], 'alpha', {
        OPENAI_BASE_URL: gateway,
      });

      await models.switchModel(
        AuthType.USE_OPENAI,
        target === 'same' ? 'alpha' : 'beta',
      );

      expect(models.getGenerationConfig().baseUrl).toBe(gateway);
      expect(models.getGenerationConfigSources()['baseUrl']).toEqual({
        kind: 'env',
        envKey: 'OPENAI_BASE_URL',
      });
    },
  );

  it('preserves a settings override but lets an explicit provider baseUrl win', async () => {
    const provider = { id: 'alpha' };
    const resolved = resolveModelConfig({
      authType: AuthType.USE_OPENAI,
      env: {},
      modelProvider: provider,
      settings: { model: 'alpha', baseUrl: gateway },
    });
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: { openai: [provider, { id: 'beta' }] },
      generationConfig: resolved.config,
      generationConfigSources: resolved.sources,
    });
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).toBe(gateway);
    expect(models.getGenerationConfigSources()['baseUrl']?.kind).toBe(
      'settings',
    );

    const explicit = configFor(
      [{ id: 'alpha', baseUrl: 'https://fixed.example/v1' }],
      'alpha',
      { OPENAI_BASE_URL: gateway },
    );
    await explicit.switchModel(AuthType.USE_OPENAI, 'alpha');
    expect(explicit.getGenerationConfig().baseUrl).toBe(
      'https://fixed.example/v1',
    );
    expect(explicit.getGenerationConfigSources()['baseUrl']?.kind).toBe(
      'modelProviders',
    );
  });

  it('applies settings layers after an explicit provider baseUrl', async () => {
    const models = configFor(
      [{ id: 'alpha', baseUrl: 'https://fixed.example/v1' }, { id: 'beta' }],
      'alpha',
      {},
      { settings: { selectedType: 'openai', baseUrl: gateway } },
    );
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).toBe(gateway);
    expect(models.getGenerationConfigSources()['baseUrl']).toEqual({
      kind: 'settings',
      settingsPath: 'security.auth.baseUrl',
    });
  });

  it('applies an unscoped settings baseUrl across auth types', async () => {
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: {
        openai: [{ id: 'alpha' }],
        anthropic: [{ id: 'claude' }],
      },
      generationConfig: { model: 'alpha', baseUrl: gateway },
      generationConfigSources: {
        model: { kind: 'settings', detail: 'model.name' },
        baseUrl: { kind: 'settings', settingsPath: 'security.auth.baseUrl' },
      },
      baseUrlOverrideLayers: {
        settings: { baseUrl: gateway },
      },
    });
    await models.switchModel(AuthType.USE_ANTHROPIC, 'claude');
    expect(models.getGenerationConfig().baseUrl).toBe(gateway);
  });

  it('refreshes live env overrides on syncAfterAuthRefresh', () => {
    vi.stubEnv('OPENAI_BASE_URL', gateway);
    const models = configFor(
      [{ id: 'alpha' }],
      'alpha',
      { OPENAI_BASE_URL: gateway },
      {},
    );
    vi.stubEnv('OPENAI_BASE_URL', '');
    models.syncAfterAuthRefresh(AuthType.USE_OPENAI, 'alpha');
    expect(models.getGenerationConfig().baseUrl).not.toBe(gateway);
    const updated = 'https://new.example/v1';
    vi.stubEnv('OPENAI_BASE_URL', updated);
    models.syncAfterAuthRefresh(AuthType.USE_OPENAI, 'alpha');
    expect(models.getGenerationConfig().baseUrl).toBe(updated);
    expect(models.getGenerationConfigSources()['baseUrl']).toEqual({
      kind: 'env',
      envKey: 'OPENAI_BASE_URL',
    });
  });

  it('drops removed ambient overrides instead of keeping a stale value', async () => {
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: {
        openai: [{ id: 'alpha' }, { id: 'beta' }],
      },
      generationConfig: { model: 'alpha', baseUrl: gateway },
      generationConfigSources: {
        model: { kind: 'settings', detail: 'model.name' },
        baseUrl: { kind: 'settings', settingsPath: 'security.auth.baseUrl' },
      },
      baseUrlOverrideLayers: {
        settings: { selectedType: 'openai', baseUrl: gateway },
      },
    });
    models.updateBaseUrlOverrideLayers({});
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).not.toBe(gateway);
  });

  it('restores CLI and settings layers after an explicit provider baseUrl', async () => {
    const cliBaseUrl = 'https://cli.example/v1';
    const layers: ModelBaseUrlOverrideLayers = {
      cli: cliBaseUrl,
      settings: { selectedType: 'openai', baseUrl: 'https://settings.example' },
    };
    const models = configFor(
      [
        { id: 'alpha' },
        { id: 'beta' },
        { id: 'gamma', baseUrl: 'https://fixed.example/v1' },
      ],
      'alpha',
      {},
      layers,
    );
    await models.switchModel(AuthType.USE_OPENAI, 'gamma');
    expect(models.getGenerationConfig().baseUrl).toBe(
      'https://fixed.example/v1',
    );
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).toBe(cliBaseUrl);
    expect(models.getGenerationConfigSources()['baseUrl']?.kind).toBe('cli');
  });

  it('reads the live env ahead of settings layers', async () => {
    vi.stubEnv('OPENAI_BASE_URL', gateway);
    const models = configFor(
      [{ id: 'alpha', baseUrl: 'https://fixed.example/v1' }, { id: 'beta' }],
      'alpha',
      {},
      { settings: { selectedType: 'openai', baseUrl: 'https://settings' } },
    );
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).toBe(gateway);
    expect(models.getGenerationConfigSources()['baseUrl']).toEqual({
      kind: 'env',
      envKey: 'OPENAI_BASE_URL',
    });
  });

  it('uses an env override when switching away from an explicit provider', async () => {
    vi.stubEnv('OPENAI_BASE_URL', gateway);
    const models = configFor(
      [{ id: 'alpha', baseUrl: 'https://fixed.example/v1' }, { id: 'beta' }],
      'alpha',
      { OPENAI_BASE_URL: gateway },
    );
    await models.switchModel(AuthType.USE_OPENAI, 'beta');
    expect(models.getGenerationConfig().baseUrl).toBe(gateway);
    expect(models.getGenerationConfigSources()['baseUrl']).toEqual({
      kind: 'env',
      envKey: 'OPENAI_BASE_URL',
    });
  });

  it('does not carry an OpenAI env override to another auth type', async () => {
    vi.stubEnv('OPENAI_BASE_URL', gateway);
    const models = new ModelsConfig({
      initialAuthType: AuthType.USE_OPENAI,
      modelProvidersConfig: {
        openai: [{ id: 'alpha' }],
        anthropic: [{ id: 'claude' }],
      },
      generationConfig: {
        model: 'alpha',
        baseUrl: gateway,
      },
      generationConfigSources: {
        model: { kind: 'settings', detail: 'model.name' },
        baseUrl: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
      },
    });
    await models.switchModel(AuthType.USE_ANTHROPIC, 'claude');
    expect(models.getGenerationConfig().baseUrl).toBe('');
  });
});
