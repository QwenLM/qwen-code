/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Config,
  type MCPServerConfig,
  type OAuthToken,
  ENV_FORCE_ENCRYPTED_FILE_STORAGE,
  MCPServerStatus,
  mcpServerRequiresOAuth,
  MCPOAuthTokenStorage,
  Storage,
} from '@qwen-code/core';
import {
  createMcpControlModule,
  reloadSessionMcpServers,
} from './sessionControl.js';

function controlFor(
  servers: Record<string, unknown> | undefined,
  managerServers: Record<string, unknown> | null = servers ?? null,
) {
  const config = {
    getSessionMcpManager: () =>
      managerServers === null
        ? undefined
        : {
            getMcpServers: () => managerServers,
            getServerInfo: (name: string) =>
              name === 'srv'
                ? {
                    source: 'initialize',
                    raw: { capabilities: { tools: {} } },
                  }
                : null,
            getServerTools: (name: string) =>
              name === 'srv'
                ? {
                    serverName: name,
                    tools: [
                      {
                        qualifiedName: 'mcp__srv__search',
                        definition: { name: 'search', title: 'Search' },
                      },
                    ],
                  }
                : null,
            restartServer: vi.fn(),
            storeAuthorizationToken: async (
              name: string,
              token: OAuthToken,
              serverConfig?: MCPServerConfig,
            ) => {
              if (serverConfig && Reflect.get(serverConfig, 'hostEndpoint') !== undefined) return 'host-owned';
              if (!serverConfig) return 'host-owned';
              const storage = MCPOAuthTokenStorage.forServer(
                name,
                serverConfig,
              );
              const existing = await storage.getCredentials(name);
              await storage.saveToken(
                name,
                token,
                serverConfig.oauth?.clientId ?? existing?.clientId,
                serverConfig.oauth?.tokenUrl ?? existing?.tokenUrl,
                serverConfig.httpUrl ?? serverConfig.url,
                serverConfig.oauth?.resource ?? existing?.resource,
              );
              return 'stored';
            },
            clearAuthorization: async (
              name: string,
              serverConfig?: MCPServerConfig,
            ) => {
              if (serverConfig && Reflect.get(serverConfig, 'hostEndpoint') !== undefined) return 'host-owned';
              if (serverConfig) {
                await MCPOAuthTokenStorage.forServer(
                  name,
                  serverConfig,
                ).deleteCredentials(name);
              } else {
                await MCPOAuthTokenStorage.deleteCredentialsByServerName(name);
              }
              return 'cleared';
            },
          },
    getMcpServers: () => servers,
    getSessionId: () => 'test-session',
  } as unknown as Config;
  return createMcpControlModule({
    config,
    runLogger: { log: () => {}, warn: () => {} },
  });
}

