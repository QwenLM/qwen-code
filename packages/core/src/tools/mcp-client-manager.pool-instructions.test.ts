/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { LlmClient } from '../core/client.js';
import {
  buildMcpServerInstructionsReminder,
  buildMcpServerInstructionsReminderFromEntries,
} from '../core/environmentContext.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  MCPServerStatus,
  removeMCPServerStatus,
  type SendSdkMcpMessage,
} from './mcp-client.js';
import type { McpClientManager } from './mcp-client-manager.js';
import { McpTransportPool } from './mcp-transport-pool.js';
import { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn(),
}));

async function createRealMcpServer(opts: {
  name: string;
  instructions?: string;
  toolName?: string;
}) {
  const server = new Server(
    { name: opts.name, version: '1.0.0' },
    {
      capabilities: { tools: {}, prompts: {}, resources: {} },
      ...(opts.instructions !== undefined
        ? { instructions: opts.instructions }
        : {}),
    },
  );
  const toolName = opts.toolName ?? 'ping';
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: toolName,
        description: `Tool ${toolName} on ${opts.name}`,
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [],
  }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [],
  }));

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  return { server, clientTransport };
}

function createSessionConfig(opts: {
  sessionId: string;
  servers: () => Record<string, MCPServerConfig>;
  disabled?: () => ReadonlySet<string>;
  workspaceContext: WorkspaceContext;
  pool?: McpTransportPool;
  promptRegistry?: PromptRegistry;
  resourceRegistry?: ResourceRegistry;
  mcpEvents?: boolean;
}): Config {
  const promptRegistry = opts.promptRegistry ?? new PromptRegistry();
  const resourceRegistry = opts.resourceRegistry ?? new ResourceRegistry();
  const runtimeServers: Record<string, MCPServerConfig> = {};
  let toolRegistryRef: ToolRegistry | undefined;

  const config = {
    ...(opts.mcpEvents && {
      mcpEvents: true,
      getExperimentalZedIntegration: () => true,
    }),
    getSessionId: () => opts.sessionId,
    getMcpTransportPool: () => opts.pool,
    isTrustedFolder: () => true,
    getMcpServers: () => ({ ...opts.servers(), ...runtimeServers }),
    getSettingsMcpServers: () => opts.servers(),
    getMcpServerCommand: () => undefined,
    isMcpServerDisabled: (name: string) => opts.disabled?.().has(name) ?? false,
    isMcpServerPendingApproval: () => false,
    getPromptRegistry: () => promptRegistry,
    getResourceRegistry: () => resourceRegistry,
    getWorkspaceContext: () => opts.workspaceContext,
    getDebugMode: () => false,
    getMcpToolIdleTimeoutMs: () => 300_000,
    getExcludeTools: () => [],
    getCoreTools: () => undefined,
    getAllowedTools: () => undefined,
    getDisabledTools: () => new Set<string>(),
    getVisibleTools: () => new Set<string>(),
    getEagerMcpTools: () => undefined,
    getTargetDir: () => opts.workspaceContext.getDirectories()[0] ?? '/tmp',
    getToolRegistry: () => toolRegistryRef,
    setToolRegistryRef: (reg: ToolRegistry) => {
      toolRegistryRef = reg;
    },
    getToolMode: () => undefined,
    getDeferredToolsEnabled: () => false,
    refreshWorkflowMode: () => {},
    assertGeneratedUiServerNotReplaced: () => {},
    getRuntimeMcpServers: () => ({ ...runtimeServers }),
    addRuntimeMcpServer: (name: string, cfg: MCPServerConfig) => {
      runtimeServers[name] = cfg;
    },
    removeRuntimeMcpServer: (name: string) => {
      const existed = name in runtimeServers;
      delete runtimeServers[name];
      return existed;
    },
  };

  return config as unknown as Config;
}

