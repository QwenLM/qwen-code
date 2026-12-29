/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { DAEMON_TURN_MODEL_OVERRIDE_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { describe, expect, it, vi } from 'vitest';
import { runRestrictedTurn } from './tool-ceiling.js';
import {
  classifyRestrictedTurnFailure,
  createTurnModelFailFastGuard,
  extractTrustedTurnModelOverride,
  parseTurnModelOverride,
  runWithOptionalTurnModelOverride,
  withSessionTurnModelOverride,
  type TurnModelOverrideDeps,
} from './turn-model-override.js';

function createFakeConfig(initial?: {
  authType?: AuthType;
  model?: string;
  baseUrl?: string;
  reasoningEffort?: ReasoningEffort;
  generation?: Partial<ContentGeneratorConfig>;
  models?: Array<{
    id: string;
    authType: AuthType;
    baseUrl?: string;
    label?: string;
    supportedEfforts?: ReasoningEffort[];
    reasoningDisabled?: boolean;
  }>;
}) {
  const models = initial?.models ?? [
    {
      id: 'claude-opus',
      authType: AuthType.USE_ANTHROPIC,
      baseUrl: 'https://api.anthropic.com',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'qwen-flash',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://flash-a.example/v1',
      supportedEfforts: ['low', 'medium'],
    },
    {
      id: 'no-think-flash',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://flash-b.example/v1',
      reasoningDisabled: true,
    },
  ];
  let currentAuth = initial?.authType ?? AuthType.USE_ANTHROPIC;
  let currentModel = initial?.model ?? 'claude-opus';
  let currentBaseUrl = initial?.baseUrl ?? 'https://api.anthropic.com';
  let currentEffort: ReasoningEffort | undefined =
    initial?.reasoningEffort ?? 'xhigh';
  const generation: ContentGeneratorConfig = {
    model: currentModel,
    authType: currentAuth,
    reasoning: currentEffort ? { effort: currentEffort } : undefined,
    extra_body: { keep: 'user-value' },
    samplingParams: { temperature: 0.2 },
    ...initial?.generation,
  };
  const rebuildable: Partial<ContentGeneratorConfig> = {
    reasoning: generation.reasoning ? { ...generation.reasoning } : undefined,
  };
  let genSources: Record<string, unknown> = { reasoning: 'user' };
  let modelSources: Record<string, unknown> = { reasoning: 'user' };

  const switchCalls: Array<{
    authType: AuthType;
    modelId: string;
    options?: Record<string, unknown>;
  }> = [];

  const findEntry = (auth: AuthType, id: string, baseUrl?: string) =>
    models.find(
      (m) =>
        m.authType === auth &&
        m.id === id &&
        (baseUrl === undefined || m.baseUrl === baseUrl),
    );

  const config = {
    getSessionId: () => 'session-test-id',
    getAllConfiguredModels: () =>
      models.map((m) => ({
        id: m.id,
        authType: m.authType,
        baseUrl: m.baseUrl,
        name: m.label ?? m.id,
        label: m.label ?? m.id,
        generationConfig: m.reasoningDisabled ? { reasoning: false } : {},
      })),
    getAuthType: () => currentAuth,
    getModel: () => currentModel,
    getActiveRuntimeModelSnapshot: () => ({ id: currentModel }),
    getCurrentModelRegistryBaseUrl: () => currentBaseUrl,
    getContentGeneratorConfig: () => generation,
    getContentGeneratorConfigSources: () => genSources,
    getModelsConfig: () => ({
      getGenerationConfig: () => rebuildable,
      getGenerationConfigSources: () => modelSources,
    }),
    getReasoningEffort: () => currentEffort,
    setReasoningEffort: (effort: ReasoningEffort | undefined) => {
      currentEffort = effort;
    },
    switchModel: vi.fn(
      async (
        authType: AuthType,
        modelId: string,
        options?: { baseUrl?: string },
      ) => {
        switchCalls.push({ authType, modelId, options });
        const found = findEntry(authType, modelId, options?.baseUrl);
        if (!found) {
          throw new Error(
            `Model '${modelId}' not found for authType '${authType}'`,
          );
        }
        currentAuth = found.authType;
        currentModel = found.id;
        currentBaseUrl = found.baseUrl ?? '';
        generation.model = found.id;
        generation.authType = found.authType;
        generation.reasoning = found.reasoningDisabled ? false : {};
        // Simulate Config.switchModel replacing source maps with fresh objects.
        genSources = {};
        modelSources = {};
      },
    ),
  };

  const deps: TurnModelOverrideDeps = {
    config: config as unknown as Config,
    getDefaultReasoningConfig: () => undefined,
    getModelReasoningConfiguration: (cfg) => {
      const m = findEntry(
        cfg.getAuthType()!,
        cfg.getModel(),
        cfg.getCurrentModelRegistryBaseUrl() ?? undefined,
      );
      if (!m || m.reasoningDisabled) return undefined;
      return {
        thinking: true,
        canDisable: false,
        disableField: 'reasoning_effort',
        efforts: m.supportedEfforts ?? ['low', 'medium'],
        defaultEffort: 'medium',
      };
    },
    resolveReasoningForModel: (cfg) => {
      const m = findEntry(
        cfg.getAuthType()!,
        cfg.getModel(),
        cfg.getCurrentModelRegistryBaseUrl() ?? undefined,
      );
      if (!m || m.reasoningDisabled) return undefined;
      return {
        thinking: true,
        canDisable: false,
        disableField: 'reasoning_effort',
        efforts: m.supportedEfforts ?? ['low', 'medium'],
        defaultEffort: 'medium',
      };
    },
    buildConfigOptions: (cfg): SessionConfigOption[] => {
      const m = findEntry(
        cfg.getAuthType()!,
        cfg.getModel(),
        cfg.getCurrentModelRegistryBaseUrl() ?? undefined,
      );
      if (!m || m.reasoningDisabled) return [];
      const tiers = m.supportedEfforts ?? ['low', 'medium'];
      const g = cfg.getContentGeneratorConfig();
      const effort =
        g.reasoning && typeof g.reasoning === 'object' && g.reasoning.effort
          ? g.reasoning.effort
          : 'default';
      return [
        {
          type: 'select',
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          currentValue: effort,
          options: [
            { value: 'default', name: 'Default' },
            ...tiers.map((tier) => ({ value: tier, name: tier })),
          ],
        },
      ];
    },
  };

  return { config, deps, generation, switchCalls };
}

describe('parseTurnModelOverride', () => {
  it('accepts valid modelServiceId with optional reasoningEffort', () => {
    expect(
      parseTurnModelOverride({ modelServiceId: 'qwen-flash(openai)' }),
    ).toEqual({
      modelServiceId: 'qwen-flash(openai)',
    });
    expect(
      parseTurnModelOverride({
        modelServiceId: '  qwen-flash(openai)  ',
        reasoningEffort: 'low',
      }),
    ).toEqual({
      modelServiceId: 'qwen-flash(openai)',
      reasoningEffort: 'low',
    });
  });

  it('rejects unknown keys, control characters, inbox-http routes, and invalid efforts', () => {
    for (const bad of [
      null,
      'qwen-flash',
      [],
      {},
      { modelServiceId: '' },
      { modelServiceId: '   ' },
      { modelServiceId: 'bad\nmodel' },
      { modelServiceId: 'inbox-http:abc' },
      { modelServiceId: 'x'.repeat(257) },
      { modelServiceId: 'qwen-flash', reasoningEffort: 'ultra' },
      { modelServiceId: 'qwen-flash', reasoningEffort: 'default' },
      { modelServiceId: 'qwen-flash', extra: true },
    ]) {
      expect(parseTurnModelOverride(bad)).toBeUndefined();
    }
  });
});

describe('withSessionTurnModelOverride', () => {
  it('applies transient model + reasoningEffort during run and restores prior manual selection', async () => {
    const { config, deps, generation } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'xhigh',
    });

    let seenInside: {
      model: string;
      authType: AuthType | undefined;
      reasoning: ContentGeneratorConfig['reasoning'];
    } | null = null;

    const result = await withSessionTurnModelOverride(
      deps,
      { modelServiceId: 'qwen-flash(openai)', reasoningEffort: 'low' },
      async () => {
        seenInside = {
          model: config.getModel(),
          authType: config.getAuthType(),
          reasoning: generation.reasoning,
        };
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(seenInside).toEqual({
      model: 'qwen-flash',
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'low' },
    });
    // Manual model, effort, and custom generation params are restored verbatim.
    expect(config.getModel()).toBe('claude-opus');
    expect(config.getAuthType()).toBe(AuthType.USE_ANTHROPIC);
    expect(config.getReasoningEffort()).toBe('xhigh');
    expect(generation.reasoning).toEqual({ effort: 'xhigh' });
    expect(generation.extra_body).toEqual({ keep: 'user-value' });
    expect(generation.samplingParams).toEqual({ temperature: 0.2 });
    expect(config.getContentGeneratorConfigSources()['reasoning']).toBe('user');
    expect(
      config.getModelsConfig().getGenerationConfigSources()['reasoning'],
    ).toBe('user');
  });

  it('prevents developer xhigh effort from leaking onto a default-effort Flash member and restores after failure', async () => {
    const { config, deps, generation } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'xhigh',
    });

    let seenReasoning: ContentGeneratorConfig['reasoning'] = {
      effort: 'xhigh',
    };

    await expect(
      withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'qwen-flash(openai)' },
        async () => {
          seenReasoning = generation.reasoning;
          throw new Error('HTTP 429 insufficient_quota');
        },
      ),
    ).rejects.toThrow('429');

    // Inside the turn, xhigh did NOT leak onto qwen-flash.
    expect(seenReasoning).toBeUndefined();
    // After the thrown error, claude-opus + xhigh is fully restored.
    expect(config.getModel()).toBe('claude-opus');
    expect(config.getAuthType()).toBe(AuthType.USE_ANTHROPIC);
    expect(config.getReasoningEffort()).toBe('xhigh');
    expect(generation.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('resets manual effort when the override names the active route without effort', async () => {
    const { config, deps, generation, switchCalls } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'xhigh',
    });
    let seenReasoning: ContentGeneratorConfig['reasoning'] = {
      effort: 'xhigh',
    };
    await withSessionTurnModelOverride(
      deps,
      { modelServiceId: 'claude-opus(anthropic)' },
      async () => {
        seenReasoning = generation.reasoning;
      },
    );
    expect(switchCalls).toHaveLength(0);
    expect(seenReasoning).toBeUndefined();
    expect(config.getReasoningEffort()).toBe('xhigh');
    expect(generation.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('surfaces non-retriable restore failure without mutating override model reasoning when switching back fails', async () => {
    const { config, deps, generation } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'xhigh',
    });
    const switchImpl = vi.mocked(config.switchModel).getMockImplementation()!;
    let switchCount = 0;
    vi.mocked(config.switchModel).mockImplementation(async (...args) => {
      switchCount++;
      if (switchCount === 2) {
        throw Object.assign(
          new Error('credential refresh failed during restore'),
          { status: 503 },
        );
      }
      return await switchImpl(...args);
    });
    let caught: unknown;
    try {
      await withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'qwen-flash(openai)', reasoningEffort: 'low' },
        async () => 'ok',
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('TurnModelOverrideRestoreError');
    expect((caught as Error).message).toMatch(
      /Failed to restore session model state after turn model override \(session session-test-id\)/,
    );
    expect(classifyRestrictedTurnFailure(caught)).toBeUndefined();
    expect(switchCount).toBe(2);
    expect(generation.reasoning).toEqual({ effort: 'low' });
  });

  it('honours a matching wire-pinned GPT effort during override', async () => {
    const { deps } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'high',
      generation: { samplingParams: { reasoning_effort: 'high' } },
      models: [
        {
          id: 'claude-opus',
          authType: AuthType.USE_ANTHROPIC,
          baseUrl: 'https://api.anthropic.com',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gpt-5',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.openai.com/v1',
          supportedEfforts: ['low', 'medium', 'high'],
        },
      ],
    });
    const run = vi.fn(async () => 'ok');
    await expect(
      withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'gpt-5(openai)', reasoningEffort: 'high' },
        run,
      ),
    ).resolves.toBe('ok');
    expect(run).toHaveBeenCalledOnce();
  });

  it('fails closed with model_context_incompatible when target model rejects reasoningEffort and restores prior model', async () => {
    const { config, deps, generation } = createFakeConfig({
      authType: AuthType.USE_ANTHROPIC,
      model: 'claude-opus',
      reasoningEffort: 'high',
    });
    const run = vi.fn(async () => 'never');

    await expect(
      withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'no-think-flash(openai)', reasoningEffort: 'low' },
        run,
      ),
    ).rejects.toMatchObject({
      data: { errorKind: 'model_context_incompatible' },
    });

    expect(run).not.toHaveBeenCalled();
    expect(config.getModel()).toBe('claude-opus');
    expect(config.getReasoningEffort()).toBe('high');
    expect(generation.reasoning).toEqual({ effort: 'high' });
  });

  it('fails closed with model_config_invalid for unregistered model or stale route', async () => {
    const { config, deps } = createFakeConfig();
    const run = vi.fn(async () => 'never');

    await expect(
      withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'missing-model(openai)' },
        run,
      ),
    ).rejects.toMatchObject({
      data: { errorKind: 'model_config_invalid' },
    });

    await expect(
      withSessionTurnModelOverride(
        deps,
        { modelServiceId: 'qwen-route:v1:stale-hash' },
        run,
      ),
    ).rejects.toMatchObject({
      data: { errorKind: 'model_config_invalid' },
    });

    expect(run).not.toHaveBeenCalled();
    expect(config.getModel()).toBe('claude-opus');
  });
});

