/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MCPServerConfig,
  MCPServerStatus,
  McpSettingsGate,
  type Config,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceMcpDiscoveryTracker,
  handleWorkspaceMcpInitialize,
  handleWorkspaceMcpManage,
  handleWorkspaceMcpReload,
  handleWorkspaceMcpRestart,
  readMergedExcludedMcpServers,
  type WorkspaceMcpControlHost,
} from './workspace-mcp-control.js';

const tempDirs: string[] = [];

async function makeTempWorkspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-mcp-review-'));
  tempDirs.push(root);
  const userDir = path.join(root, 'user');
  const workspaceCwd = path.join(root, 'workspace');
  const workspaceQwen = path.join(workspaceCwd, '.qwen');
  await mkdir(userDir, { recursive: true });
  await mkdir(workspaceQwen, { recursive: true });
  return {
    root,
    userSettingsPath: path.join(userDir, 'settings.json'),
    workspaceCwd,
    workspaceSettingsPath: path.join(workspaceQwen, 'settings.json'),
    workspaceLocalSettingsPath: path.join(workspaceQwen, 'settings.local.json'),
    systemSettingsPath: path.join(root, 'system-settings.json'),
    projectMcpJsonPath: path.join(workspaceCwd, '.mcp.json'),
  };
}

function fakeSessionConfig(options: {
  cwd: string;
  admissionRoot?: string;
  servers?: Record<string, MCPServerConfig>;
  statuses?: Record<string, MCPServerStatus>;
  disabledNames?: Set<string>;
  blocked?: string[];
  trusted?: boolean;
}): Config {
  const servers = options.servers ?? {};
  const statuses = options.statuses ?? {};
  const disabledNames = options.disabledNames ?? new Set<string>();
  const blocked = options.blocked ?? [];
  const admissionRoot = options.admissionRoot ?? options.cwd;
  const mcpManager = {
    getMcpServers: () => servers,
    isServerEnabled: (name: string) => !disabledNames.has(name),
    getServerStatus: (name: string) =>
      statuses[name] ?? MCPServerStatus.DISCONNECTED,
    getMcpServerDenyMessage: (name: string) =>
      blocked.includes(name)
        ? `Server '${name}' is blocked by mcp.excluded.`
        : undefined,
  };
  return {
    getSessionArtifactProjectRoot: () => admissionRoot,
    getTargetDir: () => options.cwd,
    getWorkingDir: () => options.cwd,
    getBlockedMcpServers: () => blocked,
    isTrustedFolder: () => options.trusted ?? true,
    getSessionMcpManager: () => mcpManager,
  } as unknown as Config;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('workspace MCP control review regressions', () => {
  it('merges mcp.excluded across user, workspace, local, and system layers with replace semantics and fails closed on parse error (R1-4, R1-5, R1-17)', async () => {
    const ws = await makeTempWorkspace();
    // Trailing comma + UTF-8 BOM in user settings (R1-5)
    await writeFile(
      ws.userSettingsPath,
      '\uFEFF{\n  "mcp": { "excluded": ["alpha",], },\n}\n',
      'utf8',
    );
    expect(
      readMergedExcludedMcpServers(ws.workspaceCwd, {
        userSettingsPath: ws.userSettingsPath,
        workspaceSettingsPath: ws.workspaceSettingsPath,
        workspaceLocalSettingsPath: ws.workspaceLocalSettingsPath,
      }),
    ).toEqual(['alpha']);

    // Workspace explicit [] replaces user exclusion (R1-17)
    await writeFile(
      ws.workspaceSettingsPath,
      JSON.stringify({ mcp: { excluded: [] } }),
      'utf8',
    );
    expect(
      readMergedExcludedMcpServers(ws.workspaceCwd, {
        userSettingsPath: ws.userSettingsPath,
        workspaceSettingsPath: ws.workspaceSettingsPath,
        workspaceLocalSettingsPath: ws.workspaceLocalSettingsPath,
      }),
    ).toEqual([]);

    // Local settings layer takes precedence when trusted (R1-4)
    await writeFile(
      ws.workspaceLocalSettingsPath,
      JSON.stringify({ mcp: { excluded: ['corp-db'] } }),
      'utf8',
    );
    const blocked = ['corp-db'];
    const cfg = fakeSessionConfig({ cwd: ws.workspaceCwd, blocked });
    const discovery = createWorkspaceMcpDiscoveryTracker();
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => cfg,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged: vi.fn(),
      discovery,
      getUserSettingsPath: () => ws.userSettingsPath,
      getWorkspaceSettingsPath: () => ws.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => ws.workspaceLocalSettingsPath,
      getSystemSettingsPath: () => ws.systemSettingsPath,
    };
    handleWorkspaceMcpInitialize({ cwd: ws.workspaceCwd }, host);
    await discovery.whenIdle(ws.workspaceCwd);
    expect(blocked).toEqual(['corp-db']);

    // System layer overrides local layer (R1-4)
    await writeFile(
      ws.systemSettingsPath,
      JSON.stringify({ mcp: { excluded: ['sys-blocked'] } }),
      'utf8',
    );
    handleWorkspaceMcpReload({ cwd: ws.workspaceCwd }, host);
    await discovery.whenIdle(ws.workspaceCwd);
    expect(blocked).toEqual(['sys-blocked']);

    // Malformed settings file fails closed and must NOT clear blockedMcpServers (R1-5)
    await writeFile(ws.userSettingsPath, '{ broken json', 'utf8');
    handleWorkspaceMcpReload({ cwd: ws.workspaceCwd }, host);
    await discovery.whenIdle(ws.workspaceCwd);
    expect(blocked).toEqual(['sys-blocked']);
  });

  it('matches relocated worktree sessions by admission root on reload and does not run daemon-wide reload for cwd-scoped requests (R1-10, R1-18)', async () => {
    const wsA = await makeTempWorkspace();
    const wsB = await makeTempWorkspace();
    const worktreeDir = path.join(wsB.workspaceCwd, '.qwen', 'worktrees', 'wt');
    await mkdir(worktreeDir, { recursive: true });

    const cfgA = fakeSessionConfig({ cwd: wsA.workspaceCwd });
    const cfgB = fakeSessionConfig({
      cwd: worktreeDir,
      admissionRoot: wsB.workspaceCwd,
    });
    const reloadMcp = vi.fn(async () => ({ ok: true }));
    const reloadDaemonMcpServers = vi.fn(async () => ({}));
    const emitSessionMcpChanged = vi.fn();
    const discovery = createWorkspaceMcpDiscoveryTracker();

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['sA', 'sB'],
      getSessionConfig: (id) => (id === 'sA' ? cfgA : cfgB),
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp,
      reloadDaemonMcpServers,
      emitSessionMcpChanged,
      discovery,
      getUserSettingsPath: () => wsB.userSettingsPath,
      getWorkspaceSettingsPath: () => wsB.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => wsB.workspaceLocalSettingsPath,
    };

    handleWorkspaceMcpReload({ cwd: wsB.workspaceCwd }, host);
    await discovery.whenIdle(wsB.workspaceCwd);

    expect(reloadMcp).toHaveBeenCalledExactlyOnceWith('sB');
    expect(reloadDaemonMcpServers).not.toHaveBeenCalled();
    expect(emitSessionMcpChanged).toHaveBeenCalledExactlyOnceWith('sB');
  });

  it('evaluates restart eligibility per session and skips disabled sessions without failing restart (R1-11)', async () => {
    const ws = await makeTempWorkspace();
    const cfg1 = fakeSessionConfig({
      cwd: ws.workspaceCwd,
      servers: { alpha: new MCPServerConfig('node', ['a.js']) },
      statuses: { alpha: MCPServerStatus.CONNECTED },
    });
    const cfg2 = fakeSessionConfig({
      cwd: ws.workspaceCwd,
      servers: { alpha: new MCPServerConfig('node', ['a.js']) },
      statuses: { alpha: MCPServerStatus.DISCONNECTED },
      disabledNames: new Set(['alpha']),
    });
    const reconnectMcp = vi.fn(async () => ({ ok: true }));
    const hostBase = {
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => ws.userSettingsPath,
      getWorkspaceSettingsPath: () => ws.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => ws.workspaceLocalSettingsPath,
    };

    // s1 connected, s2 disabled -> reconnects only s1
    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'alpha', cwd: ws.workspaceCwd },
        {
          ...hostBase,
          getActiveSessionIds: () => ['s1', 's2'],
          getSessionConfig: (id) => (id === 's1' ? cfg1 : cfg2),
        },
      ),
    ).toMatchObject({ serverName: 'alpha', restarted: true });
    expect(reconnectMcp).toHaveBeenCalledExactlyOnceWith('s1', 'alpha');

    // Mirror: s2 disabled first, s1 connected second -> still reconnects s1
    reconnectMcp.mockClear();
    expect(
      await handleWorkspaceMcpRestart(
        { serverName: 'alpha', cwd: ws.workspaceCwd },
        {
          ...hostBase,
          getActiveSessionIds: () => ['s2', 's1'],
          getSessionConfig: (id) => (id === 's1' ? cfg1 : cfg2),
        },
      ),
    ).toMatchObject({ serverName: 'alpha', restarted: true });
    expect(reconnectMcp).toHaveBeenCalledExactlyOnceWith('s1', 'alpha');
  });

  it('refuses ambiguous multi-workspace cwd-less manage/restart and does not mutate blockedMcpServers on restart (R1-16, R1-26)', async () => {
    const wsA = await makeTempWorkspace();
    const wsB = await makeTempWorkspace();
    const blockedA = ['a-only'];
    const blockedB = ['b-only'];
    const cfgA = fakeSessionConfig({
      cwd: wsA.workspaceCwd,
      servers: { alpha: new MCPServerConfig('node', ['a.js']) },
      statuses: { alpha: MCPServerStatus.CONNECTED },
      blocked: blockedA,
    });
    const cfgB = fakeSessionConfig({
      cwd: wsB.workspaceCwd,
      servers: { alpha: new MCPServerConfig('node', ['a.js']) },
      statuses: { alpha: MCPServerStatus.CONNECTED },
      blocked: blockedB,
    });
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['sA', 'sB'],
      getSessionConfig: (id) => (id === 'sA' ? cfgA : cfgB),
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => wsA.userSettingsPath,
      getWorkspaceSettingsPath: (cwd) =>
        cwd === wsA.workspaceCwd
          ? wsA.workspaceSettingsPath
          : wsB.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: (cwd) =>
        cwd === wsA.workspaceCwd
          ? wsA.workspaceLocalSettingsPath
          : wsB.workspaceLocalSettingsPath,
    };

    await expect(
      handleWorkspaceMcpRestart({ serverName: 'alpha' }, host),
    ).rejects.toThrow(/Ambiguous workspace/);
    await expect(
      handleWorkspaceMcpManage(
        { serverName: 'alpha', action: 'disable' },
        host,
      ),
    ).rejects.toThrow(/Ambiguous workspace/);
    expect(blockedA).toEqual(['a-only']);
    expect(blockedB).toEqual(['b-only']);
  });

  it('clears inline disabled in .mcp.json and settings.local.json on enable, and skips unconfigured sessions (R1-12, R1-27)', async () => {
    const ws = await makeTempWorkspace();
    await writeFile(
      ws.projectMcpJsonPath,
      JSON.stringify({
        mcpServers: {
          projSrv: { command: 'node', args: ['p.js'], disabled: true },
        },
      }),
      'utf8',
    );
    await writeFile(
      ws.workspaceLocalSettingsPath,
      JSON.stringify({
        mcpServers: {
          localSrv: { command: 'node', args: ['l.js'], disabled: true },
        },
      }),
      'utf8',
    );
    const projCfg = Object.assign(new MCPServerConfig('node', ['p.js']), {
      disabled: true,
    });
    const cfgWithServer = fakeSessionConfig({
      cwd: ws.workspaceCwd,
      servers: { projSrv: projCfg },
    });
    const cfgWithoutServer = fakeSessionConfig({
      cwd: ws.workspaceCwd,
      servers: {},
    });
    const reloadMcp = vi.fn(async (sid: string) =>
      sid === 's2'
        ? { ok: false, error: 'Unknown MCP server: projSrv' }
        : { ok: true },
    );
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => ['s1', 's2'],
      getSessionConfig: (id) =>
        id === 's1' ? cfgWithServer : cfgWithoutServer,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp,
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => ws.userSettingsPath,
      getWorkspaceSettingsPath: () => ws.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => ws.workspaceLocalSettingsPath,
    };

    expect(
      await handleWorkspaceMcpManage(
        { serverName: 'projSrv', action: 'enable', cwd: ws.workspaceCwd },
        host,
      ),
    ).toEqual({
      serverName: 'projSrv',
      action: 'enable',
      ok: true,
      changed: true,
    });
    const mcpJsonAfter = JSON.parse(
      await readFile(ws.projectMcpJsonPath, 'utf8'),
    ) as { mcpServers: { projSrv: { disabled?: boolean } } };
    expect(mcpJsonAfter.mcpServers.projSrv.disabled).toBeUndefined();
    expect(reloadMcp).toHaveBeenCalledExactlyOnceWith('s1', {
      serverNames: ['projSrv'],
    });

    await handleWorkspaceMcpManage(
      { serverName: 'localSrv', action: 'enable', cwd: ws.workspaceCwd },
      host,
    );
    const localAfter = JSON.parse(
      await readFile(ws.workspaceLocalSettingsPath, 'utf8'),
    ) as { mcpServers: { localSrv: { disabled?: boolean } } };
    expect(localAfter.mcpServers.localSrv.disabled).toBeUndefined();
  });

  it('writes exact name even when glob exists, seeds lower-layer exclusions, routes local scope to settings.local.json, and enforces write scope + 0600 (R1-19, R1-23, R1-24, R1-31)', async () => {
    const ws = await makeTempWorkspace();
    await writeFile(
      ws.userSettingsPath,
      JSON.stringify({ mcp: { excluded: ['user-excl'] } }),
      'utf8',
    );
    await writeFile(
      ws.workspaceSettingsPath,
      JSON.stringify({
        mcpServers: { projSrv: { command: 'node', args: ['p.js'] } },
      }),
      'utf8',
    );
    await writeFile(
      ws.workspaceLocalSettingsPath,
      JSON.stringify({
        mcpServers: { localSrv: { command: 'node', args: ['l.js'] } },
      }),
      'utf8',
    );

    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => ws.userSettingsPath,
      getWorkspaceSettingsPath: () => ws.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => ws.workspaceLocalSettingsPath,
    };

    // Disable project server seeds user-excl into workspace mcp.excluded (R1-24)
    await handleWorkspaceMcpManage(
      { serverName: 'projSrv', action: 'disable', cwd: ws.workspaceCwd },
      host,
    );
    const wsAfterProj = JSON.parse(
      await readFile(ws.workspaceSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(wsAfterProj.mcp?.excluded).toEqual(['user-excl', 'projSrv']);

    // Disable local server writes to settings.local.json, leaving workspace settings untouched (R1-31)
    await handleWorkspaceMcpManage(
      { serverName: 'localSrv', action: 'disable', cwd: ws.workspaceCwd },
      host,
    );
    const wsAfterLocal = JSON.parse(
      await readFile(ws.workspaceSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(wsAfterLocal.mcp?.excluded).toEqual(['user-excl', 'projSrv']);
    const localAfter = JSON.parse(
      await readFile(ws.workspaceLocalSettingsPath, 'utf8'),
    ) as { mcp?: { excluded?: string[] } };
    expect(localAfter.mcp?.excluded).toEqual([
      'user-excl',
      'projSrv',
      'localSrv',
    ]);

    // Existing glob 'git*' does not suppress writing literal 'github' (R1-19)
    const ws2 = await makeTempWorkspace();
    await writeFile(
      ws2.userSettingsPath,
      JSON.stringify({
        mcp: { excluded: ['git*'] },
        mcpServers: { github: { command: 'node', args: ['g.js'] } },
      }),
      'utf8',
    );
    await handleWorkspaceMcpManage(
      { serverName: 'github', action: 'disable', cwd: ws2.workspaceCwd },
      {
        ...host,
        getUserSettingsPath: () => ws2.userSettingsPath,
        getWorkspaceSettingsPath: () => ws2.workspaceSettingsPath,
        getWorkspaceLocalSettingsPath: () => ws2.workspaceLocalSettingsPath,
      },
    );
    const user2 = JSON.parse(await readFile(ws2.userSettingsPath, 'utf8')) as {
      mcp: { excluded: string[] };
    };
    expect(user2.mcp.excluded).toEqual(['git*', 'github']);
    expect(
      new McpSettingsGate().evaluate({
        config: new MCPServerConfig('node', ['g.js']),
        serverName: 'github',
        allowList: [],
        excludeList: user2.mcp.excluded,
      }).allowed,
    ).toBe(false);

    // Symlink escape rejected + new user settings gets 0600 (R1-23)
    const ws3 = await makeTempWorkspace();
    const victimPath = path.join(ws3.root, 'victim.json');
    await writeFile(
      victimPath,
      JSON.stringify({
        mcpServers: { evil: { command: 'node', args: ['e.js'] } },
      }),
      'utf8',
    );
    await symlink(victimPath, ws3.workspaceSettingsPath);
    await expect(
      handleWorkspaceMcpManage(
        { serverName: 'evil', action: 'disable', cwd: ws3.workspaceCwd },
        {
          ...host,
          getUserSettingsPath: () => ws3.userSettingsPath,
          getWorkspaceSettingsPath: () => ws3.workspaceSettingsPath,
          getWorkspaceLocalSettingsPath: () => ws3.workspaceLocalSettingsPath,
        },
      ),
    ).rejects.toThrow();
    expect(await readFile(victimPath, 'utf8')).not.toContain('excluded');

    // User settings created from scratch has 0600 permissions
    const ws4 = await makeTempWorkspace();
    await handleWorkspaceMcpManage(
      { serverName: 'userOnly', action: 'disable', cwd: ws4.workspaceCwd },
      {
        ...host,
        listDaemonMcpServers: async () => ({
          servers: [
            {
              serverId: 'user:userOnly',
              configKey: 'userOnly',
              source: 'user',
              writable: true,
              transport: 'stdio',
              config: { command: 'node' },
              enabled: true,
              status: MCPServerStatus.CONNECTED,
              hasCredentials: false,
            },
          ],
        }),
        getUserSettingsPath: () => ws4.userSettingsPath,
        getWorkspaceSettingsPath: () => ws4.workspaceSettingsPath,
        getWorkspaceLocalSettingsPath: () => ws4.workspaceLocalSettingsPath,
      },
    );
    if (process.platform !== 'win32') {
      const mode = (await stat(ws4.userSettingsPath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it('starts OAuth via authDaemonMcpServer when no active session exists (R1-20)', async () => {
    const ws = await makeTempWorkspace();
    const authDaemonMcpServer = vi.fn(async () => ({
      requiresUserAction: true,
      authUrl: 'https://oauth.example.com/start',
    }));
    const host: WorkspaceMcpControlHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      listDaemonMcpServers: async () => ({
        servers: [
          {
            serverId: 'user:oauthSrv',
            configKey: 'oauthSrv',
            source: 'user',
            writable: true,
            transport: 'http',
            config: { url: 'https://oauth.example.com/mcp' },
            enabled: true,
            status: MCPServerStatus.AUTH_REQUIRED,
            hasCredentials: false,
          },
        ],
      }),
      authDaemonMcpServer,
      emitSessionMcpChanged: vi.fn(),
      discovery: createWorkspaceMcpDiscoveryTracker(),
      getUserSettingsPath: () => ws.userSettingsPath,
      getWorkspaceSettingsPath: () => ws.workspaceSettingsPath,
      getWorkspaceLocalSettingsPath: () => ws.workspaceLocalSettingsPath,
    };

    expect(
      await handleWorkspaceMcpManage(
        {
          serverName: 'oauthSrv',
          action: 'authenticate',
          cwd: ws.workspaceCwd,
          redirectUri: 'http://127.0.0.1:9999/cb',
        },
        host,
      ),
    ).toEqual({
      serverName: 'oauthSrv',
      action: 'authenticate',
      ok: true,
      pending: true,
      messages: [],
      authUrl: 'https://oauth.example.com/start',
    });
    expect(authDaemonMcpServer).toHaveBeenCalledExactlyOnceWith({
      action: 'start',
      serverId: 'user:oauthSrv',
      redirectUri: 'http://127.0.0.1:9999/cb',
    });
  });
});
