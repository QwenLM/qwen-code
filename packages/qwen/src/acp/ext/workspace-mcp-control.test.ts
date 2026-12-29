/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mcpEndpointId } from '@qwen-code/settings/config/mcp-endpoint.js';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  Config,
  MCPServerConfig,
  MCPServerStatus,
  McpSettingsGate,
  ModelTransportManager,
  Storage,
  type McpServerKey,
} from '@qwen-code/core';
import { resetConfigHomeDirCache } from '@qwen-code/core/sessions';
import { LoadedSettings, type MergedSettings } from '@qwen-code/resource';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceMcpDiscoveryTracker,
  handleWorkspaceMcpInitialize,
  handleWorkspaceMcpManage,
  handleWorkspaceMcpReload,
  handleWorkspaceMcpRestart,
  readMergedExcludedMcpServers,
  syncSessionBlockedMcpServers,
  type WorkspaceMcpControlHost,
} from './workspace-mcp-control.js';
import {
  handleWorkspaceMcpStatus,
  type DaemonMcpServerSummaryLike,
} from './workspace-mcp-status.js';
import { createWorkspaceStatusHandlers } from './workspace-status.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  resetConfigHomeDirCache();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempWorkspace(): Promise<{
  root: string;
  userSettingsPath: string;
  workspaceCwd: string;
  workspaceSettingsPath: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-mcp-control-'));
  tempDirs.push(root);
  const userDir = path.join(root, 'home', '.qwen');
  const workspaceCwd = path.join(root, 'work');
  const workspaceDir = path.join(workspaceCwd, '.qwen');
  await mkdir(userDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  return {
    root,
    userSettingsPath: path.join(userDir, 'settings.json'),
    workspaceCwd,
    workspaceSettingsPath: path.join(workspaceDir, 'settings.json'),
  };
}

function fakeSessionConfig(options: {
  cwd: string;
  admissionRoot?: string;
  servers: Record<string, MCPServerConfig>;
  statuses?: Record<string, MCPServerStatus>;
  disabledNames?: Set<string>;
  blocked?: string[];
  clientKey?: McpServerKey;
}): Config {
  const disabledNames = options.disabledNames ?? new Set<string>();
  const blocked = options.blocked ?? [];
  const statuses = options.statuses ?? {};
  const mcpManager = {
    getMcpServers: () => options.servers,
    getClient: () =>
      options.clientKey ? { getServerKey: () => options.clientKey } : undefined,
    isServerEnabled: (name: string) =>
      !disabledNames.has(name) && options.servers[name]?.disabled !== true,
    getServerStatus: (name: string) =>
      statuses[name] ?? MCPServerStatus.CONNECTED,
    getMcpServerDenyMessage: (name: string) =>
      blocked.includes(name)
        ? `Server '${name}' is blocked by mcp.excluded.`
        : undefined,
  };
  return {
    getSessionArtifactProjectRoot: () => options.admissionRoot,
    getTargetDir: () => options.cwd,
    getWorkingDir: () => options.cwd,
    getBlockedMcpServers: () => blocked,
    getSessionMcpManager: () => mcpManager,
  } as unknown as Config;
}