function createSdkMessageHandler(
  serverName: string,
  instructions: string,
): SendSdkMcpMessage {
  return async (_name, message) => {
    const req = message as { id?: string | number; method?: string };
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: req.id!,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: '1.0.0' },
          instructions,
        },
      };
    }
    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id: req.id!,
        result: {
          tools: [
            {
              name: 'sdk_tool',
              description: 'SDK MCP tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      };
    }
    if (req.method === 'prompts/list') {
      return { jsonrpc: '2.0', id: req.id!, result: { prompts: [] } };
    }
    if (req.method === 'resources/list') {
      return { jsonrpc: '2.0', id: req.id!, result: { resources: [] } };
    }
    return { jsonrpc: '2.0', id: req.id!, result: {} };
  };
}

describe('McpClientManager pool mode getServerInstructions()', () => {
  const tempDirs: string[] = [];
  const serversToClose: Server[] = [];
  const poolsToDrain: McpTransportPool[] = [];
  const managersToStop: McpClientManager[] = [];
  const statusNamesToClean: string[] = [];

  function makeWorkspace(): WorkspaceContext {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pool-instr-')),
    );
    tempDirs.push(dir);
    return new WorkspaceContext(dir);
  }

  afterEach(async () => {
    vi.mocked(StdioClientTransport).mockReset();
    for (const manager of managersToStop.splice(0)) {
      await manager.stop().catch(() => {});
    }
    for (const pool of poolsToDrain.splice(0)) {
      await pool.drainAll({ timeoutMs: 500 }).catch(() => {});
    }
    for (const server of serversToClose.splice(0)) {
      await server.close().catch(() => {});
    }
    for (const name of statusNamesToClean.splice(0)) {
      removeMCPServerStatus(name);
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collects instructions from pooled servers and feeds ToolRegistry + environmentContext reminder', async () => {
    const workspaceContext = makeWorkspace();
    const alpha = await createRealMcpServer({
      name: 'pooled-alpha',
      instructions: 'Always check pooled-alpha before editing files.',
    });
    const silent = await createRealMcpServer({
      name: 'pooled-silent',
    });
    serversToClose.push(alpha.server, silent.server);
    statusNamesToClean.push('pooled-alpha', 'pooled-silent');

    const transportsByCmd = new Map<string, InMemoryTransport>([
      ['cmd-alpha', alpha.clientTransport],
      ['cmd-silent', silent.clientTransport],
    ]);
    vi.mocked(StdioClientTransport).mockImplementation(
      (params) =>
        transportsByCmd.get(params.command) as unknown as StdioClientTransport,
    );

    const servers: Record<string, MCPServerConfig> = {
      'pooled-alpha': { command: 'cmd-alpha' },
      'pooled-silent': { command: 'cmd-silent' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => servers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const sessionConfig = createSessionConfig({
      sessionId: 'session-1',
      servers: () => servers,
      workspaceContext,
      pool,
    });
    const toolRegistry = new ToolRegistry(sessionConfig);
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    await manager.discoverAllMcpTools(sessionConfig);

    expect(manager.getServerInstructions()).toEqual(
      new Map([
        ['pooled-alpha', 'Always check pooled-alpha before editing files.'],
      ]),
    );
    expect(toolRegistry.getMcpServerInstructions()).toEqual(
      new Map([
        ['pooled-alpha', 'Always check pooled-alpha before editing files.'],
      ]),
    );

    const reminder = buildMcpServerInstructionsReminder(toolRegistry);
    expect(reminder).toContain('### pooled-alpha');
    expect(reminder).toContain(
      'Always check pooled-alpha before editing files.',
    );
    expect(reminder).not.toContain('pooled-silent');
  });

  it('hands a session the MCP Events clients of its pooled connections', async () => {
    const workspaceContext = makeWorkspace();
    const alpha = await createRealMcpServer({ name: 'pooled-events' });
    serversToClose.push(alpha.server);
    statusNamesToClean.push('pooled-events');
    vi.mocked(StdioClientTransport).mockImplementation(
      () => alpha.clientTransport as unknown as StdioClientTransport,
    );
    const servers = { 'pooled-events': { command: 'cmd-events' } };
    const pool = new McpTransportPool(
      createSessionConfig({
        sessionId: 'bootstrap',
        servers: () => servers,
        workspaceContext,
        mcpEvents: true,
      }),
      { workspaceContext, debugMode: false, drainDelayMs: 50 },
    );
    poolsToDrain.push(pool);
    const sessionConfig = createSessionConfig({
      sessionId: 'session-1',
      servers: () => servers,
      workspaceContext,
      pool,
      mcpEvents: true,
    });
    const manager = new ToolRegistry(sessionConfig).getMcpClientManager();
    managersToStop.push(manager);

    await manager.discoverAllMcpTools(sessionConfig);

    expect([...manager.getEventsClients()]).toEqual([
      ['pooled-events', expect.objectContaining({ connected: true })],
    ]);
  });

  it('isolates pooled instructions per session when Session A enables and Session B disables/excludes', async () => {
    const workspaceContext = makeWorkspace();
    const shared = await createRealMcpServer({
      name: 'shared-docs',
      instructions: 'Use shared-docs for API lookups.',
    });
    serversToClose.push(shared.server);
    statusNamesToClean.push('shared-docs');

    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => shared.clientTransport as unknown as StdioClientTransport,
    );

    const servers: Record<string, MCPServerConfig> = {
      'shared-docs': { command: 'cmd-shared' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => servers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const configA = createSessionConfig({
      sessionId: 'session-a',
      servers: () => servers,
      disabled: () => new Set<string>(),
      workspaceContext,
      pool,
    });
    let sessionBDisabled = new Set<string>(['shared-docs']);
    const configB = createSessionConfig({
      sessionId: 'session-b',
      servers: () => servers,
      disabled: () => sessionBDisabled,
      workspaceContext,
      pool,
    });

    const registryA = new ToolRegistry(configA);
    const registryB = new ToolRegistry(configB);
    const managerA = registryA.getMcpClientManager();
    const managerB = registryB.getMcpClientManager();
    managersToStop.push(managerA, managerB);

    await managerA.discoverAllMcpTools(configA);
    await managerB.discoverAllMcpTools(configB);

    expect(managerA.getServerInstructions()).toEqual(
      new Map([['shared-docs', 'Use shared-docs for API lookups.']]),
    );
    expect(managerB.getServerInstructions()).toEqual(new Map());

    // Enabling on Session B shares the existing pool entry and exposes instructions.
    sessionBDisabled = new Set<string>();
    await managerB.discoverAllMcpToolsIncremental(configB);
    expect(managerB.getServerInstructions()).toEqual(
      new Map([['shared-docs', 'Use shared-docs for API lookups.']]),
    );

    // Disabling again removes Session B's visibility without affecting Session A.
    sessionBDisabled = new Set<string>(['shared-docs']);
    await managerB.discoverAllMcpToolsIncremental(configB);
    expect(managerB.getServerInstructions()).toEqual(new Map());
    expect(managerA.getServerInstructions()).toEqual(
      new Map([['shared-docs', 'Use shared-docs for API lookups.']]),
    );
  });

  it('evicts a failed pooled entry so the next pass re-acquires it and restores instructions', async () => {
    const workspaceContext = makeWorkspace();
    const unstable = await createRealMcpServer({
      name: 'unstable-srv',
      instructions: 'Unstable server instructions.',
    });
    const revived = await createRealMcpServer({
      name: 'unstable-srv',
      instructions: 'Revived server instructions.',
    });
    serversToClose.push(unstable.server, revived.server);
    statusNamesToClean.push('unstable-srv');

    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => unstable.clientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => revived.clientTransport as unknown as StdioClientTransport,
      );

    const servers: Record<string, MCPServerConfig> = {
      'unstable-srv': { command: 'cmd-unstable' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => servers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const eventEmitter = new EventEmitter();
    const updateEvents: unknown[] = [];
    eventEmitter.on('mcp-client-update', (payload) =>
      updateEvents.push(payload),
    );

    const sessionConfig = createSessionConfig({
      sessionId: 'session-unstable',
      servers: () => servers,
      workspaceContext,
      pool,
    });
    const toolRegistry = new ToolRegistry(sessionConfig, eventEmitter);
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    await manager.discoverAllMcpTools(sessionConfig);
    expect(manager.getServerInstructions()).toEqual(
      new Map([['unstable-srv', 'Unstable server instructions.']]),
    );

    const transportsBeforeDrop =
      vi.mocked(StdioClientTransport).mock.calls.length;
    const updatesBeforeDrop = updateEvents.length;
    // Simulate transport drop → PoolEntry marks entry failed and emits 'failed'.
    unstable.clientTransport.onerror?.(new Error('EPIPE broken pipe'));

    expect(manager.getServerStatus('unstable-srv')).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(manager.getServerInstructions()).toEqual(new Map());
    expect(updateEvents.length).toBeGreaterThan(updatesBeforeDrop);

    // The eviction is load-bearing: without it the next pass would take the
    // `existingConnection` early return and never re-acquire, so a server that
    // failed once could never come back for this session.
    await manager.discoverAllMcpToolsIncremental(sessionConfig);
    expect(vi.mocked(StdioClientTransport).mock.calls.length).toBe(
      transportsBeforeDrop + 1,
    );
    expect(manager.getServerInstructions()).toEqual(
      new Map([['unstable-srv', 'Revived server instructions.']]),
    );
  });

  it('keeps instructions across a transient DISCONNECTED blip so identical text is never re-announced', async () => {
    const workspaceContext = makeWorkspace();
    let status = MCPServerStatus.CONNECTED;
    const fakeConn = {
      id: 'flaky::1',
      transportId: 'flaky::1',
      serverName: 'flaky',
      entryIndex: 0,
      client: {
        getStatus: () => status,
        getInstructions: () => 'Flaky server guidance.',
      },
      toolsSnapshot: [],
      promptsSnapshot: [],
      resourcesSnapshot: [],
      updateConfig: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      release: vi.fn(),
    };
    const fakePool = {
      acquire: vi.fn().mockResolvedValue(fakeConn),
      getBudget: vi.fn().mockReturnValue(undefined),
      releaseSession: vi.fn(),
      cancelReconnects: vi.fn(),
    } as unknown as McpTransportPool;

    const sessionConfig = createSessionConfig({
      sessionId: 'session-flaky',
      servers: () => ({ flaky: { command: 'cmd-flaky' } }),
      workspaceContext,
      pool: fakePool,
    });
    const toolRegistry = new ToolRegistry(sessionConfig);
    (
      sessionConfig as unknown as {
        setToolRegistryRef: (r: ToolRegistry) => void;
      }
    ).setToolRegistryRef(toolRegistry);
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    const addHistory = vi.fn();
    const llmClient = new LlmClient(sessionConfig);
    (
      llmClient as unknown as {
        chat: {
          setTools: ReturnType<typeof vi.fn>;
          getHistory: ReturnType<typeof vi.fn>;
          addHistory: ReturnType<typeof vi.fn>;
        };
      }
    ).chat = {
      setTools: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      addHistory,
    };
    const drain = () =>
      (
        llmClient as unknown as {
          drainPendingMcpServerInstructionsReminder: () => void;
        }
      ).drainPendingMcpServerInstructionsReminder();

    await manager.discoverAllMcpTools(sessionConfig);
    expect(manager.getServerInstructions()).toEqual(
      new Map([['flaky', 'Flaky server guidance.']]),
    );

    await llmClient.setTools();
    drain();
    expect(addHistory).toHaveBeenCalledTimes(1);

    // Transient blip: status flips but the entry is still tracked and the
    // negotiated text is unchanged. Instructions must survive so the
    // announcement is not forgotten.
    status = MCPServerStatus.DISCONNECTED;
    expect(manager.getServerInstructions()).toEqual(
      new Map([['flaky', 'Flaky server guidance.']]),
    );
    await llmClient.setTools();
    drain();
    expect(addHistory).toHaveBeenCalledTimes(1);

    // Recovery with identical text must not re-inject a duplicate reminder.
    status = MCPServerStatus.CONNECTED;
    await llmClient.setTools();
    drain();
    expect(addHistory).toHaveBeenCalledTimes(1);

    // Changed text after recovery IS announced again.
    fakeConn.client.getInstructions = () => 'Flaky server guidance v2.';
    await llmClient.setTools();
    drain();
    expect(addHistory).toHaveBeenCalledTimes(2);
    expect(addHistory).toHaveBeenLastCalledWith({
      role: 'user',
      parts: [
        {
          text: buildMcpServerInstructionsReminderFromEntries(
            new Map([['flaky', 'Flaky server guidance v2.']]),
          ),
        },
      ],
    });
  });

  it('merges instructions from both pooled stdio servers and non-pooled SDK MCP servers', async () => {
    const workspaceContext = makeWorkspace();
    const pooledSrv = await createRealMcpServer({
      name: 'pooled-stdio',
      instructions: 'Pooled stdio guidance.',
    });
    serversToClose.push(pooledSrv.server);
    statusNamesToClean.push('pooled-stdio', 'sdk-control');

    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => pooledSrv.clientTransport as unknown as StdioClientTransport,
    );

    const servers: Record<string, MCPServerConfig> = {
      'pooled-stdio': { command: 'cmd-pooled-stdio' },
      'sdk-control': { type: 'sdk' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => servers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const sessionConfig = createSessionConfig({
      sessionId: 'session-mixed',
      servers: () => servers,
      workspaceContext,
      pool,
    });
    const toolRegistry = new ToolRegistry(
      sessionConfig,
      undefined,
      createSdkMessageHandler('sdk-control', 'SDK control-plane guidance.'),
    );
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    await manager.discoverAllMcpTools(sessionConfig);

    expect(manager.getServerInstructions()).toEqual(
      new Map([
        ['pooled-stdio', 'Pooled stdio guidance.'],
        ['sdk-control', 'SDK control-plane guidance.'],
      ]),
    );
  });

  it('queues and refreshes LlmClient server instructions reminders across pooled incremental discovery and reconnect', async () => {
    const workspaceContext = makeWorkspace();
    const v1 = await createRealMcpServer({
      name: 'reloadable-srv',
      instructions: 'Instructions v1',
    });
    const v2 = await createRealMcpServer({
      name: 'reloadable-srv',
      instructions: 'Instructions v2 after restart',
    });
    serversToClose.push(v1.server, v2.server);
    statusNamesToClean.push('reloadable-srv');

    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => v1.clientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => v2.clientTransport as unknown as StdioClientTransport,
      );

    const servers: Record<string, MCPServerConfig> = {
      'reloadable-srv': { command: 'cmd-reloadable' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => servers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const eventEmitter = new EventEmitter();
    const observedSnapshots: Array<Map<string, string>> = [];
    const sessionConfig = createSessionConfig({
      sessionId: 'session-reconnect',
      servers: () => servers,
      workspaceContext,
      pool,
    });
    const toolRegistry = new ToolRegistry(sessionConfig, eventEmitter);
    (
      sessionConfig as unknown as {
        setToolRegistryRef: (r: ToolRegistry) => void;
      }
    ).setToolRegistryRef(toolRegistry);
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    eventEmitter.on('mcp-client-update', () => {
      observedSnapshots.push(manager.getServerInstructions());
    });

    // Wire a real LlmClient with a minimal chat stub to exercise setTools() →
    // queueMcpServerInstructionsReminder() → drainPendingMcpServerInstructionsReminder().
    const addHistory = vi.fn();
    const llmClient = new LlmClient(sessionConfig);
    (
      llmClient as unknown as {
        chat: {
          setTools: ReturnType<typeof vi.fn>;
          getHistory: ReturnType<typeof vi.fn>;
          addHistory: ReturnType<typeof vi.fn>;
        };
      }
    ).chat = {
      setTools: vi.fn(),
      getHistory: vi.fn().mockReturnValue([]),
      addHistory,
    };

    // 1. Pooled incremental discovery → setTools() queues v1 instructions.
    await manager.discoverAllMcpToolsIncremental(sessionConfig);
    expect(observedSnapshots.at(-1)).toEqual(
      new Map([['reloadable-srv', 'Instructions v1']]),
    );

    await llmClient.setTools();
    (
      llmClient as unknown as {
        drainPendingMcpServerInstructionsReminder: () => void;
      }
    ).drainPendingMcpServerInstructionsReminder();
    expect(addHistory).toHaveBeenCalledTimes(1);
    expect(addHistory).toHaveBeenLastCalledWith({
      role: 'user',
      parts: [
        {
          text: buildMcpServerInstructionsReminderFromEntries(
            new Map([['reloadable-srv', 'Instructions v1']]),
          ),
        },
      ],
    });

    // 2. Pooled restart → PoolEntry emits 'reconnected' → mcp-client-update fires
    //    → setTools() queues updated v2 instructions.
    const snapshotsBeforeRestart = observedSnapshots.length;
    const restartResults = await pool.restartByName('reloadable-srv');
    expect(restartResults).toHaveLength(1);
    expect(restartResults[0]?.restarted).toBe(true);

    expect(manager.getServerInstructions()).toEqual(
      new Map([['reloadable-srv', 'Instructions v2 after restart']]),
    );
    expect(observedSnapshots.length).toBeGreaterThan(snapshotsBeforeRestart);
    expect(observedSnapshots.at(-1)).toEqual(
      new Map([['reloadable-srv', 'Instructions v2 after restart']]),
    );

    await llmClient.setTools();
    (
      llmClient as unknown as {
        drainPendingMcpServerInstructionsReminder: () => void;
      }
    ).drainPendingMcpServerInstructionsReminder();
    expect(addHistory).toHaveBeenCalledTimes(2);
    expect(addHistory).toHaveBeenLastCalledWith({
      role: 'user',
      parts: [
        {
          text: buildMcpServerInstructionsReminderFromEntries(
            new Map([['reloadable-srv', 'Instructions v2 after restart']]),
          ),
        },
      ],
    });

    // 3. Disconnect pooled server → clears instructions & emits mcp-client-update.
    const snapshotsBeforeDisconnect = observedSnapshots.length;
    await manager.disconnectServer('reloadable-srv');
    expect(manager.getServerInstructions()).toEqual(new Map());
    expect(observedSnapshots.length).toBeGreaterThan(snapshotsBeforeDisconnect);
    expect(observedSnapshots.at(-1)).toEqual(new Map());
  });

  it('tracks instructions and failed eviction for runtime-added pooled servers', async () => {
    const workspaceContext = makeWorkspace();
    const runtimeSrv = await createRealMcpServer({
      name: 'runtime-pooled',
      instructions: 'Runtime pooled instructions.',
    });
    const runtimeSrv2 = await createRealMcpServer({
      name: 'runtime-pooled-2',
      instructions: 'Runtime pooled 2 instructions.',
    });
    serversToClose.push(runtimeSrv.server, runtimeSrv2.server);
    statusNamesToClean.push('runtime-pooled', 'runtime-pooled-2');

    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => runtimeSrv.clientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => runtimeSrv2.clientTransport as unknown as StdioClientTransport,
      );

    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap',
      servers: () => ({}),
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const eventEmitter = new EventEmitter();
    const updates: number[] = [];
    eventEmitter.on('mcp-client-update', () =>
      updates.push(updates.length + 1),
    );

    const sessionConfig = createSessionConfig({
      sessionId: 'session-runtime',
      servers: () => ({}),
      workspaceContext,
      pool,
    });
    const toolRegistry = new ToolRegistry(sessionConfig, eventEmitter);
    const manager = toolRegistry.getMcpClientManager();
    managersToStop.push(manager);

    await manager.addRuntimeMcpServer(
      'runtime-pooled',
      { command: 'cmd-runtime-pooled' },
      'client-1',
    );
    expect(manager.getServerInstructions()).toEqual(
      new Map([['runtime-pooled', 'Runtime pooled instructions.']]),
    );
    expect(updates.length).toBeGreaterThan(0);

    const updatesBeforeRemove = updates.length;
    await manager.removeRuntimeMcpServer('runtime-pooled', 'client-1');
    expect(manager.getServerInstructions()).toEqual(new Map());
    expect(updates.length).toBeGreaterThan(updatesBeforeRemove);

    await manager.addRuntimeMcpServer(
      'runtime-pooled-2',
      { command: 'cmd-runtime-pooled-2' },
      'client-1',
    );
    expect(manager.getServerInstructions()).toEqual(
      new Map([['runtime-pooled-2', 'Runtime pooled 2 instructions.']]),
    );

    const updatesBeforeFail = updates.length;
    runtimeSrv2.clientTransport.onerror?.(new Error('runtime transport crash'));
    expect(manager.getServerInstructions()).toEqual(new Map());
    expect(updates.length).toBeGreaterThan(updatesBeforeFail);
  });

  it('retains standalone instructions across a blip, drops them on explicit disconnect, and refreshes via discoverMcpToolsForServer reconnect', async () => {
    const workspaceContext = makeWorkspace();
    const standalone = await createRealMcpServer({
      name: 'standalone-srv',
      instructions: 'Standalone guidance.',
    });
    const pooledV1 = await createRealMcpServer({
      name: 'pooled-reconnect',
      instructions: 'Pooled v1',
    });
    const pooledV2 = await createRealMcpServer({
      name: 'pooled-reconnect',
      instructions: 'Pooled v2',
    });
    serversToClose.push(standalone.server, pooledV1.server, pooledV2.server);
    statusNamesToClean.push('standalone-srv', 'pooled-reconnect');

    // 1. Standalone (non-pool) client flips DISCONNECTED via transport onerror.
    vi.mocked(StdioClientTransport).mockImplementationOnce(
      () => standalone.clientTransport as unknown as StdioClientTransport,
    );
    const standaloneConfig = createSessionConfig({
      sessionId: 'session-standalone',
      servers: () => ({ 'standalone-srv': { command: 'cmd-standalone' } }),
      workspaceContext,
    });
    const standaloneRegistry = new ToolRegistry(standaloneConfig);
    const standaloneManager = standaloneRegistry.getMcpClientManager();
    managersToStop.push(standaloneManager);

    await standaloneManager.discoverAllMcpTools(standaloneConfig);
    expect(standaloneManager.getServerInstructions()).toEqual(
      new Map([['standalone-srv', 'Standalone guidance.']]),
    );

    // A transient blip keeps the negotiated text so the announcement survives.
    standalone.clientTransport.onerror?.(new Error('standalone dropped'));
    expect(standaloneManager.getServerStatus('standalone-srv')).toBe(
      MCPServerStatus.DISCONNECTED,
    );
    expect(standaloneManager.getServerInstructions()).toEqual(
      new Map([['standalone-srv', 'Standalone guidance.']]),
    );

    // An explicit disconnect clears the client's instructions and untracks it.
    await standaloneManager.disconnectServer('standalone-srv');
    expect(standaloneManager.getServerInstructions()).toEqual(new Map());

    // 2. Pooled discoverMcpToolsForServer(..., reconnect = true) refreshes instructions.
    vi.mocked(StdioClientTransport)
      .mockImplementationOnce(
        () => pooledV1.clientTransport as unknown as StdioClientTransport,
      )
      .mockImplementationOnce(
        () => pooledV2.clientTransport as unknown as StdioClientTransport,
      );
    const pooledServers: Record<string, MCPServerConfig> = {
      'pooled-reconnect': { command: 'cmd-pooled-reconnect' },
    };
    const bootstrapConfig = createSessionConfig({
      sessionId: 'bootstrap-reconnect',
      servers: () => pooledServers,
      workspaceContext,
    });
    const pool = new McpTransportPool(bootstrapConfig, {
      workspaceContext,
      debugMode: false,
      drainDelayMs: 50,
    });
    poolsToDrain.push(pool);

    const eventEmitter = new EventEmitter();
    const updates: Array<Map<string, string>> = [];
    const sessionConfig = createSessionConfig({
      sessionId: 'session-pooled-reconnect',
      servers: () => pooledServers,
      workspaceContext,
      pool,
    });
    const pooledRegistry = new ToolRegistry(sessionConfig, eventEmitter);
    const pooledManager = pooledRegistry.getMcpClientManager();
    managersToStop.push(pooledManager);

    eventEmitter.on('mcp-client-update', () => {
      updates.push(pooledManager.getServerInstructions());
    });

    await pooledManager.discoverMcpToolsForServer(
      'pooled-reconnect',
      sessionConfig,
    );
    expect(pooledManager.getServerInstructions()).toEqual(
      new Map([['pooled-reconnect', 'Pooled v1']]),
    );

    const updatesBeforeReconnect = updates.length;
    await pooledManager.discoverMcpToolsForServer(
      'pooled-reconnect',
      sessionConfig,
      true,
    );
    expect(pooledManager.getServerInstructions()).toEqual(
      new Map([['pooled-reconnect', 'Pooled v2']]),
    );
    expect(updates.length).toBeGreaterThan(updatesBeforeReconnect);
    expect(updates.at(-1)).toEqual(
      new Map([['pooled-reconnect', 'Pooled v2']]),
    );
  });

  it.each([true, false])(
    'honors the disabled guard on a direct read with no intervening discovery pass (pooled=%s)',
    async (pooled) => {
      const workspaceContext = makeWorkspace();
      const name = pooled ? 'guard-pooled' : 'guard-standalone';
      const text = `${name} guidance.`;
      const srv = await createRealMcpServer({ name, instructions: text });
      serversToClose.push(srv.server);
      statusNamesToClean.push(name);
      vi.mocked(StdioClientTransport).mockImplementationOnce(
        () => srv.clientTransport as unknown as StdioClientTransport,
      );

      const servers: Record<string, MCPServerConfig> = {
        [name]: { command: `cmd-${name}` },
      };
      let pool: McpTransportPool | undefined;
      if (pooled) {
        pool = new McpTransportPool(
          createSessionConfig({
            sessionId: `bootstrap-${name}`,
            servers: () => servers,
            workspaceContext,
          }),
          { workspaceContext, debugMode: false, drainDelayMs: 50 },
        );
        poolsToDrain.push(pool);
      }

      let disabled = new Set<string>();
      const config = createSessionConfig({
        sessionId: `session-${name}`,
        servers: () => servers,
        disabled: () => disabled,
        workspaceContext,
        pool,
      });
      const manager = new ToolRegistry(config).getMcpClientManager();
      managersToStop.push(manager);

      await manager.discoverAllMcpTools(config);
      expect(manager.getServerInstructions()).toEqual(new Map([[name, text]]));

      // The entry stays tracked and CONNECTED across the flip, so only the
      // disabled guard can explain an empty map on this direct read.
      disabled = new Set([name]);
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(manager.getServerInstructions()).toEqual(new Map());

      disabled = new Set<string>();
      expect(manager.getServerInstructions()).toEqual(new Map([[name, text]]));
    },
  );
});