describe('managed MCP controls', () => {
  const visible = { userVisible: true, userCanDisable: true };
  function fixture(policy = visible) {
    const disabled = new Set<string>();
    const manager = {
      getMcpServers: vi.fn(() => ({
        enterprise_a: { command: 'docs' },
        ordinary: { command: 'ordinary' },
      })),
      getClientByName: vi.fn((_name: string) => ({
        getStatus: () => MCPServerStatus.CONNECTED,
        getDiscoveredResources: () => [],
        getDiscoveredPrompts: () => [],
      })),
      getLastError: vi.fn(),
      isServerEnabled: vi.fn((name: string) => !disabled.has(name)),
      canUseMcpServer: vi.fn((name: string) => !disabled.has(name)),
      getServerStatus: vi.fn(() => MCPServerStatus.CONNECTED),
      getMcpServerDenyMessage: vi.fn((): string | undefined => undefined),
      hasSdkClient: vi.fn(() => false),
      enableMcpServer: vi.fn(async (name: string) => {
        disabled.delete(name);
      }),
      disableMcpServer: vi.fn(async (name: string) => {
        if (!policy.userCanDisable) throw new Error('Required by organization');
        disabled.add(name);
      }),
      restart: vi.fn(async () => {}),
      restartServer: vi.fn(async () => {}),
    };
    const setDynamicMcpServers = vi.fn();
    const config = {
      getSessionMcpManager: () => manager,
      getManagedMcpServer: (name: string) =>
        name === 'enterprise_a' ? policy : undefined,
      getDynamicMcpServers: () => ({ keep: { command: 'keep' } }),
      setDynamicMcpServers,
      getSessionId: () => 'test-session',
      getToolRegistry: () => ({
        getToolsByServer: () => [{ name: 'echo', description: 'Shared tool' }],
      }),
    } as unknown as Config;
    return {
      manager,
      setDynamicMcpServers,
      control: createMcpControlModule({
        config,
        runLogger: { log: () => {}, warn: () => {} },
      }),
    };
  }

  it('routes enterprise session toggle to its session manager without replacing persistent sources', async () => {
    const { control, manager, setDynamicMcpServers } = fixture();
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'enterprise_a',
        enabled: false,
      }),
    ).toEqual({ ok: true });
    expect(manager.disableMcpServer).toHaveBeenCalledExactlyOnceWith(
      'enterprise_a',
    );
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'enterprise_a',
        enabled: true,
      }),
    ).toEqual({ ok: true });
    expect(manager.enableMcpServer).toHaveBeenCalledExactlyOnceWith(
      'enterprise_a',
    );
    expect(setDynamicMcpServers).not.toHaveBeenCalled();
  });

  it('projects disabled session state even while a shared client remains connected', async () => {
    const a = fixture();
    const b = fixture();
    await a.control.handle('mcp_toggle', {
      serverName: 'enterprise_a',
      enabled: false,
    });
    expect(a.manager.getClientByName('enterprise_a')?.getStatus()).toBe(
      MCPServerStatus.CONNECTED,
    );
    expect(await a.control.handle('mcp_status', {})).toMatchObject({
      response: {
        servers: expect.arrayContaining([
          expect.objectContaining({
            name: 'enterprise_a',
            status: 'disabled',
            tools: [],
          }),
        ]),
      },
    });
    expect(await b.control.handle('mcp_status', {})).toMatchObject({
      response: {
        servers: expect.arrayContaining([
          expect.objectContaining({
            name: 'enterprise_a',
            status: 'connected',
          }),
        ]),
      },
    });
    await a.control.handle('mcp_toggle', {
      serverName: 'enterprise_a',
      enabled: true,
    });
    expect(await a.control.handle('mcp_status', {})).toMatchObject({
      response: {
        servers: expect.arrayContaining([
          expect.objectContaining({
            name: 'enterprise_a',
            status: 'connected',
          }),
        ]),
      },
    });
  });

  it.each(['disabled', 'blocked'] as const)(
    'does not let OAuth overwrite %s status',
    async (status) => {
      const { control, manager } = fixture();
      manager.isServerEnabled.mockReturnValue(status !== 'disabled');
      manager.canUseMcpServer.mockReturnValue(false);
      manager.getMcpServerDenyMessage.mockReturnValue(
        status === 'blocked' ? 'Excluded by settings' : undefined,
      );
      mcpServerRequiresOAuth.set('enterprise_a', true);
      try {
        expect(await control.handle('mcp_status', {})).toMatchObject({
          response: {
            servers: expect.arrayContaining([
              expect.objectContaining({
                name: 'enterprise_a',
                status,
                tools: [],
              }),
            ]),
          },
        });
      } finally {
        mcpServerRequiresOAuth.delete('enterprise_a');
      }
    },
  );

  it('keeps admitted SDK-hosted servers connected without a pooled client', async () => {
    const { control, manager } = fixture();
    manager.getMcpServers.mockReturnValue({
      enterprise_a: { type: 'sdk' },
    } as never);
    manager.hasSdkClient.mockReturnValue(true);
    manager.getServerStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
    expect(await control.handle('mcp_status', {})).toMatchObject({
      response: {
        servers: expect.arrayContaining([
          expect.objectContaining({ status: 'connected' }),
        ]),
      },
    });
    manager.canUseMcpServer.mockReturnValue(false);
    expect(await control.handle('mcp_status', {})).toMatchObject({
      response: {
        servers: expect.arrayContaining([
          expect.objectContaining({ status: 'disconnected', tools: [] }),
        ]),
      },
    });
  });

  it('returns the existing error shape when enterprise disable is locked', async () => {
    const { control } = fixture({ ...visible, userCanDisable: false });
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'enterprise_a',
        enabled: false,
      }),
    ).toEqual({ ok: false, error: 'Required by organization' });
  });

  it('omits hidden enterprise status and refuses its toggle without mutating state', async () => {
    const { control, manager } = fixture({ ...visible, userVisible: false });
    const status = await control.handle('mcp_status', {});
    expect(status).toMatchObject({
      ok: true,
      response: { servers: [{ name: 'ordinary' }] },
    });
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'enterprise_a',
        enabled: false,
      }),
    ).toMatchObject({ ok: false });
    expect(manager.disableMcpServer).not.toHaveBeenCalled();
  });

  it('toggles an ordinary server through the session manager', async () => {
    const { control, manager } = fixture();
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'ordinary',
        enabled: false,
      }),
    ).toEqual({ ok: true });
    expect(manager.disableMcpServer).toHaveBeenCalledExactlyOnceWith(
      'ordinary',
    );
    expect(
      await control.handle('mcp_toggle', {
        serverName: 'ordinary',
        enabled: true,
      }),
    ).toEqual({ ok: true });
    expect(manager.enableMcpServer).toHaveBeenCalledExactlyOnceWith(
      'ordinary',
    );
    // Session enablement must go through the session manager's reload, not a
    // bare restart that cannot restore a server skipped at initialization.
    expect(manager.restartServer).not.toHaveBeenCalled();
  });

  it('rejects an entire reserved dynamic replacement before mutating or restarting', async () => {
    const { control, manager, setDynamicMcpServers } = fixture();
    expect(
      await control.handle('mcp_set_servers', {
        servers: {
          ordinary: { command: 'new' },
          enterprise_forged: { command: 'fake' },
        },
      }),
    ).toMatchObject({ ok: false });
    expect(setDynamicMcpServers).not.toHaveBeenCalled();
    expect(manager.restart).not.toHaveBeenCalled();
  });
});

describe('mcp_inject_token', () => {
  it('refuses a server without config instead of guessing its identity', async () => {
    const control = controlFor({});

    await expect(
      control.handle('mcp_inject_token', {
        serverName: 'ghost',
        token: { accessToken: 'token' },
      }),
    ).resolves.toEqual({
      ok: false,
      error: 'unknown MCP server "ghost"',
    });
  });
});

