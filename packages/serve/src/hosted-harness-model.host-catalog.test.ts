/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { llmPreparedProviderPin } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';
import {
  applyHostedCatalogContextWindow,
  applyHostedModelPin,
  prepareHostedCatalogContextWindow,
  readExplicitSettingsContextWindow,
  resolveHostedCatalogModelConfiguration,
} from './hosted-harness-model.js';
import { encodeManagedLocalModelId } from './managed-local-models.js';
import { resolveHostedResumeTokenCounts } from './hosted-turn-token-counts.js';

beforeEach(() => {
  for (const key of [
    'QWEN_OAUTH',
    'GOOGLE_API_KEY',
    'GOOGLE_MODEL',
    'GOOGLE_CLOUD_PROJECT',
    'OPENAI_MODEL',
    'QWEN_MODEL',
    'ANTHROPIC_MODEL',
    'GEMINI_MODEL',
  ]) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Hosted Harness dynamic host model catalog resolution', () => {
  it('synthesizes a gateway modelConfiguration for unlisted hostCatalog models without inheriting provider caps', () => {
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    vi.stubEnv('QWEN_CODE_API_TIMEOUT_MS', '90000');
    const settings = {
      security: {
        auth: {
          selectedType: AuthType.USE_OPENAI,
        },
      },
      model: {
        name: 'model-a-128k',
        generationConfig: {
          cacheRetention: '1h',
          splitToolMedia: false,
        },
      },
      modelProviders: {
        openai: [
          {
            id: 'model-a-128k',
            envKey: 'OPENAI_API_KEY',
            baseUrl: 'https://gateway.example/v1',
            generationConfig: {
              contextWindowSize: 128_000,
            },
          },
        ],
      },
    } as unknown as Settings;

    // Unlisted model B advertising 200K is not clamped to model A's 128K provider cap,
    // and preserves deployment generationConfig fields plus QWEN_CODE_API_TIMEOUT_MS.
    const resolved = resolveHostedCatalogModelConfiguration(settings, {
      modelId: 'model-b-200k',
      revision: 2,
      contextWindowSize: 200_000,
      hostCatalog: true,
    });
    expect(resolved).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'model-b-200k',
      apiKey: 'gateway-secret',
      baseUrl: 'https://gateway.example/v1',
      contextWindowSize: 200_000,
      timeout: 90_000,
      cacheRetention: '1h',
      splitToolMedia: false,
    });

    // Account-backed default Qwen OAuth model IDs (e.g. coder-model) still route via the gateway.
    const coderResolved = resolveHostedCatalogModelConfiguration(settings, {
      modelId: 'coder-model',
      revision: 3,
      contextWindowSize: 32_768,
      hostCatalog: true,
    });
    expect(coderResolved).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'coder-model',
      baseUrl: 'https://gateway.example/v1',
      contextWindowSize: 32_768,
    });

    // Configured model A delegates to normal switchModel + catalog window clamping.
    expect(
      resolveHostedCatalogModelConfiguration(settings, {
        modelId: 'model-a-128k',
        revision: 1,
        contextWindowSize: 128_000,
        hostCatalog: true,
      }),
    ).toBeUndefined();
  });

  it('supports single-modelProviders fallback (baseUrl, provider fields, wireApi=responses) and Anthropic/Gemini gateways', () => {
    vi.stubEnv('OPENAI_API_KEY', 'secret');
    vi.stubEnv('OPENAI_BASE_URL', '');
    const missingBaseUrlSettings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      modelProviders: {
        openai: [
          {
            id: 'gw',
            envKey: 'OPENAI_API_KEY',
            baseUrl: 'https://gateway.example/v1',
            generationConfig: {
              customHeaders: { 'X-Gateway-Tenant': 'acme' },
              samplingParams: { temperature: 0 },
              maxRetries: 1,
              reasoning: false,
              contextWindowSize: 128_000,
            },
          },
        ],
      },
    } as unknown as Settings;
    expect(
      resolveHostedCatalogModelConfiguration(missingBaseUrlSettings, {
        modelId: 'model-b-200k',
        revision: 1,
        contextWindowSize: 200_000,
        hostCatalog: true,
      }),
    ).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'model-b-200k',
      apiKey: 'secret',
      baseUrl: 'https://gateway.example/v1',
      customHeaders: { 'X-Gateway-Tenant': 'acme' },
      samplingParams: { temperature: 0 },
      maxRetries: 1,
      reasoning: false,
      contextWindowSize: 200_000,
    });

    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GATEWAY_ONLY_KEY', 'provider-only-secret');
    const responsesProviderOnly = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      modelProviders: {
        openai: [
          {
            id: 'model-a',
            wireApi: 'responses',
            envKey: 'GATEWAY_ONLY_KEY',
            baseUrl: 'https://single.example/v1',
          },
        ],
      },
    } as unknown as Settings;
    expect(
      resolveHostedCatalogModelConfiguration(responsesProviderOnly, {
        modelId: 'model-unlisted',
        revision: 1,
        hostCatalog: true,
      }),
    ).toMatchObject({
      authType: AuthType.USE_OPENAI_RESPONSES,
      model: 'model-unlisted',
      apiKey: 'provider-only-secret',
      baseUrl: 'https://single.example/v1',
    });

    vi.stubEnv('OPENAI_API_KEY', 'resp-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://resp.example/v1');
    vi.stubEnv('OPENAI_WIRE_API', 'responses');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    expect(
      resolveHostedCatalogModelConfiguration(
        {},
        {
          modelId: 'model-resp',
          revision: 1,
          hostCatalog: true,
        },
      ),
    ).toMatchObject({
      authType: AuthType.USE_OPENAI_RESPONSES,
      model: 'model-resp',
      apiKey: 'resp-secret',
      baseUrl: 'https://resp.example/v1',
    });

    vi.stubEnv('ANTHROPIC_API_KEY', 'anth-secret');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://anth.example/v1');
    expect(
      resolveHostedCatalogModelConfiguration(
        { security: { auth: { selectedType: AuthType.USE_ANTHROPIC } } },
        { modelId: 'claude-cat', revision: 1, hostCatalog: true },
      ),
    ).toMatchObject({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-cat',
      apiKey: 'anth-secret',
      baseUrl: 'https://anth.example/v1',
    });

    vi.stubEnv('GEMINI_API_KEY', 'gem-secret');
    expect(
      resolveHostedCatalogModelConfiguration(
        { security: { auth: { selectedType: AuthType.USE_GEMINI } } },
        { modelId: 'gemini-cat', revision: 1, hostCatalog: true },
      ),
    ).toMatchObject({
      authType: AuthType.USE_GEMINI,
      model: 'gemini-cat',
      apiKey: 'gem-secret',
    });
  });

  it('excludes account auth types during host-catalog pin and preserves pre-switch settings window cap', async () => {
    const switchModel = vi.fn().mockResolvedValue(undefined);
    const pinConfig = {
      getAllConfiguredModels: () => [
        { id: 'coder-model', authType: AuthType.QWEN_OAUTH },
        { id: 'coder-model', authType: AuthType.QWEN_SUBSCRIPTION },
        { id: 'coder-model', authType: AuthType.USE_OPENAI },
      ],
      switchModel,
    } as never;
    await expect(
      applyHostedModelPin(pinConfig, { id: 'coder-model' }),
    ).rejects.toThrow(HostedModelUnavailableError);
    await applyHostedModelPin(
      pinConfig,
      { id: 'coder-model' },
      { excludeAccountAuthTypes: true },
    );
    expect(switchModel).toHaveBeenCalledWith(
      AuthType.USE_OPENAI,
      'coder-model',
      { requireCachedCredentials: true },
    );

    const postSwitchActive: { contextWindowSize?: number } = {
      contextWindowSize: 131_072,
    };
    const postSwitchSources: Record<string, { kind: string }> = {
      contextWindowSize: { kind: 'computed' },
    };
    const settingsCap = readExplicitSettingsContextWindow({
      model: { generationConfig: { contextWindowSize: 64_000 } },
    } as unknown as Settings);
    expect(
      prepareHostedCatalogContextWindow(
        {
          getContentGeneratorConfig: () => postSwitchActive,
          getContentGeneratorConfigSources: () => postSwitchSources,
        } as never,
        200_000,
        settingsCap,
      ),
    ).toBe(64_000);
    expect(postSwitchActive.contextWindowSize).toBe(64_000);
  });

  it('clamps catalog contextWindowSize by an explicit deployment operator limit', () => {
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      model: {
        generationConfig: {
          contextWindowSize: 64_000,
        },
      },
    } as unknown as Settings;

    const resolved = resolveHostedCatalogModelConfiguration(settings, {
      modelId: 'model-xl-200k',
      revision: 1,
      contextWindowSize: 200_000,
      hostCatalog: true,
    });
    expect(resolved?.contextWindowSize).toBe(64_000);
  });

  it('fails closed when credentials are missing/ambiguous, local-route prefix is used, or configured models collide', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    const noCreds: Settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    };
    expect(() =>
      resolveHostedCatalogModelConfiguration(noCreds, {
        modelId: 'model-b',
        revision: 1,
        hostCatalog: true,
      }),
    ).toThrow(HostedModelUnavailableError);

    vi.stubEnv('KEY_ONE', 'k1');
    vi.stubEnv('KEY_TWO', 'k2');
    const multiGateway: Settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      modelProviders: {
        openai: [
          { id: 'm1', envKey: 'KEY_ONE', baseUrl: 'https://g1.example/v1' },
          { id: 'm2', envKey: 'KEY_TWO', baseUrl: 'https://g2.example/v1' },
        ],
      },
    };
    expect(() =>
      resolveHostedCatalogModelConfiguration(multiGateway, {
        modelId: 'model-b',
        revision: 1,
        hostCatalog: true,
      }),
    ).toThrow(HostedModelUnavailableError);

    // Duplicate configured model IDs fail closed.
    const duplicateConfigured: Settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
      modelProviders: {
        openai: [
          { id: 'dup', envKey: 'KEY_ONE', baseUrl: 'https://g1.example/v1' },
          { id: 'dup', envKey: 'KEY_TWO', baseUrl: 'https://g2.example/v1' },
        ],
      },
    };
    expect(() =>
      resolveHostedCatalogModelConfiguration(duplicateConfigured, {
        modelId: 'dup',
        revision: 1,
        hostCatalog: true,
      }),
    ).toThrow(HostedModelUnavailableError);

    // Local-route prefix must fail closed even with valid single-gateway credentials.
    vi.stubEnv('OPENAI_API_KEY', 'working-key');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const encoded = encodeManagedLocalModelId({
      id: 'm1',
      authType: 'openai',
      registryBaseUrl: 'https://g1.example/v1',
    });
    expect(() =>
      resolveHostedCatalogModelConfiguration(
        { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
        {
          modelId: encoded,
          revision: 1,
          hostCatalog: true,
        },
      ),
    ).toThrow(HostedModelUnavailableError);
  });

  it('binds same-gateway public child routes with parent catalog window and rejects mismatched routes', () => {
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const settings: Settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    };
    const endpointDigest = createHash('sha256')
      .update('https://gateway.example/v1')
      .digest('hex');

    const parentResolved = resolveHostedCatalogModelConfiguration(settings, {
      modelId: 'model-b-32k',
      revision: 1,
      contextWindowSize: 32_768,
      hostCatalog: true,
    })!;
    const parentPin = llmPreparedProviderPin(parentResolved);

    const childResolved = resolveHostedCatalogModelConfiguration(
      settings,
      {
        modelId: 'model-b-32k',
        revision: 1,
        contextWindowSize: 32_768,
      },
      {
        modelId: 'model-b-32k',
        route: {
          authType: AuthType.USE_OPENAI,
          endpointDigest,
          providerPin: parentPin,
        },
      },
    );
    expect(childResolved).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'model-b-32k',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'gateway-secret',
      contextWindowSize: 32_768,
    });
    expect(llmPreparedProviderPin(childResolved!)).toBe(parentPin);

    // Mismatched endpointDigest or authType returns undefined (does not bind wrong gateway).
    expect(
      resolveHostedCatalogModelConfiguration(settings, undefined, {
        modelId: 'model-b-32k',
        route: {
          authType: AuthType.USE_OPENAI,
          endpointDigest: '0'.repeat(64),
          providerPin: parentPin,
        },
      }),
    ).toBeUndefined();
    expect(
      resolveHostedCatalogModelConfiguration(settings, undefined, {
        modelId: 'model-b-32k',
        route: {
          authType: AuthType.USE_ANTHROPIC,
          endpointDigest,
          providerPin: parentPin,
        },
      }),
    ).toBeUndefined();
  });

  it('replaces computed/default/missing-source windows and clamps pre-initialize explicit provider limits', () => {
    const active: { contextWindowSize?: number } = {
      contextWindowSize: 32_768,
    };
    const sources: Record<string, { kind: string; detail?: string }> = {
      contextWindowSize: { kind: 'computed', detail: 'tokenLimit' },
    };
    const fakeConfig = {
      getContentGeneratorConfig: () => active,
      getContentGeneratorConfigSources: () => sources,
    } as never;

    // Catalog 128K > computed 32K proves replacement (not clamping).
    expect(prepareHostedCatalogContextWindow(fakeConfig, 128_000)).toBe(
      128_000,
    );
    expect(active.contextWindowSize).toBe(128_000);
    expect(sources['contextWindowSize']).toEqual({
      kind: 'programmatic',
      detail: 'host model catalog',
    });

    // 'default' and missing source are also replaced by a larger catalog window.
    active.contextWindowSize = 32_768;
    sources['contextWindowSize'] = { kind: 'default' };
    expect(prepareHostedCatalogContextWindow(fakeConfig, 200_000)).toBe(
      200_000,
    );
    active.contextWindowSize = 32_768;
    delete sources['contextWindowSize'];
    expect(prepareHostedCatalogContextWindow(fakeConfig, 200_000)).toBe(
      200_000,
    );

    // Pre-initialize state: getContentGeneratorConfig() is undefined, ModelsConfig carries explicit limit.
    const preInitSources: Record<string, { kind: string; detail?: string }> = {
      contextWindowSize: { kind: 'modelProviders' },
    };
    const preInitConfig = {
      getContentGeneratorConfig: () => undefined,
      getContentGeneratorConfigSources: () => preInitSources,
      getModelsConfig: () => ({
        getGenerationConfig: () => ({ contextWindowSize: 65_536 }),
      }),
    } as never;
    const preInitClamped = prepareHostedCatalogContextWindow(
      preInitConfig,
      128_000,
    );
    expect(preInitClamped).toBe(65_536);

    // Post-refreshAuth re-apply preserves clamped value.
    active.contextWindowSize = 131_072;
    applyHostedCatalogContextWindow(fakeConfig, preInitClamped);
    expect(active.contextWindowSize).toBe(65_536);
  });

  it('drops exact resume token counts on cross-model switches while preserving same-model and legacy model-less seeds', () => {
    const priorModelAssistant = {
      uuid: 'rec-2',
      type: 'assistant',
      model: 'model-a-128k',
      usageMetadata: { promptTokenCount: 40_000, candidatesTokenCount: 500 },
    } as unknown as ChatRecord;
    expect(
      resolveHostedResumeTokenCounts(
        [priorModelAssistant],
        { model: 'model-b-32k', authType: AuthType.USE_OPENAI },
        undefined,
      ),
    ).toBeUndefined();

    const crossModelCompactionTail = {
      uuid: 'rec-3',
      type: 'system',
      subtype: 'chat_compression',
      model: 'model-a-128k',
      systemPayload: {
        info: {
          originalTokenCount: 45_000,
          newTokenCount: 12_000,
          newTokenCountIsEstimated: false,
        },
      },
    } as unknown as ChatRecord;
    expect(
      resolveHostedResumeTokenCounts(
        [crossModelCompactionTail],
        { model: 'model-b-32k', authType: AuthType.USE_OPENAI },
        undefined,
      ),
    ).toEqual({
      promptTokenCount: 12_000,
      outputTokenCount: 0,
      isEstimated: true,
    });

    expect(
      resolveHostedResumeTokenCounts(
        [crossModelCompactionTail],
        { model: 'model-a-128k', authType: AuthType.USE_OPENAI },
        undefined,
      ),
    ).toEqual({
      promptTokenCount: 12_000,
      outputTokenCount: 0,
      isEstimated: false,
    });
  });
});
