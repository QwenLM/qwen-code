/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_PROVIDER_ID,
  type Model,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSessionModelsData,
  type SessionContextConfig,
} from './session-context.js';

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    source: 'qwencloud-token-plan',
    key: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
    displayName: 'DeepSeek V4.1 Flash',
    enabled: true,
    capabilities: {
      vision: false,
      reasoning: { supported: false, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 128_000 },
    ...overrides,
  } as unknown as Model;
}

function makeConfig(
  overrides: Partial<SessionContextConfig> = {},
): SessionContextConfig {
  const model = makeModel();
  return {
    getPermissionMode: () => 'default',
    isPlanMode: () => false,
    getModel: () => model.key,
    getEffectiveContextWindow: (m) => m?.limits?.maxContextTokens ?? 128_000,
    getModelProviderManager: () =>
      ({
        listModels: async () => [model],
        getModel: async (key: string) =>
          key === model.key ? model : undefined,
        getModelConfig: () => undefined,
      }) as unknown as ReturnType<
        NonNullable<SessionContextConfig['getModelProviderManager']>
      >,
    getCustomProviderManager: () =>
      ({
        list: async () => [],
      }) as unknown as ReturnType<
        NonNullable<SessionContextConfig['getCustomProviderManager']>
      >,
    ...overrides,
  };
}

