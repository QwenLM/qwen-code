/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  mockConfig,
  mockSettings,
  mockChatRecordingService,
  session,
  setTestModel,
} from './__tests__/session-test-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { handleSlashCommand } from '../../nonInteractiveCliCommands.js';

describe('daemon session effort', () => {
  setupSessionTests();
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the tier through a compatible /model and drops it on /clear', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'high' as const },
    };
    Object.assign(mockConfig, { getContentGeneratorConfig: () => live });
    mockSettings.merged.model = { reasoningEffort: 'high' };
    session.restoreSessionReasoningSelection('max');
    vi.mocked(handleSlashCommand)
      .mockImplementationOnce(
        async (_query, _abort, _config, _settings, hooks) => {
          await hooks?.recordModelChange?.();
          return { type: 'message', messageType: 'info', content: 'Changed.' };
        },
      )
      .mockImplementationOnce(
        async (_query, _abort, _config, _settings, hooks) => {
          vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
          hooks?.startNewSession?.('new-session-id');
          return { type: 'message', messageType: 'info', content: 'Cleared.' };
        },
      );
    const send = (text: string) =>
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text }],
      });
    await send(`/model ${model}`);
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningEffort: 'max' }),
    );
    await send('/clear');
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toEqual({ effort: 'high' });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledTimes(
      1,
    );
  });

  it('keeps managed-engine effort in memory without transcript writes and clears it on /clear', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' as const },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getSessionExecutionEngine: vi.fn().mockReturnValue('managed'),
    });
    mockSettings.merged.model = { reasoningEffort: 'high' };

    await session.setSessionReasoningSelection('max');
    expect(session.getSessionReasoningSelection()).toBe('max');
    expect(mockChatRecordingService.recordSessionModel).not.toHaveBeenCalled();

    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        await hooks?.recordModelChange?.();
        return { type: 'message', messageType: 'info', content: 'Changed.' };
      },
    );
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: `/model ${model}` }],
    });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledTimes(
      1,
    );
    expect(
      mockChatRecordingService.recordSessionModel.mock.calls[0]?.[0],
    ).not.toHaveProperty('reasoningEffort');

    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toEqual({ effort: 'high' });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledTimes(
      1,
    );
  });

  it('attaches model change recording for serve sessions without an initial effort', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = { model, authType: AuthType.USE_OPENAI };
    Object.assign(mockConfig, { getContentGeneratorConfig: () => live });
    mockSettings.merged.model = {};
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        expect(hooks?.recordModelChange).toBeDefined();
        await session.setSessionReasoningSelection('max');
        await hooks?.recordModelChange?.();
        return { type: 'message', messageType: 'info', content: 'Changed.' };
      },
    );
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: `/model ${model}` }],
    });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledTimes(
      2,
    );
    expect(
      mockChatRecordingService.recordSessionModel.mock.calls[1]?.[0],
    ).toMatchObject({ reasoningEffort: 'max' });
  });

  it('keeps thinking disabled for a generic model when restoring a recorded tier', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'generic-openai-model';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: false as const,
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: vi.fn(() => ({
        getGenerationConfig: () => live,
      })),
      getResolvedModelConfig: vi.fn(() => undefined),
    });
    mockSettings.merged.model = {};
    session.restoreSessionReasoningSelection('high');
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toBe(false);
  });

  it('restores the model request fields removed by a session effort on /clear', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'qwen3.8-max';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'medium' as const },
      extra_body: { seed: 9 },
    };
    const baseline = {
      model,
      authType: AuthType.USE_OPENAI,
      extra_body: { enable_thinking: false, seed: 9 },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: vi.fn(() => ({
        getGenerationConfig: () => baseline,
      })),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: undefined },
      })),
    });
    mockSettings.merged.model = {};
    await session.setSessionReasoningSelection('medium');
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });
    expect(live.extra_body).toEqual({ enable_thinking: false, seed: 9 });
    expect(live.reasoning).toBeUndefined();
  });

  it('reapplies the latest workspace model preferences on /clear', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' as const },
    };
    const setModelPreferences = vi.fn();
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      hasWorkspaceModelReasoningPreference: vi.fn().mockReturnValue(true),
      setModelPreferences,
    });
    mockSettings.merged.model = {
      preferences: {
        'openai/deepseek-v4-pro': { reasoning: { effort: 'high' } },
      },
      reasoningEffort: 'high',
    };
    await session.setSessionReasoningSelection('max');
    session.reloadWorkspaceModelPreferences({
      preferences: {
        'openai/deepseek-v4-pro': { reasoning: { effort: 'low' } },
      },
    });
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(setModelPreferences).toHaveBeenCalledWith(
      { 'openai/deepseek-v4-pro': { reasoning: { effort: 'low' } } },
      'reasoning',
    );
  });

  it('prefers settings updated by same-session persistence on /clear', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'high' as const },
    };
    const setModelPreferences = vi.fn();
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      hasWorkspaceModelReasoningPreference: vi.fn().mockReturnValue(true),
      setModelPreferences,
    });
    mockSettings.merged.model = {
      preferences: {
        'openai/deepseek-v4-pro': { reasoning: { effort: 'low' } },
      },
      reasoningEffort: 'high',
    };
    await session.setSessionReasoningSelection('high');
    session.reloadWorkspaceModelPreferences({
      preferences: {
        'openai/deepseek-v4-pro': { reasoning: { effort: 'low' } },
      },
    });
    mockSettings.merged.model = {
      preferences: {
        'openai/deepseek-v4-pro': { reasoning: { effort: 'high' } },
      },
      reasoningEffort: 'high',
    };
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(setModelPreferences).toHaveBeenCalledWith(
      { 'openai/deepseek-v4-pro': { reasoning: { effort: 'high' } } },
      'reasoning',
    );
  });

  it('drops a previous model selection when slash /model changes the route', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    setTestModel('model-a');
    const live: {
      model: string;
      authType: AuthType;
      reasoning: { effort: string } | false;
    } = {
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      usesWorkspaceModelPreferences: vi.fn().mockReturnValue(true),
      getModelPreferenceKey: vi.fn(() => `openai/${live.model}`),
    });
    mockSettings.merged.model = {};
    await session.setSessionReasoningSelection('max');
    mockChatRecordingService.recordSessionModel.mockClear();
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        setTestModel('model-b');
        live.model = 'model-b';
        live.reasoning = { effort: 'low' };
        await hooks?.recordModelChange?.();
        return { type: 'message', messageType: 'info', content: 'Changed.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/model model-b' }],
    });

    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toEqual({ effort: 'low' });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.objectContaining({
        previousReasoningEffort: 'max',
        nextReasoningEffort: 'low',
      }),
    );
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ reasoningEffort: 'max' }),
    );
  });

  it('clears the previous selection when a hot-reloaded model route changes', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    setTestModel('model-a');
    const live: {
      model: string;
      authType: AuthType;
      reasoning: { effort: string } | false;
    } = {
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      usesWorkspaceModelPreferences: vi.fn().mockReturnValue(true),
      getModelPreferenceKey: vi.fn(() => `openai/${live.model}`),
    });
    mockSettings.merged.model = {};
    await session.setSessionReasoningSelection('max');
    mockChatRecordingService.recordSessionModel.mockClear();
    setTestModel('model-b');
    live.model = 'model-b';
    live.reasoning = { effort: 'low' };

    await session.reloadReasoningForModelChange('openai/model-a');

    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toEqual({ effort: 'low' });
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ reasoningEffort: 'max' }),
    );
  });

  it('records max, clears on default, and restores without changing shared defaults', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'low' as const },
    };
    const rebuildable = { ...live };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => rebuildable }),
    });
    mockSettings.merged.model = { reasoningEffort: 'low' };
    const record = mockChatRecordingService.recordSessionModel;
    await session.setSessionReasoningSelection('max');
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      modelId: model,
      reasoningEffort: 'max',
    });
    await session.setSessionReasoningSelection('default');
    expect(record.mock.calls.at(-1)?.[0]).not.toHaveProperty('reasoningEffort');
    session.restoreSessionReasoningSelection('max');
    expect(session.getSessionReasoningSelection()).toBe('max');
    expect(live.reasoning).toEqual({ effort: 'max' });
    expect(rebuildable.reasoning).toEqual(live.reasoning);
    expect(mockSettings.merged.model.reasoningEffort).toBe('low');
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('records and restores an explicit none daemon effort', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'low' as const },
    };
    const rebuildable = { ...live };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => rebuildable }),
    });
    mockSettings.merged.model = { reasoningEffort: 'low' };
    const record = mockChatRecordingService.recordSessionModel;
    await session.setSessionReasoningSelection('none');
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      reasoningEffort: 'none',
    });
    session.restoreSessionReasoningSelection('none');
    expect(session.getSessionReasoningSelection()).toBe('none');
    expect(live.reasoning).toBe(false);
  });

  it('keeps thinking off on /clear under a disabling system policy', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'deepseek-v4-pro';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: false as const,
    };
    const rebuildable = { ...live };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => rebuildable }),
      getModelPreferenceKey: vi.fn(() => 'openai/deepseek-v4-pro'),
    });
    Object.assign(mockSettings, {
      system: {
        settings: {
          model: {
            preferences: {
              'openai/deepseek-v4-pro': { reasoning: { enabled: false } },
            },
          },
        },
      },
    });
    mockSettings.merged.model = { reasoningEffort: 'high' };
    await session.setSessionReasoningSelection('none');
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(live.reasoning).toBe(false);
    expect(rebuildable.reasoning).toBe(false);
  });

  it('restores stripped request fields on /clear without a remaining selection', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'qwen3.8-max';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      extra_body: { seed: 9 },
    };
    const baseline = {
      model,
      authType: AuthType.USE_OPENAI,
      extra_body: { enable_thinking: false, seed: 9 },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => baseline }),
    });
    mockSettings.merged.model = {};
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(live.extra_body).toEqual({ enable_thinking: false, seed: 9 });
  });

  it('keeps thinking off on /clear when the model has thinking disabled', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'generic-openai-model';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: false as const,
    };
    const rebuildable = { ...live };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => rebuildable }),
      getResolvedModelConfig: vi.fn(() => undefined),
    });
    mockSettings.merged.model = { reasoningEffort: 'high' };
    await session.setSessionReasoningSelection('high');
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(live.reasoning).toBe(false);
    expect(rebuildable.reasoning).toBe(false);
  });

  it('clears the recorded effort when a route-preserving reload drops the selection', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    setTestModel('model-a');
    const live = {
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' as const },
    };
    let efforts: string[] = ['low', 'max'];
    const applyReasoningOverrides = vi.fn(() => {
      efforts = ['low'];
      return true;
    });
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => live }),
      usesWorkspaceModelPreferences: vi.fn().mockReturnValue(true),
      getModelPreferenceKey: vi.fn(() => 'openai/model-a'),
      applyReasoningOverrides,
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: undefined },
        capabilities: {
          reasoning: {
            thinking: true,
            efforts,
            defaultEffort: 'low',
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    mockSettings.merged.model = {};
    await session.setSessionReasoningSelection('max');
    mockChatRecordingService.recordSessionModel.mockClear();

    await session.reloadReasoningForModelChange('openai/model-a');

    expect(applyReasoningOverrides).toHaveBeenCalledOnce();
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ reasoningEffort: 'max' }),
    );
  });

  it('reapplies shared effort after /clear without a session selection', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    const model = 'qwen3.8-max';
    setTestModel(model);
    const live = {
      model,
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'medium' as const },
      extra_body: { seed: 9 },
    };
    const baseline = {
      model,
      authType: AuthType.USE_OPENAI,
      extra_body: { reasoning_effort: 'low', seed: 9 },
    };
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => baseline }),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: undefined },
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'xhigh'],
            defaultEffort: 'medium',
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    mockSettings.merged.model = { reasoningEffort: 'medium' };
    vi.mocked(handleSlashCommand).mockImplementationOnce(
      async (_query, _abort, _config, _settings, hooks) => {
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        hooks?.startNewSession?.('new-session-id');
        return { type: 'message', messageType: 'info', content: 'Cleared.' };
      },
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: '/clear' }],
    });

    expect(live.extra_body).toEqual({ seed: 9 });
    expect(live.reasoning).toEqual({ effort: 'medium' });
  });

  it('clears the recorded effort after a model-providers reload drops the selection', async () => {
    vi.stubEnv('QWEN_CODE_SERVE', '1');
    setTestModel('model-a');
    const live = {
      model: 'model-a',
      authType: AuthType.USE_OPENAI,
      reasoning: { effort: 'max' as const },
    };
    let efforts: string[] = ['low', 'max'];
    const applyReasoningOverrides = vi.fn(() => {
      efforts = ['low'];
      return true;
    });
    const setModelPreferences = vi.fn();
    Object.assign(mockConfig, {
      getContentGeneratorConfig: () => live,
      getModelsConfig: () => ({ getGenerationConfig: () => live }),
      usesWorkspaceModelPreferences: vi.fn().mockReturnValue(true),
      hasWorkspaceModelReasoningPreference: vi.fn().mockReturnValue(true),
      setModelPreferences,
      getModelPreferenceKey: vi.fn(() => 'openai/model-a'),
      applyReasoningOverrides,
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: { reasoning: undefined },
        capabilities: {
          reasoning: {
            thinking: true,
            efforts,
            defaultEffort: 'low',
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    mockSettings.merged.model = {
      preferences: {
        'openai/model-a': { reasoning: { effort: 'low' } },
      },
    };
    await session.setSessionReasoningSelection('max');
    mockChatRecordingService.recordSessionModel.mockClear();

    await session.reloadModelProvidersFromDisk();

    expect(applyReasoningOverrides).toHaveBeenCalledOnce();
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(setModelPreferences).toHaveBeenCalledWith(
      { 'openai/model-a': { reasoning: { effort: 'low' } } },
      'reasoning',
    );
    expect(mockChatRecordingService.recordSessionModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ reasoningEffort: 'max' }),
    );
  });
});
