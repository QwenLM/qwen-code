/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DiscoveredMCPTool,
  MCPDiscoveryState,
  MCPServerConfig,
  MCPServerStatus,
  McpSettingsGate,
} from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  handleWorkspaceMcpResourcesStatus,
  handleWorkspaceMcpStatus,
  handleWorkspaceMcpToolsStatus,
  projectDiscoveredMcpTool,
  projectMcpResource,
  projectMcpTransport,
  projectSafeMcpDisplayConfig,
  projectWorkspaceMcpStatusFromDaemonList,
  projectWorkspaceMcpStatusFromSession,
  sanitizeUrlCredentials,
  type WorkspaceMcpHost,
} from './workspace-mcp-status.js';

function fakeMcpTool(
  serverName: string,
  serverToolName: string,
  description = 'Tool description',
): DiscoveredMCPTool {
  const tool = Object.create(DiscoveredMCPTool.prototype) as DiscoveredMCPTool;
  Object.assign(tool, {
    name: `mcp__${serverName}__${serverToolName}`,
    serverName,
    serverToolName,
    description,
    parameterSchema: { type: 'object', properties: { q: { type: 'string' } } },
    definition: {
      annotations: { readOnlyHint: true },
    },
  });
  return tool;
}

describe('workspace MCP status projections', () => {
  it('strips URL credentials and omits secret config fields', () => {
    expect(sanitizeUrlCredentials('https://user:pass@example.com/mcp')).toBe(
      'https://example.com/mcp',
    );
    expect(sanitizeUrlCredentials('https://example.com/mcp')).toBe(
      'https://example.com/mcp',
    );
    expect(
      sanitizeUrlCredentials('https://user:s3cret@example.com:${PORT}/mcp'),
    ).toBe('https://example.com:${PORT}/mcp');
    expect(sanitizeUrlCredentials('https://user:s3cret@${HOST}/mcp')).toBe(
      'https://${HOST}/mcp',
    );
    expect(
      sanitizeUrlCredentials('https://${USER}:s3cret@example.com:${PORT}/mcp'),
    ).toBe('https://example.com:${PORT}/mcp');
    expect(
      sanitizeUrlCredentials('https://${USER}:${PASS}@example.com:${PORT}/mcp'),
    ).toBe('https://${USER}:${PASS}@example.com:${PORT}/mcp');
    expect(
      sanitizeUrlCredentials('https://example.com:${PORT}/a@b?to=c@d'),
    ).toBe('https://example.com:${PORT}/a@b?to=c@d');
    expect(sanitizeUrlCredentials('${PREFIX}user:s3cret@h.invalid/hook')).toBe(
      '${PREFIX}h.invalid/hook',
    );
    expect(sanitizeUrlCredentials('${SCHEME}:user:s3cret@h.invalid/hook')).toBe(
      '${SCHEME}:h.invalid/hook',
    );
    expect(
      sanitizeUrlCredentials('${PREFIX}${USER}:${PASS}@h.invalid/hook'),
    ).toBe('${PREFIX}${USER}:${PASS}@h.invalid/hook');
    expect(sanitizeUrlCredentials('${BASE_URL}/users/alice@example.com')).toBe(
      '${BASE_URL}/users/alice@example.com',
    );
    expect(sanitizeUrlCredentials('git@github.com:org/repo.git')).toBe(
      'git@github.com:org/repo.git',
    );
    expect(sanitizeUrlCredentials('local:my-plugin@1.0.0')).toBe(
      'local:my-plugin@1.0.0',
    );
    expect(sanitizeUrlCredentials('mailto:alice@example.com')).toBe(
      'mailto:alice@example.com',
    );
    const config = new MCPServerConfig(
      'npx',
      ['-y', '@demo/mcp'],
      { SECRET_TOKEN: 'shh' },
      '/work',
      'https://alice:secret@mcp.example.com/sse',
      'https://bob:topsecret@mcp.example.com/http',
      { Authorization: 'Bearer nope' },
    );
    expect(projectSafeMcpDisplayConfig(config)).toEqual({
      command: 'npx',
      args: ['-y', '@demo/mcp'],
      cwd: '/work',
      url: 'https://mcp.example.com/sse',
      httpUrl: 'https://mcp.example.com/http',
    });
  });

  it('classifies transports accurately', () => {
    expect(projectMcpTransport({ type: 'sdk' })).toBe('sdk');
    expect(projectMcpTransport({ type: 'http', url: 'https://x' })).toBe(
      'http',
    );
    expect(projectMcpTransport({ httpUrl: 'https://x' })).toBe('http');
    expect(projectMcpTransport({ url: 'https://x' })).toBe('sse');
    expect(projectMcpTransport({ type: 'ws', url: 'wss://x' })).toBe(
      'websocket',
    );
    expect(projectMcpTransport({ command: 'node' })).toBe('stdio');
    expect(projectMcpTransport({})).toBe('unknown');
  });

  it('projects session MCP servers with counts, statuses, and origins', () => {
    const stdioCfg = new MCPServerConfig(
      'node',
      ['server.js'],
      { API_KEY: 'hidden' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Local server',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      'project',
    );
    const authCfg = new MCPServerConfig(
      undefined,
      undefined,
      undefined,
      undefined,
      'https://user:pw@remote.example.com/sse',
      undefined,
      undefined,
      undefined,
      'sse',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { name: 'ext-a', path: '/ext', id: 'ext-a@mkt' },
    );
    const disabledCfg = new MCPServerConfig(
      'disabled-cmd',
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
      undefined,
      true,
      undefined,
      'user',
    );

    const status = projectWorkspaceMcpStatusFromSession('/work', {
      listMcpServers: () => [
        {
          key: { scope: 'project', name: 'local-srv', id: '1' } as never,
          name: 'local-srv',
          config: stdioCfg,
          status: MCPServerStatus.CONNECTED,
          allowed: true,
          hostPolicyBlocked: false,
        },
        {
          key: { scope: 'plugin', name: 'ext-srv', id: '2' } as never,
          name: 'ext-srv',
          config: authCfg,
          status: MCPServerStatus.AUTH_REQUIRED,
          allowed: true,
          hostPolicyBlocked: false,
        },
        {
          key: { scope: 'user', name: 'off-srv', id: '3' } as never,
          name: 'off-srv',
          config: disabledCfg,
          status: MCPServerStatus.DISCONNECTED,
          allowed: false,
          hostPolicyBlocked: false,
        },
      ],
      getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
      isServerEnabled: (name) => name !== 'off-srv',
      getLastError: (name) => (name === 'ext-srv' ? 'OAuth needed' : undefined),
      getResources: () => [
        { serverName: 'local-srv', uri: 'file:///a.txt', name: 'a' } as never,
        { serverName: 'local-srv', uri: 'file:///b.txt', name: 'b' } as never,
      ],
      getPromptsByServer: (name) =>
        name === 'local-srv' ? ([{ name: 'p1' }] as never) : [],
      getMcpServers: () => ({}),
      getAllDiscoveredMcpTools: () => [],
      getServerTools: () => null,
    });

    expect(status).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      discoveryState: 'completed',
      clientCount: 1,
      budgetMode: 'off',
      budgets: [],
      servers: [
        {
          kind: 'mcp_server',
          name: 'ext-srv',
          status: 'warning',
          mcpStatus: 'disconnected',
          transport: 'sse',
          disabled: false,
          requiresAuth: true,
          error: 'OAuth needed',
          source: 'extension',
          configOrigin: 'extension',
          removable: false,
          extensionName: 'ext-a',
          config: { url: 'https://remote.example.com/sse' },
          resourceCount: 0,
          promptCount: 0,
        },
        {
          kind: 'mcp_server',
          name: 'local-srv',
          status: 'ok',
          mcpStatus: 'connected',
          transportState: 'live',
          transport: 'stdio',
          disabled: false,
          source: 'project',
          configOrigin: 'workspace_settings',
          removable: true,
          description: 'Local server',
          config: { command: 'node', args: ['server.js'] },
          resourceCount: 2,
          promptCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'off-srv',
          status: 'disabled',
          mcpStatus: 'disconnected',
          transport: 'stdio',
          disabled: true,
          disabledReason: 'config',
          source: 'user',
          configOrigin: 'user_settings',
          removable: true,
          config: { command: 'disabled-cmd' },
        },
      ],
    });
  });

  it('projects daemon pool list when no session is live', () => {
    const status = projectWorkspaceMcpStatusFromDaemonList('/work', {
      servers: [
        {
          serverId: 'user:github',
          configKey: 'github',
          source: 'user',
          writable: true,
          transport: 'http',
          config: { url: 'https://tok:sec@api.github.com/mcp' },
          enabled: true,
          status: MCPServerStatus.CONNECTED,
          hasCredentials: true,
          resourceCount: 3,
          promptCount: 0,
        },
      ],
    });

    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      discoveryState: 'completed',
      clientCount: 1,
      servers: [
        {
          kind: 'mcp_server',
          name: 'github',
          status: 'ok',
          mcpStatus: 'connected',
          transportState: 'live',
          transport: 'http',
          disabled: false,
          hasOAuthTokens: true,
          source: 'user',
          configOrigin: 'user_settings',
          removable: true,
          config: { url: 'https://api.github.com/mcp' },
          resourceCount: 3,
          promptCount: 0,
        },
      ],
    });
  });

  it('projects MCP tools and resources and validates serverName', async () => {
    const tool = fakeMcpTool('demo', 'search', 'Search docs');
    expect(projectDiscoveredMcpTool(tool)).toEqual({
      name: 'mcp__demo__search',
      serverToolName: 'search',
      description: 'Search docs',
      schema: { type: 'object', properties: { q: { type: 'string' } } },
      annotations: { readOnlyHint: true },
      isValid: true,
    });

    expect(
      projectMcpResource({
        uri: 'demo://item/1',
        name: 'item-1',
        mimeType: 'text/plain',
        size: 42,
      }),
    ).toEqual({
      uri: 'demo://item/1',
      name: 'item-1',
      mimeType: 'text/plain',
      size: 42,
    });
    expect(projectMcpResource({ name: 'missing-uri' })).toBeNull();

    const host: WorkspaceMcpHost = {
      resolveSession: () => ({
        workspaceCwd: '/work',
        sessionMcpManager: {
          listMcpServers: () => [],
          getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
          isServerEnabled: () => true,
          getLastError: () => undefined,
          getResources: () => [
            { serverName: 'demo', uri: 'demo://r1', name: 'r1' } as never,
          ],
          getPromptsByServer: () => [],
          getMcpServers: () => ({ demo: new MCPServerConfig('node') }),
          getAllDiscoveredMcpTools: () => [
            {
              qualifiedName: tool.name,
              serverName: 'demo',
              toolName: 'search',
              description: tool.description,
              inputSchema: tool.parameterSchema,
              tool,
              alwaysLoad: false,
              source: 'client',
            },
          ],
          getServerTools: () => null,
        },
      }),
    };

    await expect(
      handleWorkspaceMcpToolsStatus(
        {} as Parameters<typeof handleWorkspaceMcpToolsStatus>[0],
        host,
      ),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleWorkspaceMcpResourcesStatus({ serverName: '' }, host),
    ).rejects.toMatchObject({ code: -32602 });

    expect(
      await handleWorkspaceMcpToolsStatus({ serverName: 'demo' }, host),
    ).toMatchObject({
      v: 1,
      workspaceCwd: '/work',
      serverName: 'demo',
      initialized: true,
      acpChannelLive: true,
      tools: [{ name: 'mcp__demo__search', serverToolName: 'search' }],
    });

    expect(
      await handleWorkspaceMcpToolsStatus({ serverName: 'missing' }, host),
    ).toMatchObject({
      tools: [],
      errors: [
        {
          kind: 'mcp_tools',
          status: 'error',
          error: 'MCP server not configured: missing',
        },
      ],
    });

    expect(
      await handleWorkspaceMcpResourcesStatus({ serverName: 'demo' }, host),
    ).toMatchObject({
      v: 1,
      serverName: 'demo',
      resources: [{ uri: 'demo://r1', name: 'r1' }],
    });
  });

  it('falls back to daemon MCP methods when no session is live', async () => {
    const tool = fakeMcpTool('user-srv', 'ping');
    const host: WorkspaceMcpHost = {
      resolveSession: () => ({ workspaceCwd: '/work' }),
      listDaemonMcpServers: vi.fn(async () => ({
        servers: [
          {
            serverId: 'user:user-srv',
            configKey: 'user-srv',
            source: 'user',
            writable: true,
            transport: 'stdio',
            config: { command: 'echo' },
            enabled: true,
            status: MCPServerStatus.CONNECTED,
            hasCredentials: false,
          },
        ],
      })),
      getDaemonMcpServer: vi.fn(async () => ({
        serverId: 'user:user-srv',
        server: null,
        tools: [tool],
      })),
      listDaemonMcpResources: vi.fn(async () => ({
        serverId: 'user:user-srv',
        result: { resources: [{ uri: 'file:///a', name: 'a' }] },
      })),
    };

    expect(await handleWorkspaceMcpStatus({}, host)).toMatchObject({
      initialized: true,
      servers: [{ name: 'user-srv', mcpStatus: 'connected' }],
    });
    expect(
      await handleWorkspaceMcpToolsStatus({ serverName: 'user-srv' }, host),
    ).toMatchObject({
      tools: [{ name: 'mcp__user-srv__ping' }],
    });
    expect(
      await handleWorkspaceMcpResourcesStatus({ serverName: 'user-srv' }, host),
    ).toMatchObject({
      resources: [{ uri: 'file:///a', name: 'a' }],
    });
  });

  it('returns empty tools/resources without calling daemon detail for disconnected servers and suppresses live transport on disabled servers', async () => {
    const getDaemonMcpServer = vi.fn();
    const listDaemonMcpResources = vi.fn();
    const host: WorkspaceMcpHost = {
      resolveSession: () => ({ workspaceCwd: '/work' }),
      listDaemonMcpServers: async () => ({
        servers: [
          {
            serverId: 'user:offline',
            configKey: 'offline',
            source: 'user',
            writable: true,
            transport: 'stdio',
            config: { command: 'node' },
            enabled: false,
            status: MCPServerStatus.CONNECTED,
            hasCredentials: false,
          },
        ],
      }),
      getDaemonMcpServer,
      listDaemonMcpResources,
    };

    const status = await handleWorkspaceMcpStatus({}, host);
    expect(status.discoveryState).toBe('completed');
    expect(status.servers[0]).toMatchObject({
      name: 'offline',
      status: 'disabled',
      mcpStatus: 'disconnected',
      disabled: true,
    });
    expect(status.servers[0]).not.toHaveProperty('transportState');

    expect(
      await handleWorkspaceMcpToolsStatus({ serverName: 'offline' }, host),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      serverName: 'offline',
      initialized: true,
      acpChannelLive: true,
      tools: [],
    });
    expect(
      await handleWorkspaceMcpResourcesStatus({ serverName: 'offline' }, host),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      serverName: 'offline',
      initialized: true,
      acpChannelLive: true,
      resources: [],
    });
    expect(getDaemonMcpServer).not.toHaveBeenCalled();
    expect(listDaemonMcpResources).not.toHaveBeenCalled();
  });

  it('projects mcp.excluded servers as disabled and honors discovery overrides with zero servers', async () => {
    const cfg = new MCPServerConfig('node', ['a.js']);
    const sessionStatus = projectWorkspaceMcpStatusFromSession(
      '/work',
      {
        listMcpServers: () => [
          {
            key: { scope: 'user', name: 'excluded-srv', id: '1' } as never,
            name: 'excluded-srv',
            config: cfg,
            status: MCPServerStatus.DISCONNECTED,
            allowed: false,
            denyMessage:
              "Server 'excluded-srv' is blocked by mcp.excluded. Remove it from settings.json mcp.excluded array to enable.",
            hostPolicyBlocked: false,
          },
        ],
        getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        isServerEnabled: () => true,
        getLastError: () => undefined,
        getResources: () => [],
        getPromptsByServer: () => [],
        getMcpServers: () => ({ 'excluded-srv': cfg }),
        getAllDiscoveredMcpTools: () => [],
        getServerTools: () => null,
      },
      { excludedNames: ['excluded-srv'] },
    );
    expect(sessionStatus.servers[0]).toMatchObject({
      name: 'excluded-srv',
      disabled: true,
      disabledReason: 'config',
      status: 'disabled',
      mcpStatus: 'disconnected',
    });
    expect(sessionStatus.servers[0]?.error).toBeUndefined();

    const emptyCompleted = await handleWorkspaceMcpStatus(
      {},
      {
        resolveSession: () => ({ workspaceCwd: '/work' }),
        listDaemonMcpServers: async () => ({ servers: [] }),
        getDiscoveryOverride: () => ({
          initialized: true,
          discoveryState: 'completed',
        }),
      },
    );
    expect(emptyCompleted).toMatchObject({
      initialized: true,
      discoveryState: 'completed',
      servers: [],
    });

    const sessionNotStartedWithCompletedOverride =
      projectWorkspaceMcpStatusFromSession(
        '/work',
        {
          listMcpServers: () => [],
          getDiscoveryState: () => MCPDiscoveryState.NOT_STARTED,
          isServerEnabled: () => true,
          getLastError: () => undefined,
          getResources: () => [],
          getPromptsByServer: () => [],
          getMcpServers: () => ({}),
          getAllDiscoveredMcpTools: () => [],
          getServerTools: () => null,
        },
        {
          discoveryOverride: {
            initialized: true,
            discoveryState: 'completed',
          },
        },
      );
    expect(sessionNotStartedWithCompletedOverride.discoveryState).toBe(
      'completed',
    );

    const getDaemonMcpServer = vi.fn();
    expect(
      await handleWorkspaceMcpToolsStatus(
        { serverName: 'excluded-srv' },
        {
          resolveSession: () => ({ workspaceCwd: '/work' }),
          getExcludedServerNames: () => ['excluded-srv'],
          listDaemonMcpServers: async () => ({
            servers: [
              {
                serverId: 'user:excluded-srv',
                configKey: 'excluded-srv',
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
          getDaemonMcpServer,
        },
      ),
    ).toMatchObject({ serverName: 'excluded-srv', tools: [] });
    expect(getDaemonMcpServer).not.toHaveBeenCalled();
  });

  it('agrees with Harness McpSettingsGate exact matching when excludedNames contains a glob pattern', () => {
    const cfg = new MCPServerConfig('node', ['docs.js']);
    const gate = new McpSettingsGate();
    const excludeList = ['doc*'];
    expect(
      gate.evaluate({
        config: cfg,
        serverName: 'docs',
        allowList: [],
        excludeList,
      }).allowed,
    ).toBe(true);

    const status = projectWorkspaceMcpStatusFromSession(
      '/work',
      {
        listMcpServers: () => [
          {
            key: { scope: 'user', name: 'docs', id: '1' } as never,
            name: 'docs',
            config: cfg,
            status: MCPServerStatus.CONNECTED,
            allowed: true,
            hostPolicyBlocked: false,
            tools: [],
            prompts: [],
            resources: [],
          },
        ],
        getDiscoveryState: () => MCPDiscoveryState.COMPLETED,
        isServerEnabled: () => true,
        getLastError: () => undefined,
        getResources: () => [],
        getPromptsByServer: () => [],
        getMcpServers: () => ({ docs: cfg }),
        getAllDiscoveredMcpTools: () => [],
        getServerTools: () => [],
      },
      { excludedNames: excludeList },
    );

    expect(status.servers).toEqual([
      expect.objectContaining({
        name: 'docs',
        disabled: false,
        mcpStatus: 'connected',
      }),
    ]);
  });
});