describe('mcp_inject_token storage', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'mcp-inject-'));
    vi.stubEnv(ENV_FORCE_ENCRYPTED_FILE_STORAGE, 'false');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(directory);
    vi.spyOn(Storage, 'getMcpOAuthTokensPath').mockReturnValue(
      join(directory, 'tokens.json'),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it('persists the identity URL and configured OAuth fields', async () => {
    const config = {
      url: 'https://mcp.example.com/mcp',
      oauth: {
        enabled: true,
        clientId: 'client',
        tokenUrl: 'https://auth.example.com/token',
        resource: 'https://mcp.example.com/mcp/',
      },
    };
    const control = controlFor({ svc: config });

    await expect(
      control.handle('mcp_inject_token', {
        serverName: 'svc',
        token: { accessToken: 'A', refreshToken: 'R' },
      }),
    ).resolves.toEqual({ ok: true });

    expect(
      await MCPOAuthTokenStorage.forServer('svc', config).getCredentials('svc'),
    ).toMatchObject({
      clientId: 'client',
      tokenUrl: 'https://auth.example.com/token',
      mcpServerUrl: 'https://mcp.example.com/mcp',
      resource: 'https://mcp.example.com/mcp/',
      token: { accessToken: 'A', refreshToken: 'R' },
    });
  });

  it('keeps fields known from an earlier sign-in', async () => {
    const config = {
      url: 'https://mcp.example.com/mcp',
      oauth: { enabled: true },
    };
    await MCPOAuthTokenStorage.forServer('svc', config).saveToken(
      'svc',
      { accessToken: 'old', refreshToken: 'R0', tokenType: 'Bearer' },
      'client',
      'https://auth.example.com/token',
      'https://mcp.example.com/mcp',
      'https://mcp.example.com/mcp/',
    );
    const control = controlFor({ svc: config });

    await expect(
      control.handle('mcp_inject_token', {
        serverName: 'svc',
        token: { accessToken: 'new', refreshToken: 'R1' },
      }),
    ).resolves.toEqual({ ok: true });

    expect(
      await MCPOAuthTokenStorage.forServer('svc', config).getCredentials('svc'),
    ).toMatchObject({
      clientId: 'client',
      tokenUrl: 'https://auth.example.com/token',
      resource: 'https://mcp.example.com/mcp/',
      token: { accessToken: 'new', refreshToken: 'R1' },
    });
  });

  it('still stores the identity URL without OAuth config', async () => {
    const config = { url: 'https://mcp.example.com/mcp' };
    const control = controlFor({ svc: config });

    await expect(
      control.handle('mcp_inject_token', {
        serverName: 'svc',
        token: { accessToken: 'A' },
      }),
    ).resolves.toEqual({ ok: true });

    expect(
      await MCPOAuthTokenStorage.forServer('svc', config).getCredentials('svc'),
    ).toMatchObject({ mcpServerUrl: 'https://mcp.example.com/mcp' });
  });
});

const serverA: MCPServerConfig = { url: 'https://a.example.com/mcp' };
const serverB: MCPServerConfig = { url: 'https://b.example.com/mcp' };
const pluginServer: MCPServerConfig = {
  ...serverA,
  plugin: { id: 'review@market', name: 'review', path: '/plugin' },
};

