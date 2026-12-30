/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockDebugLogger,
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
} from '@qwen-code/acp-bridge/status';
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
      prepareMcpServersReload: vi.fn().mockResolvedValue(undefined),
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

  it('leaves admission lists untouched when workspace MCP reload materialization fails', async () => {
    const { agent, agentPromise } = await getAgent();
    const internals = agent as unknown as {
      workspaceMcpDiscoveryConfig: Config;
      workspaceMcpDiscoveryPromise: Promise<void> | undefined;
      workspaceMcpDiscoveryError: string | undefined;
    };
    internals.workspaceMcpDiscoveryConfig = mockConfig;
    mockConfig.prepareMcpServersReload = vi
      .fn()
      .mockRejectedValueOnce(new Error('checkout conflict'));
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        mcpServers: { local: { command: 'node' } },
        mcp: { excluded: ['other'] },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as unknown as LoadedSettings);
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {}),
      ).resolves.toEqual({ accepted: true });
      await vi.waitFor(() =>
        expect(internals.workspaceMcpDiscoveryError).toContain(
          'Failed to synchronize MCP settings with live sessions',
        ),
      );
      expect(mockConfig.prepareMcpServersReload).toHaveBeenCalledOnce();
      expect(mockConfig.setExcludedMcpServers).not.toHaveBeenCalled();
      expect(mockConfig.setAllowedMcpServers).not.toHaveBeenCalled();
      expect(mockConfig.setPendingMcpServers).not.toHaveBeenCalled();
      expect(mockConfig.reinitializeMcpServers).not.toHaveBeenCalled();
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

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
    expect(mockConfig.prepareMcpServersReload).toHaveBeenCalledWith(
      { persisted: persistedServer, bootstrap: bootstrapServer },
      ['persisted', 'bootstrap'],
      { excluded: ['disabled'], pending: ['persisted'] },
    );
    expect(
      (
        mockConfig.prepareMcpServersReload as unknown as {
          mock: { invocationCallOrder: number[] };
        }
      ).mock.invocationCallOrder[0],
    ).toBeLessThan(
      (
        mockConfig.setExcludedMcpServers as unknown as {
          mock: { invocationCallOrder: number[] };
        }
      ).mock.invocationCallOrder[0],
    );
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

  it('uses the expanded project MCP URL without reporting sensitive error details', async () => {
    const { MCPOAuthProvider } = await import(
      '@qwen-code/qwen-code-core/mcp/oauth-provider.js'
    );
    const pathSecret = 'test-path-secret';
    const url = `https://mcp.example/${pathSecret}/mcp?tenant=docs`;
    const message = 'MCP OAuth authentication failed';
    const authenticate = vi
      .spyOn(MCPOAuthProvider.prototype, 'authenticate')
      .mockRejectedValue(
        new Error(`Token exchange failed: invalid_target - ${pathSecret}`),
      );
    vi.stubEnv('QWEN_TEST_PROJECT_MCP_ENDPOINT', url);
    mockConfig = {
      ...mockConfig,
      getWorkingDir: vi.fn().mockReturnValue('/work/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getMcpServers: vi.fn().mockReturnValue({
        docs: {
          scope: 'project',
          httpUrl: '${QWEN_TEST_PROJECT_MCP_ENDPOINT}',
        },
      }),
    } as unknown as Config;

    const { agent, agentPromise } = await getAgent();
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
          serverName: 'docs',
          action: 'authenticate',
        }),
      ).rejects.toMatchObject({ message });
      expect(authenticate).toHaveBeenCalledWith(
        'docs',
        { enabled: false },
        url,
        expect.anything(),
        { includeUrlInWarnings: false },
      );
      vi.mocked(loadSettings).mockReturnValueOnce(mockSettings);
      await expect(
        agent.extMethod(SERVE_STATUS_EXT_METHODS.workspaceMcp, {}),
      ).resolves.toMatchObject({
        servers: [
          {
            name: 'docs',
            authenticationState: 'failed',
            authenticationError: message,
          },
        ],
      });
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        'MCP OAuth authentication failed for docs:',
        expect.objectContaining({
          message,
          stack: expect.not.stringContaining(pathSecret),
        }),
      );
    } finally {
      authenticate.mockRestore();
      vi.unstubAllEnvs();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('revokes stored project credentials using the expanded URL and its template', async () => {
    const { MCPOAuthProvider } = await import(
      '@qwen-code/qwen-code-core/mcp/oauth-provider.js'
    );
    const revoke = vi
      .spyOn(MCPOAuthProvider.prototype, 'revokeAndClearCredentials')
      .mockResolvedValue(undefined);
    const disconnectServer = vi.fn().mockResolvedValue(undefined);
    const oauth = { enabled: true, clientId: 'cid' };
    const url = 'https://mcp.example/mcp?tenant=docs';
    const template =
      'https://mcp.example/mcp?tenant=${QWEN_TEST_PROJECT_MCP_TENANT}';
    vi.stubEnv('QWEN_TEST_PROJECT_MCP_TENANT', 'docs');
    mockConfig = {
      ...mockConfig,
      getWorkingDir: vi.fn().mockReturnValue('/work/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      isMcpServerDisabled: vi.fn().mockReturnValue(false),
      getMcpServers: vi.fn().mockReturnValue({
        docs: { scope: 'project', httpUrl: template, oauth },
      }),
      getToolRegistry: vi.fn().mockReturnValue({ disconnectServer }),
    } as unknown as Config;
    const { agent, agentPromise } = await getAgent();
    try {
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName: 'docs',
        action: 'clear-auth',
      });
      expect(revoke).toHaveBeenCalledWith('docs', oauth, url, template);
      expect(disconnectServer).toHaveBeenCalledWith('docs');
    } finally {
      revoke.mockRestore();
      vi.unstubAllEnvs();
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
