/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { vi, describe, it, expect, beforeEach, type Mock } from 'vitest';
import { advisorCommand } from './advisor-command.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind } from './types.js';
import { MessageType } from '../types.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { SettingScope } from '../../config/settings.js';
const mockCheckAvailability = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/serve/support/config/advisor-model.js', () => ({
  checkAdvisorModelAvailability: mockCheckAvailability,
  isAdvisorModelEligible: (model: { imageOnly?: boolean }) => !model.imageOnly,
}));

vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (str, [k, v]) => str.replace(`{{${k}}}`, v),
        key,
      );
    }
    return key;
  },
}));

const mockRunForkedAgent = vi.hoisted(() => vi.fn());
const mockBuildBtwCacheSafeParams = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    generationConfig: {},
    history: [{ role: 'user', parts: [{ text: 'hello' }] }],
    model: 'test-model',
    version: 0,
  }),
);

vi.mock('@qwen-code/qwen-code-core/utils/btwUtils.js', () => ({
  BTW_MAX_INPUT_LENGTH: 4096,
  buildBtwCacheSafeParams: mockBuildBtwCacheSafeParams,
}));
vi.mock('@qwen-code/qwen-code-core/agents/forkedAgent.js', () => ({
  runForkedAgent: mockRunForkedAgent,
}));

const ADVISOR_REVIEW = {
  verdict: 'Sound.',
  risks: 'None found.',
  missingEvidence: 'None.',
  recommendation: 'Proceed.',
};

const advisorResult = (model = 'test-model') => ({
  text: JSON.stringify(ADVISOR_REVIEW),
  jsonResult: ADVISOR_REVIEW,
  model,
  usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 },
});

const ADVISOR_MARKDOWN = [
  '## Verdict',
  ADVISOR_REVIEW.verdict,
  '## Risks',
  ADVISOR_REVIEW.risks,
  '## Missing evidence',
  ADVISOR_REVIEW.missingEvidence,
  '## Recommendation',
  ADVISOR_REVIEW.recommendation,
].join('\n\n');

