/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import {
  createMcpRegistration,
  createPluginMcpRegistrations,
  createTransportRequestInit,
  ENV_FORCE_ENCRYPTED_FILE_STORAGE,
  ENV_PLUGIN_CACHE_DIR,
  getMcpOAuthBrowserOpener,
  getMcpProcessEnvironment,
  MCPOAuthTokenStorage,
  MCPServerStatus,
  McpSettingsGate,
  mcpServerKeyId,
  Storage,
  type Config,
  type MCPOAuthConfig,
  McpManager,
  type McpServerKey,
  type McpServerRegistration,
  type OAuthToken,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import { assert, expect, it, vi } from 'vitest';
import {
  type CliArgs,
  loadCliConfig,
  refreshMcpServersFromDisk,
} from '../../../config/config.js';
import { createCliSettingsService } from '../../../config/createCliSettingsService.js';
import {
  loadEnvironment,
  restoreLoadedEnvironment,
} from '../../../config/settings.js';
import { createTestPermissionManager } from '../../../test-utils/permissionManager.js';
import { collectUserPluginMcpRegistrations } from '../../../mcp/framework.js';
import { DaemonMcpAuthorization } from './authorization.js';
import type { DaemonMcpContext } from './context.js';
import { DaemonMcpService } from './daemonMcpService.js';
import { DaemonMcpError } from './errors.js';
import { ProjectPoolSync } from './projectPoolSync.js';
import { mcpConfigVersion } from './userSettings.js';
import { applyProjectMcpServers, validateProjectMcpServers } from './writes.js';

it('isolates project .env across MCP sessions, reloads and daemon prewarm', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-session-env-')));
  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: join(root, 'user'),
    projectConfigDirName: basename(new Storage(root).getConfigDir()),
  });
  // ThreadManager adopts the settings service used during CLI startup.
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  createCliSettingsService({ service: settings, environmentPolicy: 'shared' });
  const configs: Config[] = [];
  const open = async (name: string, env: string) => {
    const cwd = join(root, name);
    const storage = new Storage(cwd);
    const dir = dirname(storage.getWorkspaceSettingsPath());
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.env'), env);
    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({
        mcpServers: { child: { command: 'node', args: ['${MCP_COLOR:-gray}'] } },
      }),
    );
    writeFileSync(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared: {
            url: 'https://example.test/mcp',
            headers: { color: '${MCP_COLOR:-gray}', host: '${MCP_HOST}' },
          },
        },
      }),
    );
    const loaded = settings.resolve({ projectPath: cwd, headless: true });
    const config = await loadCliConfig(loaded, name, { inputFormat: 'stream-json' } as CliArgs, {
      cwd,
      startupMode: 'sdk',
      trustedFolder: true,
      permissionManager: createTestPermissionManager(),
    });
    configs.push(config);
    return config;
  };
  vi.stubEnv('MCP_COLOR', undefined);
  vi.stubEnv('MCP_HOST', 'host');
  try {
    const a = await open('a', 'MCP_COLOR=blue\nMCP_HOST=ignored\n');
    const b = await open('b', '');
    const c = await open('c', 'MCP_COLOR=red\n');
    expect(process.env['MCP_COLOR']).toBeUndefined();
    for (const [config, color] of [[b, 'gray'], [c, 'red'], [a, 'blue']] as const) {
      const cwd = config.getTargetDir();
      for (const servers of [
        config.getDiskMcpServers()!,
        refreshMcpServersFromDisk(config, cwd).approved,
      ]) {
        expect(servers['child']!.args).toEqual([color]);
        const server = servers['shared']!;
        expect(createTransportRequestInit(server, {}).headers).toEqual({
          color,
          host: 'host',
        });
        expect(getMcpProcessEnvironment(servers['child']!)['MCP_COLOR']).toBe(
          color === 'gray' ? undefined : color,
        );
        const warm = createMcpRegistration('shared', structuredClone(server), { cwd });
        const session = createMcpRegistration('shared', server, { cwd });
        expect(session.key.source === warm.key.source).toBe(color === 'gray');
      }
    }
  } finally {
    for (const config of configs) await config.dispose();
    await settings.dispose();
    restoreLoadedEnvironment();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('loads eligible project MCPs without applying .env and releases them on shutdown', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-mcp-')));
  const directory = join(root, 'workspace');
  const other = join(root, 'other');
  const storage = new Storage(directory);
  const configDir = dirname(storage.getWorkspaceSettingsPath());
  const userDir = join(root, 'user');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(userDir);
  const otherConfigDir = dirname(new Storage(other).getWorkspaceSettingsPath());
  mkdirSync(otherConfigDir, { recursive: true });
  const write = (path: string, value: unknown) =>
    writeFileSync(path, JSON.stringify(value));
  write(join(userDir, 'settings.json'), {
    mcp: { disabledProjectMcpServers: ['rejected'] },
  });
  write(storage.getWorkspaceSettingsPath(), {
    mcpServers: {
      shared: { command: 'project' },
      rejected: { command: 'rejected' },
    },
  });
  write(join(directory, '.mcp.json'), {
    mcpServers: {
      shared: { command: 'file' },
      badCwd: { command: 'node', cwd: 123 },
    },
  });
  write(storage.getWorkspaceLocalSettingsPath(), {
    mcpServers: {
      shared: { command: 'local', args: ['${MCP_OTHER_COLOR:-gray}'] },
    },
  });
  write(join(other, '.mcp.json'), {
    mcpServers: {
      shared: {
        url: 'https://example.test/mcp',
        headers: { 'x-color': '${MCP_OTHER_COLOR:-gray}' },
      },
      '': { command: 'node', disabled: true },
      badCwd: { command: 'node', cwd: 123 },
    },
  });
  writeFileSync(
    join(configDir, '.env'),
    'QODER_PROJECT_MCP_TEST_ENV=should_not_load\n',
  );
  vi.stubEnv('QODER_PROJECT_MCP_TEST_ENV', undefined);
  writeFileSync(join(otherConfigDir, '.env'), 'MCP_OTHER_COLOR=blue\n');
  vi.stubEnv('MCP_OTHER_COLOR', undefined);

  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: userDir,
    projectConfigDirName: basename(configDir),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  const register = vi.fn(
    async (_owner: string, _servers: readonly McpServerRegistration[]) => {},
  );
  const unregister = vi.fn(async () => {});
  const manager = {
    addListener: () => () => {},
    reloadUserMcpServers: async () => {},
    createManagementGate: () => new McpSettingsGate(),
    filterDuplicateStdioMcpServers: (entries: unknown[]) => entries,
    getClient: () => undefined,
    validateServerConfig: () => {},
    registerMcpServers: register,
    unregisterSession: unregister,
  } as unknown as McpManager;
  const projects = new ProjectPoolSync(
    {
      getMcpManager: () => manager,
      hasCredentials: async () => false,
    },
    () => settings,
  );
  const service = new DaemonMcpService({
    getMcpManager: () => manager,
    getSettingsService: () => settings,
    refreshSessions: async () => [],
  });

  try {
    loadEnvironment({}, other, () => ({ isTrusted: true, source: 'file' }));
    expect(process.env['MCP_OTHER_COLOR']).toBe('blue');
    const first = await projects.list([directory]);
    expect(first.configs).toMatchObject([
      {
        projectDirectory: directory,
        configPath: storage.getWorkspaceSettingsPath(),
      },
    ]);
    expect(first.servers).toMatchObject([
      {
        source: 'project',
        configKey: 'shared',
        shadowed: true,
        shadowedBy: 'local',
        writable: true,
      },
      { source: 'project', configKey: 'rejected', status: 'blocked' },
      {
        source: 'project-file',
        configKey: 'shared',
        shadowed: true,
        shadowedBy: 'local',
        writable: true,
      },
      {
        source: 'local',
        configKey: 'shared',
        config: { args: ['${MCP_OTHER_COLOR:-gray}'] },
        projectDirectory: directory,
        status: 'disconnected',
        writable: true,
      },
    ]);
    const ids = first.servers.map((s) => s.serverId);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{16}$/);
    }
    await expect(projects.get(ids[0]!)).resolves.toMatchObject({
      serverId: ids[0],
      server: { source: 'project', configKey: 'shared', shadowed: true },
      info: null,
      tools: [],
    });
    await expect(projects.get('0000000000000000')).rejects.toThrow(
      DaemonMcpError,
    );
    expect(register).not.toHaveBeenCalled();
    const otherList = await projects.list([other]);
    expect(otherList.servers[0]?.serverId).not.toBe(first.servers[2]?.serverId);
    const combined = await projects.list([directory, other, `${other}${sep}.`]);
    expect(combined.configs).toEqual([
      ...first.configs,
      ...otherList.configs,
    ]);
    expect(first.configPath).toBe(first.configs[0]!.configPath);
    expect(first.configVersion).toBe(first.configs[0]!.configVersion);
    expect(await projects.list([directory, `${directory}${sep}.`])).toEqual(first);
    expect(combined).not.toHaveProperty('configPath');
    expect(combined).not.toHaveProperty('configVersion');
    expect(combined.servers).toEqual([...first.servers, ...otherList.servers]);
    expect(combined.invalidEntries).toMatchObject([
      { configKey: 'badCwd', projectDirectory: directory },
      { configKey: '', projectDirectory: other },
      { configKey: 'badCwd', projectDirectory: other },
    ]);
    expect(register).not.toHaveBeenCalled();
    expect(process.env['QODER_PROJECT_MCP_TEST_ENV']).toBeUndefined();

    const missing = join(root, 'missing');
    expect(await projects.load([missing, directory, missing])).toMatchObject([
      { projectDirectory: missing, error: { code: 'INVALID_DIRECTORY' } },
      {
        projectDirectory: directory,
        configVersion: first.configs[0]!.configVersion,
        alreadyLoaded: false,
      },
    ]);
    expect(await projects.load([directory])).toMatchObject([{ alreadyLoaded: true }]);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    expect(register).toHaveBeenCalledWith(
      expect.any(String),
      [
        expect.objectContaining({
          config: expect.objectContaining({
            command: 'local',
            cwd: directory,
            args: ['gray'],
          }),
        }),
      ],
      false,
      expect.any(Object),
    );
    expect(process.env['MCP_OTHER_COLOR']).toBe('blue');
    expect(await projects.load([other])).toMatchObject([{ alreadyLoaded: false }]);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    const http = register.mock.calls[1]![1][0]!;
    expect(createTransportRequestInit(http.config, {}).headers).toEqual({
      'x-color': 'gray',
    });
    expect(unregister).not.toHaveBeenCalled();

    // Creating a same-named server must preserve the user's rejection in both projects.
    await service.edit({
      mode: 'apply',
      projectDirectory: other,
      expectedVersion: otherList.configs[0]!.configVersion,
      items: [{ op: 'create', configKey: 'rejected', config: { command: 'node' } }],
    });
    const after = await projects.list([directory, other]);
    expect(after.servers.filter((s) => s.configKey === 'rejected')).toMatchObject([
      { projectDirectory: directory, status: 'blocked' },
      { projectDirectory: other, status: 'blocked' },
    ]);
  } finally {
    restoreLoadedEnvironment();
    await service.dispose();
    await projects.dispose();
    await settings.dispose();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
  expect(unregister).toHaveBeenCalledTimes(2);
  for (const [owner] of register.mock.calls) {
    expect(unregister).toHaveBeenCalledWith(owner);
  }
});

