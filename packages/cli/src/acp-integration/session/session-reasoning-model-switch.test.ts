/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { SettingScope } from '../../config/settings.js';
import { Session } from './Session.js';
import {
  mockClient,
  mockConfig,
  mockSettings,
  session,
  setTestAuthType,
  setTestModel,
  setTestSession,
  setupSessionTests,
  switchModelSpy,
} from './__tests__/session-test-fixture.js';

describe('Session per-model reasoning switch and isolation', () => {
  setupSessionTests();

  it('clears previous model sessionReasoningSelection and reloads preferences before switching models', async () => {
    const live: Partial<ContentGeneratorConfig> & { model: string } = {
      model: 'qwen3.8-max',
      reasoning: { effort: 'xhigh' },
    };
    const rebuildable: Partial<ContentGeneratorConfig> = {
      model: 'qwen3.8-max',
      reasoning: { effort: 'xhigh' },
    };
    let activeKey = 'openai/qwen3.8-max';
    const setWorkspaceModelPreferences = vi.fn();
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as ReturnType<Config['getContentGeneratorConfig']>,
    );
    Object.assign(mockConfig, {
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => true),
      getModelPreferenceKey: vi.fn(() => activeKey),
      setWorkspaceModelPreferences,
      getModelsConfig: vi.fn(() => ({
        getGenerationConfig: () => rebuildable,
      })),
    });
    const reloadAtomically = vi.fn(() => true);
    Object.assign(mockSettings, {
      reloadScopesFromDiskAtomically: reloadAtomically,
    });
    mockSettings.merged.model = {
      preferences: {
        'openai/qwen3.8-max': { reasoning: { effort: 'xhigh' } },
        'openai/gpt-5.4': { reasoning: { effort: 'low' } },
      },
    };
    session.setSessionReasoningSelection('xhigh');

    switchModelSpy.mockImplementationOnce(async (authType, nextModelId) => {
      setTestAuthType(authType);
      setTestModel(nextModelId);
      activeKey = `openai/${nextModelId}`;
      live.model = nextModelId;
      live.reasoning = { effort: 'low' };
      rebuildable.model = nextModelId;
      rebuildable.reasoning = { effort: 'low' };
    });

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `gpt-5.4(${AuthType.USE_OPENAI})`,
    });

    expect(reloadAtomically).toHaveBeenCalledWith([
      SettingScope.User,
      SettingScope.Workspace,
    ]);
    expect(setWorkspaceModelPreferences).toHaveBeenCalledWith(
      mockSettings.merged.model.preferences,
      undefined,
      true,
    );
    expect(session.getSessionReasoningSelection()).toBeUndefined();
    expect(live.reasoning).toEqual({ effort: 'low' });
  });

  it('skips setWorkspaceModelPreferences when atomic disk reload fails during model switch', async () => {
    const setWorkspaceModelPreferences = vi.fn();
    Object.assign(mockConfig, {
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => true),
      getModelPreferenceKey: vi.fn(() => 'openai/gpt-5.4'),
      setWorkspaceModelPreferences,
    });
    Object.assign(mockSettings, {
      reloadScopesFromDiskAtomically: vi.fn(() => false),
    });
    switchModelSpy.mockImplementationOnce(async () => {});

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `gpt-5.4(${AuthType.USE_OPENAI})`,
    });

    expect(setWorkspaceModelPreferences).not.toHaveBeenCalled();
  });

  it('preserves sessionReasoningSelection when re-selecting the same model route', async () => {
    const live: Partial<ContentGeneratorConfig> & { model: string } = {
      model: 'qwen3.8-max',
      reasoning: { effort: 'xhigh' },
    };
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as ReturnType<Config['getContentGeneratorConfig']>,
    );
    Object.assign(mockConfig, {
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => true),
      getModelPreferenceKey: vi.fn(() => 'openai/qwen3.8-max'),
      setWorkspaceModelPreferences: vi.fn(),
    });
    session.setSessionReasoningSelection('xhigh');
    switchModelSpy.mockImplementationOnce(async () => {});

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
    });

    expect(session.getSessionReasoningSelection()).toBe('xhigh');
  });

  it.each(['standalone', 'agent_host', 'ssh', 'untrusted'] as const)(
    'does not persist per-model reasoning preference for %s sessions',
    (isolation) => {
      session.dispose();
      Object.assign(mockSettings, { isTrusted: isolation !== 'untrusted' });
      if (isolation === 'standalone') {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          'standalone',
        );
      } else if (isolation === 'agent_host') {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          'agent_host',
        );
      } else if (isolation === 'ssh') {
        Object.assign(mockConfig, {
          getExecutionEnvironment: vi.fn(() => ({ kind: 'ssh' })),
        });
      }
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );

      expect(session.persistModelReasoningPreference('high')).toEqual({
        persisted: false,
      });
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    },
  );
});