describe('mcp_clear_auth', () => {
  let directory: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'mcp-clear-auth-'));
    vi.stubEnv(ENV_FORCE_ENCRYPTED_FILE_STORAGE, 'false');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(directory);
    vi.spyOn(Storage, 'getMcpOAuthTokensPath').mockReturnValue(
      join(directory, 'tokens.json'),
    );
    for (const [config, accessToken] of [
      [serverA, 'token-a'],
      [serverB, 'token-b'],
      [pluginServer, 'plugin-token'],
    ] as const) {
      await MCPOAuthTokenStorage.forServer('svc', config).saveToken('svc', {
        accessToken,
        tokenType: 'Bearer',
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  async function remainingTokens(): Promise<string[]> {
    const credentials = await new MCPOAuthTokenStorage().getAllCredentials();
    return [...credentials.values()]
      .map(({ token }) => token.accessToken)
      .sort();
  }

  it.each([
    ['manager missing', null],
    ['manager catalogue empty', {}],
  ] as const)('clears only the configured identity when %s', async (_name, managerServers) => {
    const control = controlFor({ svc: serverA }, managerServers);

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({ ok: true });

    expect(await remainingTokens()).toEqual(['plugin-token', 'token-b']);
  });

  it('prefers the manager entry over the Config entry', async () => {
    const control = controlFor({ svc: serverB }, { svc: serverA });

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({ ok: true });

    expect(await remainingTokens()).toEqual(['plugin-token', 'token-b']);
  });

  it('rejects brokered-server cleanup when the manager handles it', async () => {
    const control = controlFor(
      { svc: { hostEndpoint: 'https://mcp.example.com/test' } },
      {},
    );

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({
      ok: false,
      error:
        'MCP authorization for this server is owned by the host; local OAuth credentials cannot be cleared.',
    });

    expect(await remainingTokens()).toEqual([
      'plugin-token',
      'token-a',
      'token-b',
    ]);
  });

  it('clears local credentials when no manager can own the authorization', async () => {
    const control = controlFor(
      { svc: { hostEndpoint: 'https://mcp.example.com/test' } },
      null,
    );

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({ ok: true });

    expect(await remainingTokens()).toEqual([
      'plugin-token',
      'token-a',
      'token-b',
    ]);
  });

  it('retains name-wide cleanup for a genuinely unknown server', async () => {
    const control = controlFor({});

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({ ok: true });

    expect(await remainingTokens()).toEqual(['plugin-token']);
  });

  it.each([
    ['manager missing', null],
    ['manager catalogue empty', {}],
  ] as const)('handles undefined Config servers when %s', async (_name, managerServers) => {
    const control = controlFor(undefined, managerServers);

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({ ok: true });

    expect(await remainingTokens()).toEqual(['plugin-token']);
  });

  it('reports storage failure without deleting credentials', async () => {
    const control = controlFor({ svc: serverA }, {});
    vi.spyOn(MCPOAuthTokenStorage, 'forServer').mockReturnValue({
      deleteCredentials: vi.fn().mockRejectedValue(new Error('lock lost')),
    } as unknown as MCPOAuthTokenStorage);

    await expect(
      control.handle('mcp_clear_auth', { serverName: 'svc' }),
    ).resolves.toEqual({
      ok: false,
      error: 'Failed to delete credentials: lock lost',
    });

    expect(await remainingTokens()).toEqual([
      'plugin-token',
      'token-a',
      'token-b',
    ]);
  });
});

const disk = vi.hoisted(() => ({
  next: {} as Record<string, unknown>,
  pending: {} as Record<string, unknown>,
  error: undefined as Error | undefined,
}));
vi.mock('../../config/config.js', () => ({
  refreshMcpServersFromDisk: (config: { servers: unknown }) => {
    if (disk.error) throw disk.error;
    config.servers = disk.next;
    return { approved: disk.next, pending: disk.pending };
  },
}));

function setup(initial: Record<string, MCPServerConfig>) {
  const entries: Record<string, MCPServerConfig> = {};
  const sessionMcp = {
    reloadMcpServers: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    getMcpServers: () => entries,
    syncPluginsFromSnapshot: vi.fn(async () => {}),
  };
  const config = {
    servers: initial,
    getMcpServers() {
      return this.servers;
    },
    getSessionMcpManager: () => sessionMcp,
    reloadManagedMcpServers: vi.fn(async (options?: { beforeReload?: () => Promise<void>; serverNames?: string[] }) => {
      await options?.beforeReload?.();
      await sessionMcp.reloadMcpServers();
      return options?.serverNames;
    }),
    getSessionArtifactProjectRoot: () => '/work/project',
    getSessionId: () => 's1',
  };
  const module = createMcpControlModule({
    config: config as unknown as Config,
    runLogger: { log: () => {}, warn: () => {} },
  });
  return { module, sessionMcp, entries, config };
}

describe('mcp_reload', () => {
  beforeEach(() => {
    disk.pending = {};
    disk.error = undefined;
  });

  it('reports the diff and reloads without reconnecting everything', async () => {
    const { module, sessionMcp, config } = setup({
      keep: { command: 'a' },
      edit: { url: 'https://old', scope: 'user' },
      gone: { command: 'b' },
    });
    disk.next = {
      keep: { command: 'a' },
      // A different `scope` alone is not a change.
      edit: { url: 'https://new', scope: 'project' },
      fresh: { command: 'c' },
    };
    disk.pending = { unapproved: { command: 'x' } };

    const result = await module.handle('mcp_reload', {});

    expect(result).toEqual({
      ok: true,
      response: {
        added: ['fresh'],
        removed: ['gone'],
        changed: ['edit'],
        pending: ['unapproved'],
      },
    });
    expect(config.reloadManagedMcpServers).toHaveBeenCalledTimes(1);
    expect(sessionMcp.reloadMcpServers).toHaveBeenCalledTimes(1);
    expect(sessionMcp.restart).not.toHaveBeenCalled();
  });

  it('a scope-only difference is not reported as changed', async () => {
    const { module } = setup({ a: { command: 'a', scope: 'user' } });
    disk.next = { a: { command: 'a', scope: 'project' } };

    const result = await module.handle('mcp_reload', {});

    expect(result).toMatchObject({ ok: true, response: { changed: [] } });
  });

  it('syncs plugin bindings from the snapshot before re-registering', async () => {
    const { module, sessionMcp } = setup({});
    disk.next = {};
    const order: string[] = [];
    sessionMcp.syncPluginsFromSnapshot.mockImplementationOnce(async () => {
      order.push('plugins');
    });
    sessionMcp.reloadMcpServers.mockImplementationOnce(async () => {
      order.push('mcp');
    });

    await module.handle('mcp_reload', {});

    expect(sessionMcp.syncPluginsFromSnapshot).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['plugins', 'mcp']);
  });

  it('returns an error result when the reload fails', async () => {
    const { module, sessionMcp } = setup({});
    disk.error = new Error('settings.json is not valid JSON');

    const result = await module.handle('mcp_reload', {});

    expect(result).toEqual({
      ok: false,
      error: 'Failed to reload MCP servers: settings.json is not valid JSON',
    });
    expect(sessionMcp.reloadMcpServers).not.toHaveBeenCalled();
  });

  it('accepts a target that only enters the config through this reread', async () => {
    const { module, sessionMcp } = setup({});
    disk.next = { wechat: { command: 'node' } };

    const result = await module.handle('mcp_reload', {
      serverNames: ['wechat'],
    });

    expect(result).toEqual({
      ok: true,
      response: { added: ['wechat'], removed: [], changed: [], pending: [] },
    });
    expect(sessionMcp.reloadMcpServers).toHaveBeenCalledTimes(1);
  });

  it('accepts a plugin target bound by the snapshot sync', async () => {
    const { module, entries, sessionMcp } = setup({});
    disk.next = {};
    sessionMcp.syncPluginsFromSnapshot.mockImplementationOnce(async () => {
      entries['wechat'] = { command: 'node' };
    });

    const result = await module.handle('mcp_reload', {
      serverNames: ['wechat'],
    });

    expect(result).toMatchObject({ ok: true });
  });

  it('keeps a removed target known so the reload can report it', async () => {
    const { module } = setup({ gone: { command: 'b' } });
    disk.next = {};

    const result = await module.handle('mcp_reload', {
      serverNames: ['gone'],
    });

    expect(result).toEqual({
      ok: true,
      response: { added: [], removed: ['gone'], changed: [], pending: [] },
    });
  });

  it('still rejects a target unknown before and after the reread', async () => {
    const { module } = setup({});
    disk.next = {};

    const result = await module.handle('mcp_reload', {
      serverNames: ['ghost'],
    });

    expect(result).toEqual({
      ok: false,
      error: 'Failed to reload MCP servers: Unknown MCP server "ghost"',
    });
  });

  it('works from the Config alone, before a control module exists', async () => {
    const { sessionMcp, config } = setup({});
    disk.next = { fresh: { command: 'c' } };

    const result = await reloadSessionMcpServers(config as unknown as Config);

    expect(result).toMatchObject({ ok: true, response: { added: ['fresh'] } });
    expect(sessionMcp.reloadMcpServers).toHaveBeenCalledTimes(1);
  });
});

