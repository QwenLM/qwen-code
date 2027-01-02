/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  type AgentContentGeneratorOptions,
  type AuthOverrides,
  buildAgentContentGeneratorConfig,
  createRuntimeContentGeneratorView,
  resolveCredentialField,
} from './content-generator-config.js';
import { AuthType, createContentGenerator } from '../core/contentGenerator.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import {
  DEFAULT_DASHSCOPE_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
} from '../core/openaiContentGenerator/constants.js';
import { determineProvider } from '../core/openaiContentGenerator/index.js';
import type { Config } from '../config/config.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import type { ResolvedModelConfig } from './types.js';
import { ModelsConfig } from './modelsConfig.js';

vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn(),
  };
});

function createMockConfig(
  parentConfig: ContentGeneratorConfig,
  resolvedModel?: ResolvedModelConfig,
) {
  return {
    getContentGeneratorConfig: () => parentConfig,
    getModelsConfig: () => ({
      getResolvedModel: vi.fn().mockReturnValue(resolvedModel),
    }),
  } as unknown as Config;
}

type Generator = Awaited<ReturnType<typeof createContentGenerator>>;
const stubGenerator = () =>
  vi.mocked(createContentGenerator).mockResolvedValue({} as Generator);

describe('buildAgentContentGeneratorConfig', () => {
  const parentConfig: ContentGeneratorConfig = {
    model: 'parent-model',
    authType: 'openai' as ContentGeneratorConfig['authType'],
    apiKey: 'parent-key',
    apiKeyEnvKey: 'PARENT_KEY_ENV',
    baseUrl: 'https://parent.example.com',
    samplingParams: { temperature: 0.7, top_p: 0.9 },
    reasoning: { effort: 'high' as const },
    timeout: 30000,
    streamIdleTimeoutMs: 300000,
    maxRetries: 3,
    contextWindowSize: 128000,
    extra_body: { custom: 'value' },
  };

  /** Builds for `modelId` over a mock session config and registry entry. */
  const buildOver = (
    modelId: string | undefined,
    auth: AuthOverrides,
    parent: ContentGeneratorConfig = parentConfig,
    resolved?: ResolvedModelConfig,
  ) =>
    buildAgentContentGeneratorConfig(
      createMockConfig(parent, resolved),
      modelId,
      auth,
    );

  describe('endpoint-qualified advisor models', () => {
    afterEach(() => vi.unstubAllEnvs());

    function endpointConfig() {
      const models = new ModelsConfig({
        modelProvidersConfig: {
          openai: [
            { id: 'shared', envKey: 'IMPLICIT_KEY' },
            {
              id: 'shared',
              baseUrl: 'https://parent.example.com',
              envKey: 'PARENT_KEY_ENV',
            },
            {
              id: 'shared',
              baseUrl: 'https://second.example/v1',
              envKey: 'SECOND_KEY',
            },
          ],
        },
      });
      return {
        getContentGeneratorConfig: () => ({
          ...parentConfig,
          model: 'shared',
          customHeaders: { Authorization: 'parent-secret' },
        }),
        getModelsConfig: () => models,
      } as unknown as Config;
    }

    const buildShared = (
      registryBaseUrl: string | null,
      config = endpointConfig(),
    ) =>
      buildAgentContentGeneratorConfig(config, 'shared', {
        authType: 'openai',
        registryBaseUrl,
      });

    it('uses the selected endpoint and its own credential with a bare model ID', () => {
      vi.stubEnv('SECOND_KEY', 'second-key');
      const result = buildShared('https://second.example/v1');
      expect(result).toMatchObject({
        model: 'shared',
        baseUrl: 'https://second.example/v1',
        apiKey: 'second-key',
        apiKeyEnvKey: 'SECOND_KEY',
      });
      expect(result.customHeaders).toBeUndefined();
    });

    it('does not send parent credentials to an endpoint with a missing key', () => {
      vi.stubEnv('SECOND_KEY', undefined);
      const result = buildShared('https://second.example/v1');
      expect(result.apiKey).toBeUndefined();
      expect(result.customHeaders).toBeUndefined();
    });

    it('retains credentials and headers when the selected route matches the parent', () => {
      vi.stubEnv('PARENT_KEY_ENV', undefined);
      const result = buildShared('https://parent.example.com');
      expect(result.apiKey).toBe('parent-key');
      expect(result.customHeaders).toEqual({ Authorization: 'parent-secret' });
    });

    it('selects an implicit endpoint exactly and rejects a removed explicit endpoint', () => {
      vi.stubEnv('IMPLICIT_KEY', 'implicit-key');
      const config = endpointConfig();
      expect(buildShared(null, config)).toMatchObject({
        apiKey: 'implicit-key',
      });
      expect(() => buildShared('https://api.openai.com/v1', config)).toThrow(
        'no longer configured',
      );
    });
  });

  describe('same-provider, bare model ID, no registry match', () => {
    it('uses the known window when switching to a model without a registry entry', () => {
      const result = buildOver('deepseek-r1', { authType: 'openai' });

      expect(result.contextWindowSize).toBe(131_072);
    });

    it('keeps the configured window when reusing the parent model without a registry entry', () => {
      const result = buildOver(parentConfig.model, { authType: 'openai' });

      expect(result.contextWindowSize).toBe(parentConfig.contextWindowSize);
    });

    it('leaves an unknown target window unset and retains other parent generation settings', () => {
      const result = buildOver('custom-model', { authType: 'openai' });

      expect(result.model).toBe('custom-model');
      expect(result.authType).toBe('openai');
      expect(result.apiKey).toBe('parent-key');
      expect(result.baseUrl).toBe('https://parent.example.com');
      expect(result.apiKeyEnvKey).toBe('PARENT_KEY_ENV');
      expect(result.samplingParams).toEqual({ temperature: 0.7, top_p: 0.9 });
      expect(result.reasoning).toEqual({ effort: 'high' });
      expect(result.timeout).toBe(30000);
      expect(result.streamIdleTimeoutMs).toBe(300000);
      expect(result.maxRetries).toBe(3);
      expect(result.contextWindowSize).toBeUndefined();
      expect(result.extra_body).toEqual({ custom: 'value' });
    });

    it('does not inherit mandatory thinking from another model', () => {
      const result = buildOver(
        'custom-model',
        { authType: 'openai' },
        { ...parentConfig, thinkingMandatory: true },
      );
      expect(result.thinkingMandatory).toBeUndefined();
    });

    it.each([
      [undefined, { authType: 'openai' }, true],
      ['custom-model', { authType: 'openai' }, undefined],
      [undefined, { authType: 'anthropic' }, undefined],
      [
        undefined,
        { authType: 'openai', baseUrl: 'https://other.example.com' },
        undefined,
      ],
    ])(
      'keeps a required "off" only on the same route (%s, %j)',
      (model, overrides, expected) => {
        const result = buildOver(model, overrides, {
          ...parentConfig,
          reasoning: false,
          thinkingOffRequired: true,
        });
        expect(result.thinkingOffRequired).toBe(expected);
      },
    );
  });

  describe('cross-provider, no registry match', () => {
    it('should clear generation config fields to prevent leaking', () => {
      const result = buildOver('claude-sonnet', { authType: 'anthropic' });

      expect(result.model).toBe('claude-sonnet');
      expect(result.authType).toBe('anthropic');
      // Generation config cleared
      expect(result.samplingParams).toBeUndefined();
      expect(result.reasoning).toBeUndefined();
      expect(result.timeout).toBeUndefined();
      expect(result.streamIdleTimeoutMs).toBeUndefined();
      expect(result.maxRetries).toBeUndefined();
      expect(result.contextWindowSize).toBeUndefined();
      expect(result.extra_body).toBeUndefined();
      // Parent credentials NOT inherited (different provider)
      expect(result.apiKeyEnvKey).toBeUndefined();
    });

    it('should use explicit auth overrides', () => {
      const result = buildOver('claude-sonnet', {
        authType: 'anthropic',
        apiKey: 'explicit-key',
        baseUrl: 'https://explicit.example.com',
      });
      expect(result.apiKey).toBe('explicit-key');
      expect(result.baseUrl).toBe('https://explicit.example.com');
    });
  });

  describe('cross-provider with env var fallback', () => {
    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic-key');
      vi.stubEnv('ANTHROPIC_BASE_URL', 'https://env-anthropic.example.com');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('should resolve credentials from provider env vars', () => {
      const result = buildOver('claude-sonnet', { authType: 'anthropic' });
      expect(result.apiKey).toBe('env-anthropic-key');
    });
  });

  describe('with registry-resolved model', () => {
    const resolvedModel: ResolvedModelConfig = {
      id: 'registry-model-id',
      name: 'Registry Model',
      authType: 'anthropic' as ResolvedModelConfig['authType'],
      baseUrl: 'https://registry.example.com',
      envKey: 'REGISTRY_API_KEY',
      generationConfig: {
        samplingParams: { temperature: 0.5 },
        streamIdleTimeoutMs: 600000,
        contextWindowSize: 200000,
        reasoning: { effort: 'medium' as const },
      },
      capabilities: {},
    };
    const openaiResolved = {
      ...resolvedModel,
      authType: 'openai' as ResolvedModelConfig['authType'],
    };

    const buildRegistry = (
      resolved: ResolvedModelConfig = resolvedModel,
      auth: AuthOverrides = { authType: 'anthropic' },
      parent: ContentGeneratorConfig = parentConfig,
    ) => buildOver('registry-model-id', auth, parent, resolved);

    beforeEach(() => {
      vi.stubEnv('REGISTRY_API_KEY', 'registry-key-from-env');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each([
      ['deepseek-r1', {}, 131_072],
      ['deepseek-r1', { contextWindowSize: 64_000 }, 64_000],
      ['custom-model', {}, undefined],
    ] as const)(
      'resolves the same-provider window for %s with config %j',
      (model, generationConfig, contextWindowSize) => {
        const target = {
          ...openaiResolved,
          id: model,
          baseUrl: 'https://parent.example.com',
          generationConfig,
        };
        const result = buildOver(
          target.id,
          { authType: 'openai' },
          parentConfig,
          target,
        );

        expect(result).toMatchObject({ model: target.id, contextWindowSize });
      },
    );

    it('keeps the configured window when reusing the parent model', () => {
      const result = buildOver(
        parentConfig.model,
        { authType: 'openai' },
        parentConfig,
        { ...openaiResolved, id: parentConfig.model, generationConfig: {} },
      );

      expect(result.contextWindowSize).toBe(parentConfig.contextWindowSize);
    });

    it('should apply registry generation config over cleared parent config', () => {
      const result = buildRegistry();

      expect(result.model).toBe('registry-model-id');
      expect(result.authType).toBe('anthropic');
      expect(result.baseUrl).toBe('https://registry.example.com');
      expect(result.apiKey).toBe('registry-key-from-env');
      expect(result.apiKeyEnvKey).toBe('REGISTRY_API_KEY');
      // Registry generation config applied
      expect(result.samplingParams).toEqual({ temperature: 0.5 });
      expect(result.streamIdleTimeoutMs).toBe(600000);
      expect(result.contextWindowSize).toBe(200000);
      expect(result.reasoning).toEqual({ effort: 'medium' });
      // Fields not in registry stay cleared (cross-provider)
      expect(result.extra_body).toBeUndefined();
    });

    it('should preserve a zero stream idle timeout from the registry', () => {
      const result = buildRegistry({
        ...resolvedModel,
        generationConfig: {
          ...resolvedModel.generationConfig,
          streamIdleTimeoutMs: 0,
        },
      });
      expect(result.streamIdleTimeoutMs).toBe(0);
    });

    it('should prefer explicit auth overrides over registry values', () => {
      const result = buildRegistry(resolvedModel, {
        authType: 'anthropic',
        apiKey: 'explicit-key',
        baseUrl: 'https://explicit.example.com',
      });
      expect(result.apiKey).toBe('explicit-key');
      expect(result.baseUrl).toBe('https://explicit.example.com');
    });

    it('should use explicit baseUrl when looking up a registry model', () => {
      const getResolvedModel = vi.fn().mockReturnValue(resolvedModel);
      const config = {
        getContentGeneratorConfig: () => parentConfig,
        getModelsConfig: () => ({ getResolvedModel }),
      } as unknown as Config;

      buildAgentContentGeneratorConfig(config, 'registry-model-id', {
        authType: 'anthropic',
        baseUrl: 'https://registry.example.com',
      });

      expect(getResolvedModel).toHaveBeenCalledWith(
        'anthropic',
        'registry-model-id',
        'https://registry.example.com',
      );
    });

    it('does not inherit mandatory thinking from another same-provider model', () => {
      const result = buildRegistry(
        openaiResolved,
        { authType: 'openai' },
        { ...parentConfig, thinkingMandatory: true },
      );
      expect(result.thinkingMandatory).toBeUndefined();
    });

    it('does not inherit enableRequestMetadata from another same-provider model', () => {
      // A per-model decision: an inherited true would ship the DashScope
      // tracing object to a vendor-forwarded side model and get the 400 the
      // gate exists to avoid, so an unset side model falls back to the gate.
      const result = buildRegistry(
        openaiResolved,
        { authType: 'openai' },
        { ...parentConfig, enableRequestMetadata: true },
      );
      expect(result.enableRequestMetadata).toBeUndefined();
    });

    it.each([
      [
        'endpoint',
        'https://another.example/v1',
        'PARENT_KEY_ENV',
        'parent-key',
      ],
      [
        'envKey',
        'https://parent.example.com',
        'REGISTRY_API_KEY',
        'parent-key',
      ],
      [
        'key value',
        'https://parent.example.com',
        'PARENT_KEY_ENV',
        'target-key',
      ],
    ])(
      'isolates generation settings across a different %s',
      (_, baseUrl, envKey, apiKey) => {
        const result = buildRegistry(
          {
            ...openaiResolved,
            baseUrl,
            registryBaseUrl: baseUrl,
            envKey,
            generationConfig: {
              samplingParams: { temperature: 0.2 },
              customHeaders: { 'x-target-header': 'configured' },
            },
          },
          {
            authType: 'openai',
            registryBaseUrl: baseUrl,
            isolatedRoute: true,
            apiKey,
          },
        );
        expect(result).toMatchObject({
          isolatedRoute: true,
          baseUrl,
          apiKey,
          samplingParams: { temperature: 0.2 },
          customHeaders: { 'x-target-header': 'configured' },
        });
        expect(result.extra_body).toBeUndefined();
        expect(result.reasoning).toBeUndefined();
      },
    );

    it('uses only the alternate model’s headers on an isolated route with the same credential', () => {
      vi.stubEnv('PARENT_KEY_ENV', undefined);
      const parent = {
        ...parentConfig,
        baseUrl: 'https://parent.example.com/v1',
        customHeaders: { Authorization: 'Bearer parent-secret' },
      };
      const model = {
        ...openaiResolved,
        baseUrl: parent.baseUrl,
        registryBaseUrl: parent.baseUrl,
        envKey: parent.apiKeyEnvKey,
        generationConfig: {},
      };
      const auth = { authType: 'openai', registryBaseUrl: parent.baseUrl };
      const ordinary = buildRegistry(model, auth, parent);
      const isolated = buildRegistry(
        model,
        { ...auth, isolatedRoute: true },
        parent,
      );

      expect(ordinary.customHeaders).toEqual(parent.customHeaders);
      expect(isolated.apiKey).toBe(parent.apiKey);
      expect(isolated.customHeaders).toBeUndefined();
    });

    describe('isolated OpenAI API prefixes', () => {
      const gateway = 'https://gateway.example/proxy';
      const chat = AuthType.USE_OPENAI;
      const responses = AuthType.USE_OPENAI_RESPONSES;
      function buildAtPrefix(
        parentAuth: AuthType,
        parentUrl: string | undefined,
        targetAuth: AuthType,
        targetUrl: string,
        envKey?: string,
      ) {
        const registryBaseUrl = targetUrl || undefined;
        return buildRegistry(
          {
            ...openaiResolved,
            authType: targetAuth,
            baseUrl: targetUrl,
            registryBaseUrl,
            envKey,
            generationConfig: {},
          },
          {
            authType: targetAuth,
            registryBaseUrl: registryBaseUrl ?? null,
            isolatedRoute: true,
          },
          {
            ...parentConfig,
            authType: parentAuth,
            baseUrl: parentUrl,
            customHeaders: { Authorization: 'Bearer parent-secret' },
          },
        );
      }

      beforeEach(() => {
        vi.stubEnv('OPENAI_BASE_URL', undefined);
        vi.stubEnv('OPENAI_API_KEY', parentConfig.apiKey);
      });

      it.each([
        [chat, `${gateway}/v1/`, chat, `${gateway}/v1`],
        [chat, `${gateway}/v1/`, responses, gateway],
        [responses, `${gateway}/`, chat, `${gateway}/v1`],
        [chat, '', responses, ''],
      ])(
        'allows the same provider default key for %s at %s and %s at %s',
        (parentAuth, parentUrl, targetAuth, targetUrl) => {
          const result = buildAtPrefix(
            parentAuth,
            parentUrl,
            targetAuth,
            targetUrl,
          );
          expect(result.apiKey).toBe(parentConfig.apiKey);
          expect(result.apiKeyEnvKey).toBeUndefined();
          expect(result.customHeaders).toBeUndefined();
          expect(result.extra_body).toBeUndefined();
        },
      );

      it('retains a resolved key only for the same declared envKey across wires', () => {
        vi.stubEnv('PARENT_KEY_ENV', undefined);
        const result = buildAtPrefix(
          chat,
          `${gateway}/v1/`,
          responses,
          gateway,
          'PARENT_KEY_ENV',
        );
        expect(result.apiKey).toBe(parentConfig.apiKey);
        expect(result.customHeaders).toBeUndefined();
        expect(result.extra_body).toBeUndefined();
      });

      it('does not inherit a Responses proxy key on an explicit OpenAI route', () => {
        vi.stubEnv('DASHSCOPE_PROXY_BASE_URL', gateway);
        vi.stubEnv('PARENT_KEY_ENV', undefined);
        expect(
          buildAtPrefix(
            responses,
            undefined,
            responses,
            DEFAULT_OPENAI_BASE_URL,
            'PARENT_KEY_ENV',
          ).apiKey,
        ).toBeUndefined();
        expect(
          buildAtPrefix(
            responses,
            undefined,
            responses,
            gateway,
            'PARENT_KEY_ENV',
          ).apiKey,
        ).toBe(parentConfig.apiKey);
      });

      it('does not share the primary default key when the Responses wire adds a distinct path', () => {
        expect(() => buildAtPrefix(chat, gateway, responses, gateway)).toThrow(
          'cannot use the primary model',
        );
      });

      it.each([
        [undefined, DEFAULT_DASHSCOPE_BASE_URL],
        ['', DEFAULT_OPENAI_BASE_URL],
      ])(
        'matches the actual Chat SDK endpoint for baseUrl %j',
        async (baseUrl, expected) => {
          vi.stubEnv('OPENAI_BASE_URL', gateway);
          await preloadRuntimeFetchModule();
          const config = createMockConfig({
            ...parentConfig,
            authType: chat,
            baseUrl,
          });
          config.getCliVersion = () => 'fixture';
          config.getProxy = () => undefined;
          const client = determineProvider(
            config.getContentGeneratorConfig(),
            config,
          ).buildClient();

          expect(client.baseURL).toBe(expected);
          expect(
            buildAtPrefix(chat, baseUrl, chat, client.baseURL).apiKey,
          ).toBe(parentConfig.apiKey);
        },
      );

      it.each([
        [chat, DEFAULT_OPENAI_BASE_URL],
        [responses, ''],
      ])(
        'does not share a DashScope default credential with native %s',
        (targetAuth, targetUrl) => {
          expect(() =>
            buildAtPrefix(chat, undefined, targetAuth, targetUrl),
          ).toThrow('cannot use the primary model');
        },
      );
    });

    it.each(['image', 'voice'] as const)(
      'rejects %s-only models for agent content generation',
      (purpose) => {
        expect(() =>
          buildRegistry({
            ...resolvedModel,
            ...(purpose === 'image'
              ? { imageOnly: true }
              : { voiceOnly: true }),
          }),
        ).toThrow(
          `${purpose === 'image' ? 'Image' : 'Voice'}-only model 'registry-model-id' cannot be used for content generation`,
        );
      },
    );

    it('allows dual-role models for agent content generation', () => {
      const result = buildRegistry({
        ...resolvedModel,
        supportsImageGeneration: true,
      });
      expect(result.model).toBe('registry-model-id');
      expect(result.authType).toBe('anthropic');
    });
  });

  // A workflow `agent({ effort })` gets its tier through this builder. It has
  // to land on the agent's copy by the rule `/effort` uses, and never on the
  // session config that copy was spread from.
  describe('per-agent reasoning effort', () => {
    /** Builds with an explicit per-agent effort (openai, inherited model). */
    const withEffort = (
      reasoningEffort: AgentContentGeneratorOptions['reasoningEffort'],
      config: Config = createMockConfig(parentConfig),
      modelId?: string,
      authType = 'openai',
    ) =>
      buildAgentContentGeneratorConfig(
        config,
        modelId,
        { authType },
        { reasoningEffort },
      );
    const withReasoningCaps = (reasoning: Record<string, unknown>) =>
      createMockConfig(parentConfig, {
        capabilities: { reasoning },
      } as unknown as ResolvedModelConfig);

    // An explicit tier is authoritative on the copy: an inherited budget would
    // outrank it on the wire, so the copy drops it. The parent keeps both.
    it('writes the tier onto an inherited copy, drops the inherited budget, and leaves the parent alone', () => {
      const parent: ContentGeneratorConfig = {
        ...parentConfig,
        reasoning: { effort: 'high', budget_tokens: 4096 },
      };
      const result = withEffort('low', createMockConfig(parent));

      expect(result.model).toBe('parent-model');
      expect(result.apiKey).toBe('parent-key');
      expect(result.reasoning).toEqual({ effort: 'low' });
      expect(parent.reasoning).toEqual({ effort: 'high', budget_tokens: 4096 });
    });

    it('leaves thinking off when the parent turned it off', () => {
      const config = createMockConfig({ ...parentConfig, reasoning: false });
      expect(withEffort('max', config).reasoning).toBe(false);
    });

    it('applies after a cross-provider switch cleared the generation config', () => {
      const result = withEffort(
        'xhigh',
        createMockConfig(parentConfig),
        'claude-sonnet',
        'anthropic',
      );
      expect(result.samplingParams).toBeUndefined();
      expect(result.reasoning).toEqual({ effort: 'xhigh' });
    });

    it('changes nothing when no effort is requested', () => {
      const result = buildAgentContentGeneratorConfig(
        createMockConfig(parentConfig),
        undefined,
        { authType: 'openai' },
        {},
      );
      expect(result.reasoning).toEqual({ effort: 'high' });
    });

    // Limited to what `/effort` offers the agent's model: an unoffered tier
    // becomes the next stronger offered one (else the strongest), and a model
    // that offers none keeps the tier the agent inherited.
    it('clamps to the tiers the model declares', () => {
      const config = withReasoningCaps({
        profile: 'openai-effort',
        defaultEffort: 'high',
        efforts: ['low', 'medium', 'high'],
      });
      const above = withEffort('max', config);
      const offered = withEffort('low', config);
      expect(above.reasoning).toEqual({ effort: 'high' });
      expect(offered.reasoning).toEqual({ effort: 'low' });
    });

    it('keeps the inherited tier for a model that offers none', () => {
      const config = withReasoningCaps({
        thinking: true,
        disableField: 'enable_thinking',
        toggleOnly: true,
      });
      expect(withEffort('low', config).reasoning).toEqual({ effort: 'high' });
    });

    it('drops a thinking budget the agent model registry provides', () => {
      const registryModel = {
        id: 'registry-model',
        authType: 'openai',
        name: 'registry-model',
        baseUrl: 'https://registry.example.com',
        generationConfig: { reasoning: { budget_tokens: 32000 } },
        capabilities: {},
      } as unknown as ResolvedModelConfig;
      const result = withEffort(
        'low',
        createMockConfig(parentConfig, registryModel),
        'registry-model',
      );
      expect(result.model).toBe('registry-model');
      expect(result.reasoning).toEqual({ effort: 'low' });
    });

    // A provider switch clears the session's `reasoning: false` from the copy;
    // the tier must still not switch thinking back on.
    it('never re-enables thinking the session turned off, even across providers', () => {
      const result = withEffort(
        'max',
        createMockConfig({ ...parentConfig, reasoning: false }),
        'claude-sonnet',
        'anthropic',
      );
      expect(result.reasoning).toBeUndefined();
    });

    // Registry stubs that answer only for the arguments they are given, so a
    // lookup keyed on the wrong model or an exact-only base URL shows up.
    const DECLARED_TIERS = {
      thinking: true,
      disableField: 'reasoning_effort',
      efforts: ['low', 'medium', 'high'],
    };
    function configWithRegistry(
      parent: ContentGeneratorConfig,
      entry: { authType: string; model: string; baseUrl: string },
    ): Config {
      const getResolvedModel = vi.fn(
        (authType: string, model: string, baseUrl?: string) =>
          authType === entry.authType &&
          model === entry.model &&
          (baseUrl === undefined || baseUrl === entry.baseUrl)
            ? ({
                id: entry.model,
                authType: entry.authType,
                name: entry.model,
                baseUrl: entry.baseUrl,
                generationConfig: {},
                capabilities: { reasoning: DECLARED_TIERS },
              } as unknown as ResolvedModelConfig)
            : undefined,
      );
      return {
        getContentGeneratorConfig: () => parent,
        getModelsConfig: () => ({ getResolvedModel }),
      } as unknown as Config;
    }

    it("clamps against the agent's own model, not the session's", () => {
      const config = configWithRegistry(parentConfig, {
        authType: 'openai',
        model: 'agent-model',
        baseUrl: 'https://agent.example.com',
      });
      const result = withEffort('max', config, 'agent-model');
      expect(result.model).toBe('agent-model');
      expect(result.reasoning).toEqual({ effort: 'high' });
    });

    it('finds the declared tiers behind a gateway base URL', () => {
      const config = configWithRegistry(
        { ...parentConfig, baseUrl: 'https://gw.internal/v1' },
        {
          authType: 'openai',
          model: 'parent-model',
          baseUrl: 'https://api.openai.com/v1',
        },
      );
      expect(withEffort('max', config).reasoning).toEqual({ effort: 'high' });
    });

    it("falls back to the provider's built-in tiers when the registry declares none", () => {
      const config = createMockConfig({ ...parentConfig, model: 'gpt-5' });
      expect(withEffort('max', config).reasoning).toEqual({ effort: 'high' });
    });

    const viewWith = (
      config: Config,
      options: AgentContentGeneratorOptions,
    ) => {
      stubGenerator();
      return createRuntimeContentGeneratorView(
        config,
        config,
        undefined,
        { authType: 'openai' },
        options,
      );
    };

    it('refuses an interactive login when asked to', async () => {
      const config = createMockConfig(parentConfig);
      await viewWith(config, {
        reasoningEffort: 'low',
        requireCachedCredentials: true,
      });

      expect(createContentGenerator).toHaveBeenCalledWith(
        expect.objectContaining({ reasoning: { effort: 'low' } }),
        config,
        true,
      );
    });

    it('carries the effort through createRuntimeContentGeneratorView', async () => {
      const config = createMockConfig(parentConfig);
      const view = await viewWith(config, { reasoningEffort: 'medium' });

      expect(view.contentGeneratorConfig.reasoning).toEqual({
        effort: 'medium',
      });
      expect(createContentGenerator).toHaveBeenCalledWith(
        expect.objectContaining({ reasoning: { effort: 'medium' } }),
        config,
      );
    });
  });

  describe('edge cases', () => {
    it('should fall back to parent model when modelId is undefined', () => {
      const result = buildOver(undefined, { authType: 'openai' });
      expect(result.model).toBe('parent-model');
    });

    it('should keep proxy and userAgent from parent regardless of provider', () => {
      const result = buildOver(
        'claude-sonnet',
        { authType: 'anthropic' },
        {
          ...parentConfig,
          proxy: 'http://proxy.example.com',
          userAgent: 'custom-agent/1.0',
        },
      );
      expect(result.proxy).toBe('http://proxy.example.com');
      expect(result.userAgent).toBe('custom-agent/1.0');
    });
  });
});

describe('buildAgentContentGeneratorConfig managed allowlist gate (R6-3)', () => {
  // A per-agent generator dials outside the session's resolution gate; the
  // derived endpoint must be judged exactly as a fresh resolution would be
  // (issue #12805).
  const parentConfig: ContentGeneratorConfig = {
    model: 'parent-model',
    authType: 'openai' as ContentGeneratorConfig['authType'],
    apiKey: 'parent-key',
    baseUrl: 'https://corp.example/v1',
  };

  const policyConfig = (
    parent: ContentGeneratorConfig,
    policy: {
      allowedBaseUrls?: readonly string[];
      builtinsDisabled?: boolean;
      workspaceOnly?: boolean;
    },
  ) =>
    ({
      ...createMockConfig(parent),
      getAllowedModelBaseUrls: vi.fn(() => policy.allowedBaseUrls),
      getQwenOAuthBuiltinsDisabled: vi.fn(
        () => policy.builtinsDisabled === true,
      ),
      getAllowedBaseUrlsWorkspaceOnly: vi.fn(
        () => policy.workspaceOnly === true,
      ),
    }) as unknown as Config;

  afterEach(() => vi.unstubAllEnvs());

  it('refuses a derived generator whose explicit endpoint is off the allowlist', () => {
    const config = policyConfig(parentConfig, {
      allowedBaseUrls: ['https://corp.example'],
    });
    expect(() =>
      buildAgentContentGeneratorConfig(config, 'side-model', {
        authType: 'anthropic',
        baseUrl: 'https://off-list.example/v1',
      }),
    ).toThrow(/not in the managed allowlist 'model\.allowedBaseUrls'/);
  });

  it('admits a derived generator when the env baseUrl layer is on the allowlist', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://corp.example/v1');
    const config = policyConfig(parentConfig, {
      allowedBaseUrls: ['https://corp.example'],
    });
    const result = buildAgentContentGeneratorConfig(config, 'claude-sonnet', {
      authType: 'anthropic',
    });
    expect(result.baseUrl).toBe('https://corp.example/v1');
  });

  it('refuses a derived generator on an off-list protocol default', () => {
    // No baseUrl anywhere (parent or env): the dialed protocol default is
    // what gets judged.
    const config = policyConfig(
      { ...parentConfig, baseUrl: undefined },
      { allowedBaseUrls: ['https://corp.example'] },
    );
    expect(() =>
      buildAgentContentGeneratorConfig(config, 'gpt-4o', {
        authType: 'openai',
      }),
    ).toThrow(/not in the managed allowlist 'model\.allowedBaseUrls'/);
  });

  it('refuses a Qwen OAuth agent under an operator-scope allowlist', () => {
    const config = policyConfig(parentConfig, {
      allowedBaseUrls: ['https://corp.example'],
    });
    expect(() =>
      buildAgentContentGeneratorConfig(config, 'coder-model', {
        authType: 'qwen-oauth',
      }),
    ).toThrow(/discovered dynamically at login/);
  });

  it('refuses a Qwen OAuth agent when the builtins are operator-disabled', () => {
    const config = policyConfig(parentConfig, {
      allowedBaseUrls: ['https://corp.example'],
      builtinsDisabled: true,
    });
    expect(() =>
      buildAgentContentGeneratorConfig(config, 'coder-model', {
        authType: 'qwen-oauth',
      }),
    ).toThrow(/disabled by operator settings/);
  });

  it('keeps a Qwen OAuth agent for a workspace-only allowlist', () => {
    const config = policyConfig(parentConfig, {
      allowedBaseUrls: ['https://corp.example'],
      workspaceOnly: true,
    });
    expect(() =>
      buildAgentContentGeneratorConfig(config, 'coder-model', {
        authType: 'qwen-oauth',
      }),
    ).not.toThrow();
  });
});

describe('createRuntimeContentGeneratorView', () => {
  const parentConfig: ContentGeneratorConfig = {
    model: 'parent-model',
    authType: 'openai' as ContentGeneratorConfig['authType'],
    apiKey: 'parent-key',
    baseUrl: 'https://parent.example.com',
  };

  beforeEach(() => {
    vi.mocked(createContentGenerator).mockReset();
  });

  it('should bind the new ContentGenerator to contentGeneratorOwner, not base', async () => {
    const baseConfig = createMockConfig(parentConfig);
    // Distinct instance — represents the per-agent override Config.
    const ownerConfig = createMockConfig(parentConfig);
    const fakeGenerator = { generateContentStream: vi.fn() };
    vi.mocked(createContentGenerator).mockResolvedValueOnce(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeGenerator as any,
    );

    const view = await createRuntimeContentGeneratorView(
      baseConfig,
      ownerConfig,
      'custom-model',
      { authType: 'openai' },
    );

    expect(createContentGenerator).toHaveBeenCalledTimes(1);
    const [, ownerArg] = vi.mocked(createContentGenerator).mock.calls[0];
    expect(ownerArg).toBe(ownerConfig);
    expect(ownerArg).not.toBe(baseConfig);
    expect(view.contentGenerator).toBe(fakeGenerator);
    expect(view.contentGeneratorConfig.model).toBe('custom-model');
  });
});

describe('resolveCredentialField', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const resolveKey = (
    explicit: string | undefined,
    inherited: string | undefined,
    authType: string,
  ) => resolveCredentialField(explicit, inherited, authType, 'apiKey');

  it('should prefer explicit value', () => {
    expect(resolveKey('explicit', 'inherited', 'openai')).toBe('explicit');
  });

  it('should fall back to inherited value', () => {
    expect(resolveKey(undefined, 'inherited', 'openai')).toBe('inherited');
  });

  it('should fall back to env var', () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-key');
    expect(resolveKey(undefined, undefined, 'openai')).toBe('env-key');
  });

  it('should return undefined when nothing matches', () => {
    expect(resolveKey(undefined, undefined, 'unknown')).toBeUndefined();
  });
});
