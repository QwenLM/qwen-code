/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockSessionStartSpan,
  realFsPromises,
  mockRestoreWorktreeContext,
  mockExtractDaemonTraceContext,
  mockWithDaemonSpan,
  mockHistoryReplay,
} from './__tests__/acp-agent-mocks.js';
import {
  bindRestoreMocks,
  spawnAgent,
  makeRestoreSettings,
  lastSessionMock,
  lastManagedConversationActivation,
  mockConfig,
  mockArgv,
} from './__tests__/acp-restore-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  SessionExecutionEngineError,
} from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../config/config.js';
import {
  AuthType,
  SessionService,
  ApprovalMode,
  hasSessionWriterFence,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import {
  DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY,
  DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY,
  DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY,
  SESSION_SOURCE_META_KEY,
  SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY,
} from '@qwen-code/acp-bridge';
import { DAEMON_OWNED_STANDALONE_CREATION_KEY } from '@qwen-code/acp-bridge/sessionSource';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../runtime/agent-session-source.js';
import {
  loadSettings,
  reloadEnvironment,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';

describe('QwenAgent loadSession / resumeSession', () => {
  it.each([
    { trusted: true, fenced: true },
    { trusted: true, fenced: false },
    { trusted: false, fenced: true },
  ])(
    'selects certified restore only for a trusted parent and a fence (trusted=$trusted, fenced=$fenced)',
    async ({ trusted, fenced }) => {
      bindRestoreMocks({ sessionExists: true });
      mockConfig.isSessionWriterLeaseEnabled = vi.fn(() => false);
      const { agent, agentPromise } = await spawnAgent(
        trusted ? 'parent' : undefined,
      );
      try {
        if (trusted)
          vi.mocked(hasSessionWriterFence).mockResolvedValueOnce(fenced);
        await agent.loadSession({
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        });
        expect(
          vi.mocked(loadCliConfig).mock.calls[0]?.[0].experimental
            ?.sessionWriterLease,
        ).toBe(trusted && fenced);
        if (trusted)
          expect(hasSessionWriterFence).toHaveBeenCalledWith(
            '/tmp/qwen-runtime-test',
            'persisted-1',
          );
        else expect(hasSessionWriterFence).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    { action: 'load', standalone: false },
    { action: 'resume', standalone: false },
    { action: 'load', standalone: true },
    { action: 'resume', standalone: true },
  ] as const)(
    'cold $action restores approval state before Session construction (standalone=$standalone)',
    async ({ action, standalone }) => {
      const innerConfig = bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [
            {
              uuid: 'approval-1',
              type: 'system',
              subtype: 'session_approval_mode',
              systemPayload: { mode: ApprovalMode.YOLO },
            },
            { role: 'user', parts: [{ text: 'hello' }] },
          ],
        },
      });
      const { agent, agentPromise } = await spawnAgent(
        standalone ? 'expected-capability' : undefined,
      );
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        ...(standalone
          ? {
              _meta: {
                [SESSION_SOURCE_META_KEY]: {
                  sourceType: 'standalone',
                  [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
                },
              },
            }
          : {}),
      };

      try {
        if (action === 'load') {
          await agent.loadSession(request);
        } else {
          await agent.resumeSession(request);
        }

        expect(innerConfig.getApprovalMode()).toBe(ApprovalMode.YOLO);
        expect(innerConfig.setApprovalMode).toHaveBeenCalledWith(
          ApprovalMode.YOLO,
          { fromSessionRestore: true },
        );
        expect(
          innerConfig.setApprovalMode.mock.invocationCallOrder[0],
        ).toBeLessThan(vi.mocked(Session).mock.invocationCallOrder[0]!);
        expect(
          innerConfig.getChatRecordingService().recordSessionApprovalMode,
        ).not.toHaveBeenCalled();
        expect(
          (
            agent as unknown as {
              sessionApprovalModeConverged: Map<string, ApprovalMode>;
            }
          ).sessionApprovalModeConverged.get('persisted-1'),
        ).toBe(ApprovalMode.DEFAULT);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['load', true, false],
    ['resume', true, false],
    ['load', false, false],
    ['load', true, true],
  ] as const)(
    '%s handles signed-out subscription with a saved API model (route=%s, enforced=%s)',
    async (action, hasRoute, enforced) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      const baseUrl = 'https://modelstudio.example/v1';
      const modelId = 'qwen3.7-plus';
      let authType = AuthType.QWEN_SUBSCRIPTION;
      innerConfig.getAuthType.mockImplementation(() => authType);
      innerConfig
        .getModelsConfig()
        .getCurrentAuthType.mockImplementation(() => authType);
      innerConfig.getModel.mockReturnValue('qwen3.8-max');
      innerConfig.refreshAuth.mockImplementation(async () => {
        if (authType === AuthType.QWEN_SUBSCRIPTION) {
          throw new SubscriptionOAuthError('session_changed');
        }
      });
      innerConfig.switchModel.mockImplementation(async (nextAuth, nextId) => {
        authType = nextAuth;
        innerConfig.getModel.mockReturnValue(nextId);
      });
      const getResolvedModelConfig = vi
        .fn()
        .mockReturnValue(
          hasRoute ? { id: modelId, baseUrl, generationConfig: {} } : undefined,
        );
      Object.assign(innerConfig, { getResolvedModelConfig });
      const setValue = vi.fn();
      vi.mocked(loadSettings).mockReturnValue({
        ...makeRestoreSettings(),
        merged: {
          mcpServers: {},
          security: {
            auth: {
              selectedType: AuthType.QWEN_SUBSCRIPTION,
              ...(enforced ? { enforcedType: AuthType.QWEN_SUBSCRIPTION } : {}),
            },
          },
        },
        user: {
          settings: {
            security: { auth: { selectedType: AuthType.USE_OPENAI } },
            model: { name: modelId, baseUrl },
          },
        },
        setValue,
      } as unknown as LoadedSettings);
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        const restore =
          action === 'load'
            ? agent.loadSession(params)
            : agent.resumeSession(params);
        if (hasRoute && !enforced) {
          await restore;
          expect(getResolvedModelConfig).toHaveBeenCalledWith(
            AuthType.USE_OPENAI,
            modelId,
            baseUrl,
          );
          expect(innerConfig.switchModel).toHaveBeenCalledExactlyOnceWith(
            AuthType.USE_OPENAI,
            modelId,
            { baseUrl },
          );
          expect(innerConfig.refreshAuth).toHaveBeenLastCalledWith(
            AuthType.USE_OPENAI,
            true,
          );
          expect(lastSessionMock?.getId()).toBe(params.sessionId);
        } else {
          await expect(restore).rejects.toThrow('session_changed');
          expect(innerConfig.switchModel).not.toHaveBeenCalled();
        }
        expect(setValue).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['trusted', 'untrusted', 'enforced'])(
    'handles subscription startup metadata for a %s session',
    async (mode) => {
      bindRestoreMocks({ sessionExists: false });
      vi.mocked(loadSettings).mockReturnValue({
        ...makeRestoreSettings(),
        isTrusted: true,
        merged: {
          mcpServers: {},
          security: {
            auth: {
              enforcedType:
                mode === 'enforced' ? AuthType.USE_OPENAI : undefined,
            },
          },
        },
      } as LoadedSettings);
      const { agent, agentPromise } = await spawnAgent(
        mode === 'untrusted' ? undefined : 'parent',
      );
      try {
        const request = agent.newSession({
          cwd: '/tmp',
          mcpServers: [],
          _meta: {
            [SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY]: 'qwen3.8-max',
          },
        });
        if (mode === 'enforced') {
          await expect(request).rejects.toThrow(
            'Authentication is restricted by policy',
          );
          expect(loadCliConfig).not.toHaveBeenCalled();
          return;
        }
        await request;
        const argv = vi.mocked(loadCliConfig).mock.calls.at(-1)![1];
        if (mode === 'trusted') {
          expect(argv).toMatchObject({
            authType: AuthType.QWEN_SUBSCRIPTION,
            model: 'qwen3.8-max',
          });
        } else {
          expect(argv.model).not.toBe('qwen3.8-max');
        }
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['newSession', 'loadSession', 'resumeSession'] as const)(
    'passes the saved subscription fallback for %s without a recorded route',
    async (method) => {
      const config = bindRestoreMocks({
        sessionExists: method !== 'newSession',
      });
      config
        .getModelsConfig()
        .getCurrentAuthType.mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
      config.getModel.mockReturnValue('legacy-api-model');
      const setValue = vi.fn();
      vi.mocked(loadSettings).mockReturnValue({
        ...makeRestoreSettings(),
        isTrusted: true,
        workspaceSettingsActive: true,
        user: {
          settings: {
            security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
            model: { name: 'qwen3.8-max' },
          },
        },
        workspace: {
          settings: { model: { name: 'legacy-api-model', baseUrl: '' } },
        },
        system: { settings: {} },
        setValue,
      } as unknown as LoadedSettings);
      const { agent, agentPromise } = await spawnAgent();

      try {
        await agent[method]({
          cwd: '/tmp',
          mcpServers: [],
          sessionId: 'persisted-1',
        });
        expect(config.refreshAuth).toHaveBeenCalledExactlyOnceWith(
          AuthType.QWEN_SUBSCRIPTION,
          true,
          'qwen3.8-max',
        );
        expect(setValue).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(
    (['loadSession', 'resumeSession'] as const).flatMap((method) =>
      (['removed', 'missing-key', 'healthy'] as const).map((route) => ({
        method,
        route,
      })),
    ),
  )(
    '$method restores a $route historical API route with a shadowed subscription default',
    async ({ method, route }) => {
      const config = bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [
            {
              uuid: 'route-1',
              type: 'system',
              subtype: 'session_model',
              systemPayload: {
                modelId: 'recorded-api-model',
                authType: AuthType.USE_OPENAI,
              },
            },
          ],
        },
      });
      let authType = AuthType.QWEN_SUBSCRIPTION;
      let model = 'legacy-api-model';
      config.getAuthType.mockImplementation(() => authType);
      config
        .getModelsConfig()
        .getCurrentAuthType.mockImplementation(() => authType);
      config.getModel.mockImplementation(() => model);
      config.switchModel.mockImplementation(async (nextAuth, nextModel) => {
        if (route === 'removed' && nextModel === 'recorded-api-model') {
          throw new Error('Model not found');
        }
        if (
          nextAuth === AuthType.QWEN_SUBSCRIPTION &&
          nextModel !== 'qwen3.8-max'
        ) {
          throw new Error('Unavailable subscription model');
        }
        authType = nextAuth;
        model = nextModel;
      });
      config.refreshAuth.mockImplementation(async (...args: unknown[]) => {
        if (authType === AuthType.USE_OPENAI && route === 'missing-key') {
          throw new Error('Missing API key');
        }
        if (
          authType === AuthType.QWEN_SUBSCRIPTION &&
          model !== 'qwen3.8-max'
        ) {
          if (args[2] !== 'qwen3.8-max') throw new Error('Run /model');
          model = 'qwen3.8-max';
        }
      });
      const refreshSubscriptionModels = vi
        .fn()
        .mockResolvedValue({ models: ['qwen3.8-max'] });
      Object.assign(config, {
        refreshSubscriptionModels,
        getAvailableModelsForAuthType: vi.fn(() => [
          { id: 'qwen3.8-max', authType: AuthType.QWEN_SUBSCRIPTION },
        ]),
      });
      const setValue = vi.fn();
      vi.mocked(loadSettings).mockReturnValue({
        ...makeRestoreSettings(),
        isTrusted: true,
        workspaceSettingsActive: true,
        user: {
          settings: {
            security: { auth: { selectedType: AuthType.QWEN_SUBSCRIPTION } },
            model: { name: 'qwen3.8-max' },
          },
        },
        workspace: {
          settings: { model: { name: 'legacy-api-model', baseUrl: '' } },
        },
        system: { settings: {} },
        setValue,
      } as unknown as LoadedSettings);
      const { agent, agentPromise } = await spawnAgent();
      try {
        await agent[method]({
          cwd: '/tmp',
          mcpServers: [],
          sessionId: 'persisted-1',
        });
        expect(model).toBe(
          route === 'healthy' ? 'recorded-api-model' : 'qwen3.8-max',
        );
        expect(authType).toBe(
          route === 'healthy'
            ? AuthType.USE_OPENAI
            : AuthType.QWEN_SUBSCRIPTION,
        );
        if (route === 'healthy') {
          expect(refreshSubscriptionModels).not.toHaveBeenCalled();
          expect(config.switchModel).toHaveBeenCalledTimes(1);
        }
        expect(refreshSubscriptionModels).not.toHaveBeenCalled();
        expect(setValue).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('loadSession throws resourceNotFound when the persisted session is missing', async () => {
    bindRestoreMocks({ sessionExists: false });
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-missing',
        mcpServers: [],
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { uri: 'session:persisted-missing' },
    });
    expect(mockSessionStartSpan.setAttribute).toHaveBeenCalledWith(
      'qwen-code.daemon.session_restore.failed_stage',
      'existence_check',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['load', 'resume'] as const)(
    '%s returns a typed error for a Managed session',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      vi.mocked(loadCliConfig).mockRejectedValueOnce(
        new SessionExecutionEngineError(
          'persisted-1',
          'belongs to managed, cannot execute with legacy',
        ),
      );
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        await expect(
          action === 'load'
            ? agent.loadSession(params)
            : agent.resumeSession(params),
        ).rejects.toMatchObject({
          code: -32024,
          data: {
            errorKind: 'session_execution_engine_unavailable',
            sessionId: 'persisted-1',
          },
        });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['load', undefined],
    ['load', 'legacy'],
    ['resume', undefined],
    ['resume', 'legacy'],
  ] as const)(
    '%s verifies the paired engine %s before returning its receipt',
    async (action, engine) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          ...(engine
            ? { _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } }
            : {}),
        };
        const response = (
          action === 'load'
            ? await agent.loadSession(params)
            : await agent.resumeSession(params)
        ) as { _meta?: Record<string, unknown> };

        const hostPolicy = vi.mocked(loadCliConfig).mock.calls[0]![9];
        expect(hostPolicy?.executionEngine).toBe(engine);
        expect(hostPolicy?.sessionRestore).toBeDefined();
        expect(response._meta?.[SESSION_EXECUTION_ENGINE_META_KEY]).toBe(
          engine,
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s refuses a Managed selection before loading a Legacy Config',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed' },
        };
        await expect(
          action === 'load'
            ? agent.loadSession(params)
            : agent.resumeSession(params),
        ).rejects.toMatchObject({
          code: -32024,
          data: {
            errorKind: 'session_execution_engine_unavailable',
            sessionId: 'persisted-1',
          },
        });
        expect(loadCliConfig).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s binds sessionIdContext while loading the Config',
    async (action) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      let configLoadSessionContext: string | undefined;
      vi.mocked(loadCliConfig).mockImplementationOnce(async () => {
        configLoadSessionContext = sessionIdContext.getStore();
        return innerConfig as unknown as Config;
      });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        expect(configLoadSessionContext).toBe('persisted-1');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['load', 'standalone'],
    ['resume', 'standalone'],
    ['load', AGENT_HOST_SESSION_SOURCE_TYPE],
    ['resume', AGENT_HOST_SESSION_SOURCE_TYPE],
    ['load', AGENT_SESSION_SOURCE_TYPE],
    ['resume', AGENT_SESSION_SOURCE_TYPE],
  ] as const)(
    '%s rejects a %s restore without a trusted daemon parent',
    async (action, sourceType) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const request = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [SESSION_SOURCE_META_KEY]: {
              sourceType,
              ...(sourceType === 'standalone'
                ? { [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true }
                : {}),
            },
          },
        };

        await expect(
          action === 'load'
            ? agent.loadSession(request)
            : agent.resumeSession(request),
        ).rejects.toThrow(
          sourceType === 'standalone'
            ? '`standalone` is reserved for daemon-owned session restore'
            : sourceType === AGENT_SESSION_SOURCE_TYPE
              ? '`agent` is reserved for daemon-owned workspace agent restore'
              : '`agent-host` is reserved for daemon-owned host restore',
        );
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s defers standalone restore side effects until managed activation',
    async (action) => {
      let mergedSettings: Record<string, unknown> = {
        mcpServers: {},
        env: { QWEN_TEST_DEFERRED_ENV: 'old' },
      };
      const refreshedMergedSettings = {
        mcpServers: {},
        env: { QWEN_TEST_DEFERRED_ENV: 'new' },
      };
      const reloadScopesFromDiskAtomically = vi.fn(() => {
        if (reloadScopesFromDiskAtomically.mock.calls.length > 1) {
          mergedSettings = refreshedMergedSettings;
        }
        return true;
      });
      const settings = {
        get merged() {
          return mergedSettings;
        },
        reloadScopesFromDiskAtomically,
        getSystemHooks: vi.fn().mockReturnValue(undefined),
        getUserHooks: vi.fn().mockReturnValue({}),
        getProjectHooks: vi.fn().mockReturnValue({}),
      } as unknown as LoadedSettings;
      const innerConfig = bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [{ role: 'user', parts: [{ text: 'restored' }] }],
        },
      });
      innerConfig.getModel = vi.fn().mockReturnValue('qwen3.8-max');
      innerConfig.getContentGeneratorConfig = vi
        .fn()
        .mockReturnValue(undefined);
      vi.mocked(loadSettings).mockReturnValue(settings);
      const { agent, agentPromise } = await spawnAgent('expected-capability');

      try {
        const request = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [SESSION_SOURCE_META_KEY]: {
              sourceType: 'standalone',
              [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
            },
          },
        };
        const response = (
          action === 'load'
            ? await agent.loadSession(request)
            : await agent.resumeSession(request)
        ) as {
          configOptions: Array<{ id: string }>;
        };

        expect(response.configOptions.map((option) => option.id)).toEqual([
          'mode',
          'model',
        ]);
        expect(innerConfig.refreshAuth).not.toHaveBeenCalled();
        expect(innerConfig.activateProvisionalWorkspace).not.toHaveBeenCalled();
        expect(
          innerConfig.hydrateSessionRestoreFileHistory,
        ).not.toHaveBeenCalled();
        expect(innerConfig.loadPausedBackgroundAgents).not.toHaveBeenCalled();
        expect(lastManagedConversationActivation).toEqual(expect.any(Function));
        expect(reloadScopesFromDiskAtomically).toHaveBeenCalledOnce();
        vi.mocked(reloadEnvironment).mockClear();

        await lastManagedConversationActivation!();
        expect(
          innerConfig.getLlmClient().refreshStartupContextReminder,
        ).toHaveBeenCalledOnce();
        if (action === 'load') {
          expect(
            innerConfig.getLlmClient().refreshStartupContextReminder.mock
              .invocationCallOrder[0],
          ).toBeGreaterThan(
            lastSessionMock!.replayHistory.mock.invocationCallOrder[0]!,
          );
        }

        expect(reloadScopesFromDiskAtomically).toHaveBeenCalledTimes(2);
        expect(reloadScopesFromDiskAtomically).toHaveBeenLastCalledWith([
          SettingScope.User,
          SettingScope.Workspace,
        ]);
        expect(reloadEnvironment).toHaveBeenCalledWith(
          refreshedMergedSettings,
          '/tmp',
          undefined,
          expect.anything(),
        );
        expect(innerConfig.refreshAuth).toHaveBeenCalledOnce();
        expect(innerConfig.activateProvisionalWorkspace).toHaveBeenCalledOnce();
        expect(
          innerConfig.refreshAuth.mock.invocationCallOrder[0],
        ).toBeLessThan(
          innerConfig.activateProvisionalWorkspace.mock.invocationCallOrder[0]!,
        );
        expect(
          innerConfig.hydrateSessionRestoreFileHistory,
        ).toHaveBeenCalledOnce();
        expect(innerConfig.loadPausedBackgroundAgents).toHaveBeenCalledOnce();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('keeps the current environment when deferred activation cannot refresh settings', async () => {
    const settings = {
      merged: {
        mcpServers: {},
        env: { QWEN_TEST_DEFERRED_ENV: 'stale' },
      },
      reloadScopesFromDiskAtomically: vi
        .fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    bindRestoreMocks({ sessionExists: true });
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await spawnAgent('expected-capability');

    try {
      await agent.loadSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      });
      vi.mocked(reloadEnvironment).mockClear();

      await lastManagedConversationActivation!();

      expect(settings.reloadScopesFromDiskAtomically).toHaveBeenCalledTimes(2);
      expect(reloadEnvironment).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('skips loadEnvironment and reloadEnvironment for foreign worktree sessions', async () => {
    const worktreeCwd = '/work/worktree-isolated-env';
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/tmp');
    const settings = {
      merged: {
        mcpServers: {},
        env: { QWEN_TEST_WORKTREE_ENV: 'from-worktree' },
      },
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const innerConfig = bindRestoreMocks({ sessionExists: true });
    innerConfig.getTargetDir = vi.fn().mockReturnValue(worktreeCwd);
    innerConfig.storage.getProjectRoot = vi.fn().mockReturnValue(worktreeCwd);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await spawnAgent('expected-capability');

    try {
      vi.mocked(loadSettings).mockClear();
      vi.mocked(reloadEnvironment).mockClear();

      await agent.loadSession({
        cwd: worktreeCwd,
        sessionId: 'persisted-worktree-1',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      });
      await lastManagedConversationActivation!();

      expect(loadSettings).toHaveBeenCalledWith(worktreeCwd, {
        skipLoadEnvironment: true,
      });
      expect(reloadEnvironment).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('still reloads env for a post-cd subdirectory of the daemon workspace', async () => {
    // A literal '/tmp' root breaks where the temp root is a symlink (macOS
    // /tmp -> /private/tmp): the root canonicalises through the symlink while
    // a non-existent child falls back to its unresolved spelling.
    const daemonRoot = await realFsPromises.realpath(
      await realFsPromises.mkdtemp(path.join(os.tmpdir(), 'post-cd-root-')),
    );
    const subdirCwd = path.join(daemonRoot, 'packages', 'core');
    await realFsPromises.mkdir(subdirCwd, { recursive: true });
    mockConfig.getTargetDir = vi.fn().mockReturnValue(daemonRoot);
    const settings = {
      merged: { mcpServers: {}, env: { QWEN_TEST_SUBDIR_ENV: 'from-subdir' } },
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const innerConfig = bindRestoreMocks({ sessionExists: true });
    // `session/cd` moved the live target dir into a subdirectory; the
    // admission-bound storage root still names the daemon's own workspace.
    innerConfig.getTargetDir = vi.fn().mockReturnValue(subdirCwd);
    innerConfig.storage.getProjectRoot = vi.fn().mockReturnValue(daemonRoot);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await spawnAgent('expected-capability');

    try {
      vi.mocked(reloadEnvironment).mockClear();
      await agent.loadSession({
        cwd: subdirCwd,
        sessionId: 'persisted-subdir-1',
        mcpServers: [],
        _meta: {
          [SESSION_SOURCE_META_KEY]: {
            sourceType: 'standalone',
            [DAEMON_OWNED_STANDALONE_CREATION_KEY]: true,
          },
        },
      });
      await lastManagedConversationActivation!();

      expect(reloadEnvironment).toHaveBeenCalledWith(
        expect.anything(),
        subdirCwd,
        undefined,
        expect.anything(),
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['loadSession', 'resumeSession'])(
    'keeps the daemon settings cache on its own workspace after a foreign %s',
    async (method) => {
      mockConfig.getTargetDir = vi.fn().mockReturnValue('/tmp');
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      let seq = 0;
      innerConfig.getSessionId = vi.fn(() => `restore-owner-${++seq}`);
      const { agent, agentPromise } = await spawnAgent('expected-capability');
      try {
        const cache = () =>
          (agent as unknown as { settings: LoadedSettings }).settings;
        const daemonSettings = cache();
        const restore =
          method === 'loadSession'
            ? agent.loadSession.bind(agent)
            : agent.resumeSession.bind(agent);

        await restore({
          cwd: '/work/foreign-restore-cache',
          sessionId: 'persisted-foreign-1',
          mcpServers: [],
        });
        expect(cache()).toBe(daemonSettings);

        // Positive control: an own-workspace restore does republish, so the
        // assertion above is ownership rather than a cache that never moves.
        await restore({
          cwd: '/tmp',
          sessionId: 'persisted-own-1',
          mcpServers: [],
        });
        expect(cache()).not.toBe(daemonSettings);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('skips loadEnvironment when publishing a foreign worktree session', async () => {
    const worktreeCwd = '/work/worktree-immediate-env';
    mockConfig.getTargetDir = vi.fn().mockReturnValue('/tmp');
    const settings = {
      merged: {
        mcpServers: {},
        env: { QWEN_TEST_WORKTREE_ENV: 'from-worktree' },
      },
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const innerConfig = bindRestoreMocks({ sessionExists: true });
    innerConfig.getTargetDir = vi.fn().mockReturnValue(worktreeCwd);
    innerConfig.storage.getProjectRoot = vi.fn().mockReturnValue(worktreeCwd);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await spawnAgent('expected-capability');

    try {
      vi.mocked(loadSettings).mockClear();
      vi.mocked(reloadEnvironment).mockClear();

      await agent.newSession({
        cwd: worktreeCwd,
        mcpServers: [],
      });

      expect(loadSettings).toHaveBeenCalledWith(worktreeCwd, {
        skipLoadEnvironment: true,
      });
      // Without `_meta` this request is not a provisional standalone, so
      // `createAndStoreSession` takes the INLINE activation branch and the
      // reload really is reachable here — assert it stayed suppressed.
      expect(reloadEnvironment).not.toHaveBeenCalled();

      // Positive control: the same inline path on the daemon's own workspace
      // does reload, so the assertion above is not a branch that never fires.
      vi.mocked(reloadEnvironment).mockClear();
      let seq = 0;
      innerConfig.getSessionId = vi.fn(() => `inline-own-${++seq}`);
      innerConfig.getTargetDir = vi.fn().mockReturnValue('/tmp');
      innerConfig.storage.getProjectRoot = vi.fn().mockReturnValue('/tmp');
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      expect(reloadEnvironment).toHaveBeenCalledWith(
        expect.anything(),
        '/tmp',
        undefined,
        expect.anything(),
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['load', 'resume'] as const)(
    '%s skips the restore hint when the switch is off',
    async (action) => {
      bindRestoreMocks({
        sessionExists: true,
        hintAskUserQuestionRestore: true,
      });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        const response =
          action === 'load'
            ? await agent.loadSession(params)
            : await agent.resumeSession(params);

        expect(
          lastSessionMock?.shouldHintAskUserQuestionRestore,
        ).not.toHaveBeenCalled();
        expect(
          (response as { _meta?: Record<string, unknown> })._meta?.[
            'qwen.daemon.restoreAskUserQuestion'
          ],
        ).toBeUndefined();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s attaches the restore hint when the switch is on',
    async (action) => {
      bindRestoreMocks({
        sessionExists: true,
        hintAskUserQuestionRestore: true,
      });
      mockArgv.restoreAskUserQuestion = true;
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        const response =
          action === 'load'
            ? await agent.loadSession(params)
            : await agent.resumeSession(params);

        expect(
          lastSessionMock?.shouldHintAskUserQuestionRestore,
        ).toHaveBeenCalledOnce();
        expect(
          (response as { _meta?: Record<string, unknown> })._meta?.[
            'qwen.daemon.restoreAskUserQuestion'
          ],
        ).toBe(true);
      } finally {
        mockArgv.restoreAskUserQuestion = undefined;
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s suppresses AUQ preservation when the daemon declines the re-hang',
    async (action) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY]: true,
          },
        };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        expect(
          innerConfig.suppressRestorableAskUserQuestionPreservation,
        ).toHaveBeenCalledOnce();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s keeps AUQ preservation without the suppress meta key',
    async (action) => {
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
        };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        expect(
          innerConfig.suppressRestorableAskUserQuestionPreservation,
        ).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s holds cold automatic work before replay services for the private parent',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent('worktree-parent');
      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
          },
        };
        if (action === 'load') await agent.loadSession(params);
        else await agent.resumeSession(params);

        expect(
          lastSessionMock!.deferAutomaticWorkUntilCwdRestore,
        ).toHaveBeenCalledOnce();
        expect(
          lastSessionMock!.deferAutomaticWorkUntilCwdRestore.mock
            .invocationCallOrder[0],
        ).toBeLessThan(
          lastSessionMock!.startCronScheduler.mock.invocationCallOrder[0]!,
        );
        expect(
          lastSessionMock!.releaseAutomaticWorkAfterCwdRestore,
        ).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s rejects automatic-work deferral from an untrusted parent',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();
      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY]: true,
          },
        };
        await expect(
          action === 'load'
            ? agent.loadSession(params)
            : agent.resumeSession(params),
        ).rejects.toThrow('requires a trusted private ACP parent');
        expect(Session).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s leaves worktree sidecar validation to the daemon when requested',
    async (action) => {
      bindRestoreMocks({ sessionExists: true });
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: 'persisted-1',
          mcpServers: [],
          _meta: {
            [DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY]: true,
          },
        };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        expect(mockRestoreWorktreeContext).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    'profiles %s restore stages under the daemon trace context',
    async (action) => {
      bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [{ role: 'user', parts: [{ text: 'restored' }] }],
        },
      });
      const parentContext = { trace: 'restore-parent' };
      mockExtractDaemonTraceContext.mockReturnValue(parentContext);
      const { agent, agentPromise } = await spawnAgent();
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
        _meta: { 'qwen.telemetry.traceparent': 'daemon-parent' },
      };

      if (action === 'load') {
        await agent.loadSession(request);
      } else {
        await agent.resumeSession(request);
      }

      expect(mockExtractDaemonTraceContext).toHaveBeenCalledWith(request);
      expect(mockWithDaemonSpan).toHaveBeenCalledWith(
        'qwen-code.daemon.session_restore',
        {
          'qwen-code.daemon.operation': `acp_session_${action}`,
          'qwen-code.daemon.session_restore.action': action,
          'session.id': 'persisted-1',
        },
        expect.any(Function),
        { parentContext },
      );
      const attributes = Object.fromEntries(
        mockSessionStartSpan.setAttribute.mock.calls,
      );
      const historyReplayValue =
        attributes['qwen-code.daemon.session_restore.history_replay_ms'];
      expect(
        action === 'load'
          ? typeof historyReplayValue === 'number'
          : historyReplayValue === undefined,
      ).toBe(true);
      expect(attributes).toEqual(
        expect.objectContaining({
          'qwen-code.daemon.session_restore.settings_load_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.existence_check_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.config_setup_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.restore_session_model_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.auth_ms': expect.any(Number),
          'qwen-code.daemon.session_restore.file_system_setup_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.session_register_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.runtime_initialize_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.response_build_ms':
            expect.any(Number),
          'qwen-code.daemon.session_restore.post_replay_services_ms':
            expect.any(Number),
        }),
      );
      // Mirror of the live-path test's `existence_check_ms` absence check.
      // Hoisting `live_restore` out of its `if (liveSession)` guard would make
      // cold loads report a stage that implies a live session existed,
      // polluting restore-stage dashboards while every test stayed green.
      expect(
        attributes['qwen-code.daemon.session_restore.live_restore_ms'],
      ).toBeUndefined();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    'cold %s authenticates the restored model before initializing chat counters',
    async (action) => {
      const innerConfig = bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [
            {
              uuid: 'model-1',
              type: 'system',
              subtype: 'session_model',
              systemPayload: {
                modelId: 'qwen3-coder-plus',
                authType: 'openai',
              },
            },
            { role: 'user', parts: [{ text: 'hello' }] },
          ],
        },
      });
      const client = innerConfig.getLlmClient();
      client.isInitialized.mockReturnValue(false);
      client.initialize.mockImplementation(async () => {
        client.isInitialized.mockReturnValue(true);
      });
      innerConfig.initialize.mockImplementation(
        async (options?: Parameters<Config['initialize']>[0]) => {
          if (!options?.skipLlmInitialization) await client.initialize();
        },
      );
      const { agent, agentPromise } = await spawnAgent();
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      };

      if (action === 'load') {
        await agent.loadSession(request);
      } else {
        await agent.resumeSession(request);
      }

      expect(innerConfig.switchModel).toHaveBeenCalledWith(
        'openai',
        'qwen3-coder-plus',
        undefined,
      );
      expect(innerConfig.switchModel.mock.invocationCallOrder[0]).toBeLessThan(
        innerConfig.refreshAuth.mock.invocationCallOrder[0],
      );
      expect(client.initialize).toHaveBeenCalledOnce();
      expect(innerConfig.refreshAuth.mock.invocationCallOrder[0]).toBeLessThan(
        client.initialize.mock.invocationCallOrder[0],
      );
      expect(
        innerConfig.getChatRecordingService().recordSessionModel,
      ).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it.each(['load', 'resume'] as const)(
    'cold %s restores the recorded session reasoning effort',
    async (action) => {
      const innerConfig = bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [
            {
              uuid: 'model-1',
              type: 'system',
              subtype: 'session_model',
              systemPayload: {
                modelId: 'qwen3-coder-plus',
                authType: 'openai',
                reasoningEffort: 'max',
              },
            },
          ],
        },
      });
      innerConfig.switchModel.mockImplementation(
        async (authType: AuthType, modelId: string) => {
          innerConfig.getAuthType.mockReturnValue(authType);
          innerConfig.getModel.mockReturnValue(modelId);
        },
      );
      const { agent, agentPromise } = await spawnAgent();
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      };

      if (action === 'load') {
        await agent.loadSession(request);
      } else {
        await agent.resumeSession(request);
      }

      expect(
        lastSessionMock?.restoreSessionReasoningSelection,
      ).toHaveBeenCalledWith('max');
      expect(innerConfig.switchModel.mock.invocationCallOrder[0]).toBeLessThan(
        lastSessionMock!.restoreSessionReasoningSelection.mock
          .invocationCallOrder[0]!,
      );

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('cold resume still succeeds when restoring the session model fails', async () => {
    const innerConfig = bindRestoreMocks({
      sessionExists: true,
      resumedConversation: {
        messages: [
          {
            uuid: 'model-1',
            type: 'system',
            subtype: 'session_model',
            systemPayload: {
              modelId: 'missing-model',
              authType: 'openai',
              reasoningEffort: 'max',
            },
          },
        ],
      },
    });
    innerConfig.switchModel.mockRejectedValue(new Error('unknown model'));
    const { agent, agentPromise } = await spawnAgent();

    await expect(
      agent.resumeSession({
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        models: expect.any(Object),
      }),
    );

    expect(
      lastSessionMock?.restoreSessionReasoningSelection,
    ).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['load', 'resume'] as const)(
    'profiles the live %s restore path without an existence check',
    async (action) => {
      mockHistoryReplay.mockReset();
      mockHistoryReplay.mockResolvedValue(undefined);
      bindRestoreMocks({
        sessionExists: true,
        resumedConversation: {
          messages: [{ role: 'user', parts: [{ text: 'first' }] }],
        },
      });
      const { agent, agentPromise } = await spawnAgent();
      const request = {
        cwd: '/tmp',
        sessionId: 'persisted-1',
        mcpServers: [],
      };
      try {
        if (action === 'load') {
          await agent.loadSession(request);
        } else {
          await agent.resumeSession(request);
        }
        expect(mockWithDaemonSpan).toHaveBeenCalledWith(
          'qwen-code.daemon.session_restore',
          expect.objectContaining({
            'qwen-code.daemon.session_restore.action': action,
          }),
          expect.any(Function),
          {},
        );
        mockSessionStartSpan.setAttribute.mockClear();

        if (action === 'load') {
          await agent.loadSession(request);
        } else {
          await agent.resumeSession(request);
        }

        const attributes = Object.fromEntries(
          mockSessionStartSpan.setAttribute.mock.calls,
        );
        expect(
          attributes['qwen-code.daemon.session_restore.settings_load_ms'],
        ).toEqual(expect.any(Number));
        expect(
          attributes['qwen-code.daemon.session_restore.live_restore_ms'],
        ).toEqual(expect.any(Number));
        expect(
          attributes['qwen-code.daemon.session_restore.response_build_ms'],
        ).toEqual(expect.any(Number));
        expect(
          attributes['qwen-code.daemon.session_restore.existence_check_ms'],
        ).toBeUndefined();
        expect(
          attributes[
            'qwen-code.daemon.session_restore.restore_session_model_ms'
          ],
        ).toBeUndefined();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s normalizes mixed-case caller UUIDs before persisted lookup',
    async (action) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      const innerConfig = bindRestoreMocks({ sessionExists: true });
      innerConfig.getSessionId.mockReturnValue(sessionId);
      const { agent, agentPromise } = await spawnAgent();

      try {
        const params = {
          cwd: '/tmp',
          sessionId: sessionId.toUpperCase(),
          mcpServers: [],
        };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        const sessionService = vi.mocked(SessionService).mock.results[0]?.value;
        expect(sessionService).toBeDefined();
        expect(sessionService!.findSessionIdIgnoringCase).toHaveBeenCalledWith(
          sessionId,
        );

        await agent.cancel({ sessionId: params.sessionId });
        expect(lastSessionMock?.cancelPendingPrompt).toHaveBeenCalledOnce();
        expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each(['load', 'resume'] as const)(
    '%s adopts the persisted session id spelling before restore',
    async (action) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      const storageSessionId = sessionId.toUpperCase();
      const innerConfig = bindRestoreMocks({
        sessionExists: true,
        persistedSpelling: storageSessionId,
      });
      innerConfig.getSessionId.mockReturnValue(storageSessionId);
      const target = await fs.realpath(process.cwd());
      innerConfig.getTargetDir.mockReturnValue(target);
      const { agent, agentPromise, extMethod } = await spawnAgent(
        'expected-capability',
      );
      extMethod.mockImplementation(
        async (_method: string, params: Record<string, unknown>) => ({
          v: 1,
          trusted: [params['sessionId'] === sessionId],
        }),
      );

      try {
        const params = { cwd: target, sessionId, mcpServers: [] };
        if (action === 'load') {
          await agent.loadSession(params);
        } else {
          await agent.resumeSession(params);
        }

        const argv = vi.mocked(loadCliConfig).mock.calls.at(-1)?.[1] as
          | CliArgs
          | undefined;
        expect(argv?.resume).toBe(storageSessionId);

        expect(vi.mocked(Session).mock.calls.at(-1)?.[0]).toBe(sessionId);
        const provider = vi
          .mocked(loadCliConfig)
          .mock.calls.at(-1)?.[9]?.workflowAncestorTrustProvider;
        await expect(
          provider?.([path.dirname(target)], target),
        ).resolves.toEqual([true]);
        innerConfig.getSessionId.mockReturnValue('new-recording-session');
        await expect(
          provider?.([path.dirname(target)], target),
        ).resolves.toEqual([true]);
        expect(extMethod).toHaveBeenLastCalledWith(
          'qwen/control/workflow/ancestor-trust',
          {
            v: 1,
            sessionId,
            canonicalTargetDir: target,
            ancestorDirs: [path.dirname(target)],
          },
        );

        // The in-memory session map key is normalized, so caller-case
        // follow-up operations still reach the adopted session.
        await agent.cancel({ sessionId });
        expect(lastSessionMock?.cancelPendingPrompt).toHaveBeenCalledOnce();
        expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('emits one slow-restore diagnostic line when resumeSession exceeds the threshold', async () => {
    bindRestoreMocks({ sessionExists: true });
    const { agent, agentPromise } = await spawnAgent();
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let clock = 0;
    const perfSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => (clock += 100));
    try {
      await agent.resumeSession({ cwd: '/tmp', sessionId: 'persisted-1' });
      const lines = stderrWrite.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('Slow session_restore[resume]'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/status=ok sessionId=persisted-1/);
    } finally {
      perfSpy.mockRestore();
      stderrWrite.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