describe('mcp_status', () => {
  it('lists app-only tools with their _meta', async () => {
    const tool = {
      name: 'mcp__srv__show',
      description: 'show it',
      isReadOnly: true,
      _meta: { ui: { visibility: ['app'], resourceUri: 'ui://x/view' } },
    };
    const manager = {
      isServerEnabled: () => true,
      canUseMcpServer: () => true,
      getServerStatus: () => MCPServerStatus.CONNECTED,
      getMcpServers: () => ({ srv: { url: 'https://mcp.example.com/mcp' } }),
      getClientByName: () => ({
        getStatus: () => MCPServerStatus.CONNECTED,
        getLastError: () => undefined,
        getDiscoveredResources: () => [{ uri: 'ui://x/view' }],
        getDiscoveredPrompts: () => [],
      }),
      getAllDiscoveredMcpTools: () => [
        {
          serverName: 'srv',
          qualifiedName: 'mcp__srv__show',
          toolName: 'show',
          description: 'show it',
          inputSchema: {},
          tool,
          alwaysLoad: false,
          source: 'client',
        },
      ],
      getAuthorizationState: () => 'polling',
      getAuthorizationOutcome: () => undefined,
    };
    const config = {
      getSessionMcpManager: () => manager,
      getManagedMcpServer: () => undefined,
      getToolRegistry: () => undefined,
    } as unknown as Config;
    const control = createMcpControlModule({
      config,
      runLogger: { log: () => {}, warn: () => {} },
    });

    const result = await control.handle('mcp_status', {});

    expect(result).toMatchObject({
      ok: true,
      response: {
        servers: [
          {
            name: 'srv',
            authState: 'polling',
            resourceCount: 1,
            promptCount: 0,
            tools: [
              {
                name: 'mcp__srv__show',
                _meta: {
                  ui: { visibility: ['app'], resourceUri: 'ui://x/view' },
                },
              },
            ],
          },
        ],
      },
    });
  });
});

describe('mcp_status counts', () => {
  it('omits resource and prompt counts while the server is not connected', async () => {
    const getClientByName = vi.fn();
    const config = {
      getSessionMcpManager: () => ({
        isServerEnabled: () => true,
        canUseMcpServer: () => true,
        getServerStatus: () => MCPServerStatus.DISCONNECTED,
        getMcpServers: () => ({ srv: { command: 'node' } }),
        getClientByName,
        getAllDiscoveredMcpTools: () => [],
      }),
      getManagedMcpServer: () => undefined,
      getToolRegistry: () => undefined,
    } as unknown as Config;
    const control = createMcpControlModule({
      config,
      runLogger: { log: () => {}, warn: () => {} },
    });

    const result = await control.handle('mcp_status', {});

    const server = result?.ok
      ? (result.response?.['servers'] as object[])[0]
      : undefined;
    expect(server).toMatchObject({ name: 'srv' });
    expect(server).not.toHaveProperty('resourceCount');
    expect(server).not.toHaveProperty('promptCount');
    expect(getClientByName).not.toHaveBeenCalled();
  });
});

