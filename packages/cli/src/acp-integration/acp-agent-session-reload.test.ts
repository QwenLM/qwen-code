/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  realFsPromises,
  mockMcpPoolGetSnapshot,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  bootAcpAgent,
  mockConfig,
  makeSessionSettings,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  lastSessionMock,
  setupSourceMocks,
  bootInitializedAcpAgent,
  setMockConfig,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE } from '@qwen-code/acp-bridge/bridgeErrors';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import {
  type SessionService,
  MCPDiscoveryState,
  MCPServerStatus,
  type McpTransportPool,
  mcpServerRequiresOAuth,
  APPROVAL_MODES,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { Agent } from '@agentclientprotocol/sdk';
import {
  loadSettings,
  readSettingsSnapshot,
  reloadEnvironment,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { registerCreateSubSessionTool } from './session/Session.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import {
  MID_TURN_SEND_NOW_METHOD,
  PROMPT_CANCEL_METHOD,
  TODO_STOP_GUARD_QUEUE_RELEASE_METHOD,
} from '@qwen-code/acp-bridge/bridgeTypes';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('keeps an operator exclusion an in-session enable does not cover', async () => {
    // The runtime list is the merge of every scope plus
    // `--disable-mcp-server`; an enable that only writes User and Workspace
    // must not drop a System `docs*` pattern that still denies the server.
    const server = {
      command: 'node',
      args: ['server.js'],
      scope: 'project' as const,
    };
    let runtimeExcluded = ['docs*', 'docs'];
    setMockConfig({
      ...mockConfig,
      getMcpServers: vi.fn().mockReturnValue({ docs: server }),
      getExcludedMcpServers: vi.fn(() => runtimeExcluded),
      setExcludedMcpServers: vi.fn((next: string[]) => {
        runtimeExcluded = next;
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
      }),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
    } as unknown as Config);
    const innerConfig = await setupSessionMocks('operator-excluded');
    Object.assign(innerConfig, {
      getMcpServers: vi.fn().mockReturnValue({ docs: server }),
      getExcludedMcpServers: vi.fn(() => runtimeExcluded),
      setExcludedMcpServers: vi.fn((next: string[]) => {
        runtimeExcluded = next;
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const actionSettings = {
      ...makeSessionSettings(),
      forScope: vi.fn((scope: SettingScope) => ({
        settings:
          scope === SettingScope.Workspace
            ? { mcpServers: {}, mcp: { excluded: ['docs'] } }
            : { mcpServers: {} },
      })),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockImplementation(() => actionSettings);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'docs',
        action: 'enable',
      }),
    ).rejects.toThrow('Cannot enable');

    expect(actionSettings.setValue).not.toHaveBeenCalled();
    expect(runtimeExcluded).toEqual(['docs*', 'docs']);
    expect(
      mockConfig.getToolRegistry()?.discoverToolsForServer,
    ).not.toHaveBeenCalled();
    expect(
      innerConfig.getToolRegistry()?.discoverToolsForServer,
    ).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not apply an older reload snapshot to initializing configs after a newer reload', async () => {
    const innerConfig = await setupSessionMocks('session-image-reload-race');
    const { agent, agentPromise } = await bootAcpAgent();
    let finishRegistration!: () => void;
    vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRegistration = resolve;
      }),
    );
    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() =>
      expect(registerCreateSubSessionTool).toHaveBeenCalled(),
    );
    let finishOlderReload!: () => void;
    vi.mocked(mockConfig.setImageModel).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOlderReload = resolve;
        }),
    );
    innerConfig.setImageModel.mockClear();
    const older = agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: '/tmp' },
    );
    await vi.waitFor(() => expect(finishOlderReload).toBeDefined());
    await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: '/tmp' },
    );
    expect(innerConfig.setImageModel).toHaveBeenCalledOnce();
    finishOlderReload();
    await older;
    expect(innerConfig.setImageModel).toHaveBeenCalledOnce();
    finishRegistration();
    await sessionPromise;
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reloads an initializing session and refreshes it again before publication', async () => {
    const innerConfig = await setupSessionMocks(
      'session-provider-reload-initializing',
    );
    const { agent, agentPromise } = await bootAcpAgent();
    let resolveRegistration!: () => void;
    const registration = new Promise<void>((resolve) => {
      resolveRegistration = resolve;
    });
    vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(registration);

    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() =>
      expect(registerCreateSubSessionTool).toHaveBeenCalledWith(
        innerConfig as unknown as Config,
      ),
    );
    innerConfig.reloadModelProvidersConfig.mockClear();

    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: '/tmp' },
    );

    expect(result).toMatchObject({
      configsRefreshed: 2,
      configsFailed: 0,
    });
    expect(innerConfig.reloadModelProvidersConfig).toHaveBeenCalledOnce();
    innerConfig.refreshAuth.mockClear();

    resolveRegistration();
    await sessionPromise;
    expect(innerConfig.reloadModelProvidersConfig).toHaveBeenCalledTimes(2);
    expect(innerConfig.refreshAuth).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refreshes a config when provider reload completes during config setup', async () => {
    const innerConfig = await setupSessionMocks(
      'session-provider-reload-during-config-setup',
    );
    const { agent, agentPromise } = await bootAcpAgent();
    let resolveConfigSetup!: () => void;
    const configSetup = new Promise<void>((resolve) => {
      resolveConfigSetup = resolve;
    });
    vi.mocked(loadCliConfig).mockImplementationOnce(async () => {
      await configSetup;
      return innerConfig as unknown as Config;
    });

    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());
    await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: '/tmp' },
    );
    resolveConfigSetup();
    await sessionPromise;

    expect(innerConfig.refreshAuth).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('refreshes auth when workspace reload changes providers during config setup', async () => {
    const innerConfig = await setupSessionMocks(
      'session-workspace-reload-during-config-setup',
    );
    let mergedSettings: Record<string, unknown> = {
      mcpServers: {},
      modelProviders: { openai: [{ id: 'old-model' }] },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      reloadScopeFromDisk: vi.fn(() => {
        mergedSettings = {
          mcpServers: {},
          modelProviders: { openai: [{ id: 'new-model' }] },
        };
      }),
      reloadScopesFromDiskAtomically: vi.fn().mockReturnValue(true),
      forScope: vi.fn().mockReturnValue({ settings: { mcpServers: {} } }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootAcpAgent();
    let resolveConfigSetup!: () => void;
    const configSetup = new Promise<void>((resolve) => {
      resolveConfigSetup = resolve;
    });
    vi.mocked(loadCliConfig).mockImplementationOnce(async () => {
      await configSetup;
      return innerConfig as unknown as Config;
    });

    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());
    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
      cwd: '/tmp',
    });
    resolveConfigSetup();
    await sessionPromise;

    expect(innerConfig.refreshAuth).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps the daemon settings cache on its own workspace after a foreign newSession', async () => {
    const innerConfig = await setupSessionMocks('session-settings-cache-owner');
    let seq = 0;
    innerConfig.getSessionId = vi.fn(() => `cache-owner-${++seq}`);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const cache = () =>
        (agent as unknown as { settings: LoadedSettings }).settings;
      const daemonSettings = cache();

      await agent.newSession({
        cwd: '/work/foreign-settings-cache',
        mcpServers: [],
      });
      expect(cache()).toBe(daemonSettings);

      // The payload a later daemon-cwd reload publishes must therefore be the
      // daemon's own settings, not the worktree's env/approval-mode block.
      vi.mocked(reloadEnvironment).mockClear();
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: '/tmp',
      });
      // By reference: the suite's loadSettings mock returns one
      // content-identical instance per cwd, so a deep compare cannot tell the
      // daemon's own merged block from a foreign load's.
      expect(reloadEnvironment).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reloadEnvironment).mock.calls[0]![0]).toBe(
        daemonSettings.merged,
      );
      expect(vi.mocked(reloadEnvironment).mock.calls[0]![1]).toBe('/tmp');

      // Positive control: an own-workspace session does republish, so the
      // assertion above is ownership rather than a cache that never moves.
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      expect(cache()).not.toBe(daemonSettings);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not adopt a subdirectory request into the daemon settings cache', async () => {
    const innerConfig = await setupSessionMocks('session-subdir-cache');
    let seq = 0;
    innerConfig.getSessionId = vi.fn(() => `subdir-cache-${++seq}`);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      const cache = () =>
        (agent as unknown as { settings: LoadedSettings }).settings;
      const daemonSettings = cache();

      // A subdirectory is the same workspace for `.env` purposes, but its
      // LoadedSettings is scoped to <subdir>/.qwen/settings.json — adopting it
      // would repoint every daemon-global reader at that file.
      await agent.extMethod('qwen/settings/getMemory', {
        cwd: '/tmp/packages/api',
      });
      expect(cache()).toBe(daemonSettings);

      // Positive control: a request at the daemon root itself does repoint.
      await agent.extMethod('qwen/settings/getMemory', { cwd: '/tmp' });
      expect(cache()).not.toBe(daemonSettings);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('workspaceReload reloads the shared env only for the daemon-own workspace', async () => {
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      vi.mocked(reloadEnvironment).mockClear();
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: '/work/worktree-reload-boundary',
      });
      expect(reloadEnvironment).not.toHaveBeenCalled();

      // Positive control: the same route on the daemon's own workspace still
      // reloads, so the assertion above is not a route that never reloads.
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: '/tmp',
      });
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

  it('workspaceModelProvidersReload reloads the shared env only for the daemon-own workspace', async () => {
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      vi.mocked(reloadEnvironment).mockClear();
      await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: '/work/worktree-providers-boundary' },
      );
      expect(reloadEnvironment).not.toHaveBeenCalled();

      await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: '/tmp' },
      );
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

  it('applies a reloaded Generated UI setting to live sessions', async () => {
    const innerConfig = Object.assign(
      await setupSessionMocks('session-generated-ui-reload'),
      {
        applyGeneratedUiSetting: vi
          .fn()
          .mockResolvedValueOnce({ changed: true, restartRequired: false })
          .mockResolvedValueOnce({ changed: false, restartRequired: true }),
      },
    );
    const workspaceSettings = (generatedUi: boolean) =>
      makeSessionSettings({ mcpServers: {}, experimental: { generatedUi } });
    vi.mocked(loadSettings).mockReturnValue(workspaceSettings(true));
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const extNotification = vi.fn().mockResolvedValue(undefined);
    const agent = capturedAgentFactory!({
      extNotification,
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      const session = lastSessionMock as unknown as {
        refreshSkillsFromSettings: ReturnType<typeof vi.fn>;
      };
      session.refreshSkillsFromSettings = vi.fn().mockResolvedValue(undefined);
      // The file changed after the session started: the reload reads it again.
      vi.mocked(loadSettings).mockReturnValue(workspaceSettings(false));
      const reload = () =>
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
          cwd: '/tmp',
          generatedUiOnly: true,
        });

      let finishToolUpdate!: () => void;
      const toolUpdate = new Promise<void>((resolve) => {
        finishToolUpdate = resolve;
      });
      const setTools = innerConfig.getLlmClient().setTools;
      setTools.mockClear();
      setTools.mockImplementationOnce(() => toolUpdate);
      const firstReload = reload();
      await vi.waitFor(() => expect(setTools).toHaveBeenCalled());
      let secondReloadFinished = false;
      const secondReload = reload().then((result) => {
        secondReloadFinished = true;
        return result;
      });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(secondReloadFinished).toBe(false);
      } finally {
        finishToolUpdate();
        await firstReload;
        await secondReload;
      }
      await expect(firstReload).resolves.toEqual({ restartRequired: false });
      await expect(secondReload).resolves.toEqual({ restartRequired: false });
      expect(innerConfig.applyGeneratedUiSetting).toHaveBeenNthCalledWith(
        1,
        false,
      );
      expect(innerConfig.getLlmClient().setTools).toHaveBeenCalled();
      expect(session.refreshSkillsFromSettings).toHaveBeenCalledWith({
        reloadSettings: false,
      });
      expect(extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/mcp-changed',
        { sessionId: 'session-generated-ui-reload' },
      );

      extNotification.mockClear();
      await expect(reload()).resolves.toEqual({ restartRequired: true });
      expect(extNotification).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([
    ['preserves malformed workspace settings and their previous backup', '{'],
    ['reports restart for a workspace with a non-object settings file', '[]'],
  ])('Generated UI reload %s', async (_behavior, invalidContents) => {
    const root = await realFsPromises.mkdtemp(
      path.join(os.tmpdir(), 'qwen-generated-ui-reload-'),
    );
    const invalidWorkspace = path.join(root, 'invalid');
    const healthyWorkspace = path.join(root, 'healthy');
    const invalidFile = path.join(invalidWorkspace, '.qwen', 'settings.json');
    const backupFile = `${invalidFile}.corrupted`;
    const previousBackup = '{"previous": true}';
    const invalid = Object.assign(await setupSessionMocks('invalid-session'), {
      applyGeneratedUiSetting: vi.fn().mockResolvedValue({
        changed: true,
        restartRequired: false,
      }),
    });
    invalid.storage.getProjectRoot.mockReturnValue(invalidWorkspace);
    const healthy = Object.assign(await setupSessionMocks('healthy-session'), {
      applyGeneratedUiSetting: vi.fn().mockResolvedValue({
        changed: true,
        restartRequired: false,
      }),
    });
    healthy.storage.getProjectRoot.mockReturnValue(healthyWorkspace);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(invalid as unknown as Config)
      .mockResolvedValueOnce(healthy as unknown as Config);
    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    try {
      await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
      const agent = capturedAgentFactory!({
        extNotification: vi.fn().mockResolvedValue(undefined),
        get closed() {
          return mockConnectionState.promise;
        },
      }) as AgentLike;
      await agent.newSession({ cwd: invalidWorkspace, mcpServers: [] });
      await agent.newSession({ cwd: healthyWorkspace, mcpServers: [] });
      const session = lastSessionMock as unknown as {
        refreshSkillsFromSettings: ReturnType<typeof vi.fn>;
      };
      session.refreshSkillsFromSettings = vi.fn().mockResolvedValue(undefined);

      const qwenHome = path.join(root, 'qwen-home');
      vi.stubEnv('QWEN_HOME', qwenHome);
      vi.stubEnv(
        'QWEN_CODE_SYSTEM_SETTINGS_PATH',
        path.join(root, 'system.json'),
      );
      vi.stubEnv(
        'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
        path.join(root, 'defaults.json'),
      );
      await realFsPromises.mkdir(qwenHome, { recursive: true });
      await realFsPromises.mkdir(path.dirname(invalidFile), {
        recursive: true,
      });
      await realFsPromises.mkdir(healthyWorkspace, { recursive: true });
      await realFsPromises.writeFile(
        path.join(qwenHome, 'settings.json'),
        '{"$version": 4, "experimental": {"generatedUi": false}}',
      );
      await realFsPromises.writeFile(invalidFile, invalidContents);
      await realFsPromises.writeFile(backupFile, previousBackup);
      const actualSettings = await vi.importActual<
        typeof import('@qwen-code/settings/config/settings.js')
      >('@qwen-code/settings/config/settings.js');
      vi.mocked(loadSettings).mockImplementation(actualSettings.loadSettings);
      vi.mocked(readSettingsSnapshot).mockImplementation(
        actualSettings.readSettingsSnapshot,
      );
      const result = await agent.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: healthyWorkspace, generatedUiOnly: true },
      );

      expect
        .soft(await realFsPromises.readFile(invalidFile, 'utf8'))
        .toBe(invalidContents);
      expect
        .soft(await realFsPromises.readFile(backupFile, 'utf8'))
        .toBe(previousBackup);
      expect.soft(result).toEqual({ restartRequired: true });
      expect.soft(invalid.applyGeneratedUiSetting).not.toHaveBeenCalled();
      expect(healthy.applyGeneratedUiSetting).toHaveBeenCalledWith(false);
      expect(session.refreshSkillsFromSettings).toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
      vi.mocked(readSettingsSnapshot).mockImplementation((cwd) =>
        loadSettings(cwd),
      );
      vi.unstubAllEnvs();
      await realFsPromises.rm(root, { recursive: true, force: true });
    }
  });

  it('publishes with current provider settings when the final atomic reload fails without a concurrent provider reload', async () => {
    const innerConfig = await setupSessionMocks(
      'session-provider-reload-failed',
    );
    const settings = makeSessionSettings({
      mcpServers: {},
      imageModel: 'openai:old-model\0https://images.example/v1',
      modelProviders: { openai: [{ id: 'old-model' }] },
      providerProtocol: { openai: 'openai' },
    }) as LoadedSettings & {
      reloadScopesFromDiskAtomically: ReturnType<typeof vi.fn>;
    };
    settings.reloadScopesFromDiskAtomically.mockReturnValueOnce(false);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.newSession({ cwd: '/tmp', mcpServers: [] }),
    ).resolves.toBeDefined();
    expect(innerConfig.reloadModelProvidersConfig).toHaveBeenCalledWith(
      { openai: [{ id: 'old-model' }] },
      { openai: 'openai' },
    );
    expect(lastSessionMock?.dispose).not.toHaveBeenCalled();
    expect(innerConfig.setImageModel).toHaveBeenLastCalledWith(
      'openai:old-model\0https://images.example/v1',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not publish when a concurrent provider reload cannot be observed', async () => {
    const innerConfig = await setupSessionMocks(
      'session-concurrent-provider-reload-failed',
    );
    const settings = makeSessionSettings() as LoadedSettings & {
      reloadScopesFromDiskAtomically: ReturnType<typeof vi.fn>;
    };
    settings.reloadScopesFromDiskAtomically
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootAcpAgent();
    let resolveConfigSetup!: () => void;
    const configSetup = new Promise<void>((resolve) => {
      resolveConfigSetup = resolve;
    });
    vi.mocked(loadCliConfig).mockImplementationOnce(async () => {
      await configSetup;
      return innerConfig as unknown as Config;
    });

    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload, {
        cwd: '/tmp',
      }),
    ).resolves.toMatchObject({ configsFailed: 0 });
    resolveConfigSetup();

    await expect(sessionPromise).rejects.toThrow(
      'Unable to reload model-provider settings from disk.',
    );
    expect(lastSessionMock?.dispose).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not refresh auth for a provider reload that failed during config setup', async () => {
    const innerConfig = await setupSessionMocks(
      'session-failed-provider-reload-during-config-setup',
    );
    const settings = makeSessionSettings() as LoadedSettings & {
      reloadScopesFromDiskAtomically: ReturnType<typeof vi.fn>;
    };
    settings.reloadScopesFromDiskAtomically
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    vi.mocked(loadSettings).mockReturnValue(settings);
    const { agent, agentPromise } = await bootAcpAgent();
    let resolveConfigSetup!: () => void;
    const configSetup = new Promise<void>((resolve) => {
      resolveConfigSetup = resolve;
    });
    vi.mocked(loadCliConfig).mockImplementationOnce(async () => {
      await configSetup;
      return innerConfig as unknown as Config;
    });

    const sessionPromise = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() => expect(loadCliConfig).toHaveBeenCalledOnce());
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload, {
        cwd: '/tmp',
      }),
    ).resolves.toEqual({ configsRefreshed: 0, configsFailed: 1 });
    resolveConfigSetup();
    await sessionPromise;

    expect(innerConfig.refreshAuth).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('treats an idle session cancellation as a no-op', async () => {
    await setupSessionMocks('session-idle-cancel');
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.cancelPendingPrompt.mockRejectedValueOnce(
      new Error(NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE),
    );

    await expect(
      agent.cancel({ sessionId: 'session-idle-cancel' }),
    ).resolves.toBeUndefined();

    // The client's cancel is the user's Stop, which also stops the shells
    // Send now moved to the background.
    expect(
      lastSessionMock!.cancelPendingPrompt,
    ).toHaveBeenCalledExactlyOnceWith(expect.any(String), true);
    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not log an idle cancellation through the real ACP notification path', async () => {
    await setupSessionMocks('session-idle-cancel');
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.cancelPendingPrompt.mockRejectedValueOnce(
      new Error(NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE),
    );

    const sdk = await vi.importActual<
      typeof import('@agentclientprotocol/sdk')
    >('@agentclientprotocol/sdk');
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const clientStream = sdk.ndJsonStream(
      clientToAgent.writable,
      agentToClient.readable,
    );
    const agentStream = sdk.ndJsonStream(
      agentToClient.writable,
      clientToAgent.readable,
    );
    new sdk.AgentSideConnection(() => agent as unknown as Agent, agentStream);
    const client = new sdk.ClientSideConnection(
      () => ({
        sessionUpdate: async () => {},
        requestPermission: async () => ({
          outcome: { outcome: 'cancelled' as const },
        }),
      }),
      clientStream,
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    try {
      await expect(
        client.cancel({ sessionId: 'session-idle-cancel' }),
      ).resolves.toBeUndefined();
      await vi.waitFor(() =>
        expect(lastSessionMock!.cancelPendingPrompt).toHaveBeenCalledOnce(),
      );
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([
        clientToAgent.writable.abort(),
        agentToClient.writable.abort(),
      ]);
      mockConnectionState.resolve();
      await agentPromise;
      consoleError.mockRestore();
    }
  });

  it('propagates a non-idle session cancellation error', async () => {
    await setupSessionMocks('session-cancel-error');
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    lastSessionMock!.cancelPendingPrompt.mockRejectedValueOnce(
      new Error('Session cancellation failed'),
    );

    await expect(
      agent.cancel({ sessionId: 'session-cancel-error' }),
    ).rejects.toThrow('Session cancellation failed');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('applies MCP management changes to an already-running session', async () => {
    const server = {
      command: 'node',
      args: ['server.js'],
      scope: 'project' as const,
    };
    const workspaceDisable = vi.fn().mockResolvedValue(undefined);
    const sessionDisable = vi.fn().mockResolvedValue(undefined);
    let workspaceExcluded: string[] = [];
    let sessionExcluded: string[] = [];
    setMockConfig({
      ...mockConfig,
      getMcpServers: vi.fn().mockReturnValue({ aone: server }),
      getExcludedMcpServers: vi.fn(() => workspaceExcluded),
      setExcludedMcpServers: vi.fn((next: string[]) => {
        workspaceExcluded = next;
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        disableMcpServer: workspaceDisable,
      }),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
    } as unknown as Config);
    const innerConfig = await setupSessionMocks('live-session');
    Object.assign(innerConfig, {
      getMcpServers: vi.fn().mockReturnValue({ aone: server }),
      getExcludedMcpServers: vi.fn(() => sessionExcluded),
      setExcludedMcpServers: vi.fn((next: string[]) => {
        sessionExcluded = next;
      }),
      getToolRegistry: vi.fn().mockReturnValue({
        disableMcpServer: sessionDisable,
      }),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const actionSettings = {
      ...makeSessionSettings(),
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    vi.mocked(loadSettings).mockImplementation(() => actionSettings);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'aone',
        action: 'disable',
      }),
    ).resolves.toMatchObject({ ok: true, action: 'disable' });

    expect(workspaceExcluded).toContain('aone');
    expect(sessionExcluded).toContain('aone');
    expect(workspaceDisable).toHaveBeenCalledWith('aone');
    expect(sessionDisable).toHaveBeenCalledWith('aone');
    expect(actionSettings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcp.excluded',
      ['aone'],
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('releases a Todo Stop Guard that yielded to a cancelled FIFO prompt', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(TODO_STOP_GUARD_QUEUE_RELEASE_METHOD, {
        sessionId,
        promptId: 'guard-owner',
      }),
    ).resolves.toEqual({ released: true });
    expect(
      lastSessionMock?.releaseTodoStopGuardQueuedPromptWait,
    ).toHaveBeenCalledWith('guard-owner');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('passes a send-now request for queued mid-turn messages to its session', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(MID_TURN_SEND_NOW_METHOD, { sessionId }),
    ).resolves.toEqual({});
    expect(lastSessionMock?.sendMidTurnInputNow).toHaveBeenCalledTimes(1);
    await expect(
      agent.extMethod(MID_TURN_SEND_NOW_METHOD, {
        sessionId: '22222222-2222-2222-2222-2222-222222222222',
      }),
    ).resolves.toEqual({});
    expect(lastSessionMock?.sendMidTurnInputNow).toHaveBeenCalledTimes(1);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    [undefined, 'qwen:user-cancel'],
    [{ 'qwen.cancelReason': 'interrupted' }, 'qwen:prompt-interrupted'],
  ])(
    'acknowledges prompt cancellation after the tracked prompt settles with metadata=%s',
    async (meta, reason) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      await setupSessionMocks(sessionId);
      const { agent, agentPromise } = await bootAcpAgent();
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      let finishPrompt: ((value: unknown) => void) | undefined;
      lastSessionMock?.prompt.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishPrompt = resolve;
          }),
      );
      const prompt = agent.prompt({ sessionId, prompt: [] });

      await vi.waitFor(() =>
        expect(lastSessionMock?.prompt).toHaveBeenCalled(),
      );
      const cancellationSignal = lastSessionMock?.prompt.mock.calls[0]?.[2] as
        | AbortSignal
        | undefined;

      let cancellationSettled = false;
      const cancellation = agent
        .extMethod(PROMPT_CANCEL_METHOD, { sessionId, _meta: meta })
        .finally(() => {
          cancellationSettled = true;
        });
      await vi.waitFor(() => expect(cancellationSignal?.aborted).toBe(true));
      expect(cancellationSignal?.reason).toBe(reason);
      expect(cancellationSettled).toBe(false);
      expect(lastSessionMock?.cancelPendingPrompt).not.toHaveBeenCalled();
      expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();

      finishPrompt?.({ stopReason: 'cancelled' });
      await expect(cancellation).resolves.toEqual({ cancelled: true });
      await prompt;

      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('acknowledges cancellation as a no-op when no prompt call is active', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod(PROMPT_CANCEL_METHOD, { sessionId }),
    ).resolves.toEqual({ cancelled: false });
    expect(lastSessionMock?.cancelPendingPrompt).not.toHaveBeenCalled();
    expect(lastSessionMock?.cancelMcpAppCalls).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('aborts a tracked prompt waiting at writer admission on cancel', async () => {
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const callerSessionId = sessionId.toUpperCase();
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    let releaseAdmission!: () => void;
    const admissionGate = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    lastSessionMock?.prompt.mockImplementation(
      async (
        _params: unknown,
        _invocationContext: unknown,
        signal?: AbortSignal,
      ) => {
        // The prompt waits at writer admission inside Session.prompt: tracked
        // in activePromptCalls, but no session pendingPrompt exists yet, so
        // cancelPendingPrompt cannot reach it.
        await admissionGate;
        return { stopReason: signal?.aborted ? 'cancelled' : 'end_turn' };
      },
    );

    const prompt = agent.prompt({ sessionId: callerSessionId, prompt: [] });
    await vi.waitFor(() => expect(lastSessionMock?.prompt).toHaveBeenCalled());
    const admissionSignal = lastSessionMock?.prompt.mock.calls[0]?.[2] as
      | AbortSignal
      | undefined;

    await agent.cancel({ sessionId: callerSessionId });
    expect(admissionSignal?.aborted).toBe(true);
    expect(admissionSignal?.reason).toBe('qwen:user-cancel');

    releaseAdmission();
    await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not serialize overlapping prompts behind the history-mutation gate', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    let releaseFirstPrompt!: () => void;
    const firstPromptGate = new Promise<void>((resolve) => {
      releaseFirstPrompt = resolve;
    });
    const abortedAtEntry: boolean[] = [];
    lastSessionMock?.prompt.mockImplementation(
      async (
        _params: unknown,
        _invocationContext: unknown,
        signal?: AbortSignal,
      ) => {
        abortedAtEntry.push(signal?.aborted ?? false);
        if (abortedAtEntry.length === 1) await firstPromptGate;
        return { stopReason: signal?.aborted ? 'cancelled' : 'end_turn' };
      },
    );

    const first = agent.prompt({ sessionId, prompt: [] });
    await vi.waitFor(() =>
      expect(lastSessionMock?.prompt).toHaveBeenCalledTimes(1),
    );
    const second = agent.prompt({ sessionId, prompt: [] });
    await vi.waitFor(() =>
      expect(lastSessionMock?.prompt).toHaveBeenCalledTimes(2),
    );
    await expect(second).resolves.toEqual({ stopReason: 'end_turn' });
    releaseFirstPrompt();

    await expect(first).resolves.toEqual({ stopReason: 'end_turn' });
    expect(abortedAtEntry).toEqual([false, false]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['non-pooled', 'pooled'])(
    'reconnects an MCP server in every live %s runtime',
    async (mode) => {
      const getMcpServers = () => ({ aone: { command: 'node' } });
      const makeRegistry = (restorePooledConnection = vi.fn()) => ({
        getMcpClientManager: () => ({
          isServerDiscovering: () => false,
          getMcpClientAccounting: () => ({ reservedSlots: ['aone'] }),
          getMcpClientBudget: () => undefined,
          getMcpBudgetMode: () => 'off',
          getServerStatus: () => MCPServerStatus.CONNECTED,
          restorePooledConnection,
        }),
        discoverToolsForServer: vi.fn().mockResolvedValue(undefined),
      });
      const restore = vi.fn().mockResolvedValue(undefined);
      const setTools = vi.fn();
      const workspace = makeRegistry();
      const session = makeRegistry(restore);
      setMockConfig({
        ...mockConfig,
        getMcpServers,
        isMcpServerDisabled: () => false,
        setDisabledTools: vi.fn(),
        getTargetDir: () => '/tmp',
        getLlmClient: () => ({ isInitialized: () => false }),
        getToolRegistry: () => workspace,
      } as unknown as Config);
      const innerConfig = await setupSessionMocks('live-session');
      Object.assign(innerConfig, {
        getMcpServers,
        getToolRegistry: () => session,
        getLlmClient: () => ({ isInitialized: () => true, setTools }),
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: '/tmp', mcpServers: [] });
        vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
        const restart = (entryIndex?: number) =>
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
            serverName: 'aone',
            entryIndex,
          });
        if (mode === 'non-pooled') {
          await expect(restart()).resolves.toMatchObject({
            serverName: 'aone',
            restarted: true,
          });
          expect(workspace.discoverToolsForServer).toHaveBeenCalledWith('aone');
          expect(session.discoverToolsForServer).toHaveBeenCalledWith('aone');
          return;
        }
        const pool = (agent as unknown as { mcpPool: McpTransportPool })
          .mcpPool;
        mockMcpPoolGetSnapshot.mockReturnValue({
          byName: { aone: { entryCount: 1 } },
        });
        const entries = [{ entryIndex: 1, restarted: true }];
        vi.mocked(pool.restartByName)
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ entryIndex: 1, restarted: false }])
          .mockResolvedValue(entries);
        await restart();
        await restart();
        await restart(1);
        expect(restore).not.toHaveBeenCalled();
        setTools.mockClear();

        await expect(restart()).resolves.toMatchObject({ entries });
        expect(restore).toHaveBeenCalledWith('aone');
        expect(restore).toHaveBeenCalledBefore(setTools);
        restore.mockRejectedValueOnce(new Error('unreachable'));
        await expect(restart()).rejects.toMatchObject({ code: -32099 });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('skips env when a fork copy bootstraps a config in a foreign workspace', async () => {
    // #19636: this is the call site whose two coordinates can actually diverge.
    // The MCP restart/enable/disable routes resolve a daemon-scoped config via
    // getWorkspaceMcpConfig, so their guard never takes the foreign branch; a
    // fork copy whose target cwd is the source session's foreign storage root
    // does, and nothing else exercised it.
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const targetSessionId = '22222222-2222-4222-8222-222222222222';
    const foreign = '/work/foreign-fork';
    const { innerConfig } = await setupSourceMocks(sessionId);
    vi.mocked(innerConfig.storage.getProjectRoot).mockReturnValue(foreign);
    innerConfig.getSessionService.mockReturnValue({
      loadSession: vi.fn().mockResolvedValue({
        conversation: { messages: [{ forkedFrom: { sessionId } }] },
      }),
    } as unknown as SessionService);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    const internals = agent as unknown as {
      newSessionConfig: (...args: unknown[]) => Promise<Config>;
      cleanupUnstoredConfig: (config: Config) => Promise<void>;
    };
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      innerConfig.getSessionSourceService.mockReturnValue({
        list: vi.fn().mockResolvedValue({ sources: [{ title: 'Docs' }] }),
      });
      const targetConfig = {
        getSessionSourceService: () => ({
          copyFrom: vi.fn().mockResolvedValue({ warnings: [] }),
        }),
      } as unknown as Config;
      const bootstrap = vi
        .spyOn(internals, 'newSessionConfig')
        .mockResolvedValue(targetConfig);
      vi.spyOn(internals, 'cleanupUnstoredConfig').mockResolvedValue(undefined);
      vi.mocked(loadSettings).mockClear();

      await expect(
        agent.extMethod('qwen/session/sources/copy', {
          sessionId,
          targetSessionId,
          targetCwd: foreign,
          attachmentIds: [],
        }),
      ).resolves.toEqual({ warnings: [] });

      expect(bootstrap).toHaveBeenCalledOnce();
      expect(loadSettings).toHaveBeenCalledWith(foreign, {
        consumeCorruptionEnvVars: true,
        preserveInvalidWorkspaceSettings: true,
        skipLoadEnvironment: true,
      });
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('loads env when a fork copy targets the daemon own workspace', async () => {
    // The companion branch of the foreign case above: when the copy target
    // IS the daemon's own root, the read must not pass skipLoadEnvironment
    // so the workspace's .env still loads. An unconditional
    // skipLoadEnvironment guard would silently stop that, and the foreign
    // assertion alone cannot see it.
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const targetSessionId = '22222222-2222-4222-8222-222222222222';
    const own = '/tmp';
    const { innerConfig } = await setupSourceMocks(sessionId);
    vi.mocked(innerConfig.storage.getProjectRoot).mockReturnValue(own);
    innerConfig.getSessionService.mockReturnValue({
      loadSession: vi.fn().mockResolvedValue({
        conversation: { messages: [{ forkedFrom: { sessionId } }] },
      }),
    } as unknown as SessionService);
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'trusted-capability',
    );
    const internals = agent as unknown as {
      newSessionConfig: (...args: unknown[]) => Promise<Config>;
      cleanupUnstoredConfig: (config: Config) => Promise<void>;
    };
    try {
      await agent.newSession({ cwd: own, mcpServers: [] });
      innerConfig.getSessionSourceService.mockReturnValue({
        list: vi.fn().mockResolvedValue({ sources: [{ title: 'Docs' }] }),
      });
      const targetConfig = {
        getSessionSourceService: () => ({
          copyFrom: vi.fn().mockResolvedValue({ warnings: [] }),
        }),
      } as unknown as Config;
      const bootstrap = vi
        .spyOn(internals, 'newSessionConfig')
        .mockResolvedValue(targetConfig);
      vi.spyOn(internals, 'cleanupUnstoredConfig').mockResolvedValue(undefined);
      vi.mocked(loadSettings).mockClear();

      await expect(
        agent.extMethod('qwen/session/sources/copy', {
          sessionId,
          targetSessionId,
          targetCwd: own,
          attachmentIds: [],
        }),
      ).resolves.toEqual({ warnings: [] });

      expect(bootstrap).toHaveBeenCalledOnce();
      expect(loadSettings).toHaveBeenCalledWith(own, {
        preserveInvalidWorkspaceSettings: true,
      });
      expect(loadSettings).not.toHaveBeenCalledWith(
        own,
        expect.objectContaining({ skipLoadEnvironment: true }),
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('uses the pool status for the top-level MCP server status', async () => {
    const manager = {
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        reservedSlots: [],
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue('off'),
      getServerStatus: vi.fn().mockReturnValue(MCPServerStatus.DISCONNECTED),
    };
    setMockConfig({
      ...mockConfig,
      getMcpServers: vi
        .fn()
        .mockReturnValue({ code: { httpUrl: 'https://example.com/mcp' } }),
      getWorkingDir: vi.fn().mockReturnValue('/tmp'),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(manager),
      }),
    } as unknown as Config);
    mockMcpPoolGetSnapshot.mockReturnValue({
      total: 1,
      subprocessCount: 0,
      byName: {
        code: {
          entryCount: 1,
          entrySummary: [
            {
              entryIndex: 0,
              refs: 1,
              status: MCPServerStatus.CONNECTED,
            },
          ],
        },
      },
    });
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [
        expect.objectContaining({
          name: 'code',
          status: 'ok',
          mcpStatus: 'connected',
          entrySummary: [
            expect.objectContaining({ entryIndex: 0, status: 'connected' }),
          ],
        }),
      ],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('reports authentication-required MCP servers and refuses reconnect', async () => {
    const server: {
      httpUrl: string;
      oauth?: { enabled: boolean };
    } = { httpUrl: 'https://example.com/mcp' };
    const manager = {
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        reservedSlots: [],
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue('off'),
      getServerStatus: vi.fn().mockReturnValue(MCPServerStatus.DISCONNECTED),
    };
    setMockConfig({
      ...mockConfig,
      getMcpServers: vi.fn().mockReturnValue({ oauth: server }),
      getWorkingDir: vi.fn().mockReturnValue('/tmp'),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(manager),
      }),
    } as unknown as Config);
    mcpServerRequiresOAuth.set('oauth', true);
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [
        expect.objectContaining({
          name: 'oauth',
          mcpStatus: 'disconnected',
          requiresAuth: true,
        }),
      ],
    });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
        serverName: 'oauth',
      }),
    ).resolves.toEqual({
      serverName: 'oauth',
      restarted: false,
      skipped: true,
      reason: 'authentication_required',
    });

    mcpServerRequiresOAuth.delete('oauth');
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [expect.not.objectContaining({ requiresAuth: true })],
    });

    server.oauth = { enabled: true };
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [expect.objectContaining({ requiresAuth: true })],
    });

    mcpServerRequiresOAuth.set('oauth', true);
    manager.getServerStatus.mockReturnValue(MCPServerStatus.CONNECTED);
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [expect.not.objectContaining({ requiresAuth: true })],
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('updates DAC execution policy without restarting plan and reports it in context', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    let approvalMode = 'default';
    let selectedMode: string | undefined;
    const dacConfig = Object.assign(innerConfig, {
      getApprovalMode: vi.fn(() => approvalMode),
      getPlanExecutionMode: vi.fn(() => selectedMode),
      setPlanMode: vi.fn((enabled: boolean, mode: string) => {
        approvalMode = enabled ? 'plan' : mode;
        selectedMode = enabled ? mode : undefined;
      }),
      setDisabledTools: vi.fn(),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      for (const mode of ['yolo', 'default']) {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
            sessionId,
            mode,
            planMode: true,
          }),
        ).resolves.toMatchObject({ current: 'plan', planExecutionMode: mode });
      }
      expect(dacConfig.setPlanMode).toHaveBeenLastCalledWith(true, 'default');
      expect(
        lastSessionMock?.clearActiveTodoPlanRevision,
      ).toHaveBeenCalledOnce();
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionContext, { sessionId }),
      ).resolves.toMatchObject({
        state: {
          modes: {
            currentModeId: 'plan',
            _meta: { planExecutionMode: 'default' },
          },
        },
      });
      for (const params of [
        { mode: 'plan', planMode: true },
        { mode: 'default', planMode: 'true' },
      ]) {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
            sessionId,
            ...params,
          }),
        ).rejects.toThrow('planMode must be a boolean');
      }
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'default',
          planMode: false,
        }),
      ).resolves.toEqual({ previous: 'plan', current: 'default' });
      expect(
        lastSessionMock?.clearActiveTodoPlanRevision,
      ).toHaveBeenCalledTimes(2);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('clears Todo Stop Guard trust when approval mode enters plan', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    let approvalMode = 'default';
    Object.assign(innerConfig, {
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode: vi.fn((mode: string) => {
        approvalMode = mode;
      }),
      setDisabledTools: vi.fn(),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const approvalModes = APPROVAL_MODES as unknown as string[];
    const originalApprovalModes = [...approvalModes];
    approvalModes.splice(0, approvalModes.length, 'default', 'plan');
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'plan',
        }),
      ).resolves.toEqual({ previous: 'default', current: 'plan' });
      expect(
        lastSessionMock?.clearActiveTodoPlanRevision,
      ).toHaveBeenCalledOnce();
      expect(lastSessionMock?.clearTodoStopGuardTrust).toHaveBeenCalledOnce();

      // Re-selecting plan (the Web Shell /plan path) must keep the revision
      // captured during the current plan cycle, while the stop guard trust
      // still clears, as it does on every transition into plan.
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'plan',
        }),
      ).resolves.toEqual({ previous: 'plan', current: 'plan' });
      expect(
        lastSessionMock?.clearActiveTodoPlanRevision,
      ).toHaveBeenCalledOnce();
      expect(lastSessionMock?.clearTodoStopGuardTrust).toHaveBeenCalledTimes(2);

      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'default',
        }),
      ).resolves.toEqual({ previous: 'plan', current: 'default' });
      expect(
        lastSessionMock?.clearActiveTodoPlanRevision,
      ).toHaveBeenCalledTimes(2);
    } finally {
      approvalModes.splice(0, approvalModes.length, ...originalApprovalModes);
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('updates the Session Workflow gate for every live session', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 1 });
    const provider = vi.mocked(innerConfig.setSessionWorkflowEnabledProvider)
      .mock.calls[0]?.[0];
    expect(provider?.()).toBe(true);
    expect(lastSessionMock?.clearActiveTodoPlanRevision).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('updates the Session Workflow gate for an initializing session', async () => {
    const innerConfig = await setupSessionMocks(
      '11111111-1111-1111-1111-111111111111',
    );
    let releaseAuth = () => {};
    innerConfig.refreshAuth.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseAuth = resolve;
      }),
    );
    const { agent, agentPromise } = await bootAcpAgent();
    const newSession = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() => expect(innerConfig.refreshAuth).toHaveBeenCalled());

    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 0 });
    releaseAuth();
    await newSession;

    const provider = vi
      .mocked(innerConfig.setSessionWorkflowEnabledProvider)
      .mock.calls.at(-1)?.[0];
    expect(provider?.()).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('applies the Session Workflow gate to a session whose publication a concurrent write straddles', async () => {
    const innerConfig = await setupSessionMocks(
      '11111111-1111-1111-1111-111111111111',
    );
    let releaseRegistration = () => {};
    vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseRegistration = resolve;
      }),
    );
    const { agent, agentPromise } = await bootAcpAgent();
    const newSession = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await vi.waitFor(() =>
      expect(registerCreateSubSessionTool).toHaveBeenCalled(),
    );

    // A write landing while `registerCreateSubSessionTool` is suspended
    // cannot reach the session being published: it is not in `this.sessions`
    // yet, so the ext handler's live-session loop pins nothing and reports
    // sessionsUpdated: 0. The publication-adjacent pin must still observe the
    // recorded override when the session publishes.
    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 0 });

    releaseRegistration();
    await newSession;

    const provider = vi
      .mocked(innerConfig.setSessionWorkflowEnabledProvider)
      .mock.calls.at(-1)?.[0];
    expect(provider?.()).toBe(true);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([false, true])(
    'applies the latest Generated UI setting before publishing a session (re-enabled during refresh: %s)',
    async (reenableDuringRefresh) => {
      let enabled = true;
      const innerConfig = Object.assign(
        await setupSessionMocks('generated-ui-startup-overlap'),
        {
          applyGeneratedUiSetting: vi.fn(async (value: boolean) => {
            const changed = enabled !== value;
            enabled = value;
            return { changed, restartRequired: false };
          }),
          getBundledGeneratedUiStatus: () => ({ version: 1 as const, enabled }),
        },
      );
      const settings = makeSessionSettings({
        mcpServers: {},
        experimental: { generatedUi: true },
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      let releaseRegistration!: () => void;
      let releaseToolRefresh = () => {};
      vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseRegistration = resolve;
        }),
      );
      const { agent, agentPromise } = await bootAcpAgent();
      const newSession = agent.newSession({ cwd: '/tmp', mcpServers: [] });
      try {
        await vi.waitFor(() =>
          expect(registerCreateSubSessionTool).toHaveBeenCalled(),
        );
        const setTools = innerConfig.getLlmClient().setTools;
        setTools.mockClear();
        if (reenableDuringRefresh) {
          setTools.mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseToolRefresh = resolve;
              }),
          );
        }
        let diskSettings = makeSessionSettings({
          mcpServers: {},
          experimental: { generatedUi: false },
        });
        vi.mocked(loadSettings).mockImplementation(() => diskSettings);
        vi.mocked(settings.reloadScopesFromDiskAtomically).mockImplementation(
          () => {
            settings.merged.experimental = diskSettings.merged.experimental;
            return true;
          },
        );
        const reload = () =>
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
            cwd: '/tmp',
            generatedUiOnly: true,
          });
        await expect(reload()).resolves.toEqual({ restartRequired: false });
        releaseRegistration();
        if (reenableDuringRefresh) {
          await vi.waitFor(() => expect(setTools).toHaveBeenCalledTimes(1));
          diskSettings = makeSessionSettings({
            mcpServers: {},
            experimental: { generatedUi: true },
          });
          await expect(reload()).resolves.toEqual({ restartRequired: false });
          releaseToolRefresh();
        }
        await expect(newSession).resolves.toMatchObject({
          _meta: { generatedUi: { enabled: reenableDuringRefresh } },
        });
        expect(setTools).toHaveBeenCalledTimes(reenableDuringRefresh ? 2 : 1);
      } finally {
        releaseRegistration();
        releaseToolRefresh();
        await newSession.catch(() => {});
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );
});
