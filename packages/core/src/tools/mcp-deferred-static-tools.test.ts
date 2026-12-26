/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import type { WorkspaceSessionCache } from '../config/workspace-session-cache.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import { McpClientManager } from './mcp-client-manager.js';
import {
  DeferredStaticMcpState,
  type DeferredStaticHost,
} from './mcp-deferred-static-tools.js';
import type { DiscoveredMCPTool, McpDirectClient } from './mcp-tool.js';
import type { ToolRegistry } from './tool-registry.js';

function makeDirectClientMock(
  callTool = vi.fn(async (p: { name: string }) => ({
    content: [{ type: 'text', text: `ok:${p.name}` }],
  })),
  readResource = vi.fn(async (p: { uri: string }) => ({
    contents: [{ uri: p.uri, text: 'res' }],
  })),
): McpClient {
  const dc: McpDirectClient = {
    callTool: callTool as unknown as McpDirectClient['callTool'],
    readResource: readResource as unknown as McpDirectClient['readResource'],
  };
  return {
    getStatus: () => MCPServerStatus.CONNECTED,
    getDirectClient: () => dc,
    readResource: vi.fn(async (uri: string) => ({
      contents: [{ uri, text: 'fallback' }],
    })),
  } as unknown as McpClient;
}

function createHarness(opts: {
  defer?: boolean;
  sandbox?: boolean;
  provisional?: boolean;
  servers?: Record<string, MCPServerConfig>;
  schemas?: Record<string, ReadonlyArray<Record<string, unknown>>>;
  bindPooled?: DeferredStaticHost['bindPooled'];
  discoverDirect?: DeferredStaticHost['discoverDirect'];
}) {
  const registered: DiscoveredMCPTool[] = [];
  const purged: string[] = [];
  const liveClients = new Map<string, McpClient>();
  const servers = opts.servers ?? {
    ext_srv: {
      command: 'node',
      args: ['server.js'],
      extensionName: 'demo-ext',
    },
  };
  const cliConfig = {
    isDeferMcpDiscoveryEnabled: () => opts.defer ?? true,
    getShellExecutionSandbox: () => (opts.sandbox ? {} : undefined),
    isProvisionalWorkspace: () => opts.provisional ?? false,
    isTrustedFolder: () => true,
    isMcpServerDisabled: () => false,
    isMcpServerPendingApproval: () => false,
    getMcpToolIdleTimeoutMs: () => undefined,
  } as unknown as Config;
  const toolRegistry = {
    mcpStatusIsolated: true,
    removeMcpToolsByServer: vi.fn((srv: string) => {
      for (let i = registered.length - 1; i >= 0; i -= 1) {
        if (registered[i]!.serverName === srv) registered.splice(i, 1);
      }
    }),
    registerTool: vi.fn((tool: DiscoveredMCPTool) => {
      registered.push(tool);
    }),
  } as unknown as ToolRegistry;
  const cache: WorkspaceSessionCache = {
    getCompiledStaticMcpToolSchemas: (ext: string, srv: string) =>
      opts.schemas?.[`${ext}:${srv}`],
  } as unknown as WorkspaceSessionCache;
  const host: DeferredStaticHost = {
    cliConfig,
    toolRegistry,
    getServers: () => servers,
    getServerConfig: (n) => servers[n],
    getLiveClient: (n) => liveClients.get(n),
    bindPooled: opts.bindPooled,
    discoverDirect:
      opts.discoverDirect ??
      vi.fn(async (n: string) => {
        liveClients.set(n, makeDirectClientMock());
      }),
    purgeServer: vi.fn((n: string) => {
      purged.push(n);
      toolRegistry.removeMcpToolsByServer(n);
    }),
  };
  return {
    state: new DeferredStaticMcpState(),
    host,
    cache,
    registered,
    purged,
    liveClients,
  };
}