it('prewarms only project plugins and isolates shared installs, credentials and removal', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-plugin-')));
  const [a, b] = [join(root, 'a'), join(root, 'b')];
  const installPath = join(root, 'shared-install');
  const manifest = join(installPath, '.claude-plugin', 'plugin.json');
  const userDir = join(root, 'user');
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const id = 'demo@mp';
  const configure = (cwd: string, enabled: boolean) =>
    write(new Storage(cwd).getWorkspaceSettingsPath(), {
      enabledPlugins: { [id]: enabled, 'off@mp': false },
      pluginConfigs: { [id]: { mcpServers: { echo: { token: 'private' } } } },
    });
  configure(a, true);
  configure(b, true);
  const userInstall = join(root, 'user-install');
  write(join(userDir, 'settings.json'), {
    enabledPlugins: { 'demo@user': true },
    pluginConfigs: { 'demo@user': { mcpServers: { personal: { token: 'personal-token' } } } },
  });
  write(join(userInstall, '.claude-plugin', 'plugin.json'), {
    name: 'demo',
    version: '1.0.0',
    mcpServers: {
      echo: { url: 'https://user.test/echo' },
      personal: { url: 'https://user.test/mcp', headers: { token: '${user_config.token}' } },
    },
  });
  write(manifest, {
    name: 'demo',
    version: '1.0.0',
    mcpServers: {
      echo: { url: 'https://example.test/mcp', headers: { token: '${user_config.token}' } },
    },
  });
  write(join(root, 'installed_plugins_v2.json'), {
    version: 2,
    plugins: {
      // An earlier user installation with the same name must not hide the project plugin.
      'demo@user': [{ scope: 'user', installPath: userInstall }],
      [id]: [a, b].map((projectPath) => ({ scope: 'project', projectPath, installPath })),
      'off@mp': [{ scope: 'local', projectPath: a, installPath }],
    },
  });
  vi.stubEnv(ENV_PLUGIN_CACHE_DIR, root);
  vi.stubEnv(ENV_FORCE_ENCRYPTED_FILE_STORAGE, 'false');
  const home = vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(userDir);
  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: userDir,
    projectConfigDirName: basename(new Storage(a).getConfigDir()),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  const pooled = new Map<string, McpServerRegistration>();
  const register = vi.fn(async (_owner: string, entries: McpServerRegistration[]) => {
    for (const entry of entries) pooled.set(mcpServerKeyId(entry.key), entry);
  });
  const reconnect = vi.fn(async () => {});
  const manager = {
    addListener: () => () => {},
    createManagementGate: () => new McpSettingsGate(),
    filterDuplicateStdioMcpServers: McpManager.prototype.filterDuplicateStdioMcpServers,
    getClient: (key: McpServerKey) => pooled.has(mcpServerKeyId(key)) ? {
      getStatus: () => MCPServerStatus.CONNECTED,
      isConnected: () => true,
      getServerInfo: () => undefined,
      getToolDiscoveryError: () => undefined,
      getDiscoveredTools: () => [{ name: 'echo' }],
      getDiscoveredResources: () => [],
      getDiscoveredPrompts: () => [],
    } : undefined,
    registerMcpServers: register,
    unregisterMcpServers: async (_owner: string, keys: McpServerKey[]) => {
      for (const key of keys) pooled.delete(mcpServerKeyId(key));
    },
    unregisterSession: async () => {},
    reloadUserMcpServers: async () => {},
    reconnect,
  } as unknown as McpManager;
  const service = new DaemonMcpService({
    getSettingsService: () => settings,
    getMcpManager: () => manager,
    refreshSessions: async () => [],
  });
  try {
    const before = await service.list({ cwds: [a, b] });
    expect(before.servers).toHaveLength(2);
    expect(register).not.toHaveBeenCalled();
    const [first, second] = before.servers;
    assert(first && second);
    expect(first.serverId).not.toBe(second.serverId);
    expect(first).toMatchObject({
      source: 'plugin', pluginId: id, pluginName: 'demo', projectDirectory: a,
      config: {}, writable: false, status: MCPServerStatus.DISCONNECTED,
    });
    expect(first).not.toHaveProperty('configPath');
    await service.loadProject([a, b]);
    await vi.waitFor(() => expect(pooled.size).toBe(2));
    await service.loadProject([a, b]);
    expect(register).toHaveBeenCalledTimes(2);
    await expect(service.getServer(first.serverId)).resolves.toMatchObject({
      server: {
        status: MCPServerStatus.CONNECTED,
        pluginId: id,
        config: {},
        toolCount: 1,
        resourceCount: 0,
        promptCount: 0,
      },
      tools: [{ name: 'echo' }],
    });
    const entries = [...pooled.values()];
    const target = entries.find((r) => r.config.plugin?.projectDirectory === a)!;
    expect(target.config.headers).toEqual({ token: 'private' });
    const user = await collectUserPluginMcpRegistrations(
      settings.resolve({ projectPath: a, headless: true, sources: ['user'] }),
    );
    expect(user.map((entry) => entry.key.name).sort()).toEqual(['echo', 'personal']);
    const config = await loadCliConfig(
      settings.resolve({ projectPath: a, headless: true }),
      'plugin-collision',
      { inputFormat: 'stream-json' } as CliArgs,
      { cwd: a, startupMode: 'sdk', trustedFolder: true, permissionManager: createTestPermissionManager() },
    );
    try {
      const registrations = () => config.getEnabledMcpPlugins().flatMap((plugin) =>
        createPluginMcpRegistrations(plugin, { defaultRootsDir: plugin.path }),
      );
      const session = registrations();
      expect(session.map((entry) => entry.key)).toEqual([
        target.key,
        user.find((entry) => entry.key.name === 'personal')!.key,
      ]);
      expect(session[0]?.config.headers).toEqual(target.config.headers);
      expect(session[1]?.config.headers).toEqual({ token: 'personal-token' });
      expect(config.getEnabledPlugins().filter((p) => p.name === 'demo')).toHaveLength(1);

      configure(a, false);
      await config.reloadPlugins!();
      expect(registrations().map((entry) => entry.key)).toEqual(user.map((entry) => entry.key));
      configure(a, true);
      await config.reloadPlugins!();
      expect(registrations().map((entry) => entry.key)).toEqual(session.map((entry) => entry.key));
    } finally {
      await config.dispose();
    }
    for (const { config } of entries) {
      await MCPOAuthTokenStorage.forServer('echo', config).saveToken('echo', {
        accessToken: 'fixture', tokenType: 'Bearer',
      });
    }
    await expect(service.auth({ action: 'clear', serverId: first.serverId }))
      .resolves.toMatchObject({ credentialsDeleted: true, server: { hasCredentials: false } });
    expect(reconnect).toHaveBeenCalledWith(target.key, false);
    await expect(service.getServer(second.serverId)).resolves.toMatchObject({
      server: { projectDirectory: b, hasCredentials: true },
    });
    await expect(service.edit({
      mode: 'apply', projectDirectory: a, expectedVersion: before.configs[0]!.configVersion,
      items: [{ op: 'delete', serverId: first.serverId }],
    })).rejects.toMatchObject({ code: 'NOT_WRITABLE' });
    configure(a, false);
    await service.loadProject([a]);
    await vi.waitFor(() => expect(pooled.size).toBe(1));
    await expect(service.getServer(first.serverId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await service.list({ cwds: [a, b] })).servers.map((s) => s.serverId))
      .toEqual([second.serverId]);
  } finally {
    await service.dispose();
    await settings.dispose();
    home.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('deletes only the matching OAuth identity and leaves legacy tokens alone for stdio', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-mcp-delete-')));
  const directory = join(root, 'project');
  const path = new Storage(directory).getWorkspaceSettingsPath();
  const userDir = join(root, 'user');
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(userDir);
  vi.stubEnv(ENV_FORCE_ENCRYPTED_FILE_STORAGE, 'false');
  const home = vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(userDir);
  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: userDir,
    projectConfigDirName: basename(dirname(path)),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  const manager = {
    addListener: () => () => {},
    createManagementGate: () => new McpSettingsGate(),
    reloadUserMcpServers: async () => {},
  } as unknown as McpManager;
  const service = new DaemonMcpService({
    getSettingsService: () => settings,
    getMcpManager: () => manager,
    refreshSessions: async () => [],
  });
  try {
    const user = { url: 'https://user.example/mcp', disabled: true };
    const project = { url: 'https://project.example/mcp', disabled: true };
    const mcpServers = { shared: user };
    writeFileSync(join(userDir, 'settings.json'), JSON.stringify({ mcpServers }));
    writeFileSync(path, JSON.stringify({
      mcpServers: {
        shared: project,
        legacy: { command: 'node', disabled: true },
      },
    }));
    const userStorage = MCPOAuthTokenStorage.forServer('shared', user);
    const projectStorage = MCPOAuthTokenStorage.forServer('shared', project);
    const storage = new MCPOAuthTokenStorage();
    const token = { accessToken: 'fixture', tokenType: 'Bearer' };
    await userStorage.saveToken('shared', token);
    await projectStorage.saveToken('shared', token);
    await storage.saveToken('legacy', token);

    const list = await service.list({ cwds: [directory] });
    const legacy = list.servers.find((s) => s.configKey === 'legacy')!;
    expect(legacy.hasCredentials).toBe(false);
    const deletedUser = await service.edit({
      mode: 'apply',
      expectedVersion: mcpConfigVersion(mcpServers),
      items: [{ op: 'delete', serverId: 'user:shared' }],
    });
    const deletedStdio = await service.edit({
      mode: 'apply',
      projectDirectory: directory,
      expectedVersion: list.configs[0]!.configVersion,
      items: [{ op: 'delete', serverId: legacy.serverId }],
    });
    expect(deletedUser).toMatchObject({ results: [{ credentialsDeleted: true }] });
    expect(deletedStdio).toMatchObject({ results: [{ credentialsDeleted: false }] });
    expect(await userStorage.getCredentials('shared')).toBeNull();
    expect(await projectStorage.getCredentials('shared')).toMatchObject({ token });
    expect(await storage.getCredentials('legacy')).toMatchObject({ token });
  } finally {
    await service.dispose();
    await settings.dispose();
    home.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it('validates paths, catches corrupted local/project settings, deduplicates symlinks, isolates bad entries, and resyncs on reload', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-mcp-edge-')));
  const directory = join(root, 'workspace');
  const other = join(root, 'other');
  const linkedDir = join(root, 'workspace-link');
  const storage = new Storage(directory);
  const configDir = dirname(storage.getWorkspaceSettingsPath());
  const userDir = join(root, 'user');
  mkdirSync(configDir, { recursive: true });
  const otherConfigPath = new Storage(other).getWorkspaceSettingsPath();
  mkdirSync(dirname(otherConfigPath), { recursive: true });
  mkdirSync(userDir);
  symlinkSync(directory, linkedDir);

  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: userDir,
    projectConfigDirName: basename(configDir),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  const register = vi.fn(
    async (
      _owner: string,
      [server]: McpServerRegistration[],
      _allowAuth: boolean,
      { signal }: { signal: AbortSignal },
    ) => {
      if (server?.key.name === 'slow') {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
    },
  );
  const unregister = vi.fn(async () => {});
  const unregisterMcpServers = vi.fn(async () => {});
  const reconnect = vi.fn(async () => {});
  const status = vi.fn();
  const manager = {
    createManagementGate: () => new McpSettingsGate(),
    filterDuplicateStdioMcpServers: McpManager.prototype.filterDuplicateStdioMcpServers,
    reconnect,
    getClient: () => undefined,
    validateServerConfig: () => {},
    registerMcpServers: register,
    unregisterSession: unregister,
    unregisterMcpServers,
  } as unknown as McpManager;
  const projects = new ProjectPoolSync(
    {
      getMcpManager: () => manager,
      hasCredentials: async () => false,
    },
    () => settings,
    undefined,
    status,
  );

  try {
    await expect(
      projects.list([directory, 'relative/path']),
    ).rejects.toMatchObject({ code: 'INVALID_DIRECTORY' });
    await expect(projects.list([homedir()])).rejects.toMatchObject({
      code: 'INVALID_DIRECTORY',
    });

    writeFileSync(storage.getWorkspaceSettingsPath(), '{invalid');
    expect(await projects.load([linkedDir, directory])).toMatchObject([
      { projectDirectory: directory, error: { code: 'SETTINGS_UNREADABLE' } },
    ]);
    await expect(projects.list([directory])).rejects.toMatchObject({
      code: 'SETTINGS_UNREADABLE',
    });

    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({ mcpServers: { s: { command: 'ok' } } }),
    );
    writeFileSync(storage.getWorkspaceLocalSettingsPath(), '{invalid');
    await expect(projects.list([directory])).rejects.toMatchObject({
      code: 'SETTINGS_UNREADABLE',
    });

    writeFileSync(
      storage.getWorkspaceLocalSettingsPath(),
      JSON.stringify({ mcpServers: {} }),
    );
    writeFileSync(
      join(directory, '.mcp.json'),
      JSON.stringify({ mcpServers: { badCwd: { command: 'node', cwd: 123 } } }),
    );
    const listed = await projects.list([directory]);
    expect(listed.invalidEntries).toMatchObject([{ configKey: 'badCwd' }]);

    // Two targets with identical settings versions still need different tokens.
    const original = readFileSync(storage.getWorkspaceSettingsPath(), 'utf8');
    const projectMcp = readFileSync(join(directory, '.mcp.json'), 'utf8');
    writeFileSync(otherConfigPath, original);
    writeFileSync(join(other, '.mcp.json'), projectMcp);
    const firstView = projects.readForEdit(directory);
    const otherView = projects.readForEdit(other);
    const items = [
      {
        op: 'create',
        configKey: 's',
        config: { command: 'new' },
        onConflict: 'replace',
      },
    ] as const;
    const validated = validateProjectMcpServers(firstView, items);
    expect(validated.valid).toBe(true);
    expect(validated.confirmToken).toBeDefined();
    expect(otherView.configVersion).toBe(validated.configVersion);
    const replacement = {
      expectedVersion: validated.configVersion,
      confirmToken: validated.confirmToken,
      items,
    };
    expect(() => applyProjectMcpServers(otherView, replacement)).toThrow(
      expect.objectContaining({ code: 'CONFIRM_EXPIRED' }),
    );
    expect(readFileSync(otherConfigPath, 'utf8')).toBe(original);
    expect(
      applyProjectMcpServers(firstView, replacement).results,
    ).toMatchObject([{ op: 'create', action: 'replaced' }]);

    const firstLoad = await projects.load([linkedDir, directory]);
    expect(firstLoad).toMatchObject([
      { projectDirectory: directory, alreadyLoaded: false },
    ]);
    expect(await projects.load([directory])).toMatchObject([{ alreadyLoaded: true }]);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());

    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({ mcpServers: { s: { command: 'new', disabled: true } } }),
    );
    const reloaded = await projects.load([directory]);
    expect(reloaded).toMatchObject([{ alreadyLoaded: true }]);
    assert(firstLoad[0] && 'configVersion' in firstLoad[0]);
    expect(reloaded[0]).not.toHaveProperty('configVersion', firstLoad[0].configVersion);
    await vi.waitFor(() => expect(unregisterMcpServers).toHaveBeenCalledOnce());

    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({
        mcpServers: { slow: { command: 'slow' }, keep: { command: 'keep' } },
      }),
    );
    const { servers } = await projects.list([directory]);
    const slow = servers.find((server) => server.configKey === 'slow')!;
    await projects.refreshProject(directory);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(3));
    const slowCall = register.mock.calls.find(
      ([, [server]]) => server?.key.name === 'slow',
    )!;
    const keepCall = register.mock.calls.find(
      ([, [server]]) => server?.key.name === 'keep',
    )!;
    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({
        mcpServers: { keep: { command: 'keep' } },
      }),
    );
    await projects.refreshProject(directory);
    expect(slowCall[3].signal.aborted).toBe(true);
    expect(keepCall[3].signal.aborted).toBe(false);
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith(slow.serverId));
    expect(register).toHaveBeenCalledTimes(3);

    // Overriding "first" must not move it behind the equivalent "second".
    // The invalid file override for "second" must not mask the project entry.
    const same = { command: 'node', args: ['shared.js'] };
    writeFileSync(
      otherConfigPath,
      JSON.stringify({ mcpServers: { first: { command: 'project' }, second: { ...same, env: {} } } }),
    );
    writeFileSync(
      join(other, '.mcp.json'),
      JSON.stringify({ mcpServers: { first: { command: 'file' }, second: { command: 'bad', cwd: 123 } } }),
    );
    writeFileSync(
      new Storage(other).getWorkspaceLocalSettingsPath(),
      JSON.stringify({ mcpServers: { first: same } }),
    );
    await projects.load([other]);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(4));
    const view = await projects.list([other]);
    expect(view.invalidEntries).toMatchObject([{ configKey: 'second' }]);
    expect(view.servers).toMatchObject([
      { source: 'project', configKey: 'first', shadowedBy: 'local' },
      { source: 'project', configKey: 'second' },
      { source: 'project-file', configKey: 'first', shadowedBy: 'local' },
      { source: 'local', configKey: 'first' },
    ]);
    const first = view.servers[3]!;
    const session = await loadCliConfig(
      settings.resolve({ projectPath: other, headless: true }),
      'shared-mcp-order',
      { inputFormat: 'stream-json' } as CliArgs,
      { cwd: other, startupMode: 'sdk', trustedFolder: true, permissionManager: createTestPermissionManager() },
    );
    try {
      for (const configs of [session.getDiskMcpServers()!, refreshMcpServersFromDisk(session, other).approved]) {
        expect(configs).toMatchObject({
          first: { ...same, scope: 'local' },
          second: { ...same, scope: 'project' },
        });
        const [winner] = manager.filterDuplicateStdioMcpServers(
          Object.entries(configs).map(([name, config]) => createMcpRegistration(name, config, { cwd: other })),
        );
        expect(winner!.key.name).toBe('first');
        expect(register.mock.calls[3]![1][0]!.key).toEqual(winner!.key);
      }
    } finally {
      await session.dispose();
    }
    // A targeted reload must keep the first declaration as the stdio winner.
    const reload = await projects.prepareReload([first.serverId]);
    await reload.applying;
    expect(reload.diff.unchanged).toEqual([first.serverId]);
    expect(register).toHaveBeenCalledTimes(4);
    expect(reconnect).toHaveBeenCalledWith(expect.objectContaining({ name: 'first' }), false);
  } finally {
    await projects.dispose();
  }

  await expect(projects.list([directory])).rejects.toMatchObject({
    code: 'MCP_UNAVAILABLE',
  });
  await expect(projects.get('0000000000000000')).rejects.toMatchObject({
    code: 'MCP_UNAVAILABLE',
  });
  await settings.dispose();
  rmSync(root, { recursive: true, force: true });
});

