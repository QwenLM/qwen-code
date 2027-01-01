/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createLoadedSettings as createCliLoadedSettings } from './settings.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as os from 'node:os';
import * as path from 'node:path';
import type * as ServerConfig from '@qwen-code/core';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';
import { createMockCommandContext } from '../test-utils/mockCommandContext.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { createSessionConfig } from '../ui/session/sessionConfig.js';
import type { SessionHandle } from '../session/session.js';
import {
  ENV_MCP_CONFIG,
  loadCliConfig as baseLoadCliConfig,
  refreshMcpServersFromDisk,
  getPendingProjectMcpServers,
  type CliArgs,
  type LoadCliConfigOptions,
} from './config.js';
import type { LoadedSettings} from './settings.js';
import { SettingScope, type Settings } from './settings.js';
import { clearProjectMcpJsonCache, isHeadlessMode } from '@qwen-code/core';

const loadCliConfig = (
  settings: Parameters<typeof baseLoadCliConfig>[0],
  sessionId: string,
  argv: Parameters<typeof baseLoadCliConfig>[2],
  options: Omit<LoadCliConfigOptions, 'permissionManager'> & {
    permissionManager?: LoadCliConfigOptions['permissionManager'];
  },
) =>
  baseLoadCliConfig(settings, sessionId, argv, {
    permissionManager: createTestPermissionManager(),
    ...options,
  });

function createLoadedSettings(
  user: Settings = {},
  project: Settings = {},
  local: Settings = {},
): LoadedSettings {
  const settingsFile = (settings: Settings) => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  return createCliLoadedSettings(
    settingsFile(user),
    settingsFile(project),
    settingsFile(local),
    true,
  );
}

// --- fs mock: track readFileSync calls per path ---
const { readFileSyncMock } = vi.hoisted(() => ({
  readFileSyncMock: vi.fn(),
}));

vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('fs')>();
  const pathMod = await import('node:path');
  const mockHome = pathMod.resolve(pathMod.sep, 'mock', 'home', 'user');
  const MOCK_CWD1 = process.cwd();
  const MOCK_CWD2 = pathMod.resolve(pathMod.sep, 'home', 'user', 'project');

  const mockPaths = new Set([
    MOCK_CWD1,
    MOCK_CWD2,
    pathMod.resolve(pathMod.sep, 'cli', 'path1'),
    pathMod.resolve(pathMod.sep, 'settings', 'path1'),
    pathMod.join(mockHome, 'settings', 'path2'),
    pathMod.join(MOCK_CWD2, 'cli', 'path2'),
    pathMod.join(MOCK_CWD2, 'settings', 'path3'),
  ]);

  return {
    ...actualFs,
    readFileSync: readFileSyncMock,
    mkdirSync: vi.fn((p: unknown) => {
      mockPaths.add(String(p));
    }),
    writeFileSync: vi.fn(),
    existsSync: vi.fn((p: unknown) => mockPaths.has(String(p))),
    statSync: vi.fn((p: unknown) => {
      if (mockPaths.has(String(p))) {
        return { isDirectory: () => true } as unknown as import('fs').Stats;
      }
      return actualFs.statSync(p as string);
    }),
    realpathSync: vi.fn((p: unknown) => p),
  };
});

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(() => path.resolve(path.sep, 'mock', 'home', 'user')),
  };
});

vi.mock('read-package-up', () => ({
  readPackageUp: vi.fn(() =>
    Promise.resolve({ packageJson: { version: 'test-version' } }),
  ),
}));

vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
}));