describe('classifyRestrictedTurnFailure & runRestrictedTurn modelOverride', () => {
  it('distinguishes quota, rate-limit, config-invalid, context-incompatible, and service-unavailable', () => {
    expect(classifyRestrictedTurnFailure({ code: 429 })).toBe('rate_limit');
    expect(classifyRestrictedTurnFailure({ cause: { code: 503 } })).toBe(
      'service_unavailable',
    );
    expect(
      classifyRestrictedTurnFailure({ data: { errorKind: 'quota' } }),
    ).toBe('quota');
    expect(
      classifyRestrictedTurnFailure({ name: 'AbortError', status: 429 }),
    ).toBeUndefined();
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('You exceeded your current quota'), {
          status: 429,
          code: 'insufficient_quota',
        }),
      ),
    ).toBe('quota');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Too Many Requests'), { status: 429 }),
      ),
    ).toBe('rate_limit');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(
          new Error(
            '[API Error: Rate limit exceeded]\nPossible quota limitations in place or slow response times detected. Please wait and try again later.',
          ),
          { status: 429, code: 'rate_limit_exceeded' },
        ),
      ),
    ).toBe('rate_limit');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Rate limited'), {
          status: 429,
          code: 'Throttling.AllocationQuota',
        }),
      ),
    ).toBe('quota');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(
          new Error('Quota exceeded for quota metric: requests per minute'),
          { status: 429, code: 'rate_limit_exceeded' },
        ),
      ),
    ).toBe('rate_limit');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Bad Gateway: upstream access denied'), {
          status: 502,
        }),
      ),
    ).toBe('service_unavailable');
    expect(
      classifyRestrictedTurnFailure({
        code: -32603,
        data: { details: 'HTTP 404: model not found (quota exceeded)' },
      }),
    ).toBe('config_invalid');
    for (const error of [
      { status: 401 },
      { status: 403 },
      { status: 404, message: 'Not Found' },
      { code: -32603, data: { details: '404 model not found' } },
      { data: { statusCode: 404 } },
      { data: { details: 'permission denied' } },
      new Error('Forbidden'),
      new Error('Access denied'),
      new Error('404 Not Found'),
      new Error('HTTP 404'),
      new Error('Status code: 404'),
      new Error('Incorrect API key'),
      new Error('The model `missing` does not exist'),
    ]) {
      expect(classifyRestrictedTurnFailure(error)).toBe('config_invalid');
    }
    expect(
      classifyRestrictedTurnFailure(
        new Error('HTTP 401: Incorrect API key provided: sk-test'),
      ),
    ).toBe('config_invalid');
    expect(
      classifyRestrictedTurnFailure(new Error('HTTP 403: Forbidden')),
    ).toBe('config_invalid');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Internal error'), {
          code: -32603,
          data: { details: '401 Incorrect API key provided: sk-<redacted>' },
        }),
      ),
    ).toBe('config_invalid');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Internal error'), {
          code: -32603,
          data: { details: '403 Forbidden' },
        }),
      ),
    ).toBe('config_invalid');
    expect(
      classifyRestrictedTurnFailure({
        data: { errorKind: 'model_context_incompatible' },
      }),
    ).toBe('context_incompatible');
    expect(
      classifyRestrictedTurnFailure(
        Object.assign(new Error('Service Unavailable'), { status: 503 }),
      ),
    ).toBe('service_unavailable');
    expect(
      classifyRestrictedTurnFailure(new Error('random bug')),
    ).toBeUndefined();
    expect(
      classifyRestrictedTurnFailure(new Error('port 429 closed')),
    ).toBeUndefined();
    expect(
      classifyRestrictedTurnFailure(new Error('line 500 failed')),
    ).toBeUndefined();
  });

  it('passes modelOverride via capture without adding extra _meta keys and marks pre-delivery failures sideEffectFree', async () => {
    const sessionId = randomUUID();
    const promptId = randomUUID();
    const cwd = '/tmp/ws';
    const runtimeBaseDir = Storage.getRuntimeBaseDir();
    const fakeConfig = {
      getSessionId: () => sessionId,
      getTargetDir: () => cwd,
      getChatRecordingService: () => ({ flush: vi.fn(async () => {}) }),
    } as unknown as Config;

    let seenMetaKeys: string[] = [];
    let seenOverride: unknown;

    const failed = await runRestrictedTurn(
      {
        sessionId,
        promptId,
        cwd,
        runtimeBaseDir,
        text: 'check PR',
        ceiling: 'read-only-workspace',
        modelOverride: {
          modelServiceId: 'qwen-flash(openai)',
          reasoningEffort: 'low',
        },
      },
      fakeConfig,
      () => true,
      async (req, capture) => {
        seenMetaKeys = Object.keys(req._meta ?? {});
        seenOverride = capture.modelOverride;
        throw Object.assign(new Error('insufficient_quota'), { status: 429 });
      },
    );

    expect(seenMetaKeys).toEqual(['qwen.toolCeiling']);
    expect(seenOverride).toEqual({
      modelServiceId: 'qwen-flash(openai)',
      reasoningEffort: 'low',
    });
    expect(failed).toEqual({
      sessionId,
      promptId,
      turnId: undefined,
      terminal: 'error',
      failureCode: 'quota',
      sideEffectFree: true,
    });

    // Once output was generated, failure MUST NOT be marked sideEffectFree.
    const postDelivery = await runRestrictedTurn(
      {
        sessionId,
        promptId: randomUUID(),
        cwd,
        runtimeBaseDir,
        text: 'check PR',
        modelOverride: { modelServiceId: 'qwen-flash(openai)' },
      },
      fakeConfig,
      () => true,
      async (_req, capture) => {
        capture.generated = true;
        throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      },
    );

    expect(postDelivery.terminal).toBe('error');
    expect(postDelivery.sideEffectFree).toBeUndefined();
    expect(postDelivery.failureCode).toBeUndefined();
  });

  it('enforces trust gate, optional wrapper, and fail-fast guard without aborting parent signal', async () => {
    const untrustedMeta: Record<string, unknown> = {
      [DAEMON_TURN_MODEL_OVERRIDE_META_KEY]: {
        modelServiceId: 'qwen-flash(openai)',
      },
    };
    expect(
      extractTrustedTurnModelOverride('untrusted', untrustedMeta, undefined),
    ).toBeUndefined();
    expect(untrustedMeta).not.toHaveProperty(
      DAEMON_TURN_MODEL_OVERRIDE_META_KEY,
    );

    const invalidMeta: Record<string, unknown> = {
      [DAEMON_TURN_MODEL_OVERRIDE_META_KEY]: { modelServiceId: '' },
    };
    expect(() =>
      extractTrustedTurnModelOverride('trusted', invalidMeta, undefined),
    ).toThrow(/Invalid trusted ACP turn model override/);
    expect(invalidMeta).not.toHaveProperty(DAEMON_TURN_MODEL_OVERRIDE_META_KEY);

    const trustedMeta: Record<string, unknown> = {
      [DAEMON_TURN_MODEL_OVERRIDE_META_KEY]: {
        modelServiceId: 'qwen-flash(openai)',
        reasoningEffort: 'low',
      },
    };
    expect(
      extractTrustedTurnModelOverride('trusted', trustedMeta, undefined),
    ).toEqual({ modelServiceId: 'qwen-flash(openai)', reasoningEffort: 'low' });
    expect(trustedMeta).not.toHaveProperty(DAEMON_TURN_MODEL_OVERRIDE_META_KEY);

    const { config, deps } = createFakeConfig();
    const failFastSpy = vi.fn();
    const wrapped = await runWithOptionalTurnModelOverride(
      { modelServiceId: 'qwen-flash(openai)', reasoningEffort: 'low' },
      {
        getConfig: () => config as unknown as Config,
        getDefaultReasoningConfig: deps.getDefaultReasoningConfig,
        runWithTurnModelOverrideFailFast: (run) => {
          failFastSpy();
          return run();
        },
      },
      {
        buildConfigOptions: deps.buildConfigOptions,
        getModelReasoningConfiguration: deps.getModelReasoningConfiguration,
        resolveReasoningForModel: deps.resolveReasoningForModel,
      },
      async () => config.getModel(),
    );
    expect(wrapped).toBe('qwen-flash');
    expect(failFastSpy).toHaveBeenCalledTimes(1);
    expect(config.getModel()).toBe('claude-opus');

    const parent = new AbortController();
    const guard = createTurnModelFailFastGuard(true, parent.signal);
    expect(
      guard.observeEvent({
        type: LlmEventType.Retry,
        retryInfo: {
          statusCode: 429,
          message: 'You exceeded your current quota',
        },
      }),
    ).toBe(true);
    expect(guard.signal.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(guard.error).toMatchObject({
      code: 429,
      data: { errorKind: 'quota' },
    });

    const guardAfterOutput = createTurnModelFailFastGuard(true, parent.signal);
    expect(
      guardAfterOutput.observeEvent({
        type: LlmEventType.Content,
        value: 'hello',
      }),
    ).toBe(false);
    expect(
      guardAfterOutput.observeEvent({
        type: LlmEventType.Retry,
        retryInfo: { statusCode: 429, message: 'Too Many Requests' },
      }),
    ).toBe(false);
    expect(guardAfterOutput.signal.aborted).toBe(false);
    expect(guardAfterOutput.error).toBeUndefined();
  });
});
