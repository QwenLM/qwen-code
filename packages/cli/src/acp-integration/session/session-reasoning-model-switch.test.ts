/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../../runtime/agent-session-source.js';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '../../config/settings.js';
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

const { persistSubscriptionModelMock } = vi.hoisted(() => ({
  persistSubscriptionModelMock: vi.fn(),
}));
vi.mock(
  '@qwen-code/serve/support/config/subscription-model-persistence.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/config/subscription-model-persistence.js')
      >();
    return {
      ...actual,
      persistSubscriptionModel: persistSubscriptionModelMock,
    };
  },
);

describe('Session per-model reasoning switch and isolation', () => {
  setupSessionTests();

  it('clears previous model sessionReasoningSelection and reloads preferences before switching models', async () => {
    const live: Partial<ContentGeneratorConfig> & { model: string } = {
      model: 'qwen3.8-max',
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
      expect(setWorkspaceModelPreferences).toHaveBeenCalledTimes(1);
      setTestAuthType(authType);
      setTestModel(nextModelId);
      activeKey = `openai/${nextModelId}`;
      live.model = nextModelId;
    });

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `gpt-5.4(${AuthType.USE_OPENAI})`,
    });

    expect(reloadAtomically).toHaveBeenCalledWith([
      SettingScope.User,
      SettingScope.Workspace,
    ]);
    expect(reloadAtomically.mock.invocationCallOrder[0]).toBeLessThan(
      setWorkspaceModelPreferences.mock.invocationCallOrder[0]!,
    );
    expect(setWorkspaceModelPreferences).toHaveBeenCalledWith(
      mockSettings.merged.model.preferences,
      undefined,
      true,
    );
    expect(
      setWorkspaceModelPreferences.mock.invocationCallOrder[0],
    ).toBeLessThan(switchModelSpy.mock.invocationCallOrder[0]!);
    expect(session.getSessionReasoningSelection()).toBeUndefined();
  });

  it('passes preserveSessionReasoning=false during pre-switch reload without a session selection', async () => {
    const live: Partial<ContentGeneratorConfig> & { model: string } = {
      model: 'qwen3.8-max',
    };
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as ReturnType<Config['getContentGeneratorConfig']>,
    );
    const setWorkspaceModelPreferences = vi.fn();
    Object.assign(mockConfig, {
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => false),
      getModelPreferenceKey: vi.fn(() => 'openai/qwen3.8-max'),
      getCurrentModelRegistryBaseUrl: vi.fn(() => undefined),
      setWorkspaceModelPreferences,
    });
    Object.assign(mockSettings, {
      reloadScopesFromDiskAtomically: vi.fn(() => true),
    });
    mockSettings.merged.model = { preferences: {} };
    switchModelSpy.mockImplementationOnce(async (_authType, nextModelId) => {
      live.model = nextModelId;
    });

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `qwen3.8-max(${AuthType.USE_OPENAI})`,
    });

    expect(setWorkspaceModelPreferences).toHaveBeenCalledWith(
      {},
      undefined,
      false,
    );
  });

  it('clears sessionReasoningSelection for opaque routes when model/auth/baseUrl change', async () => {
    const live: {
      model: string;
      authType: AuthType;
      baseUrl: string;
    } = {
      model: 'opaque-a',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://a.example/v1',
    };
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as unknown as ReturnType<Config['getContentGeneratorConfig']>,
    );
    Object.assign(mockConfig, {
      getModel: vi.fn(() => live.model),
      getAuthType: vi.fn(() => live.authType),
      getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
      getCurrentModelRegistryBaseUrl: vi.fn(() => live.baseUrl),
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => false),
      getModelPreferenceKey: vi.fn(() => undefined),
      setWorkspaceModelPreferences: vi.fn(),
      getAllConfiguredModels: vi.fn(() => []),
    });
    Object.assign(mockSettings, {
      reloadScopesFromDiskAtomically: vi.fn(() => true),
    });
    mockSettings.merged.model = { preferences: {} };
    session.setSessionReasoningSelection('xhigh');
    switchModelSpy.mockImplementationOnce(async (authType, nextModelId) => {
      live.authType = authType;
      live.model = nextModelId;
      live.baseUrl = 'https://b.example/v1';
    });

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `opaque-b(${AuthType.USE_OPENAI})`,
    });

    expect(session.getSessionReasoningSelection()).toBeUndefined();
  });

  it('clears sessionReasoningSelection for opaque routes when only baseUrl changes', async () => {
    const live: {
      model: string;
      authType: AuthType;
      baseUrl: string;
    } = {
      model: 'opaque-a',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://a.example/v1',
    };
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as unknown as ReturnType<Config['getContentGeneratorConfig']>,
    );
    Object.assign(mockConfig, {
      getModel: vi.fn(() => live.model),
      getAuthType: vi.fn(() => live.authType),
      getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
      getCurrentModelRegistryBaseUrl: vi.fn(() => live.baseUrl),
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => false),
      getModelPreferenceKey: vi.fn(() => undefined),
      setWorkspaceModelPreferences: vi.fn(),
      getAllConfiguredModels: vi.fn(() => []),
    });
    Object.assign(mockSettings, {
      reloadScopesFromDiskAtomically: vi.fn(() => true),
    });
    mockSettings.merged.model = { preferences: {} };
    session.setSessionReasoningSelection('xhigh');
    switchModelSpy.mockImplementationOnce(async () => {
      live.baseUrl = 'https://b.example/v1';
    });

    await session.setModel({
      sessionId: 'test-session-id',
      modelId: `opaque-a(${AuthType.USE_OPENAI})`,
    });

    expect(session.getSessionReasoningSelection()).toBeUndefined();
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

  it.each([
    'standalone',
    AGENT_HOST_SESSION_SOURCE_TYPE,
    'ssh',
    'untrusted',
    'sandbox',
    'managed',
  ] as const)(
    'does not persist per-model reasoning preference for %s sessions',
    (isolation) => {
      session.dispose();
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      Object.assign(mockSettings, {
        isTrusted: isolation !== 'untrusted',
        user: {
          path: path.join(os.tmpdir(), `qwen-isolation-user-${suffix}.json`),
          settings: {},
          originalSettings: {},
        },
        workspace: {
          path: path.join(
            os.tmpdir(),
            `qwen-isolation-workspace-${suffix}.json`,
          ),
          settings: {},
          originalSettings: {},
        },
        forScope: vi.fn((scope: SettingScope) =>
          scope === SettingScope.Workspace
            ? mockSettings.workspace
            : mockSettings.user,
        ),
      });
      if (isolation === 'standalone') {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          'standalone',
        );
      } else if (isolation === AGENT_HOST_SESSION_SOURCE_TYPE) {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          AGENT_HOST_SESSION_SOURCE_TYPE,
        );
      } else if (isolation === 'ssh') {
        Object.assign(mockConfig, {
          getExecutionEnvironment: vi.fn(() => ({ kind: 'ssh' })),
        });
      } else if (isolation === 'sandbox') {
        vi.mocked(mockConfig.getShellExecutionSandbox).mockReturnValue({
          workspace: '/project',
          installation: '/usr/lib/qwen',
          state: '/tmp/qwen-state',
          filesystem: 'workspace-write',
          network: 'closed',
        });
      } else if (isolation === 'managed') {
        vi.mocked(mockConfig.getSessionExecutionEngine).mockReturnValue(
          'managed',
        );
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

  it.each([
    AGENT_HOST_SESSION_SOURCE_TYPE,
    'ssh',
    'untrusted',
    'sandbox',
    'managed',
  ] as const)(
    'ignores legacy strict and seed reasoning persistence for %s sessions',
    (isolation) => {
      session.dispose();
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      Object.assign(mockSettings, {
        isTrusted: isolation !== 'untrusted',
        user: {
          path: path.join(os.tmpdir(), `qwen-legacy-user-${suffix}.json`),
          settings: {},
          originalSettings: {},
        },
        workspace: {
          path: path.join(os.tmpdir(), `qwen-legacy-workspace-${suffix}.json`),
          settings: {},
          originalSettings: {},
        },
        forScope: vi.fn((scope: SettingScope) =>
          scope === SettingScope.Workspace
            ? mockSettings.workspace
            : mockSettings.user,
        ),
      });
      if (isolation === AGENT_HOST_SESSION_SOURCE_TYPE) {
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          AGENT_HOST_SESSION_SOURCE_TYPE,
        );
      } else if (isolation === 'ssh') {
        Object.assign(mockConfig, {
          getExecutionEnvironment: vi.fn(() => ({ kind: 'ssh' })),
        });
      } else if (isolation === 'sandbox') {
        vi.mocked(mockConfig.getShellExecutionSandbox).mockReturnValue({
          workspace: '/project',
          installation: '/usr/lib/qwen',
          state: '/tmp/qwen-state',
          filesystem: 'workspace-write',
          network: 'closed',
        });
      } else if (isolation === 'managed') {
        vi.mocked(mockConfig.getSessionExecutionEngine).mockReturnValue(
          'managed',
        );
      }
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, mockSettings),
      );

      expect(session.persistReasoningSelection('high')).toEqual({
        persisted: false,
      });
      expect(session.seedReasoningDefault('high')).toBeUndefined();
      expect(mockSettings.setValue).not.toHaveBeenCalled();
    },
  );

  it('rejects strict reasoning persistence for standalone sessions', () => {
    session.dispose();
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    vi.mocked(mockConfig.getSessionSourceType).mockReturnValue('standalone');
    Object.assign(mockSettings, {
      isTrusted: true,
      user: {
        path: path.join(os.tmpdir(), `qwen-strict-user-${suffix}.json`),
        settings: {},
        originalSettings: {},
      },
      workspace: {
        path: path.join(os.tmpdir(), `qwen-strict-workspace-${suffix}.json`),
        settings: {},
        originalSettings: {},
      },
      forScope: vi.fn((scope: SettingScope) =>
        scope === SettingScope.Workspace
          ? mockSettings.workspace
          : mockSettings.user,
      ),
    });
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );

    expect(() => session.persistReasoningSelection('high')).toThrow(
      'Reasoning selection cannot be persisted for this session',
    );
    expect(mockSettings.setValue).not.toHaveBeenCalled();
  });

  it('restores the previous model reasoning selection when a model switch save fails', async () => {
    setTestModel('qwen3.8-max');
    setTestAuthType(AuthType.USE_OPENAI);
    const live: Partial<ContentGeneratorConfig> & { model: string } = {
      model: 'qwen3.8-max',
    };
    vi.mocked(mockConfig.getContentGeneratorConfig).mockReturnValue(
      live as ReturnType<Config['getContentGeneratorConfig']>,
    );
    Object.assign(mockConfig, {
      usesWorkspaceModelPreferences: vi.fn(() => true),
      hasWorkspaceModelReasoningPreference: vi.fn(() => false),
      getModelPreferenceKey: vi.fn(() => 'openai/qwen3.8-max'),
      setWorkspaceModelPreferences: vi.fn(),
      getCurrentModelRegistryBaseUrl: vi.fn(() => undefined),
      getResolvedModelConfig: vi.fn(() => ({
        generationConfig: {},
        capabilities: {
          reasoning: {
            thinking: true,
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'xhigh',
            disableField: 'reasoning_effort',
          },
        },
      })),
    });
    Object.assign(mockSettings, {
      isTrusted: true,
      merged: { model: { preferences: {} } },
      reloadScopesFromDiskAtomically: vi.fn(() => true),
      forScope: vi.fn((scope: SettingScope) =>
        scope === SettingScope.Workspace
          ? mockSettings.workspace
          : mockSettings.user,
      ),
    });
    session.setSessionReasoningSelection('high');
    switchModelSpy.mockImplementation(
      async (authType: AuthType, modelId: string) => {
        setTestAuthType(authType);
        setTestModel(modelId);
        live.model = modelId;
        live.reasoning = undefined;
      },
    );
    persistSubscriptionModelMock.mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    await expect(
      session.setModel({
        sessionId: 'test-session-id',
        modelId: `gpt-5.4(${AuthType.USE_OPENAI})`,
      }),
    ).rejects.toThrow('disk full');

    expect(live.model).toBe('qwen3.8-max');
    expect(live.reasoning).toEqual({ effort: 'high' });
  });

  it('writes enabled:true without deleting reasoning for a toggle-only model default', () => {
    const modelKey = 'openai/toggle-model#route-a';
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-session-reasoning-'));
    try {
      const makeFile = (
        filePath: string,
        data: Record<string, unknown>,
      ): SettingsFile => ({
        path: filePath,
        settings: structuredClone(data),
        originalSettings: structuredClone(data),
      });
      const userData = {
        model: {
          preferences: {
            [modelKey]: { reasoning: { effort: 'high' } },
          },
        },
      };
      const userPath = path.join(dir, 'user-settings.json');
      const workspacePath = path.join(dir, 'workspace-settings.json');
      const systemDefaultsPath = path.join(dir, 'system-defaults.json');
      writeFileSync(userPath, JSON.stringify(userData, null, 2));
      writeFileSync(workspacePath, '{}');
      writeFileSync(
        systemDefaultsPath,
        JSON.stringify(
          {
            model: {
              preferences: {
                [modelKey]: { reasoning: { enabled: false } },
              },
            },
          },
          null,
          2,
        ),
      );
      const settings = new LoadedSettings(
        makeFile(path.join(dir, 'system.json'), {}),
        makeFile(systemDefaultsPath, {
          model: {
            preferences: { [modelKey]: { reasoning: { enabled: false } } },
          },
        }),
        makeFile(userPath, userData),
        makeFile(workspacePath, {}),
        true,
        new Set(),
      );
      Object.assign(mockConfig, {
        getSessionSourceType: vi.fn(() => undefined),
        getExecutionEnvironment: vi.fn(() => undefined),
        getShellExecutionSandbox: vi.fn(() => undefined),
        getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
        getModel: vi.fn(() => 'toggle-model'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getContentGeneratorConfig: vi.fn(() => ({
          model: 'toggle-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        })),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: {},
          capabilities: {
            reasoning: {
              thinking: true,
              toggleOnly: true,
              disableField: 'enable_thinking',
            },
          },
        })),
        getCurrentModelRegistryBaseUrl: vi.fn(() => 'https://example.test/v1'),
        getModelPreferenceKey: vi.fn(() => modelKey),
        usesWorkspaceModelPreferences: vi.fn(() => false),
        setModelPreferences: vi.fn(),
      });
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, settings),
      );

      expect(session.persistModelReasoningPreference('default')).toEqual({
        persisted: true,
        scope: 'user',
      });
      expect(
        JSON.parse(readFileSync(userPath, 'utf8')).model?.preferences?.[
          modelKey
        ]?.reasoning,
      ).toEqual({ enabled: true, effort: 'high' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes reasoning for a tiered model default', () => {
    const modelKey = 'openai/tiered-model#route-a';
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-session-reasoning-'));
    try {
      const makeFile = (
        filePath: string,
        data: Record<string, unknown>,
      ): SettingsFile => ({
        path: filePath,
        settings: structuredClone(data),
        originalSettings: structuredClone(data),
      });
      const userData = {
        model: {
          preferences: {
            [modelKey]: { reasoning: { enabled: false, effort: 'high' } },
          },
        },
      };
      const userPath = path.join(dir, 'user-settings.json');
      const workspacePath = path.join(dir, 'workspace-settings.json');
      writeFileSync(userPath, JSON.stringify(userData, null, 2));
      writeFileSync(workspacePath, '{}');
      const settings = new LoadedSettings(
        makeFile(path.join(dir, 'system.json'), {}),
        makeFile(path.join(dir, 'system-defaults.json'), {}),
        makeFile(userPath, userData),
        makeFile(workspacePath, {}),
        true,
        new Set(),
      );
      Object.assign(mockConfig, {
        getSessionSourceType: vi.fn(() => undefined),
        getExecutionEnvironment: vi.fn(() => undefined),
        getShellExecutionSandbox: vi.fn(() => undefined),
        getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
        getModel: vi.fn(() => 'tiered-model'),
        getAuthType: vi.fn(() => AuthType.USE_OPENAI),
        getContentGeneratorConfig: vi.fn(() => ({
          model: 'tiered-model',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://example.test/v1',
        })),
        getResolvedModelConfig: vi.fn(() => ({
          generationConfig: {},
          capabilities: {
            reasoning: {
              thinking: true,
              efforts: ['low', 'high'],
              disableField: 'enable_thinking',
            },
          },
        })),
        getCurrentModelRegistryBaseUrl: vi.fn(() => 'https://example.test/v1'),
        getModelPreferenceKey: vi.fn(() => modelKey),
        usesWorkspaceModelPreferences: vi.fn(() => false),
        setModelPreferences: vi.fn(),
      });
      setTestSession(
        new Session('test-session-id', mockConfig, mockClient, settings),
      );

      expect(session.persistModelReasoningPreference('default')).toEqual({
        persisted: true,
        scope: 'user',
      });
      expect(
        JSON.parse(readFileSync(userPath, 'utf8')).model?.preferences?.[
          modelKey
        ]?.reasoning,
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
