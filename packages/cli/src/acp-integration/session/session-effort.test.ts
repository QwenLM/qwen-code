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
    expect(mockChatRecordingService.recordSessionModel).not.toHaveBeenCalled();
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
});
