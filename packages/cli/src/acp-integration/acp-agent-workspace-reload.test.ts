/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockDebugLogger } from './__tests__/acp-agent-mocks.js';
import {
  makeConfig,
  mockArgv,
  capturedAgentFactory,
  mockConnectionState,
} from './__tests__/acp-reload-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session, buildAvailableCommandsSnapshot } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  updateOutputLanguageFile,
  writeOutputLanguageAndRegisterPath,
} from '@qwen-code/serve/support/i18n/languageUtils.js';
import { setLanguageAsync } from '@qwen-code/serve/support/i18n/index.js';

describe('sessionLanguage multi-session propagation', () => {
  it('acknowledges User Skill cache failures but rejects settings reload failures', async () => {
    const reloadScopesFromDiskAtomically = vi.fn().mockReturnValue(true);
    const settings = {
      merged: {},
      reloadScopesFromDiskAtomically,
    } as unknown as LoadedSettings;
    const refreshCache = vi.fn().mockRejectedValue(new Error('cache failed'));
    const agentPromise = runAcpAgent(
      makeConfig({
        getSkillManager: () => ({ refreshCache }),
      }) as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    const change = {
      v: 1,
      revision: 1,
      kind: 'skills',
      reason: 'all',
      includeUserSettings: true,
    };
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, change),
      ).resolves.toEqual({
        v: 1,
        revision: 1,
        acknowledged: true,
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        configsRefreshed: 0,
        configsFailed: 1,
        reason: 'all',
      });
      expect(reloadScopesFromDiskAtomically).toHaveBeenCalledExactlyOnceWith([
        SettingScope.Workspace,
        SettingScope.User,
      ]);
      reloadScopesFromDiskAtomically.mockReturnValue(false);
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
          ...change,
          revision: 2,
        }),
      ).rejects.toThrow('Failed to reload workspace skill settings');
      expect(refreshCache).toHaveBeenCalledOnce();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([false, true])(
    'refreshes busy skill sessions and reports per-session failures (user=%s)',
    async (includeUserSettings) => {
      const bootstrapSettings = {
        merged: {},
        reloadScopeFromDisk: vi.fn().mockReturnValue(true),
        reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
        getSystemHooks: vi.fn().mockReturnValue(undefined),
        getUserHooks: vi.fn().mockReturnValue({}),
        getProjectHooks: vi.fn().mockReturnValue({}),
      } as unknown as LoadedSettings;
      const cfg1 = makeConfig({
        getSessionId: vi.fn().mockReturnValue('skill-1'),
      });
      const cfg2 = makeConfig({
        getSessionId: vi.fn().mockReturnValue('skill-2'),
      });
      const refresh1 = vi.fn().mockResolvedValue(undefined);
      const refresh2 = vi.fn().mockRejectedValue(new Error('client closed'));
      const reload1 = vi.fn();
      const reload2 = vi.fn();

      vi.mocked(loadSettings).mockReturnValue(bootstrapSettings);
      vi.mocked(loadCliConfig)
        .mockResolvedValueOnce(cfg1 as unknown as Config)
        .mockResolvedValueOnce(cfg2 as unknown as Config);
      vi.mocked(Session).mockImplementation(
        (id) =>
          ({
            getDefaultReasoningConfig: vi.fn(),
            getId: vi.fn().mockReturnValue(id),
            shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
            getConfig: vi.fn().mockReturnValue(id === 'skill-1' ? cfg1 : cfg2),
            isIdle: vi.fn().mockReturnValue(false),
            reloadSkillSettings: id === 'skill-1' ? reload1 : reload2,
            refreshSkillsFromSettings: id === 'skill-1' ? refresh1 : refresh2,
            sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
            installMods: vi.fn(),
            startCronScheduler: vi.fn(),
            dispose: vi.fn(),
            takeQueuedPeerDeliveries: () => [],
          }) as unknown as InstanceType<typeof Session>,
      );

      const agentPromise = runAcpAgent(
        makeConfig() as unknown as Config,
        bootstrapSettings,
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      });

      await agent.newSession({ cwd: '/skills', mcpServers: [] });
      await agent.newSession({ cwd: '/skills', mcpServers: [] });
      vi.mocked(bootstrapSettings.reloadScopeFromDisk).mockClear();
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {
          reason: 'settings',
          ...(includeUserSettings ? { includeUserSettings } : {}),
        }),
      ).resolves.toEqual({
        sessionsRefreshed: 1,
        sessionsFailed: 1,
        configsRefreshed: 0,
        configsFailed: 0,
        reason: 'settings',
      });

      if (includeUserSettings) {
        expect(
          bootstrapSettings.reloadScopesFromDiskAtomically,
        ).toHaveBeenCalledWith([SettingScope.Workspace, SettingScope.User]);
        expect(reload1).toHaveBeenCalledWith(true);
        expect(reload2).toHaveBeenCalledWith(true);
      } else {
        expect(bootstrapSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
          SettingScope.Workspace,
        );
      }
      expect(refresh1).toHaveBeenCalledOnce();
      expect(refresh2).toHaveBeenCalledOnce();
      expect(reload1).toHaveBeenCalledOnce();
      expect(reload2).toHaveBeenCalledOnce();
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'Session skill-2 skill refresh failed: Error: client closed',
      );

      const workspaceChange = agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceChange,
        {
          v: 1,
          revision: 1,
          kind: 'skills',
          reason: 'settings',
          ...(includeUserSettings ? { includeUserSettings } : {}),
        },
      );
      await expect(workspaceChange).resolves.toMatchObject({
        acknowledged: true,
        revision: 1,
        sessionsRefreshed: 1,
        sessionsFailed: 1,
        configsFailed: 0,
      });
      if (includeUserSettings) {
        refresh2.mockResolvedValue(undefined);
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
            v: 1,
            revision: 2,
            kind: 'skills',
            reason: 'settings',
            includeUserSettings: true,
          }),
        ).resolves.toMatchObject({ acknowledged: true, revision: 2 });
      }

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('adds and removes a workspace directory across live sessions and settings', async () => {
    // Canonicalize the temp root: macOS `os.tmpdir()` returns `/var/...` while
    // the handler resolves entries through `realpath` (`/private/var/...`).
    const scratch = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-dirs-')),
    );
    const workspaceRoot = path.join(scratch, 'ws');
    const extra = path.join(scratch, 'extra');
    await fs.mkdir(workspaceRoot);
    await fs.mkdir(extra);
    let agentPromise: Promise<unknown> | undefined;
    try {
      const { WorkspaceContext: RealWorkspaceContext } = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core')
      >('@qwen-code/qwen-code-core');
      const workspaceContext = new RealWorkspaceContext(workspaceRoot);
      const sessionContext = new RealWorkspaceContext(workspaceRoot);
      const addDirectoryContext = vi.fn().mockResolvedValue(undefined);
      const withDirectoryClient = (
        config: ReturnType<typeof makeConfig>,
      ): ReturnType<typeof makeConfig> => {
        const getLlmClient = config.getLlmClient;
        config.getLlmClient = vi.fn(() => ({
          ...getLlmClient(),
          addDirectoryContext,
        }));
        return config;
      };
      const bootstrapConfig = withDirectoryClient(
        makeConfig({
          getTargetDir: () => workspaceRoot,
          getWorkspaceContext: () => workspaceContext,
          shouldLoadMemoryFromIncludeDirectories: () => false,
          isRestrictiveSandbox: () => false,
          getSessionSourceType: () => undefined,
        }),
      );
      const sessionConfig = withDirectoryClient(
        makeConfig({
          getTargetDir: () => workspaceRoot,
          getWorkspaceContext: () => sessionContext,
          shouldLoadMemoryFromIncludeDirectories: () => false,
        }),
      );
      const settings = {
        merged: {},
        workspaceSettingsActive: true,
        workspace: {
          originalSettings: {},
          settings: { context: { includeDirectories: [] } },
        },
        reloadScopeFromDisk: vi.fn().mockReturnValue(true),
        setValue: vi.fn((scope: SettingScope, key: string, value: unknown) => {
          expect(scope).toBe(SettingScope.Workspace);
          expect(key).toBe('context.includeDirectories');
          settings.workspace.originalSettings = {
            context: { includeDirectories: value as string[] },
          };
          settings.workspace.settings = {
            context: { includeDirectories: value as string[] },
          };
        }),
        getSystemHooks: () => undefined,
        getUserHooks: () => ({}),
        getProjectHooks: () => ({}),
      } as unknown as LoadedSettings;
      vi.mocked(loadSettings).mockReturnValue(settings);
      vi.mocked(loadCliConfig).mockResolvedValue(
        sessionConfig as unknown as Config,
      );
      vi.mocked(Session).mockImplementation(
        () =>
          ({
            getDefaultReasoningConfig: vi.fn(),
            getId: () => 'dir-session',
            shouldHintAskUserQuestionRestore: () => false,
            getConfig: () => sessionConfig,
            sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
            installMods: vi.fn(),
            startCronScheduler: vi.fn(),
            dispose: vi.fn(),
            takeQueuedPeerDeliveries: () => [],
          }) as unknown as InstanceType<typeof Session>,
      );

      const runningAgent = (agentPromise = runAcpAgent(
        bootstrapConfig as unknown as Config,
        settings,
        mockArgv,
      ));
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      });

      await agent.newSession({ cwd: workspaceRoot, mcpServers: [] });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'add',
          path: extra,
        }),
      ).resolves.toMatchObject({
        primaryDirectory: workspaceRoot,
        directories: [extra],
        changed: true,
      });
      expect(workspaceContext.getDirectories()).toContain(extra);
      expect(sessionContext.getDirectories()).toContain(extra);
      expect(settings.setValue).toHaveBeenCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [extra],
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.Workspace,
      );
      expect(addDirectoryContext).toHaveBeenCalled();

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'add',
          path: workspaceRoot,
        }),
      ).rejects.toMatchObject({ data: { errorKind: 'primary_directory' } });

      // A settings file written by another owner may store a relative entry;
      // removal must accept that spelling as well as the absolute display form.
      const relativeExtra = path.relative(workspaceRoot, extra);
      settings.workspace.originalSettings = {
        context: { includeDirectories: [relativeExtra] },
      };
      settings.workspace.settings = {
        context: { includeDirectories: [relativeExtra] },
      };
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'remove',
          path: relativeExtra,
        }),
      ).resolves.toMatchObject({ directories: [], changed: true });
      expect(settings.setValue).toHaveBeenLastCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [],
        undefined,
        { throwOnWriteFailure: true },
      );
      expect(workspaceContext.getDirectories()).not.toContain(extra);
      expect(sessionContext.getDirectories()).not.toContain(extra);

      // A directory that disappeared from disk can still leave the list.
      const stale = path.join(scratch, 'stale');
      await fs.mkdir(stale);
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
        action: 'add',
        path: stale,
      });
      await fs.rm(stale, { recursive: true, force: true });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'remove',
          path: stale,
        }),
      ).resolves.toMatchObject({ directories: [], changed: true });

      // A `$VAR` entry is listed and removed using the runtime-resolved value,
      // while the original spelling is what gets persisted.
      const outside = path.join(scratch, 'outside');
      await fs.mkdir(outside);
      workspaceContext.addDirectory(outside);
      sessionContext.addDirectory(outside);
      settings.workspace.originalSettings = {
        context: { includeDirectories: ['${EXTRA_DIR}'] },
      };
      settings.workspace.settings = {
        context: { includeDirectories: [outside] },
      };
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'remove',
          path: outside,
        }),
      ).resolves.toMatchObject({ directories: [], changed: true });
      expect(workspaceContext.getDirectories()).not.toContain(outside);
      expect(sessionContext.getDirectories()).not.toContain(outside);
      expect(settings.setValue).toHaveBeenLastCalledWith(
        SettingScope.Workspace,
        'context.includeDirectories',
        [],
        undefined,
        { throwOnWriteFailure: true },
      );

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'remove',
          path: workspaceRoot,
        }),
      ).rejects.toMatchObject({ data: { errorKind: 'initial_directory' } });

      // A user-scope `context.includeDirectories` merges CONCAT ahead of the
      // workspace ones, so the merged layer this handler reads is longer than
      // the workspace layer it mutates. Each workspace entry must still resolve
      // to ITSELF: pairing the two arrays by index would resolve the workspace
      // entry below to '/user/a' and leave the real directory live.
      const wsOnly = path.join(scratch, 'ws-only');
      await fs.mkdir(wsOnly);
      workspaceContext.addDirectory(wsOnly);
      sessionContext.addDirectory(wsOnly);
      settings.workspace.originalSettings = {
        context: { includeDirectories: [wsOnly] },
      };
      settings.workspace.settings = {
        context: { includeDirectories: ['/user/a', '/user/b', wsOnly] },
      };
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
          action: 'remove',
          path: wsOnly,
        }),
      ).resolves.toMatchObject({ directories: [], changed: true });
      expect(workspaceContext.getDirectories()).not.toContain(wsOnly);
      expect(sessionContext.getDirectories()).not.toContain(wsOnly);

      mockConnectionState.resolve();
      await runningAgent;
    } finally {
      mockConnectionState.resolve();
      await agentPromise?.catch(() => {});
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it('refreshes only selected skill sessions after validating the entire selection', async () => {
    const selectedId = '550e8400-e29b-41d4-a716-446655440000';
    const settings = {
      merged: {},
      reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const bootstrapRefresh = vi.fn().mockResolvedValue(undefined);
    const bootstrapConfig = makeConfig({
      getSkillManager: vi
        .fn()
        .mockReturnValue({ refreshCache: bootstrapRefresh }),
    });
    const states = [selectedId, 'omitted'].map((id) => {
      const refreshCache = vi.fn().mockResolvedValue(undefined);
      return {
        id,
        config: makeConfig({
          getSessionId: vi.fn().mockReturnValue(id),
          getSkillManager: vi.fn().mockReturnValue({ refreshCache }),
        }),
        refreshCache,
        reloadSkillSettings: vi.fn(),
        refreshSkillsFromSettings: vi.fn().mockResolvedValue(undefined),
      };
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(states[0]!.config as unknown as Config)
      .mockResolvedValueOnce(states[1]!.config as unknown as Config);
    vi.mocked(Session).mockImplementation((id) => {
      const state = states.find((state) => state.id === id)!;
      return {
        getDefaultReasoningConfig: vi.fn(),
        getId: vi.fn().mockReturnValue(id),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(state.config),
        isIdle: vi.fn().mockReturnValue(false),
        reloadSkillSettings: state.reloadSkillSettings,
        refreshSkillsFromSettings: state.refreshSkillsFromSettings,
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        takeQueuedPeerDeliveries: () => [],
      } as unknown as InstanceType<typeof Session>;
    });
    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    try {
      await agent.newSession({ cwd: '/skills', mcpServers: [] });
      await agent.newSession({ cwd: '/skills', mcpServers: [] });
      vi.mocked(settings.reloadScopeFromDisk).mockClear();
      const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
      await expect(
        agent.extMethod(method, { sessionIds: [] }),
      ).resolves.toEqual({
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        configsRefreshed: 0,
        configsFailed: 0,
        reason: 'all',
      });
      for (const sessionIds of [null, 'all', [1], [' ']]) {
        await expect(agent.extMethod(method, { sessionIds })).rejects.toThrow(
          'sessionIds must be an array of non-empty strings',
        );
      }
      await expect(
        agent.extMethod(method, { sessionIds: [selectedId, 'missing'] }),
      ).rejects.toThrow('Session not found for id: missing');
      expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(bootstrapRefresh).not.toHaveBeenCalled();
      await expect(
        agent.extMethod(method, {
          reason: 'all',
          sessionIds: [selectedId, selectedId.toUpperCase()],
        }),
      ).resolves.toEqual({
        sessionsRefreshed: 1,
        sessionsFailed: 0,
        configsRefreshed: 2,
        configsFailed: 0,
        reason: 'all',
      });
      expect(settings.reloadScopeFromDisk).toHaveBeenCalledExactlyOnceWith(
        SettingScope.Workspace,
      );
      expect(bootstrapRefresh).toHaveBeenCalledOnce();
      expect(states[0]!.refreshCache).toHaveBeenCalledOnce();
      expect(states[0]!.reloadSkillSettings).toHaveBeenCalledOnce();
      expect(
        states[0]!.refreshSkillsFromSettings,
      ).toHaveBeenCalledExactlyOnceWith({
        reloadSettings: false,
        notifyConfigChanged: false,
      });
      expect(states[1]!.refreshCache).not.toHaveBeenCalled();
      expect(states[1]!.reloadSkillSettings).not.toHaveBeenCalled();
      expect(states[1]!.refreshSkillsFromSettings).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('refreshes skill content once per config before publishing session updates', async () => {
    const bootstrapSettings = {
      merged: {},
      reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const bootstrapRefresh = vi.fn().mockResolvedValue(undefined);
    const sessionRefresh = vi.fn().mockResolvedValue(undefined);
    const publishSessionSkills = vi.fn().mockResolvedValue(undefined);
    const reloadSessionSettings = vi.fn();
    const bootstrapConfig = makeConfig({
      getSkillManager: vi
        .fn()
        .mockReturnValue({ refreshCache: bootstrapRefresh }),
    });
    const sessionConfig = makeConfig({
      getSessionId: vi.fn().mockReturnValue('skill-content'),
      getSkillManager: vi
        .fn()
        .mockReturnValue({ refreshCache: sessionRefresh }),
    });

    vi.mocked(loadSettings).mockReturnValue(bootstrapSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(
      sessionConfig as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('skill-content'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(sessionConfig),
          isIdle: vi.fn().mockReturnValue(false),
          reloadSkillSettings: reloadSessionSettings,
          refreshSkillsFromSettings: publishSessionSkills,
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      bootstrapSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/skills', mcpServers: [] });
    vi.mocked(bootstrapSettings.reloadScopeFromDisk).mockClear();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {
        reason: 'content',
      }),
    ).resolves.toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 2,
      configsFailed: 0,
      reason: 'content',
    });

    expect(bootstrapRefresh).toHaveBeenCalledOnce();
    expect(sessionRefresh).toHaveBeenCalledOnce();
    expect(bootstrapSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
    expect(publishSessionSkills).toHaveBeenCalledWith({
      reloadSettings: false,
      notifyConfigChanged: false,
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {}),
    ).resolves.toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 2,
      configsFailed: 0,
      reason: 'all',
    });
    expect(bootstrapRefresh).toHaveBeenCalledTimes(2);
    expect(sessionRefresh).toHaveBeenCalledTimes(2);
    expect(bootstrapSettings.reloadScopeFromDisk).toHaveBeenCalledWith(
      SettingScope.Workspace,
    );
    expect(publishSessionSkills).toHaveBeenLastCalledWith({
      reloadSettings: false,
      notifyConfigChanged: false,
    });
    expect(reloadSessionSettings).toHaveBeenCalledOnce();
    expect(reloadSessionSettings.mock.invocationCallOrder[0]).toBeLessThan(
      sessionRefresh.mock.invocationCallOrder[1]!,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('isolates skill-only bootstrap refresh and surfaces cache and command failures', async () => {
    const skillError = new Error('skill cache failed');
    const bootstrapError = new Error('bootstrap skill cache failed');
    const commandError = new Error('command delivery failed');
    let releaseBootstrap!: () => void;
    const bootstrapGate = new Promise<void>((resolve) => {
      releaseBootstrap = resolve;
    });
    const extensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      refreshTools: vi.fn().mockResolvedValue(undefined),
    };
    const skillRefresh = vi.fn().mockRejectedValue(skillError);
    const bootstrapExtensionManager = {
      refreshCache: vi
        .fn()
        .mockReturnValueOnce(bootstrapGate)
        .mockResolvedValue(undefined),
    };
    const bootstrapSkillRefresh = vi.fn(
      async (options?: { throwOnError?: boolean }) => {
        if (options?.throwOnError) throw bootstrapError;
      },
    );
    const bootstrapConfig = makeConfig({
      getExtensionManager: vi.fn().mockReturnValue(bootstrapExtensionManager),
      getSkillManager: vi
        .fn()
        .mockReturnValue({ refreshCache: bootstrapSkillRefresh }),
    });
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-state'),
      getExtensionManager: vi.fn().mockReturnValue(extensionManager),
      getSkillManager: vi.fn().mockReturnValue({ refreshCache: skillRefresh }),
    });
    const sendAvailableCommandsUpdate = vi.fn().mockResolvedValue(undefined);
    const refreshSkillsFromSettings = vi.fn().mockRejectedValue(commandError);
    const reloadSkillSettings = vi.fn();
    const bootstrapSettings = {
      merged: { mcpServers: {} },
      reloadScopeFromDisk: vi.fn().mockReturnValue(true),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const sessionSettings = {
      ...bootstrapSettings,
      reloadScopeFromDisk: vi.fn().mockReturnValue(true),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(sessionSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-state'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfg),
          sendAvailableCommandsUpdate,
          refreshSkillsFromSettings,
          reloadSkillSettings,
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );
    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      bootstrapSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });
    try {
      await agent.newSession({ cwd: '/ext', mcpServers: [] });
      await vi.waitFor(() =>
        expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce(),
      );
      sendAvailableCommandsUpdate.mockClear();
      const full = agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
        { sessionId: 's-state' },
      );
      await vi.waitFor(() =>
        expect(bootstrapExtensionManager.refreshCache).toHaveBeenCalledOnce(),
      );
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh, {
          sessionId: 's-state',
          skillsOnly: true,
        }),
      ).rejects.toMatchObject({
        errors: [skillError, bootstrapError, commandError],
      });
      expect(extensionManager.refreshTools).toHaveBeenCalledOnce();
      expect(skillRefresh).toHaveBeenCalledExactlyOnceWith({
        throwOnError: true,
      });
      expect(reloadSkillSettings).toHaveBeenCalledOnce();
      expect(
        bootstrapSettings.reloadScopeFromDisk,
      ).toHaveBeenCalledExactlyOnceWith(SettingScope.Workspace);
      expect(sessionSettings.reloadScopeFromDisk).not.toHaveBeenCalled();
      expect(refreshSkillsFromSettings).toHaveBeenCalledExactlyOnceWith({
        reloadSettings: false,
        notifyConfigChanged: false,
      });
      expect(bootstrapExtensionManager.refreshCache).toHaveBeenCalledTimes(2);
      expect(bootstrapSkillRefresh).toHaveBeenCalledExactlyOnceWith({
        throwOnError: true,
      });
      expect(sendAvailableCommandsUpdate).not.toHaveBeenCalled();
      releaseBootstrap();
      await expect(full).resolves.toEqual({ ok: true });
      expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce();
      expect(bootstrapSkillRefresh).toHaveBeenCalledTimes(2);
      expect(cfg.refreshHierarchicalMemory).not.toHaveBeenCalled();
    } finally {
      releaseBootstrap();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('coalesces bootstrap extension refreshes without directly refreshing the session skills', async () => {
    const extensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      refreshTools: vi.fn().mockResolvedValue(undefined),
    };
    const skillManager = {
      refreshCache: vi
        .fn()
        .mockRejectedValue(new Error('direct skill refresh should not run')),
    };
    let releaseBootstrapRefresh!: () => void;
    const bootstrapRefreshGate = new Promise<void>((resolve) => {
      releaseBootstrapRefresh = resolve;
    });
    const bootstrapExtensionManager = {
      refreshCache: vi.fn().mockReturnValue(bootstrapRefreshGate),
    };
    const bootstrapSkillRefresh = vi.fn().mockResolvedValue(undefined);
    const bootstrapConfig = makeConfig({
      getExtensionManager: vi.fn().mockReturnValue(bootstrapExtensionManager),
      getSkillManager: vi
        .fn()
        .mockReturnValue({ refreshCache: bootstrapSkillRefresh }),
    });
    const refreshHierarchicalMemory = vi.fn().mockResolvedValue(undefined);
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-ext'),
      getExtensionManager: vi.fn().mockReturnValue(extensionManager),
      getSkillManager: vi.fn().mockReturnValue(skillManager),
      refreshHierarchicalMemory,
    });
    const refreshSystemInstruction = vi.mocked(
      cfg.getLlmClient().refreshSystemInstruction,
    );
    const sendAvailableCommandsUpdate = vi.fn().mockResolvedValue(undefined);

    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-ext'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfg),
          sendAvailableCommandsUpdate,
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      bootstrapConfig as unknown as Config,
      { merged: { mcpServers: {} } } as unknown as LoadedSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/ext', mcpServers: [] });
    await vi.waitFor(() =>
      expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce(),
    );
    sendAvailableCommandsUpdate.mockClear();
    const firstRefresh = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
      {
        sessionId: 's-ext',
      },
    );
    await vi.waitFor(() =>
      expect(bootstrapExtensionManager.refreshCache).toHaveBeenCalledOnce(),
    );
    const secondRefresh = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
      {
        sessionId: 's-ext',
      },
    );
    await vi.waitFor(() =>
      expect(extensionManager.refreshTools).toHaveBeenCalledTimes(2),
    );
    await Promise.resolve();
    releaseBootstrapRefresh();
    await expect(Promise.all([firstRefresh, secondRefresh])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);

    expect(extensionManager.refreshCache).toHaveBeenCalledTimes(2);
    expect(skillManager.refreshCache).not.toHaveBeenCalled();
    expect(extensionManager.refreshTools).toHaveBeenCalledTimes(2);
    expect(bootstrapExtensionManager.refreshCache).toHaveBeenCalledOnce();
    expect(bootstrapSkillRefresh).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(refreshSystemInstruction).toHaveBeenCalledTimes(2);
    expect(sendAvailableCommandsUpdate).toHaveBeenCalledTimes(2);
    expect(
      extensionManager.refreshTools.mock.invocationCallOrder[0],
    ).toBeLessThan(
      bootstrapExtensionManager.refreshCache.mock.invocationCallOrder[0]!,
    );
    expect(
      bootstrapExtensionManager.refreshCache.mock.invocationCallOrder[0],
    ).toBeLessThan(bootstrapSkillRefresh.mock.invocationCallOrder[0]!);
    expect(bootstrapSkillRefresh.mock.invocationCallOrder[0]).toBeLessThan(
      refreshSystemInstruction.mock.invocationCallOrder[0]!,
    );
    expect(refreshSystemInstruction.mock.invocationCallOrder[0]).toBeLessThan(
      sendAvailableCommandsUpdate.mock.invocationCallOrder[0]!,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates extension cache refresh failures', async () => {
    const cacheError = new Error('bad extension cache');
    const extensionManager = {
      refreshCache: vi.fn().mockRejectedValue(cacheError),
      refreshTools: vi.fn().mockResolvedValue(undefined),
    };
    const skillManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
    };
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-ext'),
      getExtensionManager: vi.fn().mockReturnValue(extensionManager),
      getSkillManager: vi.fn().mockReturnValue(skillManager),
    });
    const sendAvailableCommandsUpdate = vi.fn().mockResolvedValue(undefined);

    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-ext'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfg),
          sendAvailableCommandsUpdate,
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      { merged: { mcpServers: {} } } as unknown as LoadedSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/ext', mcpServers: [] });
    let thrown: unknown;
    try {
      await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh,
        {
          sessionId: 's-ext',
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([cacheError]);
    expect(thrown).toEqual(
      expect.objectContaining({
        message: expect.stringContaining('bad extension cache'),
      }),
    );

    expect(extensionManager.refreshCache).toHaveBeenCalledOnce();
    expect(skillManager.refreshCache).not.toHaveBeenCalled();
    expect(extensionManager.refreshTools).toHaveBeenCalledOnce();
    expect(cfg.refreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(cfg.getLlmClient().refreshSystemInstruction).toHaveBeenCalledOnce();
    expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('propagates extension tool refresh failures', async () => {
    const extensionManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
      refreshTools: vi.fn().mockRejectedValue(new Error('bad tool schema')),
    };
    const skillManager = {
      refreshCache: vi.fn().mockResolvedValue(undefined),
    };
    const cfg = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-ext'),
      getExtensionManager: vi.fn().mockReturnValue(extensionManager),
      getSkillManager: vi.fn().mockReturnValue(skillManager),
    });
    const sendAvailableCommandsUpdate = vi.fn().mockResolvedValue(undefined);

    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfg as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-ext'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfg),
          sendAvailableCommandsUpdate,
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      { merged: { mcpServers: {} } } as unknown as LoadedSettings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/ext', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh, {
        sessionId: 's-ext',
      }),
    ).rejects.toThrow('bad tool schema');

    expect(extensionManager.refreshCache).toHaveBeenCalledOnce();
    expect(skillManager.refreshCache).not.toHaveBeenCalled();
    expect(extensionManager.refreshTools).toHaveBeenCalledOnce();
    expect(cfg.refreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(cfg.getLlmClient().refreshSystemInstruction).toHaveBeenCalledOnce();
    expect(sendAvailableCommandsUpdate).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([undefined, 'workspace'] as const)(
    'userLanguage: accepts auto without sessions or writes (scope=%s)',
    async (scope) => {
      const settings = {
        merged: { mcpServers: {} },
        reloadScopeFromDisk: vi.fn(),
        getSystemHooks: vi.fn().mockReturnValue(undefined),
        getUserHooks: vi.fn().mockReturnValue({}),
        getProjectHooks: vi.fn().mockReturnValue({}),
      } as unknown as LoadedSettings;

      const agentPromise = runAcpAgent(
        makeConfig() as unknown as Config,
        settings,
        mockArgv,
      );
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        get closed() {
          return mockConnectionState.promise;
        },
      });

      vi.mocked(updateOutputLanguageFile).mockClear();
      vi.mocked(writeOutputLanguageAndRegisterPath).mockClear();

      const result = await agent.extMethod('qwen/control/user/language', {
        language: 'auto',
        syncOutputLanguage: true,
        ...(scope ? { scope } : {}),
      });

      // Zero sessions is a success, and the daemon process owns persistence:
      // the runtime must not write settings or output-language files itself.
      expect(result).toEqual({ language: 'zh', sessions: 0, failed: 0 });
      expect(vi.mocked(setLanguageAsync)).toHaveBeenCalledWith('auto');
      expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.User,
      );
      if (scope === 'workspace') {
        expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
          SettingScope.Workspace,
        );
      } else {
        expect(settings.reloadScopeFromDisk).not.toHaveBeenCalledWith(
          SettingScope.Workspace,
        );
      }
      expect(vi.mocked(updateOutputLanguageFile)).not.toHaveBeenCalled();
      expect(
        vi.mocked(writeOutputLanguageAndRegisterPath),
      ).not.toHaveBeenCalled();

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('userLanguage: wraps UI-language switch failures', async () => {
    const settings = {
      merged: { mcpServers: {} },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    vi.mocked(setLanguageAsync).mockRejectedValueOnce(new Error('i18n down'));

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await expect(
      agent.extMethod('qwen/control/user/language', { language: 'zh' }),
    ).rejects.toMatchObject({ code: -32603 });
    expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('userLanguage: refreshes sessions without rewriting project-bound files', async () => {
    const setPath = vi.fn();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-output-'));
    const cfgA = makeConfig({
      storage: { getProjectRoot: () => '/proj-a', getQwenDir: () => dir },
      getBareMode: () => false,
      isSafeMode: () => false,
      setOutputLanguageFilePath: setPath,
      getSessionId: vi.fn().mockReturnValue('s-a'),
      getOutputLanguageFilePath: vi
        .fn()
        .mockReturnValue('/proj-a/.qwen/output-language.md'),
    });
    const cfgB = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-b'),
      getBareMode: () => true,
      getOutputLanguageFilePath: vi.fn().mockReturnValue(undefined),
      refreshHierarchicalMemory: vi
        .fn()
        .mockRejectedValue(new Error('refresh failed')),
    });

    const sessionConfigs = [cfgA, cfgB];
    let sessionIdx = 0;

    const settings = {
      merged: { mcpServers: {} },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockImplementation(
      async () => sessionConfigs[sessionIdx]! as unknown as Config,
    );
    vi.mocked(Session).mockImplementation(() => {
      const cfg = sessionConfigs[sessionIdx]!;
      const id = (cfg.getSessionId as ReturnType<typeof vi.fn>)();
      sessionIdx++;
      return {
        getDefaultReasoningConfig: vi.fn(),
        getId: vi.fn().mockReturnValue(id),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(cfg),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        takeQueuedPeerDeliveries: () => [],
      } as unknown as InstanceType<typeof Session>;
    });
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/proj-a', mcpServers: [] });
    await agent.newSession({ cwd: '/proj-b', mcpServers: [] });

    vi.mocked(updateOutputLanguageFile).mockClear();
    vi.mocked(writeOutputLanguageAndRegisterPath).mockClear();

    const result = await agent.extMethod('qwen/control/user/language', {
      language: 'zh',
      syncOutputLanguage: true,
    });

    expect(result).toEqual({ language: 'zh', sessions: 2, failed: 1 });
    expect(cfgA.refreshHierarchicalMemory).toHaveBeenCalled();
    expect(cfgB.refreshHierarchicalMemory).toHaveBeenCalled();
    expect(cfgA.getLlmClient().refreshSystemInstruction).toHaveBeenCalled();
    expect(cfgB.getLlmClient().refreshSystemInstruction).not.toHaveBeenCalled();
    // Unlike the session-scoped route, project-bound output-language files
    // stay untouched: cfgA keeps its project override.
    expect(vi.mocked(updateOutputLanguageFile)).not.toHaveBeenCalled();
    expect(
      vi.mocked(writeOutputLanguageAndRegisterPath),
    ).not.toHaveBeenCalled();

    const refresh = () =>
      agent.extMethod('qwen/control/user/language', {
        language: 'zh',
        syncOutputLanguage: true,
        scope: 'workspace',
        outputOnly: true,
      });
    const file = path.join(dir, 'output-language.md');
    vi.mocked(setLanguageAsync).mockClear();
    try {
      await fs.writeFile(file, 'French');
      await refresh();
      expect(setPath).toHaveBeenLastCalledWith(file);
      await fs.unlink(file);
      await refresh();
      expect(setPath).toHaveBeenLastCalledWith(
        '/mock/.qwen/output-language.md',
      );
      expect(setLanguageAsync).not.toHaveBeenCalled();
      expect(cfgA.refreshHierarchicalMemory).toHaveBeenCalledTimes(3);
      expect(cfgB.refreshHierarchicalMemory).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('userLanguage: skips the session refresh when syncOutputLanguage is false', async () => {
    const cfgA = makeConfig({
      getSessionId: vi.fn().mockReturnValue('s-a'),
    });

    const settings = {
      merged: { mcpServers: {} },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(cfgA as unknown as Config);
    vi.mocked(Session).mockImplementation(
      () =>
        ({
          getDefaultReasoningConfig: vi.fn(),
          getId: vi.fn().mockReturnValue('s-a'),
          shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
          getConfig: vi.fn().mockReturnValue(cfgA),
          sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
          installMods: vi.fn(),
          startCronScheduler: vi.fn(),
          dispose: vi.fn(),
          takeQueuedPeerDeliveries: () => [],
        }) as unknown as InstanceType<typeof Session>,
    );
    vi.mocked(buildAvailableCommandsSnapshot).mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await agent.newSession({ cwd: '/proj-a', mcpServers: [] });
    vi.mocked(cfgA.refreshHierarchicalMemory).mockClear();

    const result = await agent.extMethod('qwen/control/user/language', {
      language: 'en',
    });

    expect(result).toEqual({ language: 'zh', sessions: 0, failed: 0 });
    expect(vi.mocked(setLanguageAsync)).toHaveBeenCalledWith('en');
    expect(cfgA.refreshHierarchicalMemory).not.toHaveBeenCalled();
    expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
      SettingScope.User,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('userLanguage: rejects an unknown language code', async () => {
    const settings = {
      merged: { mcpServers: {} },
      reloadScopeFromDisk: vi.fn(),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;

    const agentPromise = runAcpAgent(
      makeConfig() as unknown as Config,
      settings,
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    });

    await expect(
      agent.extMethod('qwen/control/user/language', { language: 'xx' }),
    ).rejects.toThrow('Invalid language');
    expect(settings.reloadScopeFromDisk).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });
});