describe('DeferredStaticMcpState', () => {
  it('registers static proxy tools with zero connects and respects include/exclude/visibility filters', () => {
    const h = createHarness({
      servers: {
        ext_srv: {
          command: 'node',
          extensionName: 'demo-ext',
          includeTools: ['keep_me', 'excluded_me', 'hidden_ui', 'app_only'],
          excludeTools: ['excluded_me'],
        },
      },
      schemas: {
        'demo-ext:ext_srv': [
          {
            name: 'keep_me',
            description: 'Keep tool',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' } },
            },
            annotations: { readOnlyHint: true },
          },
          { name: 'excluded_me', description: 'Excluded' },
          { name: 'not_included', description: 'Filtered out' },
          {
            name: 'hidden_ui',
            description: 'Neither model nor app',
            _meta: { ui: { visibility: ['none'] } },
          },
          {
            name: 'app_only',
            description: 'App tool',
            _meta: { ui: { visibility: ['app'], resourceUri: 'ui://app/x' } },
          },
        ],
      },
    });

    const names = h.state.register(h.host, h.cache);
    expect(names).toEqual(['ext_srv']);
    expect(h.state.has('ext_srv')).toBe(true);
    expect(h.host.discoverDirect).not.toHaveBeenCalled();
    expect(h.registered.map((t) => t.serverToolName)).toEqual([
      'keep_me',
      'app_only',
    ]);
    expect(h.registered[0]!.annotations).toEqual({ readOnlyHint: true });
    expect(h.registered[1]!.appResourceUri).toBe('ui://app/x');
  });

  it('skips registration when deferMcpDiscovery is off, sandboxed, or provisional', () => {
    const schemas = { 'demo-ext:ext_srv': [{ name: 't1', description: 'd' }] };
    for (const opts of [
      { defer: false, schemas },
      { defer: true, sandbox: true, schemas },
      { defer: true, provisional: true, schemas },
    ]) {
      const h = createHarness(opts);
      expect(h.state.register(h.host, h.cache)).toEqual([]);
      expect(h.registered).toHaveLength(0);
    }
  });

  it('deduplicates concurrent lazy connects via pool and invokes callTool & readResource', async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((r) => {
      releaseConnect = r;
    });
    const callTool = vi.fn(async (p: { name: string }) => ({
      content: [{ type: 'text', text: `ran:${p.name}` }],
    }));
    const readResource = vi.fn(async (p: { uri: string }) => ({
      contents: [{ uri: p.uri, text: 'html' }],
    }));
    const client = makeDirectClientMock(callTool, readResource);
    const bindPooled = vi.fn(async () => {
      await gate;
      return { status: 'connected' as const, connection: { client } };
    });
    const h = createHarness({
      bindPooled,
      schemas: { 'demo-ext:ext_srv': [{ name: 'search', description: 's' }] },
    });
    h.state.register(h.host, h.cache);
    const dc = (h.registered[0] as unknown as { mcpClient: McpDirectClient })
      .mcpClient;

    const p1 = dc.callTool({ name: 'search', arguments: { q: 'a' } });
    const p2 = dc.callTool({ name: 'search', arguments: { q: 'b' } });
    const p3 = dc.readResource!({ uri: 'ui://app/v' });
    expect(bindPooled).toHaveBeenCalledTimes(1);

    releaseConnect();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toMatchObject({ content: [{ text: 'ran:search' }] });
    expect(r2).toMatchObject({ content: [{ text: 'ran:search' }] });
    expect(r3).toMatchObject({ contents: [{ uri: 'ui://app/v' }] });
    expect(h.state.has('ext_srv')).toBe(false);
  });

  it('respects AbortSignal and falls back to discoverDirect when unpooled', async () => {
    const h = createHarness({
      schemas: { 'demo-ext:ext_srv': [{ name: 'ping', description: 'p' }] },
    });
    h.state.register(h.host, h.cache);
    const dc = (h.registered[0] as unknown as { mcpClient: McpDirectClient })
      .mcpClient;
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await expect(
      dc.callTool({ name: 'ping', arguments: {} }, { signal: ac.signal }),
    ).rejects.toThrow('cancelled');
    expect(h.host.discoverDirect).not.toHaveBeenCalled();

    const res = await dc.callTool({ name: 'ping', arguments: {} });
    expect(res).toMatchObject({ content: [{ text: 'ok:ping' }] });
    expect(h.host.discoverDirect).toHaveBeenCalledTimes(1);
  });

  it('reconcile purges servers that failed live discovery while keeping live ones', () => {
    const h = createHarness({
      servers: {
        ok_srv: { command: 'node', extensionName: 'ext' },
        bad_srv: { command: 'node', extensionName: 'ext' },
      },
      schemas: {
        'ext:ok_srv': [{ name: 'a' }],
        'ext:bad_srv': [{ name: 'b' }],
      },
    });
    h.state.register(h.host, h.cache);
    expect(h.state.has('ok_srv')).toBe(true);
    expect(h.state.has('bad_srv')).toBe(true);

    h.liveClients.set('ok_srv', makeDirectClientMock());
    h.state.reconcile(h.host);

    expect(h.state.has('ok_srv')).toBe(false);
    expect(h.state.has('bad_srv')).toBe(false);
    expect(h.purged).toEqual(['bad_srv']);
  });

  it('reconcile skips servers with an in-flight lazy connect so concurrent calls are not purged', async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>((r) => {
      releaseConnect = r;
    });
    const h = createHarness({
      discoverDirect: vi.fn(async (n: string) => {
        await gate;
        h.liveClients.set(n, makeDirectClientMock());
      }),
      schemas: { 'demo-ext:ext_srv': [{ name: 't1', description: 'd' }] },
    });
    h.state.register(h.host, h.cache);
    const dc = (h.registered[0] as unknown as { mcpClient: McpDirectClient })
      .mcpClient;

    const callPromise = dc.callTool({ name: 't1', arguments: {} });
    // Reconcile fires while direct lazy connect is still in flight.
    h.state.reconcile(h.host);
    expect(h.purged).toEqual([]);
    expect(h.state.has('ext_srv')).toBe(true);

    releaseConnect();
    await expect(callPromise).resolves.toMatchObject({
      content: [{ text: 'ok:t1' }],
    });
    expect(h.state.has('ext_srv')).toBe(false);
  });

  it('McpClientManager direct-mode incremental discovery joins in-flight lazy connect and purges stale static proxies', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const toolsByServer = new Map<string, string[]>();
    const toolRegistry = {
      mcpStatusIsolated: true,
      removeMcpToolsByServer: vi.fn((s: string) => toolsByServer.delete(s)),
      registerTool: vi.fn((t: DiscoveredMCPTool) =>
        toolsByServer.set(t.serverName, [
          ...(toolsByServer.get(t.serverName) ?? []),
          t.serverToolName,
        ]),
      ),
      getToolsByServer: (s: string) => toolsByServer.get(s) ?? [],
      sortTools: vi.fn(),
    } as unknown as ToolRegistry;
    const servers: Record<string, MCPServerConfig> = {
      ext_srv: { command: 'node', args: ['srv.js'], extensionName: 'demo-ext' },
    };
    const cliConfig = {
      isDeferMcpDiscoveryEnabled: () => true,
      getShellExecutionSandbox: () => undefined,
      isProvisionalWorkspace: () => false,
      isTrustedFolder: () => true,
      isMcpServerDisabled: () => false,
      isMcpServerPendingApproval: () => false,
      getMcpServers: () => servers,
      getBlockedMcpServers: () => [],
      getMcpServerCommand: () => undefined,
      getTargetDir: () => '/tmp',
      getExcludeTools: () => [],
      getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
      getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
      getWorkspaceContext: () => ({
        getDirectories: () => ['/tmp'],
        onDirectoriesChanged: () => () => {},
      }),
      getDebugMode: () => false,
      getMcpToolIdleTimeoutMs: () => undefined,
      getMcpDiscoveryTimeoutMs: () => 5_000,
    } as unknown as Config;
    const cache = {
      getCompiledStaticMcpToolSchemas: () => [
        { name: 'stale_tool' },
        { name: 'live_tool' },
      ],
    } as unknown as WorkspaceSessionCache;
    const connectSpy = vi
      .spyOn(McpClient.prototype, 'connect')
      .mockImplementation(async function (this: McpClient) {
        await gate;
        (this as unknown as { status: MCPServerStatus }).status =
          MCPServerStatus.CONNECTED;
      });
    const discoverSpy = vi
      .spyOn(McpClient.prototype, 'discover')
      .mockImplementation(async () => {
        toolsByServer.set('ext_srv', ['live_tool']);
      });
    try {
      const mgr = new McpClientManager(cliConfig, toolRegistry);
      expect(mgr.registerDeferredStaticTools(cache)).toEqual(['ext_srv']);
      expect(toolsByServer.get('ext_srv')).toEqual(['stale_tool', 'live_tool']);
      const lazy = mgr.discoverMcpToolsForServer('ext_srv', cliConfig);
      let incDone = false;
      const inc = mgr.discoverAllMcpToolsIncremental(cliConfig).then(() => {
        incDone = true;
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(incDone).toBe(false);
      release();
      await Promise.all([lazy, inc]);
      expect(incDone).toBe(true);
      expect(toolsByServer.get('ext_srv')).toEqual(['live_tool']);
      expect(mgr.isDeferredStaticServer('ext_srv')).toBe(false);
      await mgr.stop();
    } finally {
      connectSpy.mockRestore();
      discoverSpy.mockRestore();
    }
  });
});