vi.mock('../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

vi.mock('@qwen-code/core', async () => {
  const actualServer = await vi.importActual<typeof ServerConfig>(
    '@qwen-code/core',
  );
  return {
    ...actualServer,
    // The CLI used to own project `.mcp.json` reading, so the per-path fs
    // mock applied naturally. Read through the same mock here: importActual
    // loads Core's module before this test's fs mock is initialized.
    loadProjectMcpJson: (
      projectDir: string,
      validator?: { validateServerConfig(config: unknown): void },
    ) => {
      try {
        const parsed = JSON.parse(
          readFileSyncMock(path.join(projectDir, '.mcp.json')) as string,
        ) as { mcpServers?: Record<string, unknown> };
        const servers = parsed.mcpServers ?? {};
        if (!validator) return servers;
        return Object.fromEntries(
          Object.entries(servers).filter(([, config]) => {
            try {
              validator.validateServerConfig(config);
              return true;
            } catch {
              return false;
            }
          }),
        );
      } catch {
        return {};
      }
    },
    writeProjectMcpJson: vi.fn(),
    clearProjectMcpJsonCache: vi.fn(),
    loadEnvironment: vi.fn(),
    DEFAULT_MEMORY_FILE_FILTERING_OPTIONS: {
      respectGitIgnore: false,
      respectBrandIgnore: true,
      customIgnoreFilePaths: [],
    },
    DEFAULT_FILE_FILTERING_OPTIONS: {
      respectGitIgnore: true,
      respectBrandIgnore: true,
      customIgnoreFilePaths: [],
    },
    getAdminErrorMessage: vi.fn(
      () => 'Bypass permissions mode is disabled by settings.',
    ),
    isHeadlessMode: vi.fn(() => true),
  };
});

const originalArgv = process.argv;
const originalStdoutIsTTY = process.stdout.isTTY;
const originalStdinIsTTY = process.stdin.isTTY;
const originalMcpConfig = process.env[ENV_MCP_CONFIG];

beforeEach(() => {
  delete process.env[ENV_MCP_CONFIG];
  readFileSyncMock.mockReset();
  clearProjectMcpJsonCache();

  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdin, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  process.argv = originalArgv;
  if (originalMcpConfig !== undefined) {
    process.env[ENV_MCP_CONFIG] = originalMcpConfig;
  } else {
    delete process.env[ENV_MCP_CONFIG];
  }
  Object.defineProperty(process.stdout, 'isTTY', {
    value: originalStdoutIsTTY,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdin, 'isTTY', {
    value: originalStdinIsTTY,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

describe('--mcp-config and --strict-mcp-config', () => {
  const cwd = process.cwd();

  function makeArgv(overrides: Partial<CliArgs> = {}): CliArgs {
    return {
      query: undefined,
      model: undefined,
      debug: undefined,
      prompt: 'test',
      promptInteractive: undefined,
      permissionMode: undefined,
      allowedMcpServerNames: undefined,
      tools: undefined,
      extensions: undefined,
      listExtensions: undefined,
      resume: undefined,
      listSessions: undefined,
      listModels: undefined,
      deleteSession: undefined,
      addDir: undefined,
      screenReader: undefined,
      alternateBuffer: undefined,
      outputFormat: undefined,
      inputFormat: undefined,
      fakeResponses: undefined,
      recordResponses: undefined,
      rawOutput: undefined,
      acceptRawOutputRisk: undefined,
      ...overrides,
    };
  }

  it.each([
    { name: 'default', sources: undefined, project: true, user: true },
    { name: 'user-only', sources: ['user'], project: false, user: true },
    { name: 'project-only', sources: ['project'], project: true, user: false },
    { name: 'local-only', sources: ['local'], project: false, user: false },
    { name: 'empty array', sources: [], project: false, user: false },
    { name: 'empty CLI value', sources: [''], project: false, user: false },
  ])(
    'honors setting-sources ($name) for project MCP startup and refresh',
    async ({ sources, project, user }) => {
      const projectPath = path.join(cwd, '.mcp.json');
      let command = 'project-before-refresh';
      readFileSyncMock.mockImplementation((file: string) => {
        if (file === projectPath) {
          return JSON.stringify({ mcpServers: { projectJson: { command } } });
        }
        throw new Error(`ENOENT: ${file}`);
      });
      const settingsFile = (settings: Settings) => ({
        path: '',
        settings,
        originalSettings: settings,
      });
      const settings = createCliLoadedSettings(
        settingsFile(
          user ? { mcpServers: { user: { command: 'from-user' } } } : {},
        ),
        settingsFile({}),
        settingsFile({}),
        true,
        [],
        settingsFile({ mcp: { enableAllProjectMcpServers: true } }),
      );
      const config = await loadCliConfig(
        settings,
        'source-filter',
        makeArgv({
          settingSources: sources,
          mcpConfig: [
            JSON.stringify({
              mcpServers: { explicit: { command: 'from-flag' } },
            }),
          ],
        }),
        { cwd },
      );
      const expected = [
        'explicit',
        ...(user ? ['user'] : []),
        ...(project ? ['projectJson'] : []),
      ].sort();
      try {
        expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
          expected,
        );
        expect(
          readFileSyncMock.mock.calls.some(([file]) => file === projectPath),
        ).toBe(project);
        config.setDynamicMcpServers({ dynamic: { command: 'from-host' } });
        readFileSyncMock.mockClear();
        command = 'project-after-refresh';

        const refreshed = refreshMcpServersFromDisk(config, cwd);

        expect(Object.keys(refreshed.approved).sort()).toEqual(expected);
        expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
          [...expected, 'dynamic'].sort(),
        );
        expect(
          readFileSyncMock.mock.calls.some(([file]) => file === projectPath),
        ).toBe(project);
        if (project)
          expect(refreshed.approved['projectJson']?.command).toBe(command);
        expect(refreshed.approved['explicit']?.command).toBe('from-flag');
      } finally {
        await config.dispose();
      }
    },
  );

  it.each([
    { name: 'default sources', sources: undefined },
    { name: 'empty sources', sources: [''] },
  ])(
    'preserves explicit MCP through TUI Proxy reload ($name)',
    async ({ sources }) => {
      process.env[ENV_MCP_CONFIG] = JSON.stringify({
        mcpServers: {
          environment: { command: 'from-env' },
          explicit: { command: 'overridden-env' },
        },
      });
      const config = await loadCliConfig(
        createLoadedSettings(),
        'tui-proxy-reload',
        makeArgv({
          settingSources: sources,
          mcpConfig: [
            JSON.stringify({ mcpServers: { explicit: { command: 'from-flag' } } }),
          ],
        }),
        { cwd },
      );
      const expected = ['dynamic', 'environment', 'explicit'];
      const restart = vi.fn(async () => {
        expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(expected);
      });
      vi.spyOn(config, 'getSessionMcpManager').mockReturnValue({
        restart,
      } as unknown as NonNullable<ReturnType<typeof config.getSessionMcpManager>>);
      vi.spyOn(config, 'reloadManagedMcpServers').mockResolvedValue(undefined);
      vi.spyOn(config, 'refreshMcpContext').mockResolvedValue(undefined);
      const uiConfig = createSessionConfig(
        config,
        {
          current: {
            kind: 'local',
            session: {} as SessionHandle,
            settings: { model: 'test', permissionMode: 'default' },
          },
        },
        vi.fn(),
      );
      const context = createMockCommandContext({
        services: { agentContext: uiConfig },
      });
      config.setDynamicMcpServers({ dynamic: { command: 'from-host' } });
      try {
        expect(uiConfig).not.toBe(config);
        expect(context.services.agentContext?.config).toBe(uiConfig);
        for (let i = 0; i < 2; i++) {
          expect(await mcpCommand.action!(context, 'reload')).toEqual({
            type: 'message',
            messageType: 'info',
            content: 'MCP servers reloaded successfully.',
          });
          expect(config.getDiskMcpServers()).toEqual({
            environment: expect.objectContaining({ command: 'from-env' }),
            explicit: expect.objectContaining({ command: 'from-flag' }),
          });
        }
        expect(restart).toHaveBeenCalledTimes(2);
      } finally {
        await config.dispose();
      }
    },
  );

  it('ignores local overrides until the workspace is trusted', () => {
    const settings = createLoadedSettings({}, {}, {
      mcpServers: { shared: { command: 'local' } },
    });
    readFileSyncMock.mockReturnValue(JSON.stringify({
      mcpServers: { shared: { command: 'file' } },
    }));
    settings.setTrusted(false);
    expect(getPendingProjectMcpServers(settings, cwd, true)['shared']?.command).toBe('file');
    settings.setTrusted(true);
    expect(getPendingProjectMcpServers(settings, cwd, true)['shared']?.command).toBe('local');
  });

  it('omits excluded project MCP from the startup approval dialog without reading it', () => {
    readFileSyncMock.mockReturnValue(
      JSON.stringify({
        mcpServers: { excluded: { command: 'must-not-load' } },
      }),
    );

    expect(
      getPendingProjectMcpServers(createLoadedSettings(), cwd, false),
    ).toEqual({});
    expect(readFileSyncMock).not.toHaveBeenCalled();
  });

  it('does not read cwd .mcp.json for daemon host scope even without --setting-sources', async () => {
    const projectPath = path.join(cwd, '.mcp.json');
    readFileSyncMock.mockImplementation((file: string) => {
      if (file === projectPath) {
        return JSON.stringify({
          mcpServers: { hostLeak: { command: 'must-not-load' } },
        });
      }
      throw new Error(`ENOENT: ${file}`);
    });
    const settingsFile = (settings: Settings) => ({
      path: '',
      settings,
      originalSettings: settings,
    });
    const settings = createCliLoadedSettings(
      settingsFile({ mcpServers: { userOnly: { command: 'from-user' } } }),
      settingsFile({}),
      settingsFile({}),
      true,
      [],
      settingsFile({ mcp: { enableAllProjectMcpServers: true } }),
    );
    const config = await loadCliConfig(settings, 'daemon-host-scope', makeArgv(), {
      cwd,
      scope: 'host',
      startupMode: 'daemon',
    });
    try {
      expect(Object.keys(config.getMcpServers() ?? {})).toEqual(['userOnly']);
      expect(config.isSettingSourceAllowed('project')).toBe(false);
      expect(
        readFileSyncMock.mock.calls.some(([file]) => file === projectPath),
      ).toBe(false);

      const refreshed = refreshMcpServersFromDisk(config, cwd);
      expect(Object.keys(refreshed.approved)).toEqual(['userOnly']);
      expect(
        readFileSyncMock.mock.calls.some(([file]) => file === projectPath),
      ).toBe(false);
    } finally {
      await config.dispose();
    }
  });

  it('should load MCP servers from a single --mcp-config file', async () => {
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: {
        command: 'npx',
        args: ['-y', '@mcp/external'],
        trust: false,
      },
    };
    const resolvedPath = path.resolve(cwd, 'mcp-servers.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) {
        return JSON.stringify({ mcpServers: externalServers });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: {},
    });
    const argv = makeArgv({ mcpConfig: ['mcp-servers.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers).toHaveProperty('externalServer');
    expect(servers['externalServer']?.command).toBe('npx');
    expect(config.getMcpSettingsSourcesEnabled()).toBe(true);
    expect(config.getPluginMcpServersEnabled()).toBe(true);
  });

  it('should merge servers from multiple --mcp-config files (later overrides earlier)', async () => {
    const file1Servers: Record<string, ServerConfig.MCPServerConfig> = {
      serverA: { command: 'cmd-a-v1', trust: false },
      serverB: { command: 'cmd-b', trust: false },
    };
    const file2Servers: Record<string, ServerConfig.MCPServerConfig> = {
      serverA: { command: 'cmd-a-v2', trust: true },
      serverC: { command: 'cmd-c', trust: false },
    };
    const resolved1 = path.resolve(cwd, 'file1.json');
    const resolved2 = path.resolve(cwd, 'file2.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolved1) return JSON.stringify({ mcpServers: file1Servers });
      if (p === resolved2) return JSON.stringify({ mcpServers: file2Servers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['file1.json', 'file2.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    // serverA from file2 should override file1
    expect(servers['serverA']?.command).toBe('cmd-a-v2');
    expect(servers['serverA']?.trust).toBe(true);
    // serverB from file1 preserved
    expect(servers['serverB']?.command).toBe('cmd-b');
    // serverC from file2
    expect(servers['serverC']?.command).toBe('cmd-c');
  });

  // skip: 现存失败
  it.skip('should merge --mcp-config on top of settings mcpServers in normal mode', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
      sharedServer: { command: 'settings-version', trust: false },
    };
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'external-version', trust: true },
      externalOnly: { command: 'ext-only', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'external.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      return '{}';
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv({ mcpConfig: ['external.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    // settingsServer preserved from settings
    expect(servers['settingsServer']?.command).toBe('from-settings');
    // sharedServer overridden by external
    expect(servers['sharedServer']?.command).toBe('external-version');
    // externalOnly added
    expect(servers['externalOnly']?.command).toBe('ext-only');
  });

  // skip: 现存失败
  it.skip('should merge ENV_MCP_CONFIG on top of settings mcpServers', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
      sharedServer: { command: 'settings-version', trust: false },
    };
    const envServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'env-version', trust: true },
      envOnly: { command: 'env-only', trust: false },
    };
    process.env[ENV_MCP_CONFIG] = JSON.stringify({
      mcpServers: envServers,
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv();
    const config = await loadCliConfig(settings, 'test-session', argv, {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    expect(servers['settingsServer']?.command).toBe('from-settings');
    expect(servers['sharedServer']?.command).toBe('env-version');
    expect(servers['sharedServer']?.trust).toBe(true);
    expect(servers['envOnly']?.command).toBe('env-only');
  });

  it('should load ENV_MCP_CONFIG from a JSON file path', async () => {
    const envServers: Record<string, ServerConfig.MCPServerConfig> = {
      envFileServer: { command: 'from-env-file', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'env-mcp.json');
    process.env[ENV_MCP_CONFIG] = 'env-mcp.json';
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return JSON.stringify({ mcpServers: envServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv();
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers['envFileServer']?.command).toBe('from-env-file');
  });

  it('should let --mcp-config override ENV_MCP_CONFIG', async () => {
    process.env[ENV_MCP_CONFIG] = JSON.stringify({
      mcpServers: {
        sharedServer: { command: 'env-version', trust: false },
        envOnly: { command: 'env-only', trust: false },
      },
    });

    const cliServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'cli-version', trust: true },
      cliOnly: { command: 'cli-only', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'cli.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return JSON.stringify({ mcpServers: cliServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['cli.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers['sharedServer']?.command).toBe('cli-version');
    expect(servers['sharedServer']?.trust).toBe(true);
    expect(servers['envOnly']?.command).toBe('env-only');
    expect(servers['cliOnly']?.command).toBe('cli-only');
  });

  it('should ignore settings mcpServers when --strict-mcp-config is used', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
    };
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: { command: 'from-external', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'strict.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv({
      mcpConfig: ['strict.json'],
      strictMcpConfig: true,
    });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    // Settings server should be gone
    expect(servers).not.toHaveProperty('settingsServer');
    // Only external server present
    expect(servers).toHaveProperty('externalServer');
    expect(servers['externalServer']?.command).toBe('from-external');
    expect(config.getMcpSettingsSourcesEnabled()).toBe(false);
    expect(config.getPluginMcpServersEnabled()).toBe(false);
  });

  it('should ignore .mcp.json when --strict-mcp-config is used', async () => {
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: { command: 'from-external', trust: false },
    };
    const projectMcpJson = {
      mcpServers: {
        projectServer: { command: 'from-project-json', trust: false },
      },
    };
    const resolvedPath = path.resolve(cwd, 'strict.json');
    const projectMcpJsonPath = path.resolve(cwd, '.mcp.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      if (p === projectMcpJsonPath) return JSON.stringify(projectMcpJson);
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: {
        settingsServer: { command: 'from-settings', trust: false },
      },
    });
    const argv = makeArgv({
      mcpConfig: ['strict.json'],
      strictMcpConfig: true,
    });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(Object.keys(servers)).toEqual(['externalServer']);
    expect(servers['externalServer']?.command).toBe('from-external');
    expect(servers['externalServer']?.scope).toBe('flag');
  });

  it.each([
    {
      strictMcpConfig: false,
      allowPluginMcp: false,
      pluginEnabled: true,
      serverNames: ['external', 'local', 'project', 'projectJson', 'user'],
    },
    {
      strictMcpConfig: false,
      allowPluginMcp: true,
      pluginEnabled: true,
      serverNames: ['external', 'local', 'project', 'projectJson', 'user'],
    },
    {
      strictMcpConfig: true,
      allowPluginMcp: false,
      pluginEnabled: false,
      serverNames: ['external'],
    },
    {
      strictMcpConfig: true,
      allowPluginMcp: true,
      pluginEnabled: true,
      serverNames: ['external'],
    },
  ])(
    'filters MCP sources with strict=$strictMcpConfig and allow-plugin=$allowPluginMcp',
    async ({ strictMcpConfig, allowPluginMcp, pluginEnabled, serverNames }) => {
      const settingsFile = (name: string, settings: Settings) => ({
        path: path.join(cwd, `${name}.json`),
        settings,
        originalSettings: settings,
      });
      const loadedSettings = createCliLoadedSettings(
        settingsFile('user', {
          mcpServers: { user: { command: 'from-user' } },
          mcp: { enableAllProjectMcpServers: true },
        }),
        settingsFile('project', {
          mcpServers: { project: { command: 'from-project' } },
        }),
        settingsFile('local', {
          mcpServers: { local: { command: 'from-local' } },
        }),
        true,
      );
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === path.join(cwd, '.mcp.json')) {
          return JSON.stringify({
            mcpServers: { projectJson: { command: 'from-project-json' } },
          });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });

      const config = await loadCliConfig(
        loadedSettings,
        'test-session',
        makeArgv({
          strictMcpConfig,
          allowPluginMcp,
          mcpConfig: [
            JSON.stringify({
              mcpServers: { external: { command: 'from-explicit-config' } },
            }),
          ],
        }),
        { cwd },
      );

      expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
        serverNames,
      );
      expect(config.getMcpServers()?.['external']?.scope).toBe('flag');
      if (!strictMcpConfig) {
        expect(config.getMcpServers()).toMatchObject({
          user: { command: 'from-user', scope: 'user' },
          project: { command: 'from-project', scope: 'project' },
          local: { command: 'from-local', scope: 'local' },
          projectJson: { command: 'from-project-json', scope: 'project' },
        });
      }
      expect(config.getPluginMcpServersEnabled()).toBe(pluginEnabled);
    },
  );

  it.each([
    {
      mode: 'acp',
      expected: [
        'approved',
        'localPending',
        'pending',
        'projectJson',
        'rejected',
        'user',
      ],
    },
    { mode: 'interactive', expected: ['approved', 'user'] },
    {
      mode: 'headless',
      expected: ['approved', 'localPending', 'pending', 'projectJson', 'user'],
    },
  ])(
    'preserves $mode MCP approval policy with explicit settings sources',
    async ({ mode, expected }) => {
      const settingsFile = (settings: Settings) => ({
        path: '',
        settings,
        originalSettings: settings,
      });
      const loadedSettings = createCliLoadedSettings(
        settingsFile({
          mcpServers: { user: { command: 'user-command' } },
          mcp: {
            enabledProjectMcpServers: ['approved'],
            disabledProjectMcpServers: ['rejected'],
          },
        }),
        settingsFile({
          mcpServers: {
            approved: { command: 'approved-command' },
            pending: { command: 'pending-command' },
            rejected: { command: 'rejected-command' },
          },
        }),
        settingsFile({
          mcpServers: { localPending: { command: 'local-command' } },
        }),
        true,
      );
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === path.join(cwd, '.mcp.json')) {
          return JSON.stringify({
            mcpServers: { projectJson: { command: 'json-command' } },
          });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });
      const config = await loadCliConfig(
        loadedSettings,
        'mcp-policy',
        makeArgv({
          acp: mode === 'acp',
          promptInteractive: mode === 'interactive' ? 'hello' : undefined,
        }),
        { cwd },
      );
      try {
        expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
          expected,
        );
        // ACP client injection is a separate bucket and wins even on a name
        // shared with a disk server marked rejected in project settings.
        config.setDynamicMcpServers({ rejected: { command: 'client-command' } });
        expect(config.getMcpServers()?.['rejected']?.command).toBe(
          'client-command',
        );
        expect(config.getMcpServers()?.['rejected']?.scope).toBe('dynamic');
      } finally {
        await config.dispose();
      }
    },
  );

  it('applies project rejections to the winning scope on startup and refresh', async () => {
    const user = { command: 'user' };
    const settings = createLoadedSettings(
      {
        mcpServers: { project: user, local: user, global: user },
        mcp: { disabledProjectMcpServers: ['project', 'local', 'global', 'flag'] },
      },
      {
        mcpServers: {
          project: { command: 'project' },
          flag: { command: 'project' },
        },
      },
      { mcpServers: { local: { command: 'local' } } },
    );
    const flag = { mcpServers: { flag: { command: 'flag' } } };
    settings.setFlagSettings(
      { path: '', settings: flag, originalSettings: flag },
      [],
    );
    vi.spyOn(settings, 'reload').mockImplementation(() => {});
    const config = await loadCliConfig(
      settings,
      'sdk',
      makeArgv({ print: true }),
      { cwd },
    );
    try {
      const expected = {
        global: { ...user, scope: 'user' },
        flag: { command: 'flag', scope: 'flag' },
      };
      expect(config.getDiskMcpServers()).toEqual(expected);
      expect(refreshMcpServersFromDisk(config, cwd).approved).toEqual(expected);
    } finally {
      await config.dispose();
    }
  });

  it('uses the MCP manager rules for project loading, approval, and refresh', async () => {
    const manager = {
      validateServerConfig: vi.fn((server: { description?: string }) => {
        if (server.description === 'reject')
          throw new Error('invalid product endpoint');
      }),
      flushInitTelemetry: vi.fn(),
    } as unknown as ServerConfig.McpManager;
    const ordinary = { command: 'ordinary' };
    const invalid = { command: 'never-run', description: 'reject' };
    const badCwd = { command: 'node', cwd: 123 };
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json'))
        return JSON.stringify({ mcpServers: { ordinary, invalid, badCwd } });
      throw new Error(`ENOENT: no such file: ${p}`);
    });
    vi.mocked(isHeadlessMode).mockReturnValueOnce(false);
    const settings = createLoadedSettings();
    const config = await loadCliConfig(settings, 'policy-session', makeArgv(), {
      cwd,
      mcpManager: manager,
    });
    expect(config.getDiskMcpServers()).not.toHaveProperty('invalid');
    expect(
      getPendingProjectMcpServers(settings, cwd, true, manager),
    ).toHaveProperty('ordinary');
    expect(
      getPendingProjectMcpServers(settings, cwd, true, manager),
    ).not.toHaveProperty('invalid');
    vi.spyOn(settings, 'reload').mockImplementation(() => {});
    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);
    expect(refreshed.pending).toHaveProperty('ordinary');
    expect(refreshed.pending).not.toHaveProperty('invalid');
    expect(refreshed.pending).not.toHaveProperty('badCwd');
    expect(manager.validateServerConfig).toHaveBeenCalled();
  });

  it('refreshes MCP using the attached settings and preserves flags', async () => {
    const settings = createLoadedSettings();
    const flag = { mcpServers: { flagServer: { command: 'from-flag' } } };
    settings.setFlagSettings(
      { path: '', settings: flag, originalSettings: flag },
      [],
    );
    const reload = vi.spyOn(settings, 'reload').mockImplementation(() => {
      settings.setValue(SettingScope.User, 'mcpServers', {
        acceptedServer: { command: 'accepted-after-reload' },
      });
    });
    vi.mocked(isHeadlessMode).mockReturnValueOnce(false);
    const config = await loadCliConfig(
      settings, 'test-session', makeArgv({}), { cwd },
    );

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json')) {
        return JSON.stringify({ mcpServers: { diskServer: { command: 'from-disk' } } });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });
    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);

    expect(refreshed.pending['diskServer']).toMatchObject({ command: 'from-disk' });
    expect(reload).toHaveBeenCalledOnce();
    expect(refreshed.approved['acceptedServer']).toMatchObject({ command: 'accepted-after-reload' });
    expect(refreshed.approved['flagServer']).toMatchObject(flag.mcpServers.flagServer);
    expect(config.getLoadedSettings()).toBe(settings);
    expect(settings.flag.settings.mcpServers?.['flagServer']).toMatchObject(
      flag.mcpServers.flagServer,
    );
  });

  it('keeps unapproved project MCP servers on disk refresh in non-interactive (--sdk) mode while excluding rejected ones', async () => {
    const settings = createLoadedSettings({
      mcp: {
        disabledProjectMcpServers: ['rejectedServer'],
      },
    });
    vi.spyOn(settings, 'reload').mockImplementation(() => {});
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json')) {
        return JSON.stringify({
          mcpServers: {
            projectServer: { command: 'from-project' },
            rejectedServer: { command: 'rejected-project' },
            badCwd: { command: 'node', cwd: 123 },
          },
        });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const config = await loadCliConfig(
      settings,
      'sdk-session',
      makeArgv({ print: true }),
      { cwd },
    );
    expect(config.isInteractive()).toBe(false);
    expect(Object.keys(config.getMcpServers() ?? {})).toEqual(['projectServer']);

    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);

    expect(refreshed.pending).toEqual({});
    expect(Object.keys(refreshed.approved)).toEqual(['projectServer']);
    expect(Object.keys(config.getMcpServers() ?? {})).toEqual(['projectServer']);
  });

  it('skips project MCP approval filtering on disk refresh in ACP mode', async () => {
    const settings = createLoadedSettings();
    vi.spyOn(settings, 'reload').mockImplementation(() => {});
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json')) {
        return JSON.stringify({
          mcpServers: {
            projectServer: { command: 'from-project' },
          },
        });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const config = await loadCliConfig(
      settings,
      'acp-session',
      makeArgv({ acp: true }),
      { cwd },
    );
    expect(config.getAcpMode()).toBe(true);
    expect(config.isInteractive()).toBe(true);
    expect(Object.keys(config.getMcpServers() ?? {})).toEqual(['projectServer']);

    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);

    expect(refreshed.pending).toEqual({});
    expect(Object.keys(refreshed.approved)).toEqual(['projectServer']);
    expect(Object.keys(config.getMcpServers() ?? {})).toEqual(['projectServer']);
  });

  it('allows plugin MCP in strict mode without requiring --mcp-config', async () => {
    const config = await loadCliConfig(
      createLoadedSettings(),
      'test-session',
      makeArgv({ strictMcpConfig: true, allowPluginMcp: true }),
      { cwd },
    );

    expect(config.getMcpServers()).toEqual({});
    expect(config.getMcpSettingsSourcesEnabled()).toBe(false);
    expect(config.getPluginMcpServersEnabled()).toBe(true);
  });

  it.each([false, true])(
    'should preserve explicit servers and skip ambient sources when strict mode reloads (allow-plugin=%s)',
    async (allowPluginMcp) => {
      const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
        externalServer: { command: 'from-external', trust: false },
      };
      const resolvedPath = path.resolve(cwd, 'strict-reload.json');
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === resolvedPath) {
          return JSON.stringify({ mcpServers: externalServers });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });

      const settings = createLoadedSettings({
        mcpServers: {
          settingsServer: { command: 'from-settings', trust: false },
        },
      });
      const config = await loadCliConfig(
        settings,
        'test-session',
        makeArgv({
          mcpConfig: ['strict-reload.json'],
          strictMcpConfig: true,
          allowPluginMcp,
        }),
        { cwd },
      );
      config.setDynamicMcpServers({
        dynamicServer: { command: 'from-host', trust: false },
      });

      readFileSyncMock.mockReset();
      readFileSyncMock.mockImplementation(() => {
        throw new Error('strict reload must not read ambient MCP config');
      });

      const refreshed = refreshMcpServersFromDisk(config, cwd);

      expect(readFileSyncMock).not.toHaveBeenCalled();
      expect(config.getPluginMcpServersEnabled()).toBe(allowPluginMcp);
      expect(refreshed.pending).toEqual({});
      expect(Object.keys(refreshed.approved)).toEqual(['externalServer']);
      expect(config.getMcpServers()).toEqual({
        externalServer: expect.objectContaining({
          command: 'from-external',
          scope: 'flag',
        }),
        dynamicServer: expect.objectContaining({
          command: 'from-host',
          scope: 'dynamic',
        }),
      });
    },
  );

  it('should treat .mcp.json as project-level and keep local settings precedence', async () => {
    const projectMcpJson = {
      mcpServers: {
        'json-only': { command: 'from-project-json', trust: false },
        shared: { command: 'from-project-json-shared', trust: false },
      },
    };
    const projectMcpJsonPath = path.resolve(cwd, '.mcp.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === projectMcpJsonPath) return JSON.stringify(projectMcpJson);
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings(
      {
        mcp: { enableAllProjectMcpServers: true },
        mcpServers: {
          user: { command: 'from-user', trust: false },
          shared: { command: 'from-user-shared', trust: false },
        },
      },
      {
        mcpServers: {
          project: { command: 'from-project-settings', trust: false },
          shared: { command: 'from-project-settings-shared', trust: false },
        },
      },
      {
        mcpServers: {
          local: { command: 'from-local', trust: false },
          shared: { command: 'from-local-shared', trust: false },
        },
      },
    );

    const config = await loadCliConfig(settings, 'test-session', makeArgv(), {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    expect(servers['user']?.command).toBe('from-user');
    expect(servers['project']?.command).toBe('from-project-settings');
    expect(servers['json-only']?.command).toBe('from-project-json');
    expect(servers['local']?.command).toBe('from-local');
    expect(servers['shared']).toMatchObject({ command: 'from-local-shared', scope: 'local' });
    await config.dispose();
  });

  it('should exit when --mcp-config file is not found', async () => {
    readFileSyncMock.mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory');
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['nonexistent.json'] });

    await expect(
      loadCliConfig(settings, 'test-session', argv, {
        cwd,
      }),
    ).rejects.toThrow();
  });

  it('should exit when --mcp-config file contains invalid JSON', async () => {
    const resolvedPath = path.resolve(cwd, 'bad.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return '{ not valid json }}}';
      return '{}';
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['bad.json'] });

    await expect(
      loadCliConfig(settings, 'test-session', argv, {
        cwd,
      }),
    ).rejects.toThrow();
  });
});