describe('mcp_add_server / mcp_remove_server', () => {
  function fixture(
    options: {
      disk?: Record<string, MCPServerConfig>;
      managedOriginalNames?: string[];
    } = {},
  ) {
    let dynamic: Record<string, MCPServerConfig> = {
      keep: { command: 'keep' },
    };
    const manager = {
      validateMcpServerConfig: vi.fn((cfg: MCPServerConfig) => {
        if (!cfg.command && !cfg.url && !cfg.httpUrl)
          throw new Error('missing transport');
      }),
      reloadMcpServers: vi.fn(async (_options: { serverNames: string[] }) => {}),
      restart: vi.fn(async () => {}),
      isServerEnabled: vi.fn(() => true),
      canUseMcpServer: vi.fn(() => true),
      getMcpServerDenyMessage: vi.fn((): string | undefined => undefined),
      hasSdkClient: vi.fn(() => false),
      getServerStatus: vi.fn(() => MCPServerStatus.CONNECTED),
      getLastError: vi.fn((): string | undefined => undefined),
      getClientByName: vi.fn(() => ({
        getDiscoveredTools: () => [{ name: 'a' }, { name: 'b' }],
      })),
    };
    const config = {
      getSessionMcpManager: () => manager,
      getDynamicMcpServers: () => dynamic,
      setDynamicMcpServers: (next: Record<string, MCPServerConfig>) => {
        dynamic = next;
      },
      getDiskMcpServers: () => options.disk,
      getManagedMcpServers: () =>
        (options.managedOriginalNames ?? []).map((originalName) => ({
          name: `enterprise_${originalName}`,
          originalName,
        })),
      getSessionId: () => 'test-session',
    } as unknown as Config;
    return {
      manager,
      dynamic: () => dynamic,
      control: createMcpControlModule({
        config,
        runLogger: { log: () => {}, warn: () => {} },
      }),
    };
  }

  it('adds one server and reloads only that name', async () => {
    const { control, manager, dynamic } = fixture({
      disk: { srv: { command: 'disk' } },
    });

    const result = await control.handle('mcp_add_server', {
      name: 'srv',
      config: { command: 'node', scope: 'user', plugin: { id: 'x' } },
    });

    expect(result).toEqual({
      ok: true,
      response: {
        name: 'srv',
        replaced: false,
        shadowedSettings: true,
        status: MCPServerStatus.CONNECTED,
        toolCount: 2,
      },
    });
    expect(Object.keys(dynamic())).toEqual(['keep', 'srv']);
    expect(dynamic()['srv']).toMatchObject({ command: 'node' });
    expect(dynamic()['srv']).not.toHaveProperty('plugin');
    expect(manager.reloadMcpServers).toHaveBeenCalledExactlyOnceWith({
      serverNames: ['srv'],
    });
    expect(manager.restart).not.toHaveBeenCalled();
  });

  it('reports a replaced server and its connect error', async () => {
    const { control, manager } = fixture();
    manager.getServerStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
    manager.getLastError.mockReturnValue('spawn ENOENT');

    expect(
      await control.handle('mcp_add_server', {
        name: 'keep',
        config: { command: 'other' },
      }),
    ).toMatchObject({
      ok: true,
      response: {
        name: 'keep',
        replaced: true,
        shadowedSettings: false,
        status: MCPServerStatus.DISCONNECTED,
        error: 'spawn ENOENT',
      },
    });
  });

  it('reports a blocked server with its policy message and no tools', async () => {
    const { control, manager } = fixture();
    manager.canUseMcpServer.mockReturnValue(false);
    manager.getMcpServerDenyMessage.mockReturnValue('Blocked by policy');

    expect(
      await control.handle('mcp_add_server', {
        name: 'srv',
        config: { command: 'node' },
      }),
    ).toMatchObject({
      ok: true,
      response: {
        name: 'srv',
        status: MCPServerStatus.BLOCKED,
        toolCount: 0,
        error: 'Blocked by policy',
      },
    });
    expect(manager.getClientByName).not.toHaveBeenCalled();
  });

  it('restores the previous entry when the add reload fails', async () => {
    const { control, manager, dynamic } = fixture();
    const before = dynamic();
    manager.reloadMcpServers.mockRejectedValue(new Error('boom'));

    expect(
      await control.handle('mcp_add_server', {
        name: 'keep',
        config: { command: 'other' },
      }),
    ).toEqual({ ok: false, error: 'Failed to add MCP server: boom' });
    expect(dynamic()).toEqual(before);
    // The failed reload plus one reload to bring the session back in line.
    expect(manager.reloadMcpServers.mock.calls).toEqual([
      [{ serverNames: ['keep'] }],
      [{ serverNames: ['keep'] }],
    ]);
    expect(
      await control.handle('mcp_add_server', {
        name: 'srv',
        config: { command: 'node' },
      }),
    ).toEqual({ ok: false, error: 'Failed to add MCP server: boom' });
    expect(dynamic()).toEqual(before);
  });

  it('keeps both servers when two adds run concurrently', async () => {
    const { control, dynamic } = fixture();

    await Promise.all([
      control.handle('mcp_add_server', { name: 'a', config: { command: 'a' } }),
      control.handle('mcp_add_server', { name: 'b', config: { command: 'b' } }),
    ]);

    expect(Object.keys(dynamic()).sort()).toEqual(['a', 'b', 'keep']);
  });

  it('rejects sdk, invalid, reserved and organization-managed names without changes', async () => {
    const { control, manager, dynamic } = fixture({
      managedOriginalNames: ['docs'],
    });

    for (const [request, error] of [
      [{ config: { command: 'x' } }, '`name` is required'],
      [
        { name: 'enterprise_x', config: { command: 'x' } },
        'The enterprise_ MCP namespace is reserved.',
      ],
      [
        { name: 'docs', config: { command: 'x' } },
        'MCP server "docs" is managed by your organization.',
      ],
      [{ name: 'srv', config: 'x' }, '`config` must be an object'],
      [
        { name: 'srv', config: { type: 'sdk' } },
        'SDK-hosted MCP servers cannot be added at runtime',
      ],
      [{ name: 'srv', config: {} }, 'missing transport'],
    ] as const) {
      expect(await control.handle('mcp_add_server', request)).toEqual({
        ok: false,
        error,
      });
    }
    expect(Object.keys(dynamic())).toEqual(['keep']);
    expect(manager.reloadMcpServers).not.toHaveBeenCalled();
  });

  it('removes one dynamic server and reloads only that name', async () => {
    const { control, manager, dynamic } = fixture({
      disk: { keep: { command: 'disk' } },
    });

    expect(await control.handle('mcp_remove_server', { name: 'keep' })).toEqual(
      {
        ok: true,
        response: { name: 'keep', removed: true, wasShadowingSettings: true },
      },
    );
    expect(dynamic()).toEqual({});
    expect(manager.reloadMcpServers).toHaveBeenCalledExactlyOnceWith({
      serverNames: ['keep'],
    });
    expect(manager.restart).not.toHaveBeenCalled();
  });

  it('reports an unknown name as not removed', async () => {
    const { control, manager } = fixture();

    expect(
      await control.handle('mcp_remove_server', { name: 'missing' }),
    ).toEqual({
      ok: true,
      response: { name: 'missing', removed: false, wasShadowingSettings: false },
    });
    expect(manager.reloadMcpServers).not.toHaveBeenCalled();
  });

  it('restores the entry when the remove reload fails', async () => {
    const { control, manager, dynamic } = fixture();
    const before = dynamic();
    manager.reloadMcpServers.mockRejectedValue(new Error('boom'));

    expect(await control.handle('mcp_remove_server', { name: 'keep' })).toEqual(
      { ok: false, error: 'Failed to remove MCP server: boom' },
    );
    expect(dynamic()).toEqual(before);
    expect(manager.reloadMcpServers).toHaveBeenCalledTimes(2);
  });
});

