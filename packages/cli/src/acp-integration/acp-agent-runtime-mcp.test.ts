/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockMcpApprovals,
  mockGetPendingGatedMcpServers,
  mockConnectionState,
  mockMcpPoolGetSnapshot,
} from './__tests__/acp-agent-mocks.js';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import type { CliArgs } from '../config/config.js';
import {
  MCPDiscoveryState,
  MCPServerStatus,
  MCPOAuthTokenStorage,
  getMCPServerStatus,
  McpBudgetWouldExceedError,
  sessionIdContext,
  type Config,
} from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import {
  SERVE_STATUS_EXT_METHODS,
  SERVE_CONTROL_EXT_METHODS,
  type ServeWorkspaceMcpStatus,
} from '@qwen-code/acp-bridge/status';
import { mcpEndpointId } from '@qwen-code/settings/config/mcp-endpoint.js';
import { resolveOutputLanguageOrPreserveAuto } from '@qwen-code/serve/support/i18n/languageUtils.js';

// ---------------------------------------------------------------------------
// T2.8 (#4514): extMethod runtime-add / runtime-remove
// ---------------------------------------------------------------------------

describe('QwenAgent extMethod runtime MCP add/remove (T2.8)', () => {
  let capturedAgentFactory:
    | ((conn: { closed: Promise<void> }) => {
        initialize: (args: Record<string, unknown>) => Promise<unknown>;
        extMethod: (
          method: string,
          args: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      })
    | undefined;

  let mockConfig: Config;
  let processExitSpy: MockInstance<typeof process.exit>;
  let stdinDestroySpy: MockInstance<typeof process.stdin.destroy>;
  let stdoutDestroySpy: MockInstance<typeof process.stdout.destroy>;

  const mockArgv = {} as CliArgs;
  const mockSettings = {
    merged: { mcpServers: {} },
  } as unknown as LoadedSettings;

  let mockManager: {
    addRuntimeMcpServer: ReturnType<typeof vi.fn>;
    removeRuntimeMcpServer: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockArgv.experimentalLsp = undefined;
    vi.mocked(resolveOutputLanguageOrPreserveAuto).mockImplementation(
      (v: string | null | undefined) => v ?? 'auto',
    );
    mockMcpApprovals.getState.mockReturnValue('approved');
    mockMcpApprovals.setState.mockResolvedValue(undefined);
    mockGetPendingGatedMcpServers.mockReset();
    mockGetPendingGatedMcpServers.mockReturnValue([]);
    mockConnectionState.reset();
    capturedAgentFactory = undefined;

    mockManager = {
      addRuntimeMcpServer: vi.fn(),
      removeRuntimeMcpServer: vi.fn(),
    };

    vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
      capturedAgentFactory = factory as typeof capturedAgentFactory;
      return {
        get closed() {
          return mockConnectionState.promise;
        },
      } as unknown as InstanceType<typeof AgentSideConnection>;
    });

    mockConfig = {
      storage: {
        getProjectRoot: vi.fn().mockReturnValue('/tmp'),
        getProjectDir: vi.fn().mockReturnValue('/tmp'),
      },
      initialize: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      closeSessionWriter: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getTopTierMcpServers: vi.fn().mockReturnValue(undefined),
      getRuntimeMcpServers: vi.fn().mockReturnValue({}),
      getCliAllowedMcpServerNames: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      setExcludedMcpServers: vi.fn(),
      setAllowedMcpServers: vi.fn(),
      setPendingMcpServers: vi.fn(),
      reinitializeMcpServers: vi.fn().mockResolvedValue(undefined),
      getWorkspaceContext: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(mockManager),
      }),
    } as unknown as Config;

    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    stdinDestroySpy = vi
      .spyOn(process.stdin, 'destroy')
      .mockImplementation(() => process.stdin);
    stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockImplementation(() => process.stdout);
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
  });

  async function getAgent(options?: Parameters<typeof runAcpAgent>[3]) {
    const agentPromise = runAcpAgent(
      mockConfig,
      mockSettings,
      mockArgv,
      options,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());
    const notifications = vi
      .fn<(method: string, params: Record<string, unknown>) => Promise<void>>()
      .mockResolvedValue(undefined);
    const connection = {
      get closed() {
        return mockConnectionState.promise;
      },
      extNotification: notifications,
    };
    const agent = capturedAgentFactory!(connection);
    return { agent, agentPromise, notifications };
  }

  it('rechecks MCP approvals against the admitted workspace after session/cd', async () => {
    const root = '/tmp/acp-workspace';
    const server = { command: 'fixture', scope: 'workspace' as const };
    const changedServer = { ...server, command: 'changed-fixture' };
    const { agent, agentPromise } = await getAgent();
    const internals = agent as unknown as {
      workspaceMcpDiscoveryConfig: Config;
      workspaceMcpDiscoveryPromise: Promise<void> | undefined;
      buildWorkspaceMcpStatus(
        config: Config,
        scope: 'session',
        settings: LoadedSettings,
      ): Promise<{ servers: Array<{ approvalState?: string }> }>;
      sessions: Map<string, { getId: () => string; getConfig: () => Config }>;
    };
    internals.workspaceMcpDiscoveryConfig = mockConfig;
    const sessionConfig = {
      ...mockConfig,
      storage: { getProjectRoot: () => root },
      getTargetDir: () => `${root}/sessions/A`,
      getWorkingDir: () => `${root}/sessions/A`,
      getMcpServers: vi.fn(),
      getToolRegistry: () => undefined,
      isMcpServerDisabled: () => false,
      setPendingMcpServers: vi.fn(),
    } as unknown as Config;
    internals.sessions.set('session-a', {
      getId: () => 'session-a',
      getConfig: () => sessionConfig,
    });
    mockGetPendingGatedMcpServers.mockImplementation(
      (servers: Record<string, typeof server>, cwd: string) =>
        cwd === root && servers['fixture']?.command === server.command
          ? []
          : ['fixture'],
    );
    mockMcpApprovals.getState.mockImplementation(
      (cwd: string, _name: string, configured: typeof server) =>
        cwd === root && configured.command === server.command
          ? 'approved'
          : 'pending',
    );
    try {
      for (const [configured, expected] of [
        [server, []],
        [changedServer, ['fixture']],
      ] as const) {
        const settings = {
          merged: { mcpServers: { fixture: configured } },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        } as unknown as LoadedSettings;
        vi.mocked(loadSettings).mockReturnValue(settings);
        vi.mocked(sessionConfig.getMcpServers).mockReturnValue({
          fixture: configured,
        });
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
        ).resolves.toEqual({ accepted: true });
        await internals.workspaceMcpDiscoveryPromise;
        expect(sessionConfig.setPendingMcpServers).toHaveBeenLastCalledWith(
          expected,
        );
        const status = await internals.buildWorkspaceMcpStatus(
          sessionConfig,
          'session',
          settings,
        );
        expect(status.servers).toHaveLength(1);
        expect(status.servers[0]?.approvalState).toBe(
          expected.length ? 'pending' : undefined,
        );
      }
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['success', 'sync-failure', 'delivery-failure'])(
    'notifies owning sessions after MCP reload reconciliation: %s',
    async (outcome) => {
      const { agent, agentPromise, notifications } = await getAgent();
      const internals = agent as unknown as {
        workspaceMcpDiscoveryConfig: Config;
        workspaceMcpDiscoveryPromise: Promise<void> | undefined;
        workspaceMcpDiscoveryError: string | undefined;
        sessions: Map<string, { getId: () => string; getConfig: () => Config }>;
      };
      internals.workspaceMcpDiscoveryConfig = mockConfig;
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const reconcile = vi.fn(async () => {
        await pending;
        if (outcome === 'sync-failure') throw new Error('discovery failed');
      });
      let finishPeer!: () => void;
      const peerPending = new Promise<void>((resolve) => {
        finishPeer = resolve;
      });
      const ownerConfig = {
        ...mockConfig,
        storage: { getProjectRoot: () => '/tmp' },
        reinitializeMcpServers: reconcile,
      } as unknown as Config;
      const peerConfig = {
        ...mockConfig,
        storage: { getProjectRoot: () => '/tmp' },
        reinitializeMcpServers: vi.fn(() => peerPending),
      } as unknown as Config;
      for (const [id, config] of [
        ['owner-a', ownerConfig],
        ['owner-b', peerConfig],
      ] as const) {
        internals.sessions.set(id, {
          getId: () => id,
          getConfig: () => config,
        });
      }
      vi.mocked(loadSettings).mockReturnValue({
        merged: { mcpServers: {}, mcp: { allowed: [] } },
        forScope: vi.fn().mockReturnValue({ settings: {} }),
      } as unknown as LoadedSettings);
      if (outcome === 'delivery-failure') {
        notifications.mockRejectedValueOnce(new Error('subscriber closed'));
      }
      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
        ).resolves.toEqual({ accepted: true });
        await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
        expect(notifications).not.toHaveBeenCalled();
        finish();
        await vi.waitFor(() =>
          expect(peerConfig.reinitializeMcpServers).toHaveBeenCalledOnce(),
        );
        expect(notifications.mock.calls).toEqual([
          ['qwen/notify/session/mcp-changed', { sessionId: 'owner-a' }],
        ]);
        finishPeer();
        await internals.workspaceMcpDiscoveryPromise;
        expect(ownerConfig.setAllowedMcpServers).toHaveBeenCalledWith([]);
        expect(notifications.mock.calls).toEqual([
          ['qwen/notify/session/mcp-changed', { sessionId: 'owner-a' }],
          ['qwen/notify/session/mcp-changed', { sessionId: 'owner-b' }],
        ]);
        expect(internals.workspaceMcpDiscoveryError).toBe(
          outcome === 'sync-failure'
            ? 'Failed to synchronize MCP settings with live sessions'
            : undefined,
        );
      } finally {
        finish();
        finishPeer();
        await internals.workspaceMcpDiscoveryPromise;
        internals.sessions.clear();
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  async function verifyDiscoveryProvenance(capability: string | undefined) {
    const mcpServers = {
      filesystem: { command: 'node', args: ['server.js'] },
    };
    const runtimeServer = { command: 'runtime-server' };
    const forceDiscover = vi.fn().mockResolvedValue(undefined);
    const setTools = vi.fn().mockResolvedValue(undefined);
    let finishDiscovery!: () => void;
    const discoveryPending = new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    });
    const discoveryManager = {
      discoverAllMcpToolsIncremental: vi.fn().mockReturnValue(discoveryPending),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue(undefined),
    };
    const discoveryConfig = {
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      initialize: vi.fn().mockResolvedValue(undefined),
      reinitializeMcpServers: vi.fn().mockResolvedValue(undefined),
      setMcpTransportPool: vi.fn(),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getTopTierMcpServers: vi.fn().mockReturnValue(undefined),
      getRuntimeMcpServers: vi.fn().mockReturnValue({}),
      getCliAllowedMcpServerNames: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      setExcludedMcpServers: vi.fn(),
      setAllowedMcpServers: vi.fn(),
      setPendingMcpServers: vi.fn(),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(discoveryManager),
      }),
    } as unknown as Config;
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    let discoveryConfigSessionContext: string | undefined;
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      discoveryConfigSessionContext = sessionIdContext.getStore();
      return discoveryConfig;
    });
    mockConfig.getMcpServers = vi
      .fn()
      .mockReturnValue({ runtime: runtimeServer });
    mockConfig.getRuntimeMcpServers = vi
      .fn()
      .mockReturnValue({ runtime: runtimeServer });
    mockConfig.getWorkingDir = vi.fn().mockReturnValue('/tmp');
    mockConfig.isMcpServerDisabled = vi.fn().mockReturnValue(false);
    mockConfig.getLlmClient = vi.fn().mockReturnValue({
      isInitialized: vi.fn().mockReturnValue(true),
      setTools,
    });
    mockConfig.getToolRegistry = vi.fn().mockReturnValue({
      discoverToolsForServer: forceDiscover,
      getMcpClientManager: vi.fn().mockReturnValue({
        getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
        getMcpClientAccounting: vi.fn().mockReturnValue({
          total: 1,
          refusedServerNames: [],
        }),
        getMcpClientBudget: vi.fn().mockReturnValue(undefined),
        getMcpBudgetMode: vi.fn().mockReturnValue(undefined),
        getServerStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
      }),
    });

    const { agent, agentPromise } = await getAgent({
      privateParentCapability: capability,
    });
    if (capability !== undefined) {
      await agent.initialize({
        clientCapabilities: {},
        _meta: {
          'qwen-code/private-parent-capability': capability,
        },
      });
    }
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });

    await vi.waitFor(() =>
      expect(
        discoveryManager.discoverAllMcpToolsIncremental,
      ).toHaveBeenCalledWith(discoveryConfig),
    );
    expect(discoveryConfigSessionContext).toBe('workspace-mcp-discovery');
    // A discovery-only Config must never start language servers, whatever the
    // user's setting says: it runs no tools and is never shut down.
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[9]?.lspDisabled).toBe(true);
    const ancestorTrustProvider =
      vi.mocked(loadCliConfig).mock.calls[0]?.[9]
        ?.workflowAncestorTrustProvider;
    if (capability === undefined) {
      expect(ancestorTrustProvider).toBeTypeOf('function');
    } else {
      expect(ancestorTrustProvider).toBeUndefined();
    }
    expect(mockConfig.reinitializeMcpServers).not.toHaveBeenCalled();

    const persistedServer = {
      command: 'persisted-server',
      scope: 'workspace' as const,
    };
    const bootstrapServer = { command: 'bootstrap-server' };
    const discoveryServer = { command: 'discovery-server' };
    mockConfig.getTopTierMcpServers = vi
      .fn()
      .mockReturnValue({ bootstrap: bootstrapServer });
    discoveryConfig.getTopTierMcpServers = vi
      .fn()
      .mockReturnValue({ discovery: discoveryServer });
    mockGetPendingGatedMcpServers.mockReturnValue(['persisted']);
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        mcpServers: { persisted: persistedServer },
        mcp: {
          allowed: ['persisted', 'bootstrap'],
          excluded: ['disabled'],
        },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
    ).resolves.toEqual({ accepted: true });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({ discoveryState: 'in_progress' });
    expect(mockConfig.reinitializeMcpServers).not.toHaveBeenCalled();

    finishDiscovery();
    await vi.waitFor(() =>
      expect(mockConfig.reinitializeMcpServers).toHaveBeenLastCalledWith({
        persisted: persistedServer,
        bootstrap: bootstrapServer,
      }),
    );
    await vi.waitFor(() =>
      expect(discoveryConfig.reinitializeMcpServers).toHaveBeenCalledWith({
        persisted: persistedServer,
        discovery: discoveryServer,
      }),
    );
    expect(setTools).toHaveBeenCalledOnce();
    expect(mockConfig.setExcludedMcpServers).toHaveBeenCalledWith(['disabled']);
    expect(mockConfig.setAllowedMcpServers).toHaveBeenCalledWith([
      'persisted',
      'bootstrap',
    ]);
    expect(mockConfig.setPendingMcpServers).toHaveBeenCalledWith(['persisted']);
    expect(discoveryConfig.setAllowedMcpServers).toHaveBeenCalledWith([
      'persisted',
      'bootstrap',
    ]);
    await vi.waitFor(async () => {
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
      ).resolves.toMatchObject({
        discoveryState: 'completed',
        servers: [
          expect.objectContaining({
            name: 'runtime',
            mcpStatus: 'connected',
            removable: false,
          }),
        ],
      });
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {
        forceReconnectWhich: ['runtime'],
      }),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(forceDiscover).toHaveBeenCalledWith('runtime'),
    );

    const secondaryServer = { command: 'secondary-server' };
    mockConfig.getMcpServers = vi.fn().mockReturnValue({
      runtime: runtimeServer,
      secondary: secondaryServer,
    });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {
        forceReconnectAll: true,
      }),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(forceDiscover).toHaveBeenCalledWith('secondary'),
    );

    mockConnectionState.resolve();
    await agentPromise;
  }

  it.each([undefined, '', 'private-parent'])(
    'H01 initializes discovery with captured provenance %s and reloads persisted settings',
    verifyDiscoveryProvenance,
  );

  it('safe mode: workspaceMcpReload does NOT leak settings.mcpServers/mcp.allowed into an already-running session', async () => {
    // Same bare/safe guard as registerMcpHotReload (config/hot-reload.ts) and
    // loadCliConfig (config.ts) — reloadWorkspaceMcpDiscovery (this ACP
    // control-endpoint reload path) used to call assembleMcpServers /
    // recomputeMcpGating unconditionally, per live Config in liveConfigs, so
    // a workspaceMcpReload request against an already-running safe/bare
    // session would fold settings.mcpServers/mcp.allowed (local state safe
    // mode distrusts) back in, silently stranding or filtering the caller's
    // own top-tier server. Found by an automated review pass on PR #7827.
    mockConfig.isSafeMode = vi.fn().mockReturnValue(true);
    mockConfig.getTopTierMcpServers = vi
      .fn()
      .mockReturnValue({ probe: { command: 'probe' } });

    const discoveryManager = {
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue(undefined),
    };
    const discoveryConfig = {
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      initialize: vi.fn().mockResolvedValue(undefined),
      reinitializeMcpServers: vi.fn().mockResolvedValue(undefined),
      setMcpTransportPool: vi.fn(),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getTopTierMcpServers: vi.fn().mockReturnValue(undefined),
      getRuntimeMcpServers: vi.fn().mockReturnValue({}),
      getCliAllowedMcpServerNames: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      setExcludedMcpServers: vi.fn(),
      setAllowedMcpServers: vi.fn(),
      setPendingMcpServers: vi.fn(),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(discoveryManager),
      }),
    } as unknown as Config;
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(discoveryConfig);
    mockArgv.experimentalLsp = true;

    const { agent, agentPromise } = await getAgent();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(
        discoveryManager.discoverAllMcpToolsIncremental,
      ).toHaveBeenCalledWith(discoveryConfig),
    );

    // A settings.json edit fires while the safe-mode session is live —
    // local mcpServers/mcp.allowed that must NOT reach an already-running
    // safe-mode session.
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        mcpServers: { local: { command: 'should-not-leak-in' } },
        mcp: { allowed: ['some-other-server'] },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
    ).resolves.toEqual({ accepted: true });

    await vi.waitFor(() =>
      expect(mockConfig.reinitializeMcpServers).toHaveBeenCalledWith({
        probe: { command: 'probe' },
      }),
    );
    expect(mockConfig.setAllowedMcpServers).toHaveBeenCalledWith(undefined);
    expect(mockConfig.setExcludedMcpServers).toHaveBeenCalledWith([]);
    expect(mockConfig.setPendingMcpServers).toHaveBeenCalledWith(undefined);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('bare mode: workspaceMcpReload does NOT leak settings.mcpServers/mcp.allowed into an already-running session', async () => {
    // Bare-mode counterpart of the safe-mode test above — suggested by an
    // automated review pass on PR #7827: the safe-mode half alone doesn't
    // prove the bare-mode branch of `config.getBareMode() || config.isSafeMode()`
    // wasn't accidentally narrowed to isSafeMode() only.
    mockConfig.getBareMode = vi.fn().mockReturnValue(true);
    mockConfig.getTopTierMcpServers = vi
      .fn()
      .mockReturnValue({ probe: { command: 'probe' } });

    const discoveryManager = {
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        refusedServerNames: [],
      }),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue(undefined),
    };
    const discoveryConfig = {
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      initialize: vi.fn().mockResolvedValue(undefined),
      reinitializeMcpServers: vi.fn().mockResolvedValue(undefined),
      setMcpTransportPool: vi.fn(),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getMcpServers: vi.fn().mockReturnValue({}),
      getTopTierMcpServers: vi.fn().mockReturnValue(undefined),
      getRuntimeMcpServers: vi.fn().mockReturnValue({}),
      getCliAllowedMcpServerNames: vi.fn().mockReturnValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getBareMode: vi.fn().mockReturnValue(false),
      isSafeMode: vi.fn().mockReturnValue(false),
      setExcludedMcpServers: vi.fn(),
      setAllowedMcpServers: vi.fn(),
      setPendingMcpServers: vi.fn(),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(discoveryManager),
      }),
    } as unknown as Config;
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(discoveryConfig);

    const { agent, agentPromise } = await getAgent();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(
        discoveryManager.discoverAllMcpToolsIncremental,
      ).toHaveBeenCalledWith(discoveryConfig),
    );

    // A settings.json edit fires while the bare-mode session is live — local
    // mcpServers/mcp.allowed that must NOT reach an already-running bare-mode
    // session.
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        mcpServers: { local: { command: 'should-not-leak-in' } },
        mcp: { allowed: ['some-other-server'] },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
    ).resolves.toEqual({ accepted: true });

    await vi.waitFor(() =>
      expect(mockConfig.reinitializeMcpServers).toHaveBeenCalledWith({
        probe: { command: 'probe' },
      }),
    );
    expect(mockConfig.setAllowedMcpServers).toHaveBeenCalledWith(undefined);
    expect(mockConfig.setExcludedMcpServers).toHaveBeenCalledWith([]);
    expect(mockConfig.setPendingMcpServers).toHaveBeenCalledWith(undefined);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows workspace MCP initialization to retry after a failure', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    const failedConfig = {
      setMcpTransportPool: vi.fn(),
      initialize: vi.fn().mockRejectedValue(new Error('temporary failure')),
      getToolRegistry: vi.fn().mockReturnValue({ stop }),
    } as unknown as Config;
    const discoveryManager = {
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
    };
    const successfulConfig = {
      setMcpTransportPool: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(discoveryManager),
      }),
    } as unknown as Config;
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: {} },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig)
      .mockResolvedValueOnce(failedConfig)
      .mockResolvedValueOnce(successfulConfig);

    const { agent, agentPromise } = await getAgent();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    await vi.waitFor(async () => {
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
      ).resolves.toMatchObject({
        errors: [expect.objectContaining({ error: 'temporary failure' })],
      });
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(
        discoveryManager.discoverAllMcpToolsIncremental,
      ).toHaveBeenCalledWith(successfulConfig),
    );
    expect(loadCliConfig).toHaveBeenCalledTimes(2);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('runtime-add forwards to manager and returns success result', async () => {
    mockManager.addRuntimeMcpServer.mockResolvedValue({
      name: 'my-srv',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 3,
      originatorClientId: 'client-1',
    });

    const { agent, agentPromise } = await getAgent({
      privateParentCapability: 'parent',
    });
    await agent.initialize({
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'parent' },
    });
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
      {
        firstParty: true,
        name: 'my-srv',
        config: {
          command: 'node',
          args: ['server.js', '${GITHUB_TOKEN}'],
          scope: 'project',
        },
        originatorClientId: 'client-1',
      },
    );

    expect(result).toEqual({
      name: 'my-srv',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 3,
      originatorClientId: 'client-1',
    });
    expect(mockManager.addRuntimeMcpServer).toHaveBeenCalledWith(
      'my-srv',
      { command: 'node', args: ['server.js', '${GITHUB_TOKEN}'] },
      'client-1',
      undefined,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('manages the workspace MCP discovery config used by status', async () => {
    const server = {
      httpUrl: 'https://example.com/mcp',
      scope: 'workspace' as const,
    };
    const userServer = { command: 'user-server' };
    const projectServer = {
      command: 'project-server',
      scope: 'project' as const,
    };
    const systemDefaultServer = { command: 'system-default-server' };
    const extensionServer = {
      command: 'extension-server',
      extensionName: 'example-extension',
    };
    const cliServer = { command: 'cli-server' };
    let excluded: string[] = [];
    const disableMcpServer = vi.fn().mockResolvedValue(undefined);
    const discoveryManager = {
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
      getDiscoveryState: vi.fn().mockReturnValue(MCPDiscoveryState.COMPLETED),
      getServerStatus: vi.fn().mockReturnValue(MCPServerStatus.DISCONNECTED),
    };
    const discoveryConfig = {
      storage: { getProjectRoot: vi.fn().mockReturnValue('/tmp') },
      initialize: vi.fn().mockResolvedValue(undefined),
      setMcpTransportPool: vi.fn(),
      getMcpServers: vi.fn().mockReturnValue({
        aone: server,
        user: userServer,
        project: projectServer,
        systemDefault: systemDefaultServer,
        extension: extensionServer,
        cli: cliServer,
      }),
      getTopTierMcpServers: vi.fn().mockReturnValue({ cli: cliServer }),
      getRuntimeMcpServers: vi.fn().mockReturnValue({}),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(discoveryManager),
        disableMcpServer,
      }),
      getTargetDir: vi.fn().mockReturnValue('/work/project'),
      getWorkingDir: vi.fn().mockReturnValue('/work/project'),
      getExcludedMcpServers: vi.fn(() => excluded),
      setExcludedMcpServers: vi.fn((next: string[]) => {
        excluded = next;
      }),
    } as unknown as Config;
    const setValue = vi.fn();
    vi.mocked(loadSettings).mockReturnValue({
      systemDefaults: {
        settings: {
          mcpServers: {
            systemDefault: systemDefaultServer,
            user: { command: 'overridden-system-default' },
          },
        },
      },
      user: { settings: { mcpServers: { user: userServer } } },
      merged: { mcpServers: { aone: server, user: userServer } },
      forScope: vi.fn((scope: SettingScope) => ({
        settings: {
          mcp: { excluded: [] },
          mcpServers:
            scope === SettingScope.Workspace
              ? { aone: server }
              : { user: userServer },
        },
      })),
      setValue,
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings);
    vi.mocked(loadCliConfig).mockResolvedValue(discoveryConfig);

    const { agent, agentPromise } = await getAgent();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(() =>
      expect(
        discoveryManager.discoverAllMcpToolsIncremental,
      ).toHaveBeenCalled(),
    );
    const discoveryLoad = vi
      .mocked(loadCliConfig)
      .mock.calls.find(
        ([, argv]) =>
          (argv as CliArgs | undefined)?.sessionId ===
          'workspace-mcp-discovery',
      );
    expect(discoveryLoad?.[1]).toEqual(
      expect.objectContaining({ experimentalLsp: false }),
    );
    vi.mocked(getMCPServerStatus).mockReturnValue(MCPServerStatus.CONNECTED);
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
    ).resolves.toMatchObject({
      servers: [
        expect.objectContaining({
          name: 'aone',
          mcpStatus: 'disconnected',
          source: 'project',
          configOrigin: 'workspace_settings',
          removable: true,
        }),
        expect.objectContaining({
          name: 'user',
          source: 'user',
          configOrigin: 'user_settings',
          removable: true,
        }),
        expect.objectContaining({
          name: 'project',
          source: 'user',
          configOrigin: 'project_mcp_json',
          removable: false,
        }),
        expect.objectContaining({
          name: 'systemDefault',
          source: 'user',
          configOrigin: 'system_settings',
          removable: false,
        }),
        expect.objectContaining({
          name: 'extension',
          source: 'extension',
          configOrigin: 'extension',
          removable: false,
        }),
        expect.objectContaining({
          name: 'cli',
          source: 'user',
          configOrigin: 'runtime',
          removable: false,
        }),
      ],
    });

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'aone',
        action: 'disable',
      }),
    ).resolves.toEqual({
      serverName: 'aone',
      action: 'disable',
      ok: true,
      changed: true,
    });
    expect(discoveryConfig.setExcludedMcpServers).toHaveBeenCalledWith([
      'aone',
    ]);
    expect(disableMcpServer).toHaveBeenCalledWith('aone');
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'mcp.excluded',
      ['aone'],
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('approves a gated MCP server and discovers its tools', async () => {
    const server = {
      command: 'node',
      args: ['server.js'],
      scope: 'workspace' as const,
    };
    const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
    const approveMcpServerForSession = vi.fn();
    mockConfig = {
      ...mockConfig,
      getMcpServers: vi.fn().mockReturnValue({ docs: server }),
      getWorkingDir: vi.fn().mockReturnValue('/work/project'),
      approveMcpServerForSession,
      getToolRegistry: vi.fn().mockReturnValue({
        getMcpClientManager: vi.fn().mockReturnValue(mockManager),
        discoverToolsForServer,
      }),
    } as unknown as Config;

    const { agent, agentPromise } = await getAgent();
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'docs',
        action: 'approve',
      }),
    ).resolves.toEqual({
      serverName: 'docs',
      action: 'approve',
      ok: true,
      changed: true,
    });

    expect(mockMcpApprovals.setState).toHaveBeenCalledWith(
      '/work/project',
      'docs',
      server,
      'approved',
    );
    expect(approveMcpServerForSession).toHaveBeenCalledWith('docs');
    expect(discoverToolsForServer).toHaveBeenCalledWith('docs');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    { changed: true, saved: false },
    { changed: false, saved: false },
    { changed: true, saved: true },
    { changed: false, saved: true },
  ])(
    'disconnects after MCP clear-auth when no login remains ($changed, saved $saved)',
    async ({ changed, saved }) => {
      const { MCPOAuthProvider } = await import(
        '@qwen-code/qwen-code-core/mcp/oauth-provider.js'
      );
      const { MCPOAuthTokenStorage } = await import(
        '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js'
      );
      const revoke = vi
        .spyOn(
          MCPOAuthProvider.prototype,
          'revokeAndClearCredentialsForEndpoint',
        )
        .mockResolvedValue(changed);
      const disconnectServer = vi.fn().mockResolvedValue(undefined);
      const oauth = { enabled: true, clientId: 'cid' };
      const url = 'https://mcp.example/mcp';
      const readSaved = vi
        .spyOn(MCPOAuthTokenStorage.prototype, 'getSavedCredentials')
        .mockResolvedValue(
          saved
            ? {
                serverName: 'docs',
                mcpServerUrl: url,
                token: { accessToken: 'fixture-token', tokenType: 'Bearer' },
                updatedAt: 0,
              }
            : null,
        );
      mockConfig = {
        ...mockConfig,
        getMcpServers: vi
          .fn()
          .mockReturnValue({ docs: { httpUrl: url, oauth } }),
        getToolRegistry: vi.fn().mockReturnValue({ disconnectServer }),
      } as unknown as Config;
      const { agent, agentPromise } = await getAgent();
      try {
        const response = await agent.extMethod(
          SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
          { serverName: 'docs', action: 'clear-auth' },
        );
        expect(response).toEqual({
          serverName: 'docs',
          action: 'clear-auth',
          changed: changed || !saved,
          ok: true,
        });
        expect(revoke).toHaveBeenCalledWith('docs', oauth, url);
        expect(disconnectServer.mock.calls).toEqual(saved ? [] : [['docs']]);
      } finally {
        revoke.mockRestore();
        readSaved.mockRestore();
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it.each([
    ['the expanded endpoint', 'https://mcp.example/mcp/', true, 'in_flight'],
    [
      'a different endpoint',
      'https://elsewhere.example/mcp',
      false,
      'authentication_required',
    ],
    ['no endpoint', undefined, false, 'authentication_required'],
  ] as const)(
    'uses the configured endpoint for status and restart with credentials for %s',
    async (_label, mcpServerUrl, hasOAuthTokens, reason) => {
      const server = {
        httpUrl: '${MCP_ORIGIN}/mcp',
        oauth: { enabled: true },
        scope: 'project' as const,
      };
      const manager = {
        ...mockManager,
        getEffectiveMcpServers: () => ({
          docs: { ...server, httpUrl: 'https://mcp.example/mcp' },
        }),
        getServerStatus: () => MCPServerStatus.DISCONNECTED,
        getMcpClientAccounting: () => ({ total: 0 }),
        getMcpClientBudget: () => undefined,
        getMcpBudgetMode: () => 'off',
        getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        isServerDiscovering: () => true,
      };
      mockConfig = {
        ...mockConfig,
        getMcpServers: vi.fn().mockReturnValue({ docs: server }),
        getWorkingDir: () => '/tmp',
        isMcpServerDisabled: () => false,
        getToolRegistry: vi.fn().mockReturnValue({
          ...mockConfig.getToolRegistry(),
          getMcpClientManager: () => manager,
        }),
      } as unknown as Config;
      const { agent, agentPromise } = await getAgent();
      const { MCPOAuthTokenStorage: EndpointOAuthTokenStorage } = await import(
        '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js'
      );
      const credentials = { mcpServerUrl } as Awaited<
        ReturnType<MCPOAuthTokenStorage['getCredentials']>
      >;
      vi.mocked(MCPOAuthTokenStorage).mockImplementationOnce(
        () =>
          ({
            getCredentials: vi.fn().mockResolvedValue(credentials),
          }) as unknown as MCPOAuthTokenStorage,
      );
      const restartStorage = vi
        .spyOn(EndpointOAuthTokenStorage.prototype, 'getCredentials')
        .mockResolvedValue(credentials);
      const workspace = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
        {},
      );
      expect(workspace).toMatchObject({
        servers: [{ name: 'docs', mcpStatus: 'disconnected', hasOAuthTokens }],
      });
      const [row] = workspace['servers'] as Array<{ requiresAuth?: boolean }>;
      expect(row?.requiresAuth).toBe(hasOAuthTokens ? undefined : true);
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
          serverName: 'docs',
        }),
      ).resolves.toMatchObject({ skipped: true, reason });
      restartStorage.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    },
  );

  it('keeps pending and completed MCP logins scoped to the selected endpoint', async () => {
    const { MCPOAuthProvider, OAUTH_AUTH_URL_EVENT } = await import(
      '@qwen-code/qwen-code-core/mcp/oauth-provider.js'
    );
    const { probeMcpServerForOAuth } = await import(
      '@qwen-code/qwen-code-core/tools/mcp-client.js'
    );
    const { MCPOAuthTokenStorage: EndpointOAuthTokenStorage } = await import(
      '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js'
    );
    const first = 'https://first.example/mcp';
    const second = 'https://second.example/mcp';
    let endpoint = first;
    let credential: string | undefined;
    let completeLogin!: () => void;
    let completeRevoke!: () => void;
    let completeDiscovery!: () => void;
    const authenticate = vi
      .spyOn(MCPOAuthProvider.prototype, 'authenticate')
      .mockImplementation(async (_name, _settings, url, events) => {
        events?.emit(OAUTH_AUTH_URL_EVENT, `${url}/authorize`);
        await new Promise<void>((resolve) => {
          completeLogin = resolve;
        });
        credential = url;
        return { accessToken: 'fixture', tokenType: 'Bearer' };
      });
    const clear = vi
      .spyOn(MCPOAuthProvider.prototype, 'revokeAndClearCredentialsForEndpoint')
      .mockImplementation(async () => {
        const changed = credential !== undefined;
        credential = undefined;
        return changed;
      });
    const getServers = () => ({
      docs: { httpUrl: endpoint, oauth: { enabled: true } },
    });
    Object.assign(mockManager, {
      getServerStatus: () => MCPServerStatus.DISCONNECTED,
      getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
      getMcpClientAccounting: () => ({ total: 0 }),
      getMcpClientBudget: () => undefined,
      getMcpBudgetMode: () => 'off',
    });
    const disconnectServer = vi.fn().mockResolvedValue(undefined);
    const discoverToolsForServer = vi.fn().mockResolvedValue(undefined);
    Object.assign(mockConfig, {
      getMcpServers: getServers,
      isMcpServerDisabled: () => false,
      getToolRegistry: () => ({
        getMcpClientManager: () => mockManager,
        disconnectServer,
        discoverToolsForServer,
      }),
    });
    const { agent, agentPromise } = await getAgent({
      privateParentCapability: 'parent',
    });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
        v: 1,
        revision: 0,
        kind: 'mcpOAuth',
        serverName: 'docs',
        action: 'clear-auth',
        endpointId: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/Invalid MCP OAuth change/);
    await agent.initialize({
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'parent' },
    });
    const storage = vi.mocked(MCPOAuthTokenStorage);
    const previousStorage = storage.getMockImplementation();
    const settingsLoader = vi.mocked(loadSettings);
    const previousSettings = settingsLoader.getMockImplementation();
    const activeSessions = vi.spyOn(
      agent as unknown as {
        getActiveSessions(): Array<{ getConfig(): Config }>;
      },
      'getActiveSessions',
    );
    let otherEndpoint = second;
    const discoverOther = vi.fn().mockResolvedValue(undefined);
    const disconnectOther = vi.fn().mockResolvedValue(undefined);
    const otherConfig = {
      ...mockConfig,
      getMcpServers: () => ({ docs: { httpUrl: otherEndpoint } }),
      getToolRegistry: () => ({
        getMcpClientManager: () => mockManager,
        discoverToolsForServer: discoverOther,
        disconnectServer: disconnectOther,
      }),
    } as unknown as Config;
    const readCredentials = async () =>
      credential
        ? {
            serverName: 'docs',
            mcpServerUrl: credential,
            token: { accessToken: 'fixture', tokenType: 'Bearer' },
            updatedAt: 0,
          }
        : null;
    const endpointStorage = vi
      .spyOn(EndpointOAuthTokenStorage.prototype, 'getCredentials')
      .mockImplementation(readCredentials);
    const readSavedCredentials = vi
      .spyOn(EndpointOAuthTokenStorage.prototype, 'getSavedCredentials')
      .mockImplementation(readCredentials);
    storage.mockImplementation(
      () =>
        ({
          getCredentials: readCredentials,
        }) as unknown as MCPOAuthTokenStorage,
    );
    const manage = (
      action: 'authenticate' | 'clear-auth',
      includePrivateOAuth = true,
    ) =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'docs',
        action,
        ...(includePrivateOAuth ? { includePrivateOAuth: true } : {}),
      });
    const status = async () => {
      const result = await agent.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
        {},
      );
      return (result['servers'] as Array<Record<string, unknown>>)[0];
    };
    const pauseRediscovery = async () => {
      const precedingCalls = discoverToolsForServer.mock.calls.length;
      discoverToolsForServer.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            completeDiscovery = resolve;
          }),
      );
      await manage('authenticate');
      completeLogin();
      await vi.waitFor(() =>
        expect(discoverToolsForServer).toHaveBeenCalledTimes(
          precedingCalls + 1,
        ),
      );
    };
    try {
      settingsLoader.mockReturnValue(mockSettings);
      const firstLogin = await manage('authenticate');
      expect(firstLogin).toMatchObject({
        authUrl: `${first}/authorize`,
        oauthAttemptId: expect.any(String),
      });
      await expect(manage('authenticate', false)).resolves.not.toHaveProperty(
        'oauthAttemptId',
      );
      expect(await status()).toMatchObject({ authenticationState: 'pending' });
      endpoint = second;
      expect(await status()).toMatchObject({
        hasOAuthTokens: false,
        requiresAuth: true,
      });
      expect(await status()).not.toHaveProperty('authenticationState');
      completeLogin();
      await vi.waitFor(async () => {
        expect(credential).toBe(first);
      });
      expect(await status()).not.toHaveProperty('authenticationState');
      await vi.waitFor(async () => {
        expect(
          await agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {
            oauthAttemptIds: [firstLogin['oauthAttemptId']],
          }),
        ).toMatchObject({
          oauthOutcomes: [
            {
              id: firstLogin['oauthAttemptId'],
              endpointId: expect.stringMatching(/^[a-f0-9]{64}$/),
              state: 'succeeded',
            },
          ],
        });
      });

      await expect(manage('authenticate')).resolves.toMatchObject({
        authUrl: `${second}/authorize`,
      });
      discoverToolsForServer.mockImplementationOnce(async () => {
        await probeMcpServerForOAuth('docs', getServers().docs, {
          status: 401,
        });
      });
      completeLogin();
      await vi.waitFor(async () => {
        expect(await status()).toMatchObject({
          hasOAuthTokens: true,
          requiresAuth: true,
          authenticationState: 'succeeded',
        });
      });
      clear.mockImplementationOnce(async () => {
        credential = undefined;
        await new Promise<void>((resolve) => {
          completeRevoke = resolve;
        });
        return true;
      });
      const oldClear = manage('clear-auth');
      await vi.waitFor(() => expect(completeRevoke).toBeTypeOf('function'));
      discoverToolsForServer.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            completeDiscovery = resolve;
          }),
      );
      await expect(manage('authenticate')).resolves.toHaveProperty('authUrl');
      completeLogin();
      await vi.waitFor(() => expect(completeDiscovery).toBeTypeOf('function'));
      expect(await status()).toMatchObject({ authenticationState: 'pending' });
      completeRevoke();
      await expect(oldClear).resolves.toMatchObject({
        changed: true,
        oauthEndpointId: null,
      });
      await expect(oldClear).resolves.not.toHaveProperty('messages');
      expect(disconnectServer).not.toHaveBeenCalled();
      completeDiscovery();
      await vi.waitFor(async () => {
        expect(await status()).toMatchObject({
          hasOAuthTokens: true,
          authenticationState: 'succeeded',
        });
      });
      const oldParentClear = await manage('clear-auth', false);
      expect(oldParentClear).toMatchObject({
        changed: true,
        messages: [
          expect.stringContaining('Other sessions may still be connected'),
        ],
      });
      expect(oldParentClear).not.toHaveProperty('oauthEndpointId');
      expect(disconnectServer).toHaveBeenCalledOnce();
      await expect(manage('clear-auth')).resolves.toMatchObject({
        changed: false,
        oauthEndpointId: mcpEndpointId(getServers().docs),
      });
      await expect(manage('clear-auth', false)).resolves.toEqual({
        serverName: 'docs',
        action: 'clear-auth',
        changed: true,
        ok: true,
      });
      expect(await status()).toMatchObject({
        hasOAuthTokens: false,
        requiresAuth: true,
      });
      expect(await status()).not.toHaveProperty('authenticationState');

      activeSessions.mockReturnValue([{ getConfig: () => otherConfig }]);
      await pauseRediscovery();
      otherEndpoint = 'https://reconfigured.example/mcp';
      completeDiscovery();
      await vi.waitFor(async () => {
        expect(await status()).toMatchObject({
          authenticationState: 'succeeded',
        });
      });
      expect(discoverOther).not.toHaveBeenCalled();

      otherEndpoint = second;
      await pauseRediscovery();
      await expect(manage('clear-auth')).resolves.toMatchObject({
        changed: true,
        oauthEndpointId: mcpEndpointId(getServers().docs),
      });
      completeDiscovery();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(await status()).toMatchObject({ authenticationState: 'failed' });
      expect(discoverOther).not.toHaveBeenCalled();

      const siblingOAuth = (action: 'authenticate' | 'clear-auth') =>
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
          v: 1,
          revision: 0,
          kind: 'mcpOAuth',
          serverName: 'docs',
          action,
          endpointId: mcpEndpointId(getServers().docs),
        });
      const previousDisconnects = disconnectServer.mock.calls.length;
      const previousPeerDisconnects = disconnectOther.mock.calls.length;
      const previousDiscovery = discoverToolsForServer.mock.calls.length;
      credential = second;
      await siblingOAuth('clear-auth');
      expect(disconnectServer).toHaveBeenCalledTimes(previousDisconnects);
      expect(disconnectOther).toHaveBeenCalledTimes(previousPeerDisconnects);
      credential = undefined;
      await siblingOAuth('authenticate');
      expect(discoverToolsForServer).toHaveBeenCalledTimes(previousDiscovery);
      expect(discoverOther).not.toHaveBeenCalled();
      await siblingOAuth('clear-auth');
      expect(disconnectServer).toHaveBeenCalledTimes(previousDisconnects + 1);
      expect(disconnectOther).toHaveBeenCalledTimes(
        previousPeerDisconnects + 1,
      );

      readSavedCredentials.mockRejectedValue(
        new Error('Token store unreadable'),
      );
      await expect(siblingOAuth('clear-auth')).rejects.toThrow(
        'Failed to synchronize MCP server',
      );
      expect(disconnectServer).toHaveBeenCalledTimes(previousDisconnects + 1);
      expect(disconnectOther).toHaveBeenCalledTimes(
        previousPeerDisconnects + 1,
      );
    } finally {
      completeLogin?.();
      completeRevoke?.();
      completeDiscovery?.();
      activeSessions.mockRestore();
      authenticate.mockRestore();
      clear.mockRestore();
      endpointStorage.mockRestore();
      readSavedCredentials.mockRestore();
      if (previousStorage) storage.mockImplementation(previousStorage);
      if (previousSettings) settingsLoader.mockImplementation(previousSettings);
      else settingsLoader.mockReset();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['httpUrl', 'url'])('scopes %s reconnects', async (transport) => {
    const { MCPOAuthTokenStorage: EndpointOAuthTokenStorage } = await import(
      '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js'
    );
    const server = { [transport]: 'https://current.example/mcp' };
    const getServers = () => ({ docs: server });
    let status = MCPServerStatus.DISCONNECTED;
    const discoverToolsForServer = vi.fn(async () => {
      status = MCPServerStatus.CONNECTED;
    });
    Object.assign(mockManager, {
      getServerStatus: () => status,
      getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
      getMcpClientAccounting: () => ({ total: 1 }),
      getMcpClientBudget: () => undefined,
      getMcpBudgetMode: () => 'off',
      isServerDiscovering: () => false,
      restorePooledConnection: vi.fn(async () => {}),
    });
    Object.assign(mockConfig, {
      getMcpServers: getServers,
      isMcpServerDisabled: () => false,
      setDisabledTools: vi.fn(),
      getToolRegistry: () => ({
        getMcpClientManager: () => mockManager,
        discoverToolsForServer,
      }),
    });
    const { agent, agentPromise } = await getAgent({
      privateParentCapability: 'parent',
    });
    const entry = {
      entryIndex: 1,
      refs: 1,
      status: MCPServerStatus.CONNECTED,
    };
    const restart = vi
      .fn()
      .mockResolvedValue([{ entryIndex: 1, restarted: true }]);
    const finishReconnect = vi.fn();
    const beginManualReconnect = vi.fn(() => finishReconnect);
    const endpointStatus = vi
      .fn()
      .mockReturnValue(MCPServerStatus.DISCONNECTED);
    const readCredentials = vi
      .spyOn(EndpointOAuthTokenStorage.prototype, 'getCredentials')
      .mockResolvedValue(null);
    const storage = vi.mocked(MCPOAuthTokenStorage);
    const previousStorage = storage.getMockImplementation();
    Object.assign(agent, {
      mcpPool: {
        getSnapshot: () => ({
          total: 1,
          byName: { docs: { entryCount: 1, entrySummary: [entry] } },
        }),
        aggregateStatusByName: endpointStatus,
        restartByName: restart,
        beginManualReconnect,
        drainAll: vi
          .fn()
          .mockResolvedValue({ drained: 0, forced: 0, errors: [] }),
      },
    });
    const workspaceStatus = () =>
      agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {});
    try {
      storage.mockImplementation(
        () =>
          ({
            getCredentials: readCredentials,
          }) as unknown as MCPOAuthTokenStorage,
      );
      await agent.initialize({
        clientCapabilities: {},
        _meta: { 'qwen-code/private-parent-capability': 'parent' },
      });
      await expect(workspaceStatus()).resolves.toMatchObject({
        servers: [
          {
            mcpStatus: 'connected',
            status: 'ok',
            transportState: 'live',
            configuredEndpointStatus: {
              mcpStatus: 'disconnected',
              status: 'error',
            },
            entrySummary: [entry],
          },
        ],
      });
      expect(endpointStatus).toHaveBeenCalledWith('docs', server);
      restart.mockResolvedValueOnce([]);
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
          serverName: 'docs',
          entryIndex: 'configured',
          includePrivateEndpoint: true,
        }),
      ).resolves.toMatchObject({
        restarted: true,
        restartEndpointId: mcpEndpointId(server),
      });
      expect(restart).toHaveBeenCalledWith('docs', {
        endpoint: server[transport],
      });
      expect(discoverToolsForServer).toHaveBeenCalledOnce();
      expect(beginManualReconnect).toHaveBeenCalledWith('docs');
      expect(finishReconnect).toHaveBeenCalledOnce();

      const restartServer = (params = {}) =>
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
          serverName: 'docs',
          ...params,
        });
      const endpointId = mcpEndpointId(server);
      await expect(
        restartServer({ entryIndex: 'endpoint', endpointId }),
      ).resolves.toMatchObject({
        entries: [{ restarted: true }],
        restartEndpointId: endpointId,
      });
      expect(restart).toHaveBeenLastCalledWith('docs', {
        endpoint: server[transport],
      });

      const otherUrl = 'https://other.example/mcp';
      const otherEndpoint = mcpEndpointId({ httpUrl: otherUrl });
      restart.mockClear();
      await expect(
        restartServer({ entryIndex: 'endpoint', endpointId: otherEndpoint }),
      ).resolves.toMatchObject({
        entries: [],
        restartEndpointId: otherEndpoint,
      });
      expect(restart).not.toHaveBeenCalled();
      status = MCPServerStatus.DISCONNECTED;
      Object.assign(server, { oauth: { enabled: true } });
      readCredentials.mockResolvedValue({
        serverName: 'docs',
        mcpServerUrl: otherUrl,
        token: { accessToken: 'other-fixture-token', tokenType: 'Bearer' },
        updatedAt: 0,
      });
      const { servers } = await workspaceStatus();
      const [row] = servers as ServeWorkspaceMcpStatus['servers'];
      expect(row).toMatchObject({
        mcpStatus: 'connected',
        configuredEndpointStatus: {
          mcpStatus: 'disconnected',
          requiresAuth: true,
        },
      });
      expect(row).not.toHaveProperty('requiresAuth');
      await expect(
        restartServer({ entryIndex: 'configured' }),
      ).resolves.toMatchObject({
        restarted: false,
        reason: 'authentication_required',
      });
      expect(restart).not.toHaveBeenCalled();
      for (const params of [{}, { entryIndex: '*' }, { entryIndex: 1 }]) {
        await expect(restartServer(params)).resolves.toEqual({
          serverName: 'docs',
          entries: [{ entryIndex: 1, restarted: true }],
        });
      }
      expect(restart).toHaveBeenNthCalledWith(1, 'docs', {});
      expect(restart).toHaveBeenNthCalledWith(2, 'docs', {});
      expect(restart).toHaveBeenCalledWith('docs', { entryIndex: 1 });
    } finally {
      readCredentials.mockRestore();
      if (previousStorage) storage.mockImplementation(previousStorage);
      else storage.mockReset();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('runtime-remove forwards to manager and returns success result', async () => {
    mockManager.removeRuntimeMcpServer.mockResolvedValue({
      name: 'my-srv',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-2',
    });

    const { agent, agentPromise } = await getAgent({
      privateParentCapability: 'parent',
    });
    await agent.initialize({
      clientCapabilities: {},
      _meta: { 'qwen-code/private-parent-capability': 'parent' },
    });
    const result = await agent.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
      {
        firstParty: true,
        name: 'my-srv',
        originatorClientId: 'client-2',
      },
    );

    expect(result).toEqual({
      name: 'my-srv',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-2',
    });
    expect(mockManager.removeRuntimeMcpServer).toHaveBeenCalledWith(
      'my-srv',
      'client-2',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('runtime-add propagates McpBudgetWouldExceedError with code field', async () => {
    // Use the actual mocked class so instanceof checks pass
    const budgetError = new McpBudgetWouldExceedError('my-srv');
    mockManager.addRuntimeMcpServer.mockRejectedValue(budgetError);

    const { agent, agentPromise } = await getAgent();
    const err = await agent
      .extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd, {
        name: 'my-srv',
        config: { command: 'node', args: ['server.js'] },
        originatorClientId: 'client-1',
      })
      .catch((e: unknown) => e);

    // The error should be a RequestError with data.errorKind preserving
    // the typed code for the bridge's sendBridgeError mapping
    expect(err).toBeInstanceOf(Error);
    const data = (err as { data?: Record<string, unknown> }).data;
    expect(data?.['errorKind']).toBe('mcp_budget_would_exceed');
    expect(data?.['serverName']).toBe('my-srv');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('counts shared workspace pool entries in clientCount and drops to zero after drain', async () => {
    const { agent, agentPromise } = await getAgent();
    const internals = agent as unknown as {
      buildWorkspaceMcpStatus(
        config: Config,
        scope: 'workspace',
        settings: LoadedSettings,
      ): Promise<{
        clientCount?: number;
        servers: Array<Record<string, unknown>>;
      }>;
    };
    Object.assign(mockConfig, {
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
    });
    Object.assign(mockManager, {
      getMcpClientAccounting: vi.fn().mockReturnValue({
        total: 0,
        refusedServerNames: [],
      }),
      getMcpDirectClientCount: vi.fn().mockReturnValue(0),
      getMcpClientBudget: vi.fn().mockReturnValue(undefined),
      getMcpBudgetMode: vi.fn().mockReturnValue(undefined),
    });
    const settings = {} as unknown as LoadedSettings;
    const defaultSnapshot = { total: 0, subprocessCount: 0, byName: {} };
    try {
      mockMcpPoolGetSnapshot.mockReturnValue({
        total: 1,
        subprocessCount: 0,
        byName: {
          'generated-ui': {
            entryCount: 1,
            transport: 'stdio',
            bundledGeneratedUi: true,
            entrySummary: [
              { entryIndex: 0, refs: 2, status: MCPServerStatus.CONNECTED },
            ],
          },
        },
      });
      const live = await internals.buildWorkspaceMcpStatus(
        mockConfig,
        'workspace',
        settings,
      );
      expect(live.clientCount).toBe(1);
      expect(live.servers).toHaveLength(1);
      expect(live.servers[0]).toMatchObject({
        name: 'generated-ui',
        configOrigin: 'bundled',
        removable: false,
        transportState: 'live',
        entryCount: 1,
        transport: 'stdio',
      });

      mockMcpPoolGetSnapshot.mockReturnValue(defaultSnapshot);
      const drained = await internals.buildWorkspaceMcpStatus(
        mockConfig,
        'workspace',
        settings,
      );
      expect(drained.clientCount).toBe(0);
      expect(drained.servers).toEqual([]);
    } finally {
      mockMcpPoolGetSnapshot.mockReturnValue(defaultSnapshot);
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