describe('workspace MCP control handlers', () => {
  it('initializes workspace MCP once, updates discovery state, and rejects duplicates', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const discovery = createWorkspaceMcpDiscoveryTracker();
    const loadProjectMcp = vi.fn(async () => []);
    const emitSessionMcpChanged = vi.fn();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () =>
        fakeSessionConfig({ cwd: workspaceCwd, servers: {} }),
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      loadProjectMcp,
      emitSessionMcpChanged,
      discovery,
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    expect(handleWorkspaceMcpInitialize({ cwd: workspaceCwd }, host)).toEqual({
      accepted: true,
    });
    expect(handleWorkspaceMcpInitialize({ cwd: workspaceCwd }, host)).toEqual({
      accepted: false,
    });

    await discovery.whenIdle(workspaceCwd);
    expect(loadProjectMcp).toHaveBeenCalledExactlyOnceWith([workspaceCwd]);
    expect(emitSessionMcpChanged).toHaveBeenCalledExactlyOnceWith('s1');
    expect(discovery.get(workspaceCwd)).toEqual({
      initialized: true,
      discoveryState: 'completed',
    });
  });

  it('reloads MCP across sessions, syncs mcp.excluded, and honors forceReconnect options', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    await writeFile(
      workspaceSettingsPath,
      JSON.stringify({ mcp: { excluded: ['muted'] } }, null, 2),
    );
    const blocked: string[] = [];
    const cfg = fakeSessionConfig({
      cwd: workspaceCwd,
      servers: {
        alpha: new MCPServerConfig('node', ['a.js']),
        muted: new MCPServerConfig('node', ['b.js']),
      },
      blocked,
    });
    const discovery = createWorkspaceMcpDiscoveryTracker();
    const reloadMcp = vi.fn(async () => ({ ok: true }));
    const reconnectMcp = vi.fn(async () => ({ ok: true }));
    const reloadDaemonMcpServers = vi.fn(async () => ({}));
    const emitSessionMcpChanged = vi.fn();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => cfg,
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp,
      reloadDaemonMcpServers,
      emitSessionMcpChanged,
      discovery,
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    // Validation failures
    expect(() =>
      handleWorkspaceMcpReload(
        { forceReconnectAll: true, forceReconnectWhich: ['alpha'] },
        host,
      ),
    ).toThrow(/cannot be used together/);
    expect(() =>
      handleWorkspaceMcpReload({ forceReconnectAll: 'yes' }, host),
    ).toThrow(/must be a boolean/);
    expect(() =>
      handleWorkspaceMcpReload({ forceReconnectWhich: [''] }, host),
    ).toThrow(/array of server names/);

    expect(
      handleWorkspaceMcpReload(
        { cwd: workspaceCwd, forceReconnectAll: true },
        host,
      ),
    ).toEqual({ accepted: true });
    await discovery.whenIdle(workspaceCwd);

    expect(blocked).toEqual(['muted']);
    expect(reloadMcp).toHaveBeenCalledExactlyOnceWith('s1');
    // cwd-scoped reload must not invoke unscoped daemon-wide reload
    expect(reloadDaemonMcpServers).not.toHaveBeenCalled();
    expect(reconnectMcp).toHaveBeenCalledExactlyOnceWith('s1', 'alpha');
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');
  });

  it('restarts a configured server, handles soft skips, and maps not-found / failure errors', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const statuses: Record<string, MCPServerStatus> = {
      live: MCPServerStatus.CONNECTED,
      auth: MCPServerStatus.AUTH_REQUIRED,
      busy: MCPServerStatus.CONNECTING,
      broken: MCPServerStatus.CONNECTED,
    };
    const disabledNames = new Set(['off']);
    const cfg = fakeSessionConfig({
      cwd: workspaceCwd,
      servers: {
        live: new MCPServerConfig('node', ['live.js']),
        off: new MCPServerConfig('node', ['off.js']),
        auth: new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          'https://a/sse',
        ),
        busy: new MCPServerConfig('node', ['busy.js']),
        broken: new MCPServerConfig('node', ['broken.js']),
      },
      statuses,
      disabledNames,
    });
    const reconnectMcp = vi.fn(async (_sid: string, name: string) => {
      if (name === 'broken') statuses['broken'] = MCPServerStatus.DISCONNECTED;
      return { ok: true };
    });
    const emitSessionMcpChanged = vi.fn();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => cfg,
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged,
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    await expect(
      handleWorkspaceMcpRestart(
        { serverName: 'missing', cwd: workspaceCwd },
        host,
      ),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'mcp_server_not_found', serverName: 'missing' },
    });

    await expect(
      handleWorkspaceMcpRestart({ serverName: 'live', entryIndex: 1 }, host),
    ).rejects.toMatchObject({ code: -32602 });

    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'off', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'off',
      restarted: false,
      skipped: true,
      reason: 'disabled',
    });

    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'auth', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'auth',
      restarted: false,
      skipped: true,
      reason: 'authentication_required',
    });

    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'busy', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'busy',
      restarted: false,
      skipped: true,
      reason: 'in_flight',
    });

    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'live', cwd: workspaceCwd },
        host,
      ),
    ).toMatchObject({
      serverName: 'live',
      restarted: true,
      durationMs: expect.any(Number),
    });
    expect(reconnectMcp).toHaveBeenCalledWith('s1', 'live');
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');

    await expect(
      handleWorkspaceMcpRestart(
        { serverName: 'broken', cwd: workspaceCwd },
        host,
      ),
    ).rejects.toMatchObject({
      code: -32099,
      data: {
        errorKind: 'mcp_restart_failed',
        serverName: 'broken',
        mcpStatus: MCPServerStatus.DISCONNECTED,
      },
    });
  });

  it('persists enable/disable under 0.28 mcp.excluded keys and applies to live sessions', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    await writeFile(
      userSettingsPath,
      JSON.stringify(
        {
          mcpServers: {
            userSrv: { command: 'node', args: ['u.js'] },
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      workspaceSettingsPath,
      JSON.stringify(
        {
          mcpServers: {
            projSrv: { command: 'node', args: ['p.js'] },
          },
        },
        null,
        2,
      ),
    );

    const blocked: string[] = [];
    const disabledNames = new Set<string>();
    const cfg = fakeSessionConfig({
      cwd: workspaceCwd,
      servers: {
        userSrv: new MCPServerConfig(
          'node',
          ['u.js'],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          'user',
        ),
        projSrv: new MCPServerConfig(
          'node',
          ['p.js'],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          undefined,
          'project',
        ),
        extSrv: new MCPServerConfig(
          'node',
          ['e.js'],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { name: 'ext-plugin', path: '/ext', id: 'ext-plugin@mkt' },
        ),
      },
      disabledNames,
      blocked,
    });

    const toggleMcp = vi.fn(
      async (_sid: string, name: string, enabled: boolean) => {
        if (enabled) disabledNames.delete(name);
        else disabledNames.add(name);
        return { ok: true };
      },
    );
    const reloadMcp = vi.fn(async () => ({ ok: true }));
    const emitSessionMcpChanged = vi.fn();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => cfg,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp,
      reloadMcp,
      emitSessionMcpChanged,
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    // Approve is not supported in Harness (-32601)
    await expect(
      handleWorkspaceMcpManage(
        { serverName: 'projSrv', action: 'approve', cwd: workspaceCwd },
        host,
      ),
    ).rejects.toMatchObject({ code: -32601 });

    // Extension server cannot be disabled
    await expect(
      handleWorkspaceMcpManage(
        { serverName: 'extSrv', action: 'disable', cwd: workspaceCwd },
        host,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    // Disable project server -> persists to workspace settings mcp.excluded
    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'projSrv', action: 'disable', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'projSrv',
      action: 'disable',
      ok: true,
      changed: true,
    });

    const wsAfterDisable = JSON.parse(
      await readFile(workspaceSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(wsAfterDisable.mcp?.excluded).toEqual(['projSrv']);
    expect(blocked).toEqual(['projSrv']);
    expect(toggleMcp).toHaveBeenCalledWith('s1', 'projSrv', false);
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');

    // Disable user server -> persists to user settings mcp.excluded
    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'userSrv', action: 'disable', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'userSrv',
      action: 'disable',
      ok: true,
      changed: true,
    });
    const userAfterDisable = JSON.parse(
      await readFile(userSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(userAfterDisable.mcp?.excluded).toEqual(['userSrv']);
    expect(
      readMergedExcludedMcpServers(workspaceCwd, {
        userSettingsPath,
        workspaceSettingsPath,
      }),
    ).toEqual(['projSrv', 'userSrv']);

    // Enable project server -> removes from mcp.excluded, toggles & reloads
    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'projSrv', action: 'enable', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'projSrv',
      action: 'enable',
      ok: true,
      changed: true,
    });
    const wsAfterEnable = JSON.parse(
      await readFile(workspaceSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(wsAfterEnable.mcp?.excluded).toEqual(['userSrv']);
    expect(blocked).toEqual(['userSrv']);
    expect(toggleMcp).toHaveBeenCalledWith('s1', 'projSrv', true);
    expect(reloadMcp).toHaveBeenCalledWith('s1', { serverNames: ['projSrv'] });
  });

  it('handles authenticate and clear-auth manage actions', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const cfg = fakeSessionConfig({
      cwd: workspaceCwd,
      servers: {
        oauthSrv: new MCPServerConfig(
          undefined,
          undefined,
          undefined,
          undefined,
          'https://auth.example.com/sse',
        ),
      },
    });
    const authenticateMcp = vi.fn(async () => ({
      ok: true,
      response: {
        requiresUserAction: true,
        authUrl: 'https://auth.example.com/authorize?state=1',
      },
    }));
    const clearMcpAuth = vi.fn(async () => ({ ok: true }));
    const emitSessionMcpChanged = vi.fn();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => cfg,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      authenticateMcp,
      clearMcpAuth,
      emitSessionMcpChanged,
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'oauthSrv', action: 'authenticate', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'oauthSrv',
      action: 'authenticate',
      ok: true,
      pending: true,
      messages: [],
      authUrl: 'https://auth.example.com/authorize?state=1',
    });

    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'oauthSrv', action: 'clear-auth', cwd: workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'oauthSrv',
      action: 'clear-auth',
      ok: true,
      changed: true,
    });
    expect(clearMcpAuth).toHaveBeenCalledWith('s1', { serverName: 'oauthSrv' });
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');
  });

  it('syncs blockedMcpServers in place on a real Harness Config so McpSettingsGate observes the change', async () => {
    const { workspaceCwd } = await makeTempWorkspace();
    const emptyFile = () => ({
      path: '',
      settings: {},
      originalSettings: {},
      readOnly: true,
    });
    const loadedSettings = new LoadedSettings(
      {
        merge: (user, project, trusted, local, flag) =>
          ({
            ...user,
            ...(trusted ? project : {}),
            ...(trusted ? local : {}),
            ...flag,
          }) as MergedSettings,
        runtimeValues: (value) => value,
        normalizeOriginal: () => {},
        resolveEnvironment: (value) => value,
        normalizeDisplaySettings: () => {},
        readFile: () => ({ settings: {}, originalSettings: {} }),
      },
      emptyFile(),
      emptyFile(),
      emptyFile(),
      false,
    );
    const realConfig = new Config({
      modelTransportManager: new ModelTransportManager([]),
      loadedSettings,
      cwd: workspaceCwd,
      embeddingModel: 'test-embedding',
      targetDir: workspaceCwd,
      debugMode: false,
      question: '',
      userMemory: '',
      sessionId: 'real-config-blocked-sync-test',
      model: 'test-model',
      usageStatisticsEnabled: false,
      blockedMcpServers: ['initial'],
    });
    const gate = new McpSettingsGate();
    const serverCfg = new MCPServerConfig('node', ['srv.js']);

    expect(
      gate.evaluate({
        config: serverCfg,
        serverName: 'initial',
        allowList: [],
        excludeList: realConfig.getBlockedMcpServers() ?? [],
      }).allowed,
    ).toBe(false);

    expect(syncSessionBlockedMcpServers(realConfig, ['initial'])).toBe(false);
    expect(syncSessionBlockedMcpServers(realConfig, ['updated'])).toBe(true);
    expect(realConfig.getBlockedMcpServers()).toEqual(['updated']);

    expect(
      gate.evaluate({
        config: serverCfg,
        serverName: 'initial',
        allowList: [],
        excludeList: realConfig.getBlockedMcpServers() ?? [],
      }).allowed,
    ).toBe(true);
    expect(
      gate.evaluate({
        config: serverCfg,
        serverName: 'updated',
        allowList: [],
        excludeList: realConfig.getBlockedMcpServers() ?? [],
      }).allowed,
    ).toBe(false);
  });

  it('reconnects the endpoint selected for workspace status across owned sessions and restored worktrees', async () => {
    const { root, workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const projectSubdirectory = path.join(workspaceCwd, 'docs');
    const restoredCwd = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'restored',
    );
    const workspaceAlias = path.join(root, 'workspace-link');
    await symlink(workspaceCwd, workspaceAlias, 'junction');
    const peerStatus = { docs: MCPServerStatus.CONNECTED };
    const sessions = new Map(
      ['docs-a', 'docs-b', 'docs-a-other-session', 'docs-a-project'].map(
        (sessionId) => [
          sessionId,
          fakeSessionConfig({
            cwd: sessionId === 'docs-a-project' ? restoredCwd : workspaceCwd,
            admissionRoot:
              sessionId === 'docs-a-project' ? projectSubdirectory : undefined,
            statuses:
              sessionId === 'docs-a-other-session' ? peerStatus : undefined,
            clientKey: {
              name: 'docs',
              source:
                sessionId === 'docs-a-project' ? 'file:project' : 'file:user',
            },
            servers: {
              docs: new MCPServerConfig(
                undefined,
                undefined,
                undefined,
                undefined,
                sessionId === 'docs-b'
                  ? 'https://docs-b.example/sse'
                  : sessionId === 'docs-a'
                    ? '${QWEN_TEST_R8_MCP_URL:-https://docs-a.example/sse}'
                    : 'https://docs-a.example/sse/',
              ),
            },
          }),
        ],
      ),
    );
    const reconnectMcp = vi.fn(async () => ({ ok: true }));
    const emitSessionMcpChanged = vi.fn();
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [...sessions.keys()],
      getSessionConfig: (sessionId) => sessions.get(sessionId),
      isTrustedParent: () => true,
      boundWorkspaceCwd: workspaceCwd,
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged,
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };
    const params = { serverName: 'docs', cwd: workspaceCwd };
    for (const status of [
      MCPServerStatus.CONNECTED,
      MCPServerStatus.CONNECTING,
    ]) {
      peerStatus.docs = status;
      await expect(
        handleWorkspaceMcpRestart(
          { ...params, entryIndex: 'configured', includePrivateEndpoint: true },
          host,
        ),
      ).resolves.toMatchObject({
        ...(status === MCPServerStatus.CONNECTING
          ? { restarted: false, skipped: true, reason: 'in_flight' }
          : { restarted: true }),
        restartEndpointId: mcpEndpointId({ url: 'https://docs-a.example/sse' }),
      });
      expect(reconnectMcp.mock.calls).toEqual([
        ['docs-a', 'docs'],
        ['docs-a-project', 'docs'],
      ]);
      expect(emitSessionMcpChanged.mock.calls).toEqual([
        ['docs-a'],
        ...(status === MCPServerStatus.CONNECTED
          ? [['docs-a-other-session']]
          : []),
        ['docs-a-project'],
      ]);
      reconnectMcp.mockClear();
      emitSessionMcpChanged.mockClear();
    }

    const endpointId = mcpEndpointId({ url: 'https://docs-a.example/sse' });
    peerStatus.docs = MCPServerStatus.CONNECTED;
    await expect(
      handleWorkspaceMcpRestart(
        { ...params, entryIndex: 'endpoint', endpointId },
        host,
      ),
    ).resolves.toMatchObject({
      restarted: true,
      restartEndpointId: endpointId,
    });
    expect(reconnectMcp.mock.calls).toEqual([
      ['docs-a', 'docs'],
      ['docs-a-project', 'docs'],
    ]);
    reconnectMcp.mockClear();

    for (const [cwd, entryIndex] of [
      [workspaceCwd, undefined],
      [workspaceCwd, '*'],
      [workspaceAlias, 0],
      [undefined, undefined],
    ] as const) {
      const restart = handleWorkspaceMcpRestart(
        { serverName: 'docs', cwd, entryIndex, includePrivateEndpoint: true },
        host,
      );
      await expect(restart).resolves.toMatchObject({ restarted: true });
      await expect(restart).resolves.not.toHaveProperty('restartEndpointId');
      expect(reconnectMcp.mock.calls).toEqual([
        ['docs-a', 'docs'],
        ['docs-b', 'docs'],
        ['docs-a-other-session', 'docs'],
        ['docs-a-project', 'docs'],
      ]);
      reconnectMcp.mockClear();
    }

    await expect(
      handleWorkspaceMcpRestart({ ...params, cwd: projectSubdirectory }, host),
    ).rejects.toMatchObject({ code: -32602 });
    expect(reconnectMcp).not.toHaveBeenCalled();
  });

  it('does not leak workspace-scoped reload or restart to sessions in another cwd', async () => {
    const wsA = await makeTempWorkspace();
    const wsB = await makeTempWorkspace();
    const cfgA = fakeSessionConfig({
      cwd: wsA.workspaceCwd,
      servers: { alpha: new MCPServerConfig('node', ['a.js']) },
    });
    const reloadMcp = vi.fn(async () => ({ ok: true }));
    const reconnectMcp = vi.fn(async () => ({ ok: true }));
    const discovery = createWorkspaceMcpDiscoveryTracker();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['sA'],
      getSessionConfig: () => cfgA,
      boundWorkspaceCwd: wsA.workspaceCwd,
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp,
      emitSessionMcpChanged: vi.fn(),
      discovery,
      getUserSettingsPath: () => wsB.userSettingsPath,
      getWorkspaceSettingsPath: () => wsB.workspaceSettingsPath,
    };

    handleWorkspaceMcpReload({ cwd: wsB.workspaceCwd }, host);
    await discovery.whenIdle(wsB.workspaceCwd);
    expect(reloadMcp).not.toHaveBeenCalled();

    await expect(
      handleWorkspaceMcpRestart(
        { serverName: 'alpha', cwd: wsB.workspaceCwd },
        host,
      ),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'mcp_server_not_found', serverName: 'alpha' },
    });
    expect(reconnectMcp).not.toHaveBeenCalled();
  });

  it('keeps the user MCP connection when a project under home cannot be read', async () => {
    const { root, workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('QWEN_CLI_HOME', root);
    const userServer = {
      serverId: 'user:docs',
      configKey: 'docs',
      source: 'user',
      writable: true,
      transport: 'http',
      config: { httpUrl: 'https://user.example/mcp' },
      enabled: true,
      status: MCPServerStatus.CONNECTED,
      hasCredentials: false,
    };
    const reconnectDaemonMcpServer = vi.fn(async () => userServer);
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      reconnectMcp: vi.fn(),
      toggleMcp: vi.fn(),
      reloadMcp: vi.fn(),
      listDaemonMcpServers: async (options) => {
        if (options?.cwds) throw new Error('Project MCP settings unavailable');
        return { servers: [userServer] };
      },
      reconnectDaemonMcpServer,
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };
    await expect(
      handleWorkspaceMcpRestart(
        { serverName: 'docs', cwd: workspaceCwd, entryIndex: 'configured' },
        host,
      ),
    ).rejects.toThrow('Project MCP settings unavailable');
    expect(reconnectDaemonMcpServer).not.toHaveBeenCalled();
  });

  it.each([
    ['http', 'OS home', false],
    ['sse', 'OS home', false],
    ['http', 'OS home', true],
    ['sse', 'OS home', true],
    ['http', 'CLI home', false],
    ['sse', 'CLI home', false],
    ['http', 'CLI home', true],
    ['sse', 'CLI home', true],
    ['http', 'shared settings file', false],
    ['sse', 'shared settings file', true],
  ] as const)(
    'shows and reconnects the user %s MCP server from %s (link=%s) without a session',
    async (transport, location, linked) => {
      const { root, userSettingsPath, workspaceCwd, workspaceSettingsPath } =
        await makeTempWorkspace();
      const home = await realpath(path.join(root, 'home'));
      const cliHome = path.join(root, 'cli-home');
      await mkdir(cliHome);
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('QWEN_CLI_HOME', cliHome);
      const directories = {
        'OS home': home,
        'CLI home': cliHome,
        'shared settings file': workspaceCwd,
      };
      const directory = directories[location];
      const cwd = linked ? path.join(root, 'workspace-link') : directory;
      if (linked) {
        await symlink(
          directory,
          cwd,
          process.platform === 'win32' ? 'junction' : 'dir',
        );
      }
      const configuredUserSettings =
        location === 'shared settings file'
          ? workspaceSettingsPath
          : userSettingsPath;
      vi.stubEnv('QWEN_CONFIG_DIR', path.dirname(configuredUserSettings));
      resetConfigHomeDirCache();
      expect(Storage.getGlobalSettingsPath()).toBe(configuredUserSettings);

      const userServer: DaemonMcpServerSummaryLike = {
        serverId: 'user:docs',
        configKey: 'docs',
        source: 'user',
        writable: true,
        transport,
        config:
          transport === 'http'
            ? { httpUrl: 'https://user.example/mcp' }
            : { url: 'https://user.example/sse' },
        enabled: true,
        status: MCPServerStatus.DISCONNECTED,
        hasCredentials: false,
      };
      const projectError = new Error('No project MCP scope for this workspace');
      const loadProjectMcp = vi.fn(async () => [{ error: projectError }]);
      const listDaemonMcpServers = vi.fn(
        async (options?: { readonly cwds?: readonly string[] }) => {
          if (options?.cwds) throw projectError;
          return { servers: [userServer] };
        },
      );
      const reconnectDaemonMcpServer = vi.fn(async () => ({
        ...userServer,
        status: MCPServerStatus.CONNECTED,
      }));
      const discovery = createWorkspaceMcpDiscoveryTracker();
      const host: WorkspaceMcpControlHost = {
        getActiveSessionIds: () => [],
        getSessionConfig: () => undefined,
        reconnectMcp: vi.fn(),
        toggleMcp: vi.fn(),
        reloadMcp: vi.fn(),
        loadProjectMcp,
        listDaemonMcpServers,
        reconnectDaemonMcpServer,
        emitSessionMcpChanged: vi.fn(),
        discovery,
        getUserSettingsPath: () => configuredUserSettings,
      };

      expect(handleWorkspaceMcpInitialize({ cwd }, host)).toEqual({
        accepted: true,
      });
      await discovery.whenIdle(cwd);
      const status = await handleWorkspaceMcpStatus(
        { cwd },
        {
          resolveSession: () => ({ workspaceCwd: cwd }),
          getDiscoveryOverride: discovery.get,
          listDaemonMcpServers,
        },
      );
      expect(status).toMatchObject({
        configuredRestartSupportedByOwner: true,
        discoveryState: 'completed',
        servers: [{ name: 'docs', transport, mcpStatus: 'disconnected' }],
      });
      expect(status.errors).toBeUndefined();
      const params = { serverName: 'docs', cwd };
      for (const entryIndex of ['configured', undefined, '*', 0]) {
        await expect(
          handleWorkspaceMcpRestart({ ...params, entryIndex }, host),
        ).resolves.toMatchObject({ restarted: true });
      }
      expect(reconnectDaemonMcpServer.mock.calls).toEqual(
        Array.from({ length: 4 }, () => ['user:docs']),
      );
      expect(loadProjectMcp).not.toHaveBeenCalled();
      expect(listDaemonMcpServers.mock.calls).toEqual([[], [], [], [], []]);
    },
  );

  it.each([
    ['user', 'http', 'user:docs', { httpUrl: '${USER_MCP_URL}' }, false],
    ['project', 'sse', '0123456789abcdef', { url: '${PROJECT_MCP_URL}' }, true],
    ['plugin', 'http', 'plugin:calendar%40local:docs', {}, false],
    ['plugin', 'sse', 'fedcba9876543210', {}, true],
    ['enterprise', 'http', 'enterprise:calendar:docs', {}, false],
  ] as const)(
    'reconnects the sessionless %s %s server shown in workspace status',
    async (source, transport, serverId, config, project) => {
      const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
        await makeTempWorkspace();
      const selected = {
        serverId,
        configKey: 'docs',
        source,
        writable: source === 'user' || source === 'project',
        transport,
        config,
        enabled: true,
        status: MCPServerStatus.DISCONNECTED as MCPServerStatus,
        hasCredentials: false,
      } satisfies DaemonMcpServerSummaryLike;
      const userServer = {
        ...selected,
        serverId: 'user:docs',
        source: 'user',
        transport: 'http',
        config: { httpUrl: 'https://other.example/mcp' },
      };
      const userServers = [project ? userServer : selected];
      const projectServers = project ? [selected] : [];
      const restartEndpointId = mcpEndpointId({
        url: 'https://pool.example/mcp',
      });
      const listDaemonMcpServers: NonNullable<
        WorkspaceMcpControlHost['listDaemonMcpServers']
      > = async (options) => ({
        servers: options?.cwds ? projectServers : userServers,
      });
      const reconnectDaemonMcpServer = vi.fn(async () => ({
        ...selected,
        status: MCPServerStatus.CONNECTED,
        restartEndpointId,
      }));
      const host: WorkspaceMcpControlHost = {
        getActiveSessionIds: () => [],
        getSessionConfig: () => undefined,
        isTrustedParent: () => true,
        reconnectMcp: vi.fn(),
        toggleMcp: vi.fn(),
        reloadMcp: vi.fn(),
        listDaemonMcpServers,
        reconnectDaemonMcpServer,
        emitSessionMcpChanged: vi.fn(),
        discovery: createWorkspaceMcpDiscoveryTracker(),
        getUserSettingsPath: () => userSettingsPath,
        getWorkspaceSettingsPath: () => workspaceSettingsPath,
      };
      const status = await handleWorkspaceMcpStatus(
        { cwd: workspaceCwd },
        {
          resolveSession: () => ({ workspaceCwd }),
          listDaemonMcpServers,
        },
      );
      expect(status.configuredRestartSupportedByOwner).toBe(true);
      expect(status.servers).toEqual([
        expect.objectContaining({
          name: 'docs',
          transport,
          mcpStatus: 'disconnected',
        }),
      ]);
      const params = {
        serverName: 'docs',
        cwd: workspaceCwd,
        entryIndex: 'configured',
      };
      await expect(
        handleWorkspaceMcpRestart(
          { ...params, includePrivateEndpoint: true },
          host,
        ),
      ).resolves.toMatchObject({ restarted: true, restartEndpointId });
      expect(reconnectDaemonMcpServer).toHaveBeenCalledExactlyOnceWith(
        serverId,
      );
      await expect(
        handleWorkspaceMcpRestart(params, host),
      ).resolves.not.toHaveProperty('restartEndpointId');
      selected.status = MCPServerStatus.CONNECTING;
      await expect(
        handleWorkspaceMcpRestart(
          { ...params, includePrivateEndpoint: true },
          host,
        ),
      ).resolves.toMatchObject({
        restarted: false,
        skipped: true,
        reason: 'in_flight',
        restartEndpointId,
      });
      expect(reconnectDaemonMcpServer).toHaveBeenLastCalledWith(
        serverId,
        'inspect',
      );
    },
  );

  it('rejects a non-remote configured server while keeping the legacy reconnect selectors', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const server = {
      serverId: 'user:docs',
      configKey: 'docs',
      source: 'user',
      writable: true,
      transport: 'stdio',
      config: { command: 'node', args: ['docs.js'] },
      enabled: true,
      status: MCPServerStatus.DISCONNECTED,
      hasCredentials: false,
    };
    const reconnectDaemonMcpServer = vi.fn(async () => ({
      ...server,
      status: MCPServerStatus.CONNECTED,
    }));
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      reconnectMcp: vi.fn(),
      toggleMcp: vi.fn(),
      reloadMcp: vi.fn(),
      listDaemonMcpServers: async (options) => ({
        servers: options?.cwds ? [] : [server],
      }),
      reconnectDaemonMcpServer,
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };
    const params = { serverName: 'docs', cwd: workspaceCwd };
    await expect(
      handleWorkspaceMcpRestart({ ...params, entryIndex: 'configured' }, host),
    ).rejects.toMatchObject({ data: { errorKind: 'mcp_server_not_found' } });
    expect(reconnectDaemonMcpServer).not.toHaveBeenCalled();

    for (const entryIndex of [undefined, '*', 0]) {
      await expect(
        handleWorkspaceMcpRestart({ ...params, entryIndex }, host),
      ).resolves.toMatchObject({ restarted: true });
    }
    expect(reconnectDaemonMcpServer.mock.calls).toEqual([
      ['user:docs'],
      ['user:docs'],
      ['user:docs'],
    ]);
  });

  it.each([
    ['the same server name', 'docs'],
    ['other servers', 'alpha'],
  ])(
    'shows and restarts its own endpoint while a session of another workspace has %s',
    async (_label, foreignName) => {
      const own = await makeTempWorkspace();
      const other = await makeTempWorkspace();
      const foreign = fakeSessionConfig({
        cwd: other.workspaceCwd,
        servers: {
          [foreignName]: new MCPServerConfig(
            undefined,
            undefined,
            undefined,
            undefined,
            'https://other.example/sse',
          ),
        },
      });
      const server = {
        serverId: 'user:docs',
        configKey: 'docs',
        source: 'user',
        writable: true,
        transport: 'http',
        config: { httpUrl: 'https://own.example/mcp' },
        enabled: true,
        status: MCPServerStatus.DISCONNECTED,
        hasCredentials: false,
      };
      const reconnectMcp = vi.fn();
      const reconnectDaemonMcpServer = vi.fn(async () => ({
        ...server,
        status: MCPServerStatus.CONNECTED,
      }));
      const host: WorkspaceMcpControlHost = {
        getActiveSessionIds: () => ['other'],
        getSessionConfig: () => foreign,
        reconnectMcp,
        toggleMcp: vi.fn(),
        reloadMcp: vi.fn(),
        listDaemonMcpServers: async (options) => ({
          servers: options?.cwds ? [] : [server],
        }),
        reconnectDaemonMcpServer,
        emitSessionMcpChanged: vi.fn(),
        discovery: createWorkspaceMcpDiscoveryTracker(),
        getUserSettingsPath: () => own.userSettingsPath,
        getWorkspaceSettingsPath: () => own.workspaceSettingsPath,
      };
      const status = new Map(createWorkspaceStatusHandlers(host)).get(
        SERVE_STATUS_EXT_METHODS.workspaceMcp,
      )!;
      await expect(status({ cwd: own.workspaceCwd })).resolves.toMatchObject({
        workspaceCwd: own.workspaceCwd,
        servers: [
          { name: 'docs', config: { httpUrl: 'https://own.example/mcp' } },
        ],
      });
      await expect(
        handleWorkspaceMcpRestart(
          {
            serverName: 'docs',
            cwd: own.workspaceCwd,
            entryIndex: 'configured',
          },
          host,
        ),
      ).resolves.toMatchObject({ restarted: true });
      expect(reconnectDaemonMcpServer.mock.calls).toEqual([['user:docs']]);
      expect(reconnectMcp).not.toHaveBeenCalled();
    },
  );

  it('asks which workspace a configured restart is for', async () => {
    const workspaces = [await makeTempWorkspace(), await makeTempWorkspace()];
    const configs = workspaces.map(({ workspaceCwd }) =>
      fakeSessionConfig({ cwd: workspaceCwd, servers: {} }),
    );
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['0', '1'],
      getSessionConfig: (sessionId) => configs[Number(sessionId)],
      reconnectMcp: vi.fn(),
      toggleMcp: vi.fn(),
      reloadMcp: vi.fn(),
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
    };
    await expect(
      handleWorkspaceMcpRestart(
        { serverName: 'docs', entryIndex: 'configured' },
        host,
      ),
    ).rejects.toThrow('Ambiguous workspace');
  });

  it('allows retrying initialize after a failed initialization attempt', async () => {
    const { workspaceCwd, userSettingsPath, workspaceSettingsPath } =
      await makeTempWorkspace();
    const discovery = createWorkspaceMcpDiscoveryTracker();
    const loadProjectMcp = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce([]);
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      loadProjectMcp,
      emitSessionMcpChanged: vi.fn(),
      discovery,
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceSettingsPath: () => workspaceSettingsPath,
    };

    expect(handleWorkspaceMcpInitialize({ cwd: workspaceCwd }, host)).toEqual({
      accepted: true,
    });
    await discovery.whenIdle(workspaceCwd);
    expect(discovery.get(workspaceCwd)).toEqual({
      initialized: true,
      discoveryState: 'completed',
      error: 'transient',
    });

    // Retry is accepted after a failed init
    expect(handleWorkspaceMcpInitialize({ cwd: workspaceCwd }, host)).toEqual({
      accepted: true,
    });
    await discovery.whenIdle(workspaceCwd);
    expect(discovery.get(workspaceCwd)).toEqual({
      initialized: true,
      discoveryState: 'completed',
    });
    expect(handleWorkspaceMcpInitialize({ cwd: workspaceCwd }, host)).toEqual({
      accepted: false,
    });
  });
});
