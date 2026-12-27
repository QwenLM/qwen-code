/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';
import {
  applyHostedCatalogContextWindow,
  prepareHostedCatalogContextWindow,
  resolveHostedCatalogModelConfiguration,
} from './hosted-harness-model.js';
import { encodeManagedLocalModelId } from './managed-local-models.js';
import { resolveHostedResumeTokenCounts } from './hosted-turn-token-counts.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Hosted Harness dynamic host model catalog resolution', () => {
  it('synthesizes a gateway modelConfiguration for unlisted hostCatalog models without duplicating modelProviders', () => {
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const settings: Settings = {
      security: {
        auth: {
          selectedType: AuthType.USE_OPENAI,
        },
      },
      model: {
        name: 'model-a-128k',
        generationConfig: {
          timeout: 45_000,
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
    };

    // Unlisted model B uses the deployment gateway with its own 32K catalog window (not model A's 128K provider window).
    const resolved = resolveHostedCatalogModelConfiguration(settings, {
      modelId: 'model-b-32k',
      revision: 2,
      contextWindowSize: 32_768,
      hostCatalog: true,
    });
    expect(resolved).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'model-b-32k',
      apiKey: 'gateway-secret',
      baseUrl: 'https://gateway.example/v1',
      contextWindowSize: 32_768,
      timeout: 45_000,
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

  it('fails closed when gateway credentials are ambiguous, missing, or modelId is a local route prefix', () => {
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

    const encoded = encodeManagedLocalModelId({
      id: 'm1',
      authType: 'openai',
      registryBaseUrl: 'https://g1.example/v1',
    });
    expect(() =>
      resolveHostedCatalogModelConfiguration(noCreds, {
        modelId: encoded,
        revision: 1,
        hostCatalog: true,
      }),
    ).toThrow(HostedModelUnavailableError);
  });

  it('binds same-gateway public child routes for unlisted host-catalog models', () => {
    vi.stubEnv('OPENAI_API_KEY', 'gateway-secret');
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    const settings: Settings = {
      security: { auth: { selectedType: AuthType.USE_OPENAI } },
    };
    const endpointDigest = createHash('sha256')
      .update('https://gateway.example/v1')
      .digest('hex');

    const childResolved = resolveHostedCatalogModelConfiguration(
      settings,
      undefined,
      {
        modelId: 'model-b-32k',
        route: {
          authType: AuthType.USE_OPENAI,
          endpointDigest,
          providerPin: 'a'.repeat(64),
        },
      },
    );
    expect(childResolved).toMatchObject({
      authType: AuthType.USE_OPENAI,
      model: 'model-b-32k',
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'gateway-secret',
    });
  });

  it('replaces computed contextWindowSize while clamping against explicit provider/settings limits', () => {
    const active = { contextWindowSize: 131_072 };
    const sources: Record<string, { kind: string; detail?: string }> = {
      contextWindowSize: { kind: 'computed', detail: 'tokenLimit' },
    };
    const fakeConfig = {
      getContentGeneratorConfig: () => active,
      getContentGeneratorConfigSources: () => sources,
    } as never;

    const effectiveFromComputed = prepareHostedCatalogContextWindow(
      fakeConfig,
      32_768,
    );
    expect(effectiveFromComputed).toBe(32_768);
    expect(active.contextWindowSize).toBe(32_768);
    expect(sources['contextWindowSize']).toEqual({
      kind: 'programmatic',
      detail: 'host model catalog',
    });

    // Explicit modelProviders cap clamps a larger catalog value, and survives post-refreshAuth re-apply.
    active.contextWindowSize = 65_536;
    sources['contextWindowSize'] = { kind: 'modelProviders' };
    const clamped = prepareHostedCatalogContextWindow(fakeConfig, 128_000);
    expect(clamped).toBe(65_536);
    active.contextWindowSize = 131_072;
    applyHostedCatalogContextWindow(fakeConfig, clamped);
    expect(active.contextWindowSize).toBe(65_536);
  });

  it('never carries exact resume token counts across model switches or unattributed records', () => {
    const unattributedAssistant = {
      uuid: 'rec-1',
      type: 'assistant',
      usageMetadata: { promptTokenCount: 40_000, candidatesTokenCount: 500 },
    } as unknown as ChatRecord;
    expect(
      resolveHostedResumeTokenCounts(
        [unattributedAssistant],
        { model: 'model-b-32k', authType: AuthType.USE_OPENAI },
        undefined,
      ),
    ).toBeUndefined();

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

    const compactionTail = {
      uuid: 'rec-3',
      type: 'system',
      subtype: 'chat_compression',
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
        [compactionTail],
        { model: 'model-b-32k', authType: AuthType.USE_OPENAI },
        undefined,
      ),
    ).toEqual({
      promptTokenCount: 12_000,
      outputTokenCount: 0,
      isEstimated: true,
    });
  });
});