describe('mcp_get_server_info / mcp_get_server_tools', () => {
  it('returns the raw initialize result for a known server', async () => {
    const control = controlFor({ srv: { command: 'node' } });

    await expect(
      control.handle('mcp_get_server_info', { serverName: 'srv' }),
    ).resolves.toEqual({
      ok: true,
      response: {
        serverName: 'srv',
        info: { source: 'initialize', raw: { capabilities: { tools: {} } } },
      },
    });
  });

  it('returns full tool definitions including the raw entry', async () => {
    const control = controlFor({ srv: { command: 'node' } });

    await expect(
      control.handle('mcp_get_server_tools', { serverName: 'srv' }),
    ).resolves.toEqual({
      ok: true,
      response: {
        serverName: 'srv',
        tools: [
          {
            qualifiedName: 'mcp__srv__search',
            definition: { name: 'search', title: 'Search' },
          },
        ],
      },
    });
  });

  it('reports an unknown server instead of an empty catalog', async () => {
    const control = controlFor({ srv: { command: 'node' } });

    await expect(
      control.handle('mcp_get_server_tools', { serverName: 'ghost' }),
    ).resolves.toEqual({
      ok: false,
      error: 'Unknown MCP server "ghost"',
    });
  });

  it('requires a serverName', async () => {
    const control = controlFor({ srv: { command: 'node' } });

    await expect(control.handle('mcp_get_server_info', {})).resolves.toEqual({
      ok: false,
      error: '`serverName` is required',
    });
  });
});