it('routes project MCP edits to the source named by server_id', async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'project-mcp-sources-')),
  );
  const directory = join(root, 'workspace');
  const storage = new Storage(directory);
  const paths = {
    project: storage.getWorkspaceSettingsPath(),
    'project-file': join(directory, '.mcp.json'),
    local: storage.getWorkspaceLocalSettingsPath(),
  } as const;
  const servers = (path: string) =>
    JSON.parse(readFileSync(path, 'utf8')).mcpServers;
  mkdirSync(dirname(paths.project), { recursive: true });
  mkdirSync(join(root, 'user'));
  for (const [source, path] of Object.entries(paths)) {
    const same = { command: source, disabled: source === 'project-file' };
    writeFileSync(path, JSON.stringify({ mcpServers: { same } }));
  }
  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: join(root, 'user'),
    projectConfigDirName: basename(dirname(paths.project)),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });
  const manager = {
    createManagementGate: () => new McpSettingsGate(),
    filterDuplicateStdioMcpServers: (entries: unknown[]) => entries,
    getClient: () => undefined,
    validateServerConfig: () => {},
  } as unknown as McpManager;
  const projects = new ProjectPoolSync(
    { getMcpManager: () => manager, hasCredentials: async () => false },
    () => settings,
  );
  const read = () => projects.readForEdit(directory);
  const apply = (
    items: Parameters<typeof applyProjectMcpServers>[1]['items'],
    view = read(),
  ) =>
    applyProjectMcpServers(view, {
      expectedVersion: view.configVersion,
      items,
    });
  try {
    const listed = await projects.list([directory]);
    const id = (source: keyof typeof paths) =>
      listed.servers.find((server) => server.source === source)!.serverId;
    const update = {
      op: 'update',
      serverId: id('local'),
      mode: 'replace',
      config: { command: 'local-updated' },
    } as const;
    const validated = validateProjectMcpServers(read(), [update]);
    expect(validated.configVersion).toBe(listed.configs[0]!.configVersion);
    expect(validated.items[0]?.warnings).toBeUndefined();
    const edited = apply([update]);
    expect(edited.configVersion).not.toBe(validated.configVersion);
    expect(edited.configVersion).toBe(read().configVersion);
    const enable = {
      op: 'set_enabled',
      serverId: id('project-file'),
      enabled: true,
    } as const;
    const remove = { op: 'delete', serverId: id('local') } as const;
    expect(() => apply([enable, remove])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
    expect(read().configVersion).toBe(edited.configVersion);
    apply([enable]);
    expect(servers(paths['project-file']).same).toEqual({
      command: 'project-file',
    });

    // Key-only requests still target settings.json, even when a local entry wins.
    apply([{ op: 'delete', configKey: 'same' }]);
    expect(servers(paths.project)).not.toHaveProperty('same');
    expect(servers(paths.local).same).toEqual({ command: 'local-updated' });

    // An external edit to another source invalidates the in-flight write.
    const stale = read();
    writeFileSync(paths['project-file'], '{"mcpServers":{}}');
    expect(() => apply([remove], stale)).toThrow(
      expect.objectContaining({ code: 'VERSION_CONFLICT' }),
    );
    apply([remove]);
    expect(servers(paths.local)).not.toHaveProperty('same');

    rmSync(paths['project-file']);
    symlinkSync(paths.local, paths['project-file']);
    writeFileSync(paths.local, '{"mcpServers":{"same":{"command":"target"}}}');
    const linked = await projects.list([directory]);
    expect(
      linked.servers.find((s) => s.source === 'project-file')?.writable,
    ).toBe(false);
    expect(() => apply([enable])).toThrow(
      expect.objectContaining({ code: 'INVALID_DIRECTORY' }),
    );
  } finally {
    await projects.dispose();
    await settings.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

it('supports project OAuth start, complete with load_project reconnect, cancel, clear, and config-change invalidation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-mcp-auth-')));
  const directory = join(root, 'workspace');
  const storage = new Storage(directory);
  const configDir = dirname(storage.getWorkspaceSettingsPath());
  const userDir = join(root, 'user');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(userDir);
  writeFileSync(
    storage.getWorkspaceSettingsPath(),
    JSON.stringify({
      mcpServers: {
        remote: { url: 'https://mcp.example.com/a', oauth: { scopes: ['repo'] } },
        shadowed: { url: 'https://mcp.example.com/shadowed-low' },
      },
    }),
  );
  writeFileSync(
    join(directory, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        shadowed: { url: 'https://mcp.example.com/shadowed-high' },
      },
    }),
  );

  const settings = new SettingsService();
  settings.initialize({
    userConfigDir: userDir,
    projectConfigDirName: basename(configDir),
  });
  createCliSettingsService({ service: settings, environmentPolicy: 'session' });

  let resolveLoadGate!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    resolveLoadGate = resolve;
  });
  const pooled = new Map<string, Record<string, () => unknown>>();
  const reconnectCalls: boolean[] = [];
  const savedCredentials = new Set<string>();
  const register = vi.fn(
    async (_owner: string, entries: readonly McpServerRegistration[]) => {
      await loadGate;
      for (const entry of entries) {
        pooled.set(mcpServerKeyId(entry.key), {
          getStatus: () => MCPServerStatus.AUTH_REQUIRED,
        });
      }
    },
  );
  const reconnect = vi.fn(
    async (key: McpServerKey, allowAuth?: boolean) => {
      reconnectCalls.push(Boolean(allowAuth));
      if (pooled.has(mcpServerKeyId(key))) {
        pooled.set(mcpServerKeyId(key), {
          getStatus: () => MCPServerStatus.CONNECTED,
          getDiscoveredTools: () => [],
          getDiscoveredResources: () => [],
          getDiscoveredPrompts: () => [],
        });
      }
    },
  );
  const manager = {
    createManagementGate: () => new McpSettingsGate(),
    filterDuplicateStdioMcpServers: (entries: unknown[]) => entries,
    getClient: (key: McpServerKey) => pooled.get(mcpServerKeyId(key)),
    validateServerConfig: () => {},
    registerMcpServers: register,
    unregisterMcpServers: async () => {},
    unregisterSession: async () => {},
    reconnect,
  } as unknown as McpManager;

  const refs: { projects?: ProjectPoolSync; auth?: DaemonMcpAuthorization } =
    {};
  const context: DaemonMcpContext = {
    getMcpManager: () => manager,
    readUserSettings: () =>
      settings.resolve({
        projectPath: directory,
        headless: true,
        loadEnvironment: false,
        runOnResolved: false,
      }),
    hasCredentials: async (name) => savedCredentials.has(name),
    deleteCredentials: async (name) => savedCredentials.delete(name),
    deleteCredentialsIfToken: async (name) => {
      savedCredentials.delete(name);
    },
    userRegistrations: () => [],
    syncPool: async () => {},
    resolveProject: (serverId, opts) => refs.projects!.resolve(serverId, opts),
  };
  const projects = new ProjectPoolSync(
    context,
    () => settings,
    (key) => refs.auth?.invalidate(key),
  );
  const auth = new DaemonMcpAuthorization(context, {
    createProvider: () => ({
      authenticate: async (
        name: string,
        _config: MCPOAuthConfig,
        _serverUrl?: string,
        options?: { flowId?: string; beforeTokenCommit?: () => void },
      ): Promise<OAuthToken> => {
        const opener = getMcpOAuthBrowserOpener();
        if (!opener) throw new Error('missing opener');
        const result = await opener(`https://auth.example.com/${name}`, {
          serverName: name,
          flowId: options?.flowId,
          state: 's',
        });
        if (!result || !('callbackUrl' in result)) {
          throw new Error('expected callback');
        }
        const parsed = new URL(result.callbackUrl);
        if (parsed.searchParams.get('error')) {
          throw new Error(parsed.searchParams.get('error')!);
        }
        options?.beforeTokenCommit?.();
        savedCredentials.add(name);
        return { accessToken: 'tok-project', tokenType: 'Bearer' };
      },
    }),
  });
  refs.projects = projects;
  refs.auth = auth;

  try {
    const listed = await projects.list([directory]);
    const remote = listed.servers.find(
      (s) => s.configKey === 'remote' && s.source === 'project',
    )!;
    const shadowedLow = listed.servers.find(
      (s) => s.configKey === 'shadowed' && s.shadowed,
    )!;

    await expect(
      auth.authenticate(shadowedLow.serverId, {
        redirectUri: 'http://127.0.0.1/cb',
      }),
    ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    await projects.load([directory]);
    await projects.prepareOperation(remote.serverId);
    const start = await auth.authenticate(remote.serverId, {
      redirectUri: 'http://127.0.0.1/cb',
    });
    expect(start.requiresUserAction).toBe(true);
    expect(start.authUrl).toContain('remote');

    // Complete while load_project background registration is still finishing.
    const completing = auth.submitCallback(
      remote.serverId,
      'http://127.0.0.1/cb?code=abc',
    );
    resolveLoadGate();
    const completed = await completing;
    expect(reconnect).toHaveBeenCalledOnce();
    expect(reconnectCalls).toEqual([false]);
    expect(completed).toMatchObject({
      serverId: remote.serverId,
      projectDirectory: directory,
      configPath: storage.getWorkspaceSettingsPath(),
      status: MCPServerStatus.CONNECTED,
      hasCredentials: true,
    });

    const cleared = await auth.clear(remote.serverId);
    expect(cleared.credentialsDeleted).toBe(true);
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(cleared.server.hasCredentials).toBe(false);

    // Config URL edit mid-flow invalidates stale callback instead of committing to old endpoint.
    await auth.authenticate(remote.serverId, {
      redirectUri: 'http://127.0.0.1/cb',
    });
    writeFileSync(
      storage.getWorkspaceSettingsPath(),
      JSON.stringify({
        mcpServers: {
          remote: { url: 'https://mcp.example.com/b', oauth: { scopes: ['repo'] } },
          shadowed: { url: 'https://mcp.example.com/shadowed-low' },
        },
      }),
    );
    await expect(
      auth.submitCallback(remote.serverId, 'http://127.0.0.1/cb?code=stale'),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    // Start new flow against updated endpoint, then cancel it cleanly.
    const restarted = await auth.authenticate(remote.serverId, {
      redirectUri: 'http://127.0.0.1/cb',
    });
    expect(restarted.requiresUserAction).toBe(true);
    expect(auth.cancel(remote.serverId)).toEqual({ cancelled: true });
  } finally {
    auth.dispose();
    await projects.dispose();
    await settings.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