describe('buildSessionModelsData channel identity', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('matches daemon sanitizer, publicProviderBaseUrl, protocol resolution, env-override precedence, and channelKey', async () => {
    const digestOf = (sanitized: string) =>
      `sha256:${createHash('sha256').update(sanitized).digest('hex')}`;
    const channelKeyOf = (
      authType: string,
      id: string,
      endpoint: string | undefined,
      envKey: string | undefined,
    ) =>
      createHash('sha256')
        .update(JSON.stringify([authType, id, endpoint, envKey]))
        .digest('hex');

    // 1. Credentialed URL without path + mixed-case host + query secret stripping
    const credNoPath = makeModel({
      source: 'cred-nopath',
      key: 'cred-nopath/m1',
    });
    const credMixedHost = makeModel({
      source: 'cred-mixed',
      key: 'cred-mixed/m2',
    });
    const querySecret = makeModel({
      source: 'query-secret',
      key: 'query-secret/m3',
    });
    const responsesModel = makeModel({
      source: 'resp-provider',
      key: 'resp-provider/o3',
    });
    const presetModel = makeModel({
      source: 'qwencloud-token-plan',
      key: 'qwencloud-token-plan/deepseek-v4.1-flash-1017',
    });
    const sanResult = await buildSessionModelsData(
      makeConfig({
        getModel: () => credNoPath.key,
        getModelProviderManager: () =>
          ({
            listModels: async () => [
              credNoPath,
              credMixedHost,
              querySecret,
              responsesModel,
              presetModel,
            ],
            getModelConfig: () => undefined,
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getModelProviderManager']>
          >,
        getCustomProviderManager: () =>
          ({
            list: async () => [
              {
                providerId: 'cred-nopath',
                protocol: 'openai',
                baseUrl: 'https://user:sk-secret@example.com',
              },
              {
                providerId: 'cred-mixed',
                protocol: 'openai',
                baseUrl: 'https://user:sk-secret@Example.COM',
              },
              {
                providerId: 'query-secret',
                protocol: 'openai',
                baseUrl: 'https://gw.example/v1?api_key=sk-secret#frag',
              },
              {
                providerId: 'resp-provider',
                protocol: 'openai-responses',
                baseUrl: 'https://api.openai.com/v1',
              },
            ],
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getCustomProviderManager']>
          >,
      }),
    );

    const byId = new Map(
      sanResult.availableModels.map((m) => [m.modelId, m._meta]),
    );
    // String-sliced userinfo stripping preserves empty path and original host casing.
    expect(byId.get(credNoPath.key)?.['channelBaseUrlDigest']).toBe(
      digestOf('https://example.com'),
    );
    expect(byId.get(credMixedHost.key)?.['channelBaseUrlDigest']).toBe(
      digestOf('https://Example.COM'),
    );
    // publicProviderBaseUrl strips query and hash from _meta.baseUrl.
    expect(byId.get(querySecret.key)?.['baseUrl']).toBe(
      'https://gw.example/v1',
    );
    expect(byId.get(querySecret.key)?.['channelBaseUrlDigest']).toBe(
      digestOf('https://gw.example/v1?api_key=sk-secret#frag'),
    );
    // openai-responses stays distinct; non-account preset resolves to AuthType 'openai'.
    expect(byId.get(responsesModel.key)?.['authType']).toBe('openai-responses');
    expect(byId.get(presetModel.key)?.['authType']).toBe('openai');

    // 2. Legacy modelProviders: no-baseUrl anthropic/gemini, wireApi responses,
    //    providerProtocol bucket, OPENAI_BASE_URL env override vs declared baseUrl.
    vi.stubEnv('OPENAI_BASE_URL', 'https://gw.corp.example/v1');
    const anthropicModel = makeModel({
      source: 'anthropic',
      key: 'anthropic/claude-sonnet-4',
    });
    const geminiModel = makeModel({
      source: 'gemini',
      key: 'gemini/gemini-2.5-pro',
    });
    const openaiNoUrl = makeModel({
      source: 'openai',
      key: 'openai/gpt-4o',
    });
    const openaiDeclared = makeModel({
      source: 'openai-2',
      key: 'openai-2/gpt-4o-declared',
    });
    const openaiResponses = makeModel({
      source: 'openai-openai-responses',
      key: 'openai-openai-responses/o3-mini',
    });
    const idealabModel = makeModel({
      source: 'idealab',
      key: 'idealab/deepseek-v4',
    });

    const envResult = await buildSessionModelsData(
      makeConfig({
        getModel: () => anthropicModel.key,
        getLoadedSettings: () =>
          ({
            merged: {
              providerProtocol: { idealab: 'openai' },
              modelProviders: {
                anthropic: [{ id: 'claude-sonnet-4' }],
                gemini: [{ id: 'gemini-2.5-pro' }],
                openai: [
                  { id: 'gpt-4o' },
                  {
                    id: 'gpt-4o-declared',
                    baseUrl: 'https://declared.example/v1',
                  },
                  { id: 'o3-mini', wireApi: 'responses' },
                ],
                idealab: [
                  { id: 'deepseek-v4', baseUrl: 'https://idealab.example/v1' },
                ],
              },
            },
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getLoadedSettings']>
          >,
        getModelProviderManager: () =>
          ({
            listModels: async () => [
              anthropicModel,
              geminiModel,
              openaiNoUrl,
              openaiDeclared,
              openaiResponses,
              idealabModel,
            ],
            getModelConfig: () => undefined,
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getModelProviderManager']>
          >,
        getCustomProviderManager: () =>
          ({
            list: async () => [
              {
                providerId: 'anthropic',
                protocol: 'anthropic',
                baseUrl: 'https://api.anthropic.com',
              },
              {
                providerId: 'gemini',
                protocol: 'gemini',
                baseUrl: 'https://generativelanguage.googleapis.com',
              },
              {
                providerId: 'openai',
                protocol: 'openai',
                baseUrl: 'https://api.openai.com/v1',
              },
              {
                providerId: 'openai-2',
                protocol: 'openai',
                baseUrl: 'https://declared.example/v1',
              },
              {
                providerId: 'openai-openai-responses',
                protocol: 'openai-responses',
                baseUrl: 'https://api.openai.com/v1',
              },
              {
                providerId: 'idealab',
                protocol: 'openai',
                baseUrl: 'https://idealab.example/v1',
              },
            ],
          }) as unknown as ReturnType<
            NonNullable<SessionContextConfig['getCustomProviderManager']>
          >,
      }),
    );

    const envById = new Map(
      envResult.availableModels.map((m) => [m.modelId, m._meta]),
    );
    // anthropic & gemini with no declared baseUrl have undefined digest and empty-string channelKey endpoint.
    expect(
      envById.get(anthropicModel.key)?.['channelBaseUrlDigest'],
    ).toBeUndefined();
    expect(envById.get(anthropicModel.key)?.['baseUrl']).toBeUndefined();
    expect(envById.get(anthropicModel.key)?.['channelKey']).toBe(
      channelKeyOf('anthropic', 'claude-sonnet-4', '', undefined),
    );
    expect(
      envById.get(geminiModel.key)?.['channelBaseUrlDigest'],
    ).toBeUndefined();
    expect(envById.get(geminiModel.key)?.['channelKey']).toBe(
      channelKeyOf('gemini', 'gemini-2.5-pro', '', undefined),
    );
    // OPENAI_BASE_URL overrides undeclared openai entry, but does NOT override declared baseUrl.
    expect(envById.get(openaiNoUrl.key)?.['channelBaseUrlDigest']).toBe(
      digestOf('https://gw.corp.example/v1'),
    );
    expect(envById.get(openaiDeclared.key)?.['channelBaseUrlDigest']).toBe(
      digestOf('https://declared.example/v1'),
    );
    // wireApi: 'responses' emits openai-responses; providerProtocol bucket emits 'openai'.
    expect(envById.get(openaiResponses.key)?.['authType']).toBe(
      'openai-responses',
    );
    expect(envById.get(idealabModel.key)?.['authType']).toBe('openai');
    expect(envById.get(idealabModel.key)?.['channelKey']).toBe(
      channelKeyOf(
        'openai',
        'deepseek-v4',
        'https://idealab.example/v1',
        undefined,
      ),
    );
  });

  it('emits envKey and channelBaseUrlDigest matching daemon channel hashing for envKey providers and subscriptions', async () => {
    const channelHash = (
      authType: string,
      baseModelId: string,
      digest: string | undefined,
      envKey: string | undefined,
    ) =>
      createHash('sha256')
        .update(JSON.stringify([authType, baseModelId, digest, envKey]))
        .digest('hex');

    const dashscopeBaseUrl =
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const dashscopeDigest = `sha256:${createHash('sha256').update(dashscopeBaseUrl).digest('hex')}`;
    const subscriptionDigest = `sha256:${createHash('sha256').update(QWEN_SUBSCRIPTION_BASE_URL).digest('hex')}`;

    const envKeyModelA = makeModel({
      source: 'openai',
      key: 'openai/qwen3-coder',
      displayName: 'Qwen3 Coder A',
    });
    const envKeyModelB = makeModel({
      source: 'openai-2',
      key: 'openai-2/qwen3-coder',
      displayName: 'Qwen3 Coder B',
    });
    const noEnvKeyModel = makeModel({
      source: 'openai-3',
      key: 'openai-3/gpt-4o',
      displayName: 'GPT-4o',
    });
    const subModel = makeModel({
      source: QWEN_SUBSCRIPTION_PROVIDER_ID,
      key: `${QWEN_SUBSCRIPTION_PROVIDER_ID}/qwen3.6-plus`,
      displayName: 'Qwen3.6 Plus',
    });

    const config = makeConfig({
      getModel: () => envKeyModelA.key,
      getLoadedSettings: () =>
        ({
          merged: {
            modelProviders: {
              openai: [
                {
                  id: 'qwen3-coder',
                  baseUrl: dashscopeBaseUrl,
                  envKey: 'DASHSCOPE_API_KEY',
                },
                {
                  id: 'qwen3-coder',
                  baseUrl: dashscopeBaseUrl,
                  envKey: 'ALT_DASHSCOPE_KEY',
                },
                {
                  id: 'gpt-4o',
                  baseUrl: 'https://api.openai.com/v1',
                },
              ],
            },
          },
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getLoadedSettings']>
        >,
      getModelProviderManager: () =>
        ({
          listModels: async () => [
            envKeyModelA,
            envKeyModelB,
            noEnvKeyModel,
            subModel,
          ],
          getModelConfig: () => undefined,
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getModelProviderManager']>
        >,
      getCustomProviderManager: () =>
        ({
          list: async () => [
            {
              providerId: 'openai',
              protocol: 'openai',
              baseUrl: dashscopeBaseUrl,
            },
            {
              providerId: 'openai-2',
              protocol: 'openai',
              baseUrl: dashscopeBaseUrl,
            },
            {
              providerId: 'openai-3',
              protocol: 'openai',
              baseUrl: 'https://api.openai.com/v1',
            },
          ],
        }) as unknown as ReturnType<
          NonNullable<SessionContextConfig['getCustomProviderManager']>
        >,
    });

    const result = await buildSessionModelsData(config);
    const metaA = result.availableModels.find(
      (m) => m.modelId === envKeyModelA.key,
    )?._meta;
    const metaB = result.availableModels.find(
      (m) => m.modelId === envKeyModelB.key,
    )?._meta;
    const metaNoEnv = result.availableModels.find(
      (m) => m.modelId === noEnvKeyModel.key,
    )?._meta;
    const metaSub = result.availableModels.find(
      (m) => m.modelId === subModel.key,
    )?._meta;

    expect(metaA).toMatchObject({
      authType: 'openai',
      baseModelId: 'qwen3-coder',
      baseUrl: dashscopeBaseUrl,
      channelBaseUrlDigest: dashscopeDigest,
      envKey: 'DASHSCOPE_API_KEY',
    });
    expect(
      channelHash(
        metaA?.['authType'] as string,
        metaA?.['baseModelId'] as string,
        metaA?.['channelBaseUrlDigest'] as string | undefined,
        metaA?.['envKey'] as string | undefined,
      ),
    ).toBe(
      channelHash(
        'openai',
        'qwen3-coder',
        dashscopeDigest,
        'DASHSCOPE_API_KEY',
      ),
    );

    // Distinct envKeys sharing model id and baseUrl stay disambiguated.
    expect(metaB?.['envKey']).toBe('ALT_DASHSCOPE_KEY');
    // Entries without explicit envKey must not synthesize OPENAI_API_KEY.
    expect(metaNoEnv).not.toHaveProperty('envKey');
    // Subscription models emit the fixed subscription endpoint digest and no envKey.
    expect(metaSub).toMatchObject({
      authType: QWEN_SUBSCRIPTION_PROVIDER_ID,
      baseModelId: 'qwen3.6-plus',
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      channelBaseUrlDigest: subscriptionDigest,
    });
    expect(metaSub).not.toHaveProperty('envKey');
  });
});