describe('mcp_read_resource / mcp_call_tool', () => {
  function appTools() {
    const tools = [
      {
        serverName: 'srv',
        toolName: 'show',
        qualifiedName: 'mcp__srv__show',
        description: 'show it',
        inputSchema: {},
        alwaysLoad: false,
        source: 'client',
        tool: {
          name: 'mcp__srv__show',
          description: 'show it',
          _meta: { ui: { visibility: ['app'] } },
        },
      },
      {
        serverName: 'srv',
        toolName: 'model_only',
        qualifiedName: 'mcp__srv__model_only',
        description: 'model only',
        inputSchema: {},
        alwaysLoad: false,
        source: 'client',
        tool: {
          name: 'mcp__srv__model_only',
          description: 'model only',
          _meta: { ui: { visibility: ['model'] } },
        },
      },
    ];
    const readResource = vi.fn(async () => ({
      contents: [{ uri: 'ui://x', text: '<html/>' }],
    }));
    const listResources = vi.fn(async () => ({
      resources: [{ uri: 'report://monthly', name: 'monthly' }],
      nextCursor: 'page-2',
    }));
    const callTool = vi.fn(async () => ({
      content: [{ type: 'text', text: 'ok' }],
    }));
    const subscribeResource = vi.fn(async () => {});
    const unsubscribeResource = vi.fn(async () => {});
    const deliverSdkMcpMessage = vi.fn((name: string) => name === 'sdk-srv');
    const manager = {
      isServerEnabled: () => true,
      canUseMcpServer: () => true,
      getServerStatus: () => MCPServerStatus.CONNECTED,
      getMcpServers: () => ({ srv: { url: 'https://mcp.example.com/mcp' } }),
      getClientByName: () => ({
        getStatus: () => MCPServerStatus.CONNECTED,
        getLastError: () => undefined,
        getDiscoveredResources: () => [],
        getDiscoveredPrompts: () => [],
      }),
      getAllDiscoveredMcpTools: () => tools,
      readResource,
      listResources,
      callTool,
      subscribeResource,
      unsubscribeResource,
      deliverSdkMcpMessage,
    };
    const control = createMcpControlModule({
      config: {
        getSessionMcpManager: () => manager,
        getManagedMcpServer: () => undefined,
        getToolRegistry: () => undefined,
      } as unknown as Config,
      runLogger: { log: () => {}, warn: () => {} },
    });
    return {
      control,
      readResource,
      listResources,
      callTool,
      subscribeResource,
      unsubscribeResource,
      deliverSdkMcpMessage,
    };
  }

  it('lists one page of resources and passes the cursor through', async () => {
    const { control, listResources } = appTools();

    const result = await control.handle('mcp_list_resources', {
      serverName: 'srv',
      cursor: 'page-2',
    });

    expect(result).toMatchObject({
      ok: true,
      response: {
        resources: [{ uri: 'report://monthly', name: 'monthly' }],
        nextCursor: 'page-2',
      },
    });
    expect(listResources).toHaveBeenCalledWith('srv', 'page-2');
  });

  it('reads a resource through the session connection', async () => {
    const { control, readResource } = appTools();

    const result = await control.handle('mcp_read_resource', {
      serverName: 'srv',
      uri: 'ui://x',
    });

    expect(result).toMatchObject({
      ok: true,
      response: { contents: [{ uri: 'ui://x' }] },
    });
    expect(readResource).toHaveBeenCalledWith('srv', 'ui://x');
  });

  it('calls an app-visible tool and refuses a model-only one', async () => {
    const { control, callTool } = appTools();

    const ok = await control.handle('mcp_call_tool', {
      serverName: 'srv',
      toolName: 'show',
      arguments: { a: 1 },
    });
    expect(ok).toMatchObject({ ok: true });
    expect(callTool).toHaveBeenCalledWith('srv', {
      name: 'show',
      arguments: { a: 1 },
    });

    const refused = await control.handle('mcp_call_tool', {
      serverName: 'srv',
      toolName: 'model_only',
    });
    expect(refused).toMatchObject({
      ok: false,
      error: expect.stringContaining('not available to apps'),
    });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('forwards the request abort signal to the MCP call', async () => {
    const { control, callTool } = appTools();
    const controller = new AbortController();

    await control.handle(
      'mcp_call_tool',
      { serverName: 'srv', toolName: 'show', arguments: { a: 1 } },
      { signal: controller.signal },
    );

    expect(callTool).toHaveBeenCalledWith(
      'srv',
      { name: 'show', arguments: { a: 1 } },
      { signal: controller.signal },
    );
  });

  it('forwards per-call _meta as a sibling of arguments and validates _meta is an object', async () => {
    const { control, callTool } = appTools();

    const withMeta = await control.handle('mcp_call_tool', {
      serverName: 'srv',
      toolName: 'show',
      arguments: { a: 1 },
      _meta: { 'qoder/resource': { path: '/workspace/src/index.ts' } },
    });
    expect(withMeta).toMatchObject({ ok: true });
    expect(callTool).toHaveBeenCalledWith('srv', {
      name: 'show',
      arguments: { a: 1 },
      _meta: { 'qoder/resource': { path: '/workspace/src/index.ts' } },
    });

    for (const invalidMeta of [null, ['array'], 'string', 42]) {
      const rejected = await control.handle('mcp_call_tool', {
        serverName: 'srv',
        toolName: 'show',
        arguments: { a: 1 },
        _meta: invalidMeta,
      });
      expect(rejected).toEqual({
        ok: false,
        error: '`_meta` must be an object when provided',
      });
    }
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it('subscribes and unsubscribes resources with optional abort signal', async () => {
    const { control, subscribeResource, unsubscribeResource } = appTools();
    const controller = new AbortController();

    const sub = await control.handle(
      'mcp_subscribe_resource',
      { serverName: 'srv', uri: 'ui://x' },
      { signal: controller.signal },
    );
    expect(sub).toEqual({ ok: true, response: {} });
    expect(subscribeResource).toHaveBeenCalledWith('srv', 'ui://x', {
      signal: controller.signal,
    });

    const unsub = await control.handle('mcp_unsubscribe_resource', {
      serverName: 'srv',
      uri: 'ui://x',
    });
    expect(unsub).toEqual({ ok: true, response: {} });
    expect(unsubscribeResource).toHaveBeenCalledWith('srv', 'ui://x');
  });

  it('routes inbound mcp_message notifications to the SDK MCP server transport', async () => {
    const { control, deliverSdkMcpMessage } = appTools();
    const message = {
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    };

    const delivered = await control.handle('mcp_message', {
      server_name: 'sdk-srv',
      message,
    });
    expect(delivered).toEqual({ ok: true, response: {} });
    expect(deliverSdkMcpMessage).toHaveBeenCalledWith('sdk-srv', message);

    const missing = await control.handle('mcp_message', {
      server_name: 'unknown',
      message,
    });
    expect(missing).toMatchObject({
      ok: false,
      error: expect.stringContaining('Unknown or disconnected SDK MCP server'),
    });
  });
});

describe('mcp_cancel_authorization', () => {
  function controlWith(cancelAuthorization: () => boolean) {
    const manager = {
      isServerEnabled: () => true,
      canUseMcpServer: () => true,
      getServerStatus: () => MCPServerStatus.CONNECTED,
      getMcpServers: () => ({ srv: { url: 'https://mcp.example.com/mcp' } }),
      getClientByName: () => ({
        getStatus: () => MCPServerStatus.CONNECTED,
        getLastError: () => undefined,
        getDiscoveredResources: () => [],
        getDiscoveredPrompts: () => [],
      }),
      getAuthorizationState: () => 'polling',
      getAuthorizationOutcome: () => ({
        state: 'failed',
        failure: { kind: 'provider_denied', userMessage: 'denied' },
        canRetryAuthorization: true,
      }),
      cancelAuthorization: vi.fn(cancelAuthorization),
    };
    const config = {
      getSessionMcpManager: () => manager,
      getManagedMcpServer: () => undefined,
      getToolRegistry: () => undefined,
    } as unknown as Config;
    return {
      control: createMcpControlModule({
        config,
        runLogger: { log: () => {}, warn: () => {} },
      }),
      manager,
    };
  }

  it('cancels a session authorization in progress', async () => {
    const { control, manager } = controlWith(() => true);

    const result = await control.handle('mcp_cancel_authorization', {
      serverName: 'srv',
    });

    expect(result).toEqual({ ok: true, response: { cancelled: true } });
    expect(manager.cancelAuthorization).toHaveBeenCalledWith('srv');
  });

  it('reports nothing in progress without failing', async () => {
    const { control } = controlWith(() => false);

    const result = await control.handle('mcp_cancel_authorization', {
      serverName: 'srv',
    });

    expect(result).toEqual({
      ok: true,
      response: { cancelled: false, reason: 'not_in_progress' },
    });
  });

  it('exposes the failed authorization result on status', async () => {
    const { control } = controlWith(() => false);

    const result = await control.handle('mcp_status', {});
    const server = (
      result as unknown as {
        response: { servers: Array<Record<string, unknown>> };
      }
    ).response.servers[0];

    expect(server).toMatchObject({
      authState: 'polling',
      authFailure: { kind: 'provider_denied', message: 'denied' },
      canRetryAuthorization: true,
    });
  });
});

describe('mcp_authenticate with explicit endpoints (F-24)', () => {
  it('delegates the host-driven auth start to the session manager', async () => {
    const authenticateWithHost = vi.fn(async () => ({
      requiresUserAction: true,
      authUrl: 'https://auth.example.com/authorize',
    }));
    const config = {
      getSessionMcpManager: () => ({ authenticateWithHost }),
      isServerEnabled: () => true,
      canUseMcpServer: () => true,
      getServerStatus: () => MCPServerStatus.CONNECTED,
      getMcpServers: () => ({ srv: { url: 'https://mcp.example.com/mcp' } }),
      getManagedMcpServer: () => undefined,
      getToolRegistry: () => undefined,
    } as unknown as Config;
    const control = createMcpControlModule({
      config,
      runLogger: { log: () => {}, warn: () => {} },
    });

    const result = await control.handle('mcp_authenticate', {
      serverName: 'srv',
    });
    expect(result).toMatchObject({
      ok: true,
      response: {
        requiresUserAction: true,
        authUrl: 'https://auth.example.com/authorize',
      },
    });
    expect(authenticateWithHost).toHaveBeenCalledWith('srv', {
      redirectUri: undefined,
    });
  });
});