describe('advisorCommand', () => {
  let mockContext: CommandContext;
  const setAdvisorModel = vi.fn();
  const setValue = vi.fn();

  const createConfig = (overrides: Record<string, unknown> = {}) => ({
    getLlmClient: () => ({
      getHistoryForForkWindow: () => [
        { role: 'user', parts: [{ text: 'hello' }] },
      ],
    }),
    getModel: () => 'test-model',
    getSessionId: () => 'test-session-id',
    getApprovalMode: () => 'default',
    getAdvisorModel: () => undefined,
    getAdvisorUseCount: () => 0,
    getAdvisorMaxUses: () => 0,
    getAllConfiguredModels: () => [
      { id: 'advisor-model' },
      { id: 'image-model', imageOnly: true },
    ],
    setAdvisorModel,
    // No managed allowlist by default: /advisor's unavailable-model path
    // always consults the policy before deciding whether to name it.
    getAllowedModelBaseUrls: () => undefined,
    getAllowlistDroppedModels: () => [],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockBuildBtwCacheSafeParams.mockReturnValue({
      generationConfig: {},
      history: [{ role: 'user', parts: [{ text: 'hello' }] }],
      model: 'test-model',
      version: 0,
    });
    setAdvisorModel.mockResolvedValue(undefined);
    mockCheckAvailability.mockReturnValue({
      available: true,
      availableModelIds: ['advisor-model'],
    });
    mockContext = createMockCommandContext({
      services: {
        config: createConfig(),
        settings: { setValue },
      },
    });
  });

  it('reports the configured model and session budget without a picker', async () => {
    mockContext.executionMode = 'non_interactive';
    mockContext.services.config = createConfig({
      getAdvisorModel: () => 'advisor-model',
      getAdvisorUseCount: () => 1,
      getAdvisorMaxUses: () => 2,
    }) as unknown as Config;
    const result = await advisorCommand.action!(mockContext, '');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('Session calls: 1 / 2'),
    });
    expect(result).toMatchObject({
      content: expect.stringContaining('Advisor: advisor-model'),
    });
  });

  it('should have correct metadata', () => {
    expect(advisorCommand.name).toBe('advisor');
    expect(advisorCommand.kind).toBe(CommandKind.BUILT_IN);
    expect(advisorCommand.description).toBeTruthy();
    expect(advisorCommand.argumentHint).toBe('[<model-id>|off|review [focus]]');
    expect(advisorCommand.supportedModes).toEqual([
      'interactive',
      'non_interactive',
      'acp',
    ]);
  });

  it('opens the model picker when no argument is provided', async () => {
    await expect(advisorCommand.action!(mockContext, '')).resolves.toEqual({
      type: 'dialog',
      dialog: 'advisor-model',
    });
  });

  it('persists and enables a configured model', async () => {
    await expect(
      advisorCommand.action!(mockContext, 'advisor-model'),
    ).resolves.toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Advisor set to advisor-model',
    });
    expect(mockCheckAvailability).toHaveBeenCalledWith(
      expect.anything(),
      'advisor-model',
    );
    expect(setValue).toHaveBeenCalledWith(
      'User',
      'advisorModel',
      'advisor-model',
    );
    expect(setAdvisorModel).toHaveBeenCalledWith('advisor-model');
  });

  it('stores a bare subscription Advisor definition despite a same-name API Key route', async () => {
    const model = {
      id: 'shared',
      label: 'Shared',
      authType: AuthType.QWEN_SUBSCRIPTION,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      subscriptionChatModel: true,
      contextWindowSize: 123456,
    };
    const models = [model, { ...model, authType: AuthType.USE_OPENAI }];
    mockContext.services.config = createConfig({
      getContentGeneratorConfig: () => ({
        authType: AuthType.QWEN_SUBSCRIPTION,
        model: 'main',
      }),
      getAllConfiguredModels: (auths?: AuthType[]) =>
        models.filter((m) => !auths || auths.includes(m.authType)),
    }) as unknown as Config;
    const user = { settings: {}, originalSettings: {} };
    Object.assign(mockContext.services.settings, {
      merged: {},
      user,
      workspace: { settings: {}, originalSettings: {} },
      isTrusted: false,
      forScope: () => user,
      recomputeMerged: vi.fn(),
    });
    expect(await advisorCommand.action!(mockContext, 'shared')).toMatchObject({
      messageType: 'info',
    });
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'modelProviders.qwen-subscription',
      [
        expect.objectContaining({
          id: 'shared',
          generationConfig: {
            contextWindowSize: 123456,
            modalities: undefined,
          },
        }),
      ],
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'advisorModel',
      'shared',
    );
  });

  it('rejects a shadowed subscription definition before enabling Advisor', async () => {
    const model = {
      id: 'shared',
      label: 'Shared',
      authType: AuthType.QWEN_SUBSCRIPTION,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    };
    mockContext.services.config = createConfig({
      getAllConfiguredModels: () => [model],
    }) as unknown as Config;
    const user = { settings: {}, originalSettings: {} };
    Object.assign(mockContext.services.settings, {
      merged: {},
      user,
      isTrusted: false,
      forScope: (scope: SettingScope) =>
        scope === SettingScope.System
          ? {
              settings: { modelProviders: { 'qwen-subscription': [] } },
              originalSettings: {},
            }
          : user,
    });
    await expect(
      advisorCommand.action!(mockContext, 'qwen-subscription:shared'),
    ).rejects.toThrow('higher-precedence');
    expect(setAdvisorModel).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('restores the previous Advisor if saving its definition fails', async () => {
    const model = {
      id: 'shared',
      label: 'Shared',
      authType: AuthType.QWEN_SUBSCRIPTION,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    };
    mockContext.services.config = createConfig({
      getAllConfiguredModels: () => [model],
      getAdvisorModel: () => 'previous',
    }) as unknown as Config;
    const user = { settings: {}, originalSettings: {} };
    Object.assign(mockContext.services.settings, {
      merged: {},
      user,
      isTrusted: false,
      forScope: () => user,
      recomputeMerged: vi.fn(),
    });
    setValue.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(
      advisorCommand.action!(mockContext, 'qwen-subscription:shared'),
    ).rejects.toThrow('disk full');
    expect(setAdvisorModel.mock.calls.map(([model]) => model)).toEqual([
      'qwen-subscription:shared',
      'previous',
    ]);
  });

  it('persists off and removes the runtime tool', async () => {
    await expect(advisorCommand.action!(mockContext, 'off')).resolves.toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Advisor disabled',
    });
    expect(mockCheckAvailability).not.toHaveBeenCalled();
    expect(setValue).toHaveBeenCalledWith('User', 'advisorModel', '');
    expect(setAdvisorModel).toHaveBeenCalledWith(undefined);
  });

  it('rejects an unavailable model without changing settings', async () => {
    mockCheckAvailability.mockReturnValue({
      available: false,
      availableModelIds: ['advisor-model'],
    });

    const result = await advisorCommand.action!(mockContext, 'missing-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Advisor model 'missing-model' is not configured.",
      ),
    });
    // No managed policy in force: the unavailable-model message must not
    // name the allowlist — the in-session hint wiring stays neutral
    // without model.allowedBaseUrls (issue #12805).
    expect((result as { content: string }).content).not.toContain(
      'model.allowedBaseUrls',
    );
    expect(setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  it('names model.allowedBaseUrls when the allowlist dropped the model', async () => {
    mockCheckAvailability.mockReturnValue({
      available: false,
      availableModelIds: ['advisor-model'],
    });
    mockContext.services.config = createConfig({
      getAllowedModelBaseUrls: () => ['https://corp-llm.example/v1'],
      getAllowlistDroppedModels: () => [
        {
          id: 'missing-model',
          authType: 'openai',
          baseUrl: 'https://external-llm.example/v1',
        },
      ],
    }) as unknown as Config;

    const result = await advisorCommand.action!(mockContext, 'missing-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Model 'missing-model' was excluded from the model registry by the managed allowlist 'model.allowedBaseUrls'.",
      ),
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  it('refuses a dropped model the availability escape hatch re-admits (R5-3)', async () => {
    // The dropped model is the current runtime model, so availability
    // reports it available; enabling and persisting it would make every
    // later launch refuse to start (issue #12805).
    mockCheckAvailability.mockReturnValue({
      available: true,
      availableModelIds: ['advisor-model', 'ext-model'],
    });
    mockContext.services.config = createConfig({
      getAllowedModelBaseUrls: () => ['https://corp-llm.example/v1'],
      getAllowlistDroppedModels: () => [
        {
          id: 'ext-model',
          authType: 'openai',
          baseUrl: 'https://external-llm.example/v1',
        },
      ],
    }) as unknown as Config;

    const result = await advisorCommand.action!(mockContext, 'ext-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
      content: expect.stringContaining(
        "Model 'ext-model' was excluded from the model registry by the managed allowlist 'model.allowedBaseUrls'.",
      ),
    });
    // The remedy list omits the dropped id the escape hatch re-added.
    expect((result as { content: string }).content).not.toMatch(
      /Configured models:.*ext-model/,
    );
    expect(setValue).not.toHaveBeenCalled();
    expect(setAdvisorModel).not.toHaveBeenCalled();
  });

  it('does not persist a model when the Advisor tool is disabled', async () => {
    setAdvisorModel.mockResolvedValueOnce(false);

    const result = await advisorCommand.action!(mockContext, 'advisor-model');

    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('should return error when focus exceeds max length', async () => {
    const result = await advisorCommand.action!(
      mockContext,
      `review ${'x'.repeat(4097)}`,
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      // The identity t() mock substitutes {{max}}, so pin the fully
      // interpolated text: a mismatched parameter name at the call site
      // would otherwise leave the raw '{{max}}' token invisible here.
      content: 'Focus too long (max 4096 chars)',
    });
  });

  it('should accept a focus at exactly the max length', async () => {
    mockRunForkedAgent.mockResolvedValue(advisorResult());

    const result = await advisorCommand.action!(
      mockContext,
      `review ${'x'.repeat(4096)}`,
    );

    expect(result).toBeUndefined();
    expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
  });

  it('should return error when config is not loaded', async () => {
    const noConfigContext = createMockCommandContext({
      services: { config: null },
    });

    const result = await advisorCommand.action!(noConfigContext, 'review');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config not loaded.',
    });
  });

  it('should return error when no model is configured', async () => {
    const noModelContext = createMockCommandContext({
      services: {
        config: createConfig({ getModel: () => null }),
      },
    });

    const result = await advisorCommand.action!(noModelContext, 'review');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No model configured.',
    });
    expect(mockRunForkedAgent).not.toHaveBeenCalled();
  });

  describe('interactive mode', () => {
    it('should show pending item, add an advisor review item, then clear pending', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('resolved-model'));

      const result = await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.setPendingItem).toHaveBeenNthCalledWith(1, {
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      // The indicator must be raised before the forked model call starts —
      // that call is the only window the pending state exists for.
      expect(
        (mockContext.ui.setPendingItem as Mock).mock.invocationCallOrder[0],
      ).toBeLessThan(mockRunForkedAgent.mock.invocationCallOrder[0]);
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ADVISOR,
          text: ADVISOR_MARKDOWN,
          model: 'resolved-model',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.addItem).toHaveBeenCalledTimes(1);
      expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
      expect(result).toBeUndefined();
    });

    it('should pass focus into the advisor prompt', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(
        mockContext,
        'review check the error handling',
      );

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheSafeParams: expect.objectContaining({ model: 'test-model' }),
          userMessage: expect.stringContaining('check the error handling'),
          jsonSchema: expect.objectContaining({
            type: 'object',
            required: ['verdict', 'risks', 'missingEvidence', 'recommendation'],
          }),
          disableModelFallbacks: true,
        }),
      );
      const prompt = mockRunForkedAgent.mock.calls[0][0].userMessage;
      for (const required of [
        'You have NO tools',
        'verdict',
        'risks',
        'missingEvidence',
        'recommendation',
      ]) {
        expect(prompt).toContain(required);
      }
      // The forked chat is built from exactly this object, so a gutted or
      // substituted copy would make the advisor review nothing.
      expect(mockRunForkedAgent.mock.calls[0][0].cacheSafeParams).toBe(
        mockBuildBtwCacheSafeParams.mock.results.at(-1)?.value,
      );
    });

    it('should trim padding around the focus before building the prompt', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, ' review check the padding ');

      expect(mockRunForkedAgent.mock.calls[0][0].userMessage).toContain(
        'check the padding',
      );
    });

    it('should allow off as manual review focus', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review off');

      expect(mockRunForkedAgent.mock.calls[0][0].userMessage).toContain('off');
    });

    it('should not pass model override when advisorModel is unset', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('model');
      expect(callArgs.disableModelFallbacks).toBe(true);
    });

    it('should pass the configured Advisor model as model override', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('stronger-model'));
      const contextWithModel = createMockCommandContext({
        services: {
          config: createConfig({ getAdvisorModel: () => 'stronger-model' }),
        },
      });

      await advisorCommand.action!(contextWithModel, 'review');

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'stronger-model',
          disableModelFallbacks: true,
        }),
      );
    });

    it('should strip tools (never preserve) on the default path, matching /btw', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());

      await advisorCommand.action!(mockContext, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('preserveTools');
    });

    it('should strip tools even when advisorModel is set', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult('stronger-model'));
      const contextWithModel = createMockCommandContext({
        services: {
          config: createConfig({ getAdvisorModel: () => 'stronger-model' }),
        },
      });

      await advisorCommand.action!(contextWithModel, 'review');

      const callArgs = mockRunForkedAgent.mock.calls[0][0];
      expect(callArgs).not.toHaveProperty('preserveTools');
    });

    it('should forward abortSignal to runForkedAgent', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());
      const abortController = new AbortController();
      const contextWithSignal = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(contextWithSignal, 'review');

      expect(mockRunForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({ abortSignal: abortController.signal }),
      );
    });

    it('should error when no conversation context is available', async () => {
      mockBuildBtwCacheSafeParams.mockReturnValue(null);

      await advisorCommand.action!(mockContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining('No conversation context'),
        }),
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
    });

    it('should ignore startup-only history', async () => {
      mockContext = createMockCommandContext({
        services: {
          config: createConfig({
            getLlmClient: () => ({
              getHistoryForForkWindow: () => [],
            }),
          }),
        },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: MessageType.ERROR,
          text: expect.stringContaining('No conversation context'),
        }),
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
    });

    it('should add error item on failure and clear pending', async () => {
      mockRunForkedAgent.mockRejectedValue(new Error('API error'));

      const result = await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: API error',
        },
        expect.any(Number),
      );
      expect(mockContext.ui.setPendingItem).toHaveBeenLastCalledWith(null);
      expect(result).toBeUndefined();
    });

    it('should format non-Error rejections with a fallback', async () => {
      mockRunForkedAgent.mockRejectedValue(null);

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: Unknown error',
        },
        expect.any(Number),
      );
    });

    it('should preserve truthy non-Error rejection text', async () => {
      mockRunForkedAgent.mockRejectedValue('string error');

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: string error',
        },
        expect.any(Number),
      );
    });

    it('should block when another pendingItem exists', async () => {
      const busyContext = createMockCommandContext({
        services: { config: createConfig() },
        ui: { pendingItem: { type: 'info' } },
      });

      const result = await advisorCommand.action!(busyContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(busyContext.ui.addItem).not.toHaveBeenCalled();
      expect(busyContext.ui.setPendingItem).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Another operation is in progress'),
      });
    });

    it('should block when the main turn is still in flight', async () => {
      const busyContext = createMockCommandContext({
        services: { config: createConfig() },
        ui: { isIdleRef: { current: false }, pendingItem: null },
      });

      const result = await advisorCommand.action!(busyContext, 'review');

      expect(mockRunForkedAgent).not.toHaveBeenCalled();
      expect(busyContext.ui.addItem).not.toHaveBeenCalled();
      expect(busyContext.ui.setPendingItem).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('Another operation is in progress'),
      });
    });

    it('should not add items after abort', async () => {
      const abortController = new AbortController();
      mockRunForkedAgent.mockImplementation(async () => {
        abortController.abort();
        return advisorResult();
      });
      const abortableContext = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(abortableContext, 'review');

      expect(abortableContext.ui.addItem).not.toHaveBeenCalled();
      expect(abortableContext.ui.setPendingItem).toHaveBeenCalledWith({
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      expect(abortableContext.ui.setPendingItem).not.toHaveBeenLastCalledWith(
        null,
      );
    });

    it('should not add items when the forked agent rejects on abort', async () => {
      const abortController = new AbortController();
      mockRunForkedAgent.mockImplementation(async () => {
        abortController.abort();
        throw new Error('aborted');
      });
      const abortableContext = createMockCommandContext({
        services: { config: createConfig() },
        abortSignal: abortController.signal,
      });

      await advisorCommand.action!(abortableContext, 'review');

      expect(abortableContext.ui.addItem).not.toHaveBeenCalled();
      expect(abortableContext.ui.setPendingItem).toHaveBeenCalledWith({
        type: MessageType.INFO,
        text: 'Consulting advisor...',
      });
      expect(abortableContext.ui.setPendingItem).not.toHaveBeenLastCalledWith(
        null,
      );
    });

    it('should reject malformed advisor output', async () => {
      mockRunForkedAgent.mockResolvedValue({
        text: '{"verdict":"Sound."}',
        jsonResult: { verdict: 'Sound.' },
        model: 'test-model',
        usage: { inputTokens: 1, outputTokens: 0, cacheHitTokens: 0 },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ERROR,
          text: 'Advisor review failed: Advisor returned invalid structured output.',
        },
        expect.any(Number),
      );
    });

    it('should parse structured output wrapped in text and a JSON fence', async () => {
      mockRunForkedAgent.mockResolvedValue({
        text: `Here is the review:\n\`\`\`json\n${JSON.stringify(ADVISOR_REVIEW)}\n\`\`\``,
        jsonResult: undefined,
        model: 'test-model',
        usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0 },
      });

      await advisorCommand.action!(mockContext, 'review');

      expect(mockContext.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.ADVISOR,
          text: ADVISOR_MARKDOWN,
          model: 'test-model',
        },
        expect.any(Number),
      );
    });
  });

  describe('acp mode', () => {
    it('should return message result with review on success', async () => {
      mockRunForkedAgent.mockResolvedValue(advisorResult());
      const acpContext = createMockCommandContext({
        executionMode: 'acp',
        services: { config: createConfig() },
      });

      const result = await advisorCommand.action!(acpContext, 'review');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: ADVISOR_MARKDOWN,
      });
      expect(mockRunForkedAgent).toHaveBeenCalledTimes(1);
      expect(acpContext.ui.setPendingItem).not.toHaveBeenCalled();
    });

    it('should return error message on failure', async () => {
      mockRunForkedAgent.mockRejectedValue(new Error('Model error'));
      const acpContext = createMockCommandContext({
        executionMode: 'acp',
        services: { config: createConfig() },
      });

      const result = await advisorCommand.action!(acpContext, 'review');

      expect(result).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Advisor review failed: Model error',
      });
    });
  });
});
