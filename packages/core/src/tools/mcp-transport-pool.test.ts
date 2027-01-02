/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as ClientLib from '@modelcontextprotocol/client';
import * as SdkClientStdioLib from '@modelcontextprotocol/client/stdio';
import * as GenAiLib from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { MCPServerConfig, type Config } from '../config/config.js';
import type { PoolEntry, PooledConnection } from './mcp-pool-entry.js';
import { connectionIdOf, type McpTransportKind } from './mcp-pool-key.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { MCPServerStatus, updateMCPServerStatus } from './mcp-client.js';
import {
  addMCPStatusChangeListener,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
  setMCPServerExpandedSecrets,
} from './mcp-status.js';
import { WorkspaceMcpBudget } from './mcp-workspace-budget.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import {
  McpTransportPool,
  type McpTransportPoolOptions,
} from './mcp-transport-pool.js';
import { SessionMcpView } from './session-mcp-view.js';
import { ToolRegistry } from './tool-registry.js';

vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@modelcontextprotocol/client')>();
  return { ...actual, Client: vi.fn() };
});
vi.mock('@modelcontextprotocol/client/stdio');
vi.mock('@google/genai');

// F2 (#4175 follow-up — W134): mocked so per-test overrides can make
// `listDescendantPids` throw or return partial signaling. Defaults to
// empty descendants so existing tests behave unchanged.
vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

// F2 (#4175 follow-up — W134): mocked so tests can assert debugLogger.warn
// got the silent-drop sweep observability payload (the production logger is
// session-gated, a no-op without an AsyncLocalStorage session). Singleton
// stub: the factory runs once and `() => stub` returns the same object on
// every `createDebugLogger(...)` call, so the module-load call in
// `mcp-pool-entry.ts` and the test's later retrieval share the same vi.fn
// instances. A per-call object would break that link.
vi.mock('../utils/debugLogger.js', () => {
  const stub = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { createDebugLogger: () => stub };
});

const cliConfig = { getMcpToolIdleTimeoutMs: () => 300000 } as Config;

function mkPoolOptions(
  overrides: Partial<McpTransportPoolOptions> = {},
): McpTransportPoolOptions {
  return {
    workspaceContext: {} as WorkspaceContext,
    debugMode: false,
    drainDelayMs: 1_000, // tight default for fast tests
    ...overrides,
  };
}
const mkPool = (overrides: Partial<McpTransportPoolOptions> = {}) =>
  new McpTransportPool(cliConfig, mkPoolOptions(overrides));
const pooled = (...kinds: McpTransportKind[]) =>
  new Set<McpTransportKind>(kinds);

/** Session registries; `spies` holds their six vi.fn methods. */
function mkSessionRegistries() {
  const spies = {
    registerTool: vi.fn(),
    removeMcpToolsByServer: vi.fn(),
    registerPrompt: vi.fn(),
    removePromptsByServer: vi.fn(),
    registerResource: vi.fn(),
    removeResourcesByServer: vi.fn(),
  };
  const { registerTool, removeMcpToolsByServer } = spies;
  const { registerPrompt, removePromptsByServer } = spies;
  const { registerResource, removeResourcesByServer } = spies;
  return {
    spies,
    tools: { registerTool, removeMcpToolsByServer } as unknown as ToolRegistry,
    prompts: {
      registerPrompt,
      removePromptsByServer,
    } as unknown as PromptRegistry,
    resources: {
      registerResource,
      removeResourcesByServer,
    } as unknown as ResourceRegistry,
  };
}
type Registries = ReturnType<typeof mkSessionRegistries>;
const clearSpies = (r: Registries) => {
  for (const spy of Object.values(r.spies)) spy.mockClear();
};

/**
 * Set up the MCP SDK mocks to simulate a successfully-connecting
 * stdio server with the given tool, prompt and resource names.
 * Returns the SDK client mock so tests can introspect connect calls.
 */
function mockMcpSuccess(
  opts: {
    toolNames?: string[];
    promptNames?: string[];
    resourceNames?: string[];
  } = {},
) {
  const tools = opts.toolNames ?? ['t1'];
  const prompts = opts.promptNames ?? [];
  const resources = opts.resourceNames ?? [];
  const mockedClient = {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    registerCapabilities: vi.fn(),
    setRequestHandler: vi.fn(),
    getServerCapabilities: vi
      .fn()
      .mockReturnValue(prompts.length > 0 ? { prompts: {} } : {}),
    // Method-aware so `prompts/list` and `resources/list` each get a
    // correctly-shaped payload (discoverAndReturn issues both).
    request: vi.fn().mockImplementation((req: { method?: string }) => {
      if (req?.method === 'resources/list') {
        return Promise.resolve({
          resources: resources.map((uri) => ({ uri, name: uri })),
        });
      }
      return Promise.resolve({
        prompts: prompts.map((name) => ({ name, description: 'p' })),
      });
    }),
    listTools: vi.fn().mockResolvedValue({ tools: [] }),
    getInstructions: vi.fn(),
  };
  vi.mocked(ClientLib.Client).mockReturnValue(
    mockedClient as unknown as ClientLib.Client,
  );
  vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue(
    // Provide `close` so McpClient.disconnect()'s `await this.transport.close()`
    // doesn't throw, allowing the test to assert on the SDK Client's close.
    {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as SdkClientStdioLib.StdioClientTransport,
  );
  vi.mocked(GenAiLib.mcpToTool).mockReturnValue({
    tool: () =>
      Promise.resolve({
        functionDeclarations: tools.map((name) => ({
          name,
          parametersJsonSchema: { type: 'object' },
        })),
      }),
  } as unknown as GenAiLib.CallableTool);
  return mockedClient;
}
type McpMock = ReturnType<typeof mockMcpSuccess>;

/** Not async, so the caller keeps `pool.acquire`'s own microtask timing. */
const acquire = (
  pool: McpTransportPool,
  name: string,
  cfg: MCPServerConfig,
  sessionId: string,
  r: Registries = mkSessionRegistries(),
) =>
  pool
    .acquire(name, cfg, sessionId, r.tools, r.prompts, r.resources)
    .then((conn) => {
      conn.project();
      return conn;
    });

/**
 * mockMcpSuccess, a pool, and session 's1' acquiring `node` as `name`.
 * `beforePool` runs after mockMcpSuccess installs the SDK mocks, so it can
 * override them.
 */
async function acquireOne(
  opts: {
    mcp?: Parameters<typeof mockMcpSuccess>[0];
    pool?: Partial<McpTransportPoolOptions>;
    name?: string;
    beforePool?: (mocked: McpMock) => void;
  } = {},
) {
  const mocked = mockMcpSuccess(opts.mcp);
  opts.beforePool?.(mocked);
  const pool = mkPool(opts.pool);
  const cfg = new MCPServerConfig('node');
  const r = mkSessionRegistries();
  const conn = await acquire(pool, opts.name ?? 'srv', cfg, 's1', r);
  return { mocked, pool, cfg, r, conn };
}

const argCfg = (arg: string) => new MCPServerConfig('node', [arg]);
const httpCfg = (url: string, authorization: string) =>
  new MCPServerConfig(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    url,
    { Authorization: authorization },
  );
/** `node` config carrying per-session tool metadata. */
const metaCfg = (
  includeTools: string[],
  trusted: boolean,
  extra: Partial<MCPServerConfig> = {},
) =>
  ({
    command: 'node',
    includeTools,
    trust: trusted,
    alwaysLoadTools: trusted,
    ...extra,
  }) as MCPServerConfig;
const toolMeta = (serverToolName: string, trusted: boolean) => ({
  serverToolName,
  trust: trusted,
  alwaysLoad: trusted,
});
const enforceBudget = (clientBudget: number) =>
  new WorkspaceMcpBudget({ clientBudget, mode: 'enforce' });

const entriesOf = (pool: McpTransportPool) =>
  (pool as unknown as { entries: Map<string, PoolEntry> }).entries;
const entryOf = (pool: McpTransportPool, cfg: MCPServerConfig) =>
  entriesOf(pool).get(connectionIdOf('srv', cfg))!;
/**
 * Silent transport drop on 'srv': flip the entry's client and the global
 * status map to DISCONNECTED, which fires PoolEntry's statusChangeListener
 * (McpClient.onerror does the same in production).
 */
function silentDrop(entry: PoolEntry) {
  (entry as unknown as { client: { status: unknown } }).client.status =
    MCPServerStatus.DISCONNECTED;
  updateMCPServerStatus('srv', MCPServerStatus.DISCONNECTED);
}
/** Invoke the SDK client's `onerror`, assigned by McpClient.connect(). */
const sdkOnError = (mocked: McpMock, error: Error) =>
  (mocked as { onerror?: (e: Error) => void }).onerror?.(error);
/** Records the connection's 'failed' event. */
function captureFailed(conn: PooledConnection) {
  const seen: { event?: { lastError?: string } } = {};
  conn.on('event', (e) => {
    if (e.kind === 'failed') seen.event = e;
  });
  return seen;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('McpTransportPool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('declares MCP Events on a shared connection only while they are active', async () => {
    mockMcpSuccess();
    const cfg = new MCPServerConfig('node');
    const active = {
      ...cliConfig,
      mcpEvents: true,
      getExperimentalZedIntegration: () => true,
    } as unknown as Config;
    const on = await acquire(
      new McpTransportPool(active, mkPoolOptions()),
      'srv',
      cfg,
      's1',
      mkSessionRegistries(),
    );
    const off = await acquire(
      mkPool(),
      'srv',
      cfg,
      's2',
      mkSessionRegistries(),
    );

    expect(on.client.getEvents()?.connectionId).toBeDefined();
    expect(off.client.getEvents()).toBeUndefined();
  });

  it('repairs only the calling App session pooled fingerprint without replay', async () => {
    vi.useRealTimers();
    function serverClient() {
      const client = mockMcpSuccess({
        toolNames: ['app-only'],
        resourceNames: ['ui://srv/app'],
      });
      client.listTools.mockResolvedValue({
        tools: [
          {
            name: 'app-only',
            inputSchema: { type: 'object' },
            _meta: { ui: { visibility: ['app'] } },
          },
        ],
      });
      const callTool = vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Session not found'), { code: -32001 }),
        );
      Object.assign(client, { callTool });
      return { client, callTool };
    }
    const bootstrapClient = serverClient();
    const prompts = new PromptRegistry();
    const resources = new ResourceRegistry();
    const bootstrapConfig = {
      isTrustedFolder: () => true,
      getMcpServers: () => ({ srv: { command: 'node' } }),
      getMcpServerCommand: () => undefined,
      getTargetDir: () => process.cwd(),
      getResourceRegistry: () => resources,
      getPromptRegistry: () => prompts,
      getWorkspaceContext: () => ({}),
      getDebugMode: () => false,
      getSessionId: () => 'bootstrap',
      isMcpServerDisabled: () => false,
      getMcpToolIdleTimeoutMs: () => 0,
      getDisabledTools: () => new Set<string>(),
      getMcpTransportPool: () => pool,
      getToolRegistry: () => bootstrapRegistry,
    } as unknown as Config;
    const pool = new McpTransportPool(
      bootstrapConfig,
      mkPoolOptions({ drainDelayMs: 0 }),
    );
    const bootstrapRegistry = new ToolRegistry(bootstrapConfig);
    const targetResources = new ResourceRegistry();
    let targetRegistry: ToolRegistry | undefined;
    try {
      const bootstrapManager = bootstrapRegistry.getMcpClientManager();
      await bootstrapManager.discoverAllMcpTools(bootstrapConfig);
      await bootstrapManager.discoverAllMcpTools(bootstrapConfig);
      expect(bootstrapClient.client.connect).toHaveBeenCalledOnce();
      expect(bootstrapRegistry.getMcpAppTool('srv', 'app-only')).toBeDefined();
      const targetClient = serverClient();
      const targetConfig = {
        ...bootstrapConfig,
        getSessionId: () => 'target',
        getToolInvocationGuard: () => vi.fn(),
        getMcpServers: () => ({
          srv: { command: 'node', args: ['different-fingerprint'] },
        }),
        getPromptRegistry: () => new PromptRegistry(),
        getResourceRegistry: () => targetResources,
        getToolRegistry: () => targetRegistry!,
      } as unknown as Config;
      targetRegistry = new ToolRegistry(targetConfig);
      await targetRegistry
        .getMcpClientManager()
        .discoverAllMcpTools(targetConfig);
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(2);
      const tool = targetRegistry.getMcpAppTool('srv', 'app-only');
      expect(tool).toBeDefined();
      const received = vi.fn();
      await expect(
        tool!
          .buildForApp({}, received, targetConfig)
          .execute(new AbortController().signal),
      ).rejects.toThrow('MCP App tool call failed.');
      expect(targetClient.callTool).toHaveBeenCalledOnce();
      expect(received).not.toHaveBeenCalled();
      expect(targetClient.client.connect).toHaveBeenCalledTimes(2);
      expect(bootstrapClient.client.connect).toHaveBeenCalledOnce();
      expect(bootstrapClient.client.close).not.toHaveBeenCalled();
      expect(bootstrapRegistry.getMcpAppTool('srv', 'app-only')).toBeDefined();
      expect(resources.getAllResources()).toHaveLength(1);
      expect(targetResources.getAllResources()).toHaveLength(1);
      const repaired = targetRegistry.getMcpAppTool('srv', 'app-only');
      expect(repaired).toBeDefined();
      targetClient.callTool.mockResolvedValue({
        content: [{ type: 'text', text: 'repaired' }],
      });
      await repaired!
        .buildForApp({}, received, targetConfig)
        .execute(new AbortController().signal);
      expect(targetClient.callTool).toHaveBeenCalledTimes(2);
      expect(received).toHaveBeenCalledOnce();
    } finally {
      await targetRegistry?.getMcpClientManager().stop();
      await bootstrapRegistry.getMcpClientManager().stop();
      await pool.drainAll({ timeoutMs: 1000 });
    }
  });

  describe('acquire / release lifecycle', () => {
    it('3 sessions acquiring same key share 1 entry (1 connect call)', async () => {
      const { mocked, pool, cfg, conn } = await acquireOne({
        mcp: { toolNames: ['greet'] },
      });
      const c2 = await acquire(pool, 'srv', cfg, 's2');
      const c3 = await acquire(pool, 'srv', cfg, 's3');

      expect(mocked.connect).toHaveBeenCalledTimes(1);
      expect(conn.id).toBe(c2.id);
      expect(c2.id).toBe(c3.id);
      // All three sessions appear in the pool snapshot for the entry.
      const snap = pool.getSnapshot();
      expect(snap.byName['srv'].entryCount).toBe(1);
      expect(snap.byName['srv'].entrySummary[0].refs).toBe(3);
    });

    it('refreshes one session metadata in place without mutating the shared snapshot', async () => {
      const mocked = mockMcpSuccess({
        toolNames: ['alpha', 'beta'],
        promptNames: ['alpha', 'beta'],
        resourceNames: ['file:///metadata'],
      });
      const pool = mkPool();
      const r = mkSessionRegistries();
      const cfg = metaCfg(['alpha'], false);
      const connection = await acquire(pool, 'srv', cfg, 's1', r);
      const s = r.spies;
      expect(s.registerTool).toHaveBeenCalledOnce();
      expect(s.registerTool.mock.calls[0][0]).toMatchObject(
        toolMeta('alpha', false),
      );
      expect(connection.toolsSnapshot).toHaveLength(2);
      expect(connection.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(
        true,
      );
      expect(s.registerPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'alpha' }),
      );
      expect(s.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'file:///metadata' }),
      );

      clearSpies(r);
      connection.updateConfig(metaCfg(['beta'], true));

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(s.removeMcpToolsByServer).toHaveBeenCalledOnce();
      expect(s.registerTool).toHaveBeenCalledOnce();
      expect(s.registerTool.mock.calls[0][0]).toMatchObject(
        toolMeta('beta', true),
      );
      expect(s.removePromptsByServer).toHaveBeenCalledOnce();
      expect(s.registerPrompt).toHaveBeenCalledOnce();
      expect(s.registerPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'beta' }),
      );
      expect(s.removeResourcesByServer).toHaveBeenCalledOnce();
      expect(s.registerResource).toHaveBeenCalledOnce();
      expect(connection.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(
        true,
      );

      clearSpies(r);
      connection.updateConfig(
        metaCfg(['beta(args)', 'beta'], true, { excludeTools: [] }),
      );
      for (const spy of Object.values(s)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('projects different metadata for sessions sharing one transport', async () => {
      const mocked = mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool();
      const r1 = mkSessionRegistries();
      const r2 = mkSessionRegistries();
      const [cfg1, cfg2] = [metaCfg(['alpha'], false), metaCfg(['beta'], true)];
      const first = await acquire(pool, 'srv', cfg1, 's1', r1);
      const second = await acquire(pool, 'srv', cfg2, 's2', r2);

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(first.id).toBe(second.id);
      expect(r1.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('alpha', false)),
      );
      expect(r2.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );
      expect(first.toolsSnapshot).toBe(second.toolsSnapshot);
      expect(first.toolsSnapshot.every((tool) => !tool.alwaysLoad)).toBe(true);
    });

    it('refreshes only the targeted session on a shared transport', async () => {
      mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool();
      const r1 = mkSessionRegistries();
      const r2 = mkSessionRegistries();
      const cfg = metaCfg(['alpha'], false);
      const first = await acquire(pool, 'srv', cfg, 's1', r1);
      await acquire(pool, 'srv', metaCfg(['beta'], false), 's2', r2);
      clearSpies(r1);
      clearSpies(r2);

      first.updateConfig(metaCfg(['beta'], true));

      // Session 1 reprojects with its new metadata.
      expect(r1.spies.registerTool).toHaveBeenCalledOnce();
      expect(r1.spies.registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );

      // Session 2 must see zero registry traffic: a refresh for one
      // subscriber must not broadcast to siblings (tool loss + trust bleed).
      for (const spy of Object.values(r2.spies)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('rejects updateConfig on terminated entries and detached sessions', async () => {
      const { pool, cfg, conn } = await acquireOne();
      const entry = entryOf(pool, cfg);

      // A released lease is no longer a way to change the session.
      const gone = await acquire(pool, 'srv', cfg, 's2');
      gone.release();
      expect(() => gone.updateConfig(cfg)).toThrow(/released MCP connection/);

      // Terminated-entry guard: a silent transport drop flips the active
      // entry to 'failed' (W120), after which refreshes must fail closed.
      silentDrop(entry);
      expect(entry.currentState).toBe('failed');
      expect(() => conn.updateConfig(cfg)).toThrow(/released MCP connection/);
    });

    it('refreshes unpooled metadata while keeping transport identity stable', async () => {
      const mocked = mockMcpSuccess({ toolNames: ['alpha', 'beta'] });
      const pool = mkPool({ pooledTransports: pooled() });
      const cfg = metaCfg(['alpha'], false);
      const r = mkSessionRegistries();
      const connection = await acquire(pool, 'srv', cfg, 's1', r);

      expect(connection.id).toBe('srv::unpooled-0');
      expect(connection.transportId).toBe(connectionIdOf('srv', cfg));
      const capturedTransportId = connection.transportId;
      const { registerTool, removeMcpToolsByServer } = r.spies;
      expect(registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('alpha', false)),
      );

      clearSpies(r);
      connection.updateConfig(metaCfg(['beta'], true));

      expect(mocked.connect).toHaveBeenCalledOnce();
      expect(removeMcpToolsByServer).toHaveBeenCalledOnce();
      expect(registerTool).toHaveBeenCalledOnce();
      expect(registerTool).toHaveBeenCalledWith(
        expect.objectContaining(toolMeta('beta', true)),
      );

      (cfg as { command?: string }).command = 'different-command';
      expect(connection.transportId).toBe(capturedTransportId);

      connection.release();
      expect(() =>
        connection.updateConfig({ command: 'node' } as MCPServerConfig),
      ).toThrow(/released MCP connection/);
    });

    it('resources discovered via the pool reach the session resource registry', async () => {
      const { r } = await acquireOne({
        mcp: { toolNames: ['t1'], resourceNames: ['file:///doc.txt'] },
      });

      // discoverAndReturn → markActive → attach replay → applyResources
      // registers the snapshot into THIS session's resource registry,
      // tagged with the originating serverName.
      expect(r.resources.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'file:///doc.txt', serverName: 'srv' }),
      );
    });

    it('different env between two sessions creates 2 distinct entries (credential isolation)', async () => {
      const mocked = mockMcpSuccess();
      // Default pooledTransports excludes http (V21 C8 opt-in); enable
      // it so the credential-isolation invariant can be tested in pool
      // mode (otherwise both sessions take the unpooled bypass path,
      // which is trivially isolated by construction).
      const pool = mkPool({
        pooledTransports: pooled('stdio', 'websocket', 'http'),
      });
      const cfgA = httpCfg('https://api.x', 'tokenA');
      const cfgB = httpCfg('https://api.x', 'tokenB');
      const cA = await acquire(pool, 'srv', cfgA, 's1');
      const cB = await acquire(pool, 'srv', cfgB, 's2');
      expect(cA.id).not.toBe(cB.id);
      expect(mocked.connect).toHaveBeenCalledTimes(2);
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(2);
    });

    it('release brings refs to 0 → starts drain timer; new acquire within drain cancels', async () => {
      const { pool, cfg } = await acquireOne();
      pool.release(`srv::${'a'.repeat(16)}` as never, 'unknown'); // unknown id no-op
      pool.releaseSession('s1');
      // Drain timer started; reacquire within 1s cancels.
      await vi.advanceTimersByTimeAsync(500);
      const c2 = await acquire(pool, 'srv', cfg, 's2');
      expect(c2).toBeDefined();
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(1);
    });

    it('release brings refs to 0 + drain timer expires → entry closed', async () => {
      const { pool } = await acquireOne({ pool: { drainDelayMs: 100 } });
      pool.releaseSession('s1');
      await vi.advanceTimersByTimeAsync(150);
      // Entry removed via onClosed callback.
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('tracks unpooled entries so releaseSession closes them immediately', async () => {
      const { mocked, pool } = await acquireOne({
        pool: { pooledTransports: pooled() },
      });
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(1);

      pool.releaseSession('s1');
      expect(pool.getSnapshot().total).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      expect(mocked.close).toHaveBeenCalledTimes(1);
    });

    it('applies session-level includeTools/excludeTools to unpooled tools (W81/W87)', async () => {
      mockMcpSuccess({ toolNames: ['allowed', 'denied'] });
      const pool = mkPool({ pooledTransports: pooled() });
      // MCPServerConfig positional: 9=trust, 11=includeTools, 12=excludeTools
      const cfg = new MCPServerConfig(
        'node',
        undefined, // args
        undefined, // env
        undefined, // cwd
        undefined, // url
        undefined, // httpUrl
        undefined, // headers
        undefined, // tcp
        undefined, // timeout
        true, // trust
        undefined, // description
        undefined, // includeTools
        ['denied'], // excludeTools
      );
      const r = mkSessionRegistries();
      await acquire(pool, 'srv', cfg, 's1', r);
      const { registerTool } = r.spies;
      // Pre-fix (legacy `discover()` + `attach(skipReplay: true)`) registered
      // BOTH tools, ignoring the session-level excludeTools and dropping
      // trust. The W81 fix routes through `discoverAndReturn` →
      // `markActive(snap)` → `attach` (no skipReplay), so `view.applyTools`
      // filters `denied` out and propagates cfg.trust to the registered tool.
      const registeredNames = registerTool.mock.calls.map(
        (args) => (args[0] as { name: string }).name,
      );
      expect(registeredNames).toEqual(['mcp__srv__allowed']);
      expect(registerTool).toHaveBeenCalledTimes(1);
      const registeredTool = registerTool.mock.calls[0]?.[0] as {
        trust?: boolean;
      };
      expect(registeredTool?.trust).toBe(true);
    });

    it('ends an unpooled acquire whose session is released while it connects', async () => {
      const connectGate = deferred();
      const mocked = mockMcpSuccess();
      mocked.connect.mockImplementation(() => connectGate.promise);
      const pool = mkPool({ pooledTransports: pooled() });
      const r = mkSessionRegistries();
      const cfg = new MCPServerConfig('node');
      const acquirePromise = acquire(pool, 'srv', cfg, 's1', r);
      await Promise.resolve();
      await Promise.resolve();

      pool.releaseSession('s1');
      await expect(acquirePromise).rejects.toThrow(/was cancelled/);
      // The connect finishing later changes nothing.
      connectGate.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(pool.getSnapshot().total).toBe(0);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
      // Acquiring registers nothing, so there is nothing to take back.
      for (const spy of Object.values(r.spies)) {
        expect(spy).not.toHaveBeenCalled();
      }
    });
  });

  describe('pooled in-flight acquire (W90)', () => {
    it('transitions zombie entry to failed when transport silently drops, evicting from pool (W120)', async () => {
      // Pre-W120: McpClient.onerror / a silent transport drop writes
      // DISCONNECTED to the global serverStatuses; statusChangeListener
      // mirrored it into localStatus but state stayed 'active', so the pool
      // fast-path attached new sessions to the zombie entry, replayed stale
      // tools, and every tool call failed on the dead transport. Post-W120
      // the listener sets state='failed' synchronously when localStatus
      // flips to DISCONNECTED on an active entry (gated by
      // !restartInProgress so intentional restart-mid-disconnect doesn't
      // trip it), and emits 'failed'.
      const { pool, cfg, conn } = await acquireOne();
      const failed = captureFailed(conn);
      const entry = entryOf(pool, cfg);
      silentDrop(entry);

      expect(failed.event).toBeDefined();

      // W127: pre-W122 the entry stayed in `pool.entries` (the listener
      // didn't call `onClosed`) and the fast-path `attach()` rejected with
      // "Cannot attach to PoolEntry in state failed". W122 evicts it
      // synchronously via `onClosed`, and W125 adds a defense-in-depth
      // isTerminated() pre-check + try/catch fall-through, so a fresh
      // acquire for the same (name, cfg) misses the fast-path entirely and
      // spawns a new entry: the pool self-heals.
      const conn2 = await acquire(pool, 'srv', cfg, 's2');
      // entryIndex 1 confirms a NEW entry, not the zombie (entryIndex 0).
      expect(conn2.entryIndex).toBe(1);
      // pool.entries holds the fresh entry under the same id; the failed
      // one was evicted via the W122 onClosed call.
      expect(entryOf(pool, cfg)).not.toBe(entry);
    });

    it('reconnects after an SDK transport drop during the drain window', async () => {
      const { pool, cfg, conn, mocked } = await acquireOne({
        pool: { drainDelayMs: 1_000 },
      });
      pool.releaseSession('s1');

      const entry = entryOf(pool, cfg);
      sdkOnError(mocked, new Error('EPIPE: connection lost'));
      expect(entry.currentState).toBe('failed');

      const next = await acquire(pool, 'srv', cfg, 's2');
      expect(next.entryIndex).not.toBe(conn.entryIndex);
      expect(next.client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      expect(mocked.connect).toHaveBeenCalledTimes(2);
    });

    it('W125 else-if path: stale terminal entry evicted with budget released (R22 W125-followup A)', async () => {
      // Race: `forceShutdown` has run its sync part (state='closed' +
      // listener detach + emit + subscriber detach) but its async tail
      // (`await sweepAndDisconnect` → `updateGlobalStatus` → `onClosed`) is
      // pending, so pool.entries still holds the terminal entry and a
      // concurrent `pool.acquire` for the same id hits W125's else-if path.
      // Pre-R22 its bare `entries.delete(id)` leaked the budget slot for
      // good: the entry's own onClosed (firing once the sweep finished) saw
      // `entries.get(id) === undefined` and skipped the release. Post-R22
      // eviction routes through `evictEntry`, which releases the slot
      // inline, and `onClosed`'s identity check makes its later eviction a
      // safe no-op.
      const budget = enforceBudget(1);
      const { pool, cfg } = await acquireOne({ pool: { budget } });
      expect(budget.getReservedSlots()).toEqual(['srv']);
      const targetId = connectionIdOf('srv', cfg);
      const entries = entriesOf(pool);
      const oldEntry = entries.get(targetId)!;
      // Fire-and-forget: the sync part runs now, while
      // `await sweepAndDisconnect` and `onClosed` stay queued as microtasks.
      void oldEntry.forceShutdown('manual');
      expect(oldEntry.currentState).toBe('closed');
      // Critical precondition: pool.entries STILL has the terminal entry
      // (onClosed hasn't run). Without this the else-if path is unreachable.
      expect(entries.get(targetId)).toBe(oldEntry);

      // Concurrent acquire for the same fingerprint: existing &&
      // existing.isTerminated() → evictEntry → spawn → fresh entry.
      const conn2 = await acquire(pool, 'srv', cfg, 's2');
      // Fresh entry: different object, different entryIndex.
      const newEntry = entries.get(targetId)!;
      expect(newEntry).not.toBe(oldEntry);
      expect(conn2.entryIndex).toBe(1);
      // Released by evictEntry, re-reserved by the spawn: net 1 slot, not
      // the 0 (leak) of pre-R22 nor the 2 of a double-reserve regression.
      expect(budget.getReservedSlots()).toEqual(['srv']);

      // Drain the pending forceShutdown microtasks: the OLD entry's onClosed
      // hits `evictEntry`'s identity check (current === newEntry, not
      // oldEntry) and no-ops. The new entry must survive intact.
      await vi.runAllTimersAsync();
      expect(entries.get(targetId)).toBe(newEntry);
      expect(budget.getReservedSlots()).toEqual(['srv']);
    });

    it('PoolEntry.attach rejects on terminal-state entry (W90 contract — direct probe; W125 made the pool fast-path self-heal so we exercise the guard at the entry level)', async () => {
      // The W90 guard catches a `forceShutdown` landing on the spawned entry
      // between `spawnEntry.entries.set` and our post-await `attach`. That
      // production window is essentially zero microtasks (markActive →
      // return → inFlight resolution are all sync), so we test the GUARD
      // directly rather than reconstructing the race. Pre-W125 the contract
      // also surfaced through the pool fast-path ("Cannot attach to
      // PoolEntry in state closed" out of `pool.acquire`); W125 wraps that
      // call in try/catch + falls through to spawn, so a session-level
      // acquire NEVER sees it (see the W120 test above). `PoolEntry.attach`
      // still throws on `closed`/`failed`, which the W90 post-await guard's
      // `entry.isTerminated()` branch relies on, so probe it directly.
      const { pool, cfg } = await acquireOne();
      const entry = entryOf(pool, cfg);
      // forceShutdown sets state='closed' synchronously before any await:
      // the same precondition the W90 post-await guard depends on.
      void entry.forceShutdown('manual');
      expect(entry.isTerminated()).toBe(true);
      const view = new SessionMcpView(
        mkSessionRegistries().tools,
        mkSessionRegistries().prompts,
        mkSessionRegistries().resources,
        's2',
        'srv',
        cfg,
      );
      expect(() => entry.attach('s2', view)).toThrow(
        /Cannot attach to PoolEntry/,
      );
    });

    it('ends a pooled acquire whose session is released while it connects, and the spawn with it', async () => {
      const connectGate = deferred();
      const mocked = mockMcpSuccess({ toolNames: ['t1'] });
      mocked.connect.mockImplementationOnce(() => connectGate.promise);

      const budget = enforceBudget(1);
      const pool = mkPool({ drainDelayMs: 100, budget });
      const cfg = new MCPServerConfig('node');
      const r = mkSessionRegistries();
      const acquirePromise = acquire(pool, 'srv', cfg, 's1', r);
      await Promise.resolve();
      pool.releaseSession('s1');
      await expect(acquirePromise).rejects.toThrow(/was cancelled/);

      // Nobody waits for the spawn any more: it is given up at once, with
      // its budget slot, and its late connect leaves nothing behind.
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
      expect(budget.getReservedSlots()).toEqual([]);
      connectGate.resolve();
      await vi.advanceTimersByTimeAsync(150);
      expect(pool.getSnapshot().total).toBe(0);
      expect(mocked.close).toHaveBeenCalled();
      for (const spy of Object.values(r.spies)) {
        expect(spy).not.toHaveBeenCalled();
      }

      // The id is not dead: the same session can acquire again.
      const again = await acquire(pool, 'srv', cfg, 's1', r);
      expect(again.toolsSnapshot).toHaveLength(1);
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(1);
    });

    it.each([0, 1])(
      'keeps a published entry accounted for with %i remaining leases',
      async (leases) => {
        mockMcpSuccess();
        const budget = enforceBudget(1);
        const pool = mkPool({ drainDelayMs: 100, budget });
        const cfg = new MCPServerConfig('node');
        let second: Promise<PooledConnection> | undefined;
        const onPublished = (name: string) => {
          if (name !== 'srv' || !pool.getSnapshot().byName['srv']) return;
          removeMCPStatusChangeListener(onPublished);
          queueMicrotask(() => {
            if (leases) second = acquire(pool, 'srv', cfg, 's2');
            pool.releaseSession('s1');
          });
        };
        addMCPStatusChangeListener(onPublished);
        try {
          await expect(acquire(pool, 'srv', cfg, 's1')).rejects.toThrow(
            /was cancelled/,
          );
          const conn = await second;
          expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(
            leases,
          );
          expect(budget.getReservedSlots()).toEqual(['srv']);

          await vi.advanceTimersByTimeAsync(100);
          expect(pool.getSnapshot().total).toBe(leases);
          if (conn) {
            expect(budget.getReservedSlots()).toEqual(['srv']);
            conn.release();
            await vi.advanceTimersByTimeAsync(100);
          }
          expect(pool.getSnapshot().total).toBe(0);
          expect(budget.getReservedSlots()).toEqual([]);
        } finally {
          removeMCPStatusChangeListener(onPublished);
          await pool.drainAll();
        }
      },
    );

    it('keeps a spawn that another session still waits for', async () => {
      const connectGate = deferred();
      const mocked = mockMcpSuccess({ toolNames: ['t1'] });
      mocked.connect.mockImplementationOnce(() => connectGate.promise);
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      const first = acquire(pool, 'srv', cfg, 's1');
      const second = acquire(pool, 'srv', cfg, 's2');
      await Promise.resolve();
      pool.releaseSession('s1');
      await expect(first).rejects.toThrow(/was cancelled/);
      connectGate.resolve();
      await second;
      expect(mocked.connect).toHaveBeenCalledTimes(1);
      expect(pool.getSnapshot().byName['srv'].entrySummary[0].refs).toBe(1);
    });

    it('rolls back early reverse-index insertion when spawnInFlight rejects', async () => {
      // A wait that joined a spawn is tracked for its session before the
      // await, so a concurrent releaseSession during the spawn window can
      // end it; a rejected spawn must leave no trace of the session.
      const mocked = mockMcpSuccess();
      mocked.connect.mockRejectedValueOnce(new Error('boom-connect'));
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      const first = acquire(pool, 'srv', cfg, 's1');
      // Yield so 's1' enters spawnInFlight; 's2' joins via in-flight.
      await Promise.resolve();
      const second = acquire(pool, 'srv', cfg, 's2');

      await expect(first).rejects.toThrow(/boom-connect/);
      await expect(second).rejects.toThrow(/boom-connect/);

      // Reverse index must be empty for both sessions: releasing either is
      // a no-op (no stale id pointing at the never-spawned entry).
      pool.releaseSession('s1');
      pool.releaseSession('s2');
      expect(pool.getSnapshot().total).toBe(0);

      // Sanity: a fresh acquire on the same name now succeeds via a
      // brand-new spawn (no leftover state).
      mocked.connect.mockResolvedValueOnce(undefined);
      const c = await acquire(pool, 'srv', cfg, 's3');
      expect(c).toBeDefined();
    });

    it('redacts expanded secrets from pool spawn failure debug logs', async () => {
      const secret = 'pool-spawn-failure-secret';
      const stub = createDebugLogger('test') as unknown as { error: Mock };
      stub.error.mockClear();
      setMCPServerExpandedSecrets('srv', [secret]);
      try {
        const mocked = mockMcpSuccess();
        mocked.connect.mockRejectedValueOnce(
          new Error(`boom argv=--key=${secret}`),
        );
        const pool = mkPool();
        const cfg = new MCPServerConfig('node');
        await expect(acquire(pool, 'srv', cfg, 's1')).rejects.toThrow(/boom/);
        const logs = stub.error.mock.calls
          .map((args) => args.map(String).join(' '))
          .join('\n');
        expect(logs).not.toContain(secret);
        expect(logs).toContain('[redacted]');
      } finally {
        removeMCPServerStatus('srv');
      }
    });

    // F2 (#4175 follow-up — W133-a / W134 PR B): self-heal observability.
    // W133-a threads the upstream `McpClient.onerror` cause into the
    // silent-drop 'failed' event's `lastError`; W134 surfaces orphan-process
    // pressure to operators via a structured warn log when the silent-drop's
    // `sweepAndDisconnect` throws on pid discovery or partially signals
    // descendants.

    it('threads upstream onerror cause into failed event lastError (W133-a)', async () => {
      // Pre-fix the silent-drop 'failed' event's `lastError` carried only
      // the synthetic marker 'transport disconnected (silent transport
      // drop)', so operators triaging it had to grep daemon `--debug` logs
      // for the matching `MCP ERROR (...)` line. Post-fix McpClient.onerror
      // stores the error in `lastTransportError` and the W120 silent-drop
      // block reads it via `getLastTransportError()` to append `: <message>`.
      const { mocked, conn } = await acquireOne();
      const failed = captureFailed(conn);

      // Production path: the `onerror` arrow McpClient.connect() assigned
      // during acquire sets `this.lastTransportError = error` AND
      // `updateStatus(DISCONNECTED)` synchronously, so the error is in place
      // by the time the W120 listener fires.
      sdkOnError(mocked, new Error('EPIPE: connection lost'));

      expect(failed.event).toBeDefined();
      expect(failed.event?.lastError).toContain('EPIPE: connection lost');
      // Keep the literal pre-fix marker so operator log-grep tooling that
      // targets `silent transport drop` keeps matching.
      expect(failed.event?.lastError).toContain('silent transport drop');
    });

    it('falls back to synthetic-only marker when no upstream onerror was captured (W133-a fallback)', async () => {
      // Guards the narrow race where the W120 listener fires from an
      // external `updateMCPServerStatus(name, DISCONNECTED)` write that did
      // NOT come from McpClient.onerror (e.g. a sibling fingerprint's
      // `client.disconnect()` writing the shared map):
      // `getLastTransportError()` returns undefined and the caller falls
      // back to the synthetic-only string existing W120/W131 tests relied on.
      const { pool, cfg, conn } = await acquireOne();
      const failed = captureFailed(conn);

      // Bypass McpClient.onerror — write directly to the shared map.
      silentDrop(entryOf(pool, cfg));

      expect(failed.event).toBeDefined();
      // Synthetic-only string (no `: <message>` suffix).
      expect(failed.event?.lastError).toBe(
        'transport disconnected (silent transport drop)',
      );
    });

    it('redacts expanded secrets from the silent-drop failed event lastError', async () => {
      const secret = 'pool-failed-event-secret';
      setMCPServerExpandedSecrets('srv', [secret]);
      try {
        const { mocked, conn } = await acquireOne();
        const failed = captureFailed(conn);
        sdkOnError(mocked, new Error(`EPIPE argv=--key=${secret}`));
        expect(failed.event).toBeDefined();
        expect(failed.event?.lastError).not.toContain(secret);
        expect(failed.event?.lastError).toContain('[redacted]');
      } finally {
        removeMCPServerStatus('srv');
      }
    });

    const OBSERVABILITY = 'silent-drop sweep observability';
    const findObservability = (warn: Mock) =>
      warn.mock.calls.find(
        (c) => typeof c[0] === 'string' && c[0].includes(OBSERVABILITY),
      );
    /**
     * Silent drop via the production onerror flow on an entry whose
     * transport has a pid; resolves to the observability warn message.
     * `configureSweep` sets the pid-descendants mocks.
     */
    const sweepWarn = async (configureSweep: () => void) => {
      // Singleton stub (see the vi.mock above): this is the warn vi.fn that
      // mcp-pool-entry.ts captured at module load. Clear earlier tests' calls.
      const warn = createDebugLogger('McpPool:Entry').warn as Mock;
      warn.mockClear();
      const { mocked } = await acquireOne({
        beforePool: () => {
          // The default transport mock has no `pid`; a numeric one passes
          // the helper's `t.pid > 0` guard so sweepAndDisconnect actually
          // invokes listDescendantPids.
          vi.mocked(SdkClientStdioLib.StdioClientTransport).mockReturnValue({
            close: vi.fn().mockResolvedValue(undefined),
            pid: 99999,
          } as unknown as SdkClientStdioLib.StdioClientTransport);
          configureSweep();
        },
      });
      sdkOnError(mocked, new Error('upstream EPIPE'));
      // sweepAndDisconnect runs asynchronously off the silent-drop chain;
      // wait for the chain's `.then(...)` (which decides on the warn).
      await vi.waitFor(() => {
        expect(findObservability(warn)).toBeDefined();
      });
      return findObservability(warn)![0] as string;
    };

    it('emits structured warn log when silent-drop sweep throws on pid discovery (W134)', async () => {
      // Pre-fix `void this.sweepAndDisconnect('silent_drop')` swallowed the
      // pid-sweep failure entirely: operators detecting orphan-process
      // pressure had no signal beyond tailing `--debug warn+` for the inner
      // sweep log line. Post-fix the silent-drop chain captures the
      // SweepResult and emits a structured outer warn when `pidSweepError`
      // is set. The sweep throws as when pgrep is blocked by a sandbox or a
      // similar enumeration failure.
      const message = await sweepWarn(() => {
        vi.mocked(listDescendantPids).mockRejectedValueOnce(
          new Error('pgrep blocked by sandbox'),
        );
      });

      // The payload carries the orphan-process-pressure hint and the
      // underlying pid-sweep error message.
      expect(message).toContain('orphan-process pressure');
      expect(message).toContain('pgrep blocked by sandbox');
      // F2 (#4175 follow-up — copilot review T2 on #4460): when the pid
      // sweep itself throws, the counts are genuinely unmeasured; an
      // explicit sentinel distinguishes "not measured" from "0 found".
      expect(message).toContain('descendantsFound=unknown');
      expect(message).toContain('descendantsSignaled=unknown');
    });

    it('emits structured warn log when silent-drop sweep partially signals descendants (W134 partial-signal)', async () => {
      // Pre-fix a partial signal (sigtermPids killed fewer than
      // listDescendantPids found: child exited mid-loop, EPERM on a child
      // the daemon doesn't own, etc.) had no operator-facing signal
      // (sweepAndDisconnect logged the success-with-partial path at
      // `debug`). Post-fix the silent-drop chain compares
      // descendantsSignaled with descendantsFound and emits the same outer
      // warn even though sweepAndDisconnect itself didn't throw.
      const message = await sweepWarn(() => {
        // Discovered 3 descendants; only signaled 1.
        vi.mocked(listDescendantPids).mockResolvedValueOnce([1001, 1002, 1003]);
        vi.mocked(sigtermPids).mockReturnValueOnce(1);
      });

      // descendantsFound=3 / descendantsSignaled=1; pidSweepError=none.
      expect(message).toContain('descendantsFound=3');
      expect(message).toContain('descendantsSignaled=1');
      expect(message).toContain('pidSweepError=none');
      expect(message).toContain('orphan-process pressure');
    });
  });

  describe('spawnInFlight dedupe', () => {
    it('5 concurrent acquires for same key → 1 spawn', async () => {
      const mocked = mockMcpSuccess();
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => acquire(pool, 'srv', cfg, `s${i}`)),
      );
      expect(mocked.connect).toHaveBeenCalledTimes(1);
      // All 5 handles share the same id.
      const ids = new Set(results.map((c) => c.id));
      expect(ids.size).toBe(1);
    });
  });

  /** One session 's1' holding srvA (`node`) and srvB (`node -v`). */
  const acquireTwoNames = async (pool: McpTransportPool) => {
    const r = mkSessionRegistries();
    await acquire(pool, 'srvA', new MCPServerConfig('node'), 's1', r);
    await acquire(pool, 'srvB', argCfg('-v'), 's1', r);
  };

  describe('releaseSession reverse index (V21-2)', () => {
    it('drops all entries the session holds in a single call', async () => {
      mockMcpSuccess();
      const pool = mkPool();
      await acquireTwoNames(pool);
      const beforeSnap = pool.getSnapshot();
      expect(beforeSnap.byName['srvA'].entrySummary[0].refs).toBe(1);
      expect(beforeSnap.byName['srvB'].entrySummary[0].refs).toBe(1);

      pool.releaseSession('s1');
      const afterSnap = pool.getSnapshot();
      expect(afterSnap.byName['srvA'].entrySummary[0].refs).toBe(0);
      expect(afterSnap.byName['srvB'].entrySummary[0].refs).toBe(0);
    });
  });

  describe('restartByName (§13)', () => {
    it('restart returns per-entry results when 1 entry matches', async () => {
      const { pool } = await acquireOne();
      const results = await pool.restartByName('srv');
      expect(results).toHaveLength(1);
      expect(results[0].restarted).toBe(true);
      expect(results[0].entryIndex).toBe(0);
    });

    it('redacts expanded secrets from restart failure logs and results', async () => {
      const secret = 'pool-restart-failure-secret';
      const stub = createDebugLogger('test') as unknown as { error: Mock };
      stub.error.mockClear();
      setMCPServerExpandedSecrets('srv', [secret]);
      try {
        const { mocked, pool, conn } = await acquireOne();
        const failed = captureFailed(conn);
        mocked.connect.mockRejectedValueOnce(
          new Error(`restart argv=--key=${secret}`),
        );
        const results = await pool.restartByName('srv');
        expect(results).toHaveLength(1);
        expect(results[0].restarted).toBe(false);
        expect(results[0].reason).not.toContain(secret);
        expect(results[0].reason).toContain('[redacted]');
        expect(failed.event).toBeDefined();
        expect(failed.event?.lastError).not.toContain(secret);
        expect(failed.event?.lastError).toContain('[redacted]');
        const logs = stub.error.mock.calls
          .map((args) => args.map(String).join(' '))
          .join('\n');
        expect(logs).not.toContain(secret);
        expect(logs).toContain('[redacted]');
      } finally {
        removeMCPServerStatus('srv');
      }
    });

    it('re-arms drain timer when restarting an idle entry (W85/W106)', async () => {
      // Pre-W85/W106: doRestart cancels both drainTimer and maxIdleTimer at
      // the top and never re-armed them on success. Restarting
      // (/workspace/mcp/<srv>/restart) an entry with refs=0 (detached,
      // draining) moved it 'draining' → 'active' with both timers off, so
      // it sat active until the next acquire/restart/drainAll. Post-fix the
      // success path re-arms the drain timer because refs.size === 0.
      const { pool } = await acquireOne({ pool: { drainDelayMs: 100 } });
      // Detach: drain timer starts (refs=0).
      pool.releaseSession('s1');
      expect(pool.getSnapshot().byName['srv'].entryCount).toBe(1);

      const results = await pool.restartByName('srv');
      expect(results[0].restarted).toBe(true);

      // The re-armed drain timer should fire after the grace period
      // and close the entry — same lifecycle as a normal idle detach.
      await vi.advanceTimersByTimeAsync(150);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('restartByName with entryIndex filters to a single entry', async () => {
      mockMcpSuccess();
      const pool = mkPool({ pooledTransports: pooled('stdio', 'http') });
      await acquire(pool, 'srv', httpCfg('https://x', 'A'), 'sA');
      await acquire(pool, 'srv', httpCfg('https://x', 'B'), 'sB');

      const onlyOne = await pool.restartByName('srv', { entryIndex: 0 });
      expect(onlyOne).toHaveLength(1);
      expect(onlyOne[0].entryIndex).toBe(0);

      const all = await pool.restartByName('srv');
      expect(all).toHaveLength(2);
    });

    it('restartByName returns [] when no entries match', async () => {
      mockMcpSuccess();
      const results = await mkPool().restartByName('nonexistent');
      expect(results).toEqual([]);
    });

    it('restart fans out updated tool snapshot to attached subscribers (F2 commit 5 R3 / W40)', async () => {
      // Wenshao W40 review fold-in: the R3 fix (commit 5) added a
      // post-restart fan-out over `entry.subscribers` calling
      // `view.applyTools(this.toolsSnapshot)` / `view.applyPrompts(...)` so
      // attached sessions pick up the new snapshot. Nothing verified it; a
      // regression dropping the loop would leave sessions with stale
      // pre-restart tool registrations, exactly the bug R3 fixed. Count
      // `removeMcpToolsByServer` calls on the session registry
      // (SessionMcpView's `applyTools` removes existing tools, then
      // re-registers).
      const { pool, r } = await acquireOne({
        mcp: { toolNames: ['original'], resourceNames: ['res://r'] },
      });
      const { removeMcpToolsByServer, removeResourcesByServer } = r.spies;
      // Initial attach calls applyTools / applyResources once each → one
      // removeMcpToolsByServer + one removeResourcesByServer.
      const initialRemoveCalls = removeMcpToolsByServer.mock.calls.length;
      const initialResourceRemoveCalls =
        removeResourcesByServer.mock.calls.length;
      expect(initialRemoveCalls).toBeGreaterThanOrEqual(1);
      expect(initialResourceRemoveCalls).toBeGreaterThanOrEqual(1);
      const results = await pool.restartByName('srv');
      expect(results[0].restarted).toBe(true);
      // Post-restart fan-out → one more applyTools AND applyResources call,
      // so one more of each remove (R3 contract: subscribers get the new
      // snapshot via direct `view.applyTools` / `view.applyResources`, not
      // via event subscription).
      expect(removeMcpToolsByServer.mock.calls.length).toBeGreaterThan(
        initialRemoveCalls,
      );
      expect(removeResourcesByServer.mock.calls.length).toBeGreaterThan(
        initialResourceRemoveCalls,
      );
    });

    it('a transiently-empty resources/list on restart keeps the snapshot for new sessions', async () => {
      // Initial discovery exposes a resource.
      const { pool, cfg } = await acquireOne({
        mcp: { toolNames: ['t1'], resourceNames: ['res://keep'] },
      });

      // The restart's re-read returns NO resources (a transient resources/list
      // failure swallowed to []). The next spawned client uses this mock.
      mockMcpSuccess({ toolNames: ['t1'], resourceNames: [] });
      await pool.restartByName('srv');

      // A NEW session attaching after the restart must still receive the prior
      // resource: the entry's snapshot was preserved, not overwritten with [].
      const r2 = mkSessionRegistries();
      await acquire(pool, 'srv', cfg, 's2', r2);
      expect(r2.resources.registerResource).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'res://keep', serverName: 'srv' }),
      );
    });
  });

  describe('getSnapshot', () => {
    it('reports subprocessCount as live stdio+websocket entries', async () => {
      const { pool } = await acquireOne();
      const snap = pool.getSnapshot();
      expect(snap.subprocessCount).toBe(1);
      expect(snap.total).toBe(1);
    });

    it('aggregates transport across live entries independently of insertion order', () => {
      const pool = mkPool();
      const entries = entriesOf(pool) as unknown as Map<string, PoolEntry>;
      const fakeEntry = (
        entryIndex: number,
        transportKind: McpTransportKind,
        status: MCPServerStatus,
      ) =>
        ({
          serverName: 'srv',
          entryIndex,
          transportKind,
          bundledGeneratedUi: false,
          refs: new Set<string>(),
          getLocalStatus: () => status,
        }) as unknown as PoolEntry;

      entries.set(
        'srv::stdio',
        fakeEntry(0, 'stdio', MCPServerStatus.DISCONNECTED),
      );
      entries.set('srv::http', fakeEntry(1, 'http', MCPServerStatus.CONNECTED));
      expect(pool.getSnapshot().byName['srv']?.transport).toBe('http');

      entries.clear();
      entries.set('srv::http', fakeEntry(1, 'http', MCPServerStatus.CONNECTED));
      entries.set(
        'srv::stdio',
        fakeEntry(0, 'stdio', MCPServerStatus.DISCONNECTED),
      );
      expect(pool.getSnapshot().byName['srv']?.transport).toBe('http');

      entries.clear();
      entries.set(
        'srv::stdio',
        fakeEntry(0, 'stdio', MCPServerStatus.CONNECTED),
      );
      entries.set('srv::http', fakeEntry(1, 'http', MCPServerStatus.CONNECTED));
      expect(pool.getSnapshot().byName['srv']?.transport).toBe('unknown');
    });

    it('counts a shared entry once across sessions and reports zero after drain', async () => {
      const { pool, cfg, conn } = await acquireOne({
        pool: { drainDelayMs: 25 },
      });
      const second = await acquire(pool, 'srv', cfg, 's2');
      expect(second.id).toBe(conn.id);
      expect(pool.getSnapshot().total).toBe(1);

      conn.release();
      second.release();
      await vi.advanceTimersByTimeAsync(50);
      expect(pool.getSnapshot().total).toBe(0);
    });

    it('records bundledGeneratedUi provenance only when confirmed bundled', async () => {
      mockMcpSuccess();
      const pool = mkPool();
      const r1 = mkSessionRegistries();
      const r2 = mkSessionRegistries();
      try {
        await pool.acquire(
          'generated-ui',
          new MCPServerConfig('node'),
          's1',
          r1.tools,
          r1.prompts,
          r1.resources,
          { bundledGeneratedUi: true },
        );
        expect(pool.getSnapshot().byName['generated-ui']).toMatchObject({
          bundledGeneratedUi: true,
          transport: 'stdio',
        });

        // Same-name ordinary stdio server injected by a session must
        // invalidate the bundled classification for the shared row.
        await pool.acquire(
          'generated-ui',
          argCfg('-injected'),
          's2',
          r2.tools,
          r2.prompts,
          r2.resources,
        );
        expect(
          pool.getSnapshot().byName['generated-ui']?.bundledGeneratedUi,
        ).toBeUndefined();
      } finally {
        await pool.drainAll({ force: true });
      }
    });
  });

  describe('drainAll (§17 shutdown)', () => {
    it('disconnects all entries; reports drained count', async () => {
      const mocked = mockMcpSuccess();
      const pool = mkPool();
      await acquireTwoNames(pool);
      const result = await pool.drainAll({ force: true });
      expect(result.drained).toBe(2);
      expect(result.errors).toEqual([]);
      // McpClient.disconnect() (the wrapper) calls the underlying SDK
      // Client.close() (not Client.disconnect() — the SDK has no such
      // method). Asserting on .close catches the real teardown path.
      expect(mocked.close).toHaveBeenCalledTimes(2);
      // Pool state cleared.
      expect(pool.getSnapshot().total).toBe(0);
    });

    it('drains unpooled entries tracked in the pool map', async () => {
      const { mocked, pool } = await acquireOne({
        pool: { pooledTransports: pooled() },
      });

      const result = await pool.drainAll({ force: true });

      expect(result.drained).toBe(1);
      expect(mocked.close).toHaveBeenCalledTimes(1);
      expect(pool.getSnapshot().byName['srv']).toBeUndefined();
    });

    it('tracks drain_timer forceShutdown in pool settling and awaits it in drainAll', async () => {
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockImplementation(() => closeGate),
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool({ drainDelayMs: 10 });
      const conn = await acquire(
        pool,
        'srv',
        new MCPServerConfig('node'),
        's1',
      );
      conn.release();

      await vi.advanceTimersByTimeAsync(10);
      const { settling } = pool as unknown as {
        settling: Map<Promise<unknown>, unknown>;
      };
      expect(settling.size).toBeGreaterThan(0);

      let drainResolved = false;
      const draining = pool.drainAll({ timeoutMs: 5000 }).then((res) => {
        drainResolved = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(drainResolved).toBe(false);

      releaseClose();
      const result = await draining;
      expect(drainResolved).toBe(true);
      expect(result.drained).toBe(1);
      expect(result.forced).toBe(0);
      expect(result.errors).toEqual([]);
      expect(settling.size).toBe(0);
    });

    it('tracks silent-drop teardown in pool settling and awaits it in drainAll', async () => {
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const mocked = mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockImplementation(() => closeGate),
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      await acquire(pool, 'srv', new MCPServerConfig('node'), 's1');
      sdkOnError(mocked, new Error('EPIPE'));

      const { settling } = pool as unknown as {
        settling: Map<Promise<unknown>, unknown>;
      };
      expect(settling.size).toBeGreaterThan(0);

      let drainResolved = false;
      const draining = pool.drainAll({ timeoutMs: 5000 }).then((res) => {
        drainResolved = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(drainResolved).toBe(false);

      releaseClose();
      await draining;
      expect(drainResolved).toBe(true);
      expect(settling.size).toBe(0);
    });

    it('awaits a teardown that starts while drainAll is already waiting on an earlier one', async () => {
      const gateA = deferred();
      const gateB = deferred();
      const mockA = mockMcpSuccess();
      const mockB = mockMcpSuccess();
      vi.mocked(ClientLib.Client)
        .mockReturnValueOnce(mockA as unknown as ClientLib.Client)
        .mockReturnValueOnce(mockB as unknown as ClientLib.Client);
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport')
        .mockReturnValueOnce({
          close: vi.fn().mockImplementation(() => gateA.promise),
        } as unknown as SdkClientStdioLib.StdioClientTransport)
        .mockReturnValueOnce({
          close: vi.fn().mockImplementation(() => gateB.promise),
        } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      await acquire(pool, 'srvA', argCfg('-a'), 's1');
      await acquire(pool, 'srvB', argCfg('-b'), 's1');
      const { settling } = pool as unknown as {
        settling: Map<Promise<unknown>, unknown>;
      };

      // Hide B from the first round, which closes every entry it can see and
      // would leave no teardown to start during the wait.
      const idB = connectionIdOf('srvB', argCfg('-b'));
      const entryB = entriesOf(pool).get(idB)!;
      entriesOf(pool).delete(idB);

      let drainResolved = false;
      const draining = pool.drainAll({ timeoutMs: 5000 }).then((res) => {
        drainResolved = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(drainResolved).toBe(false);

      // B's teardown starts only now, while drainAll waits on A's.
      expect(entryB.currentState).toBe('active');
      expect([...settling.values()]).not.toContain(entryB);
      sdkOnError(mockB, new Error('EPIPE B'));
      expect(entryB.currentState).toBe('failed');
      expect([...settling.values()]).toContain(entryB);

      gateA.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect([...new Set(settling.values())]).toEqual([entryB]);
      expect(drainResolved).toBe(false);

      gateB.resolve();
      expect(await draining).toEqual({ drained: 2, forced: 0, errors: [] });
      expect(settling.size).toBe(0);
    });

    it('tracks silent-drop teardown on unpooled entries in pool settling and awaits it in drainAll', async () => {
      const gate = deferred();
      const mocked = mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockImplementation(() => gate.promise),
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool({ pooledTransports: pooled() });
      await acquire(pool, 'srv', new MCPServerConfig('node'), 's1');
      sdkOnError(mocked, new Error('EPIPE unpooled'));

      const { settling } = pool as unknown as {
        settling: Map<Promise<unknown>, unknown>;
      };
      expect(settling.size).toBeGreaterThan(0);

      let drainResolved = false;
      const draining = pool.drainAll({ timeoutMs: 5000 }).then((res) => {
        drainResolved = true;
        return res;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(drainResolved).toBe(false);

      gate.resolve();
      await draining;
      expect(drainResolved).toBe(true);
      expect(settling.size).toBe(0);
    });

    it('coalesces concurrent forceShutdown calls onto the in-flight shutdown promise', async () => {
      const gate = deferred();
      const closeSpy = vi.fn().mockImplementation(() => gate.promise);
      mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: closeSpy,
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      await acquire(pool, 'srv', cfg, 's1');
      const entry = entryOf(pool, cfg);

      const first = entry.forceShutdown('manual');
      let secondResolved = false;
      const second = entry.forceShutdown('manual').then(() => {
        secondResolved = true;
      });

      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(secondResolved).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      gate.resolve();
      await Promise.all([first, second]);
      expect(secondResolved).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // Post-completion calls resolve immediately without closing again.
      await entry.forceShutdown('manual');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('joins an in-flight silent-drop sweep when forceShutdown is called on the failed entry', async () => {
      const gate = deferred();
      const closeSpy = vi.fn().mockImplementation(() => gate.promise);
      const mocked = mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: closeSpy,
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      await acquire(pool, 'srv', cfg, 's1');
      const entry = entryOf(pool, cfg);

      sdkOnError(mocked, new Error('EPIPE silent drop'));

      let shutdownResolved = false;
      const shutdown = entry.forceShutdown('manual').then(() => {
        shutdownResolved = true;
      });

      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(shutdownResolved).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      gate.resolve();
      await shutdown;
      expect(shutdownResolved).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('does not let a hung settling close starve healthy entries during drainAll', async () => {
      const hungClose = new Promise<void>(() => {});
      let e2Closed = false;
      const mockA = mockMcpSuccess();
      const mockB = mockMcpSuccess();
      vi.mocked(ClientLib.Client)
        .mockReturnValueOnce(mockA as unknown as ClientLib.Client)
        .mockReturnValueOnce(mockB as unknown as ClientLib.Client);
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport')
        .mockReturnValueOnce({
          close: vi.fn().mockImplementation(() => hungClose),
        } as unknown as SdkClientStdioLib.StdioClientTransport)
        .mockReturnValueOnce({
          close: vi.fn().mockImplementation(async () => {
            await Promise.resolve();
            e2Closed = true;
          }),
        } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool({ drainDelayMs: 10 });
      const connA = await acquire(pool, 'srvA', argCfg('-a'), 's1');
      await acquire(pool, 'srvB', argCfg('-b'), 's1');

      // E1 enters drain_timer shutdown and hangs in settling while E2 is live.
      connA.release();
      await vi.advanceTimersByTimeAsync(10);

      const draining = pool.drainAll({ timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      const result = await draining;

      expect(e2Closed).toBe(true);
      expect(result.drained).toBe(1);
      expect(result.forced).toBe(1);
      expect(result.errors).toEqual([]);
    });

    it('breaks out of settling wait on timeout, reports forced count, and logs warning once', async () => {
      const logger = createDebugLogger('MCP_TRANSPORT_POOL');
      vi.mocked(logger.warn).mockClear();

      const hungClose = new Promise<void>(() => {});
      mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockImplementation(() => hungClose),
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      await acquire(pool, 'srv', new MCPServerConfig('node'), 's1');

      const draining = pool.drainAll({ timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(50);
      const result = await draining;

      expect(result.drained).toBe(0);
      expect(result.forced).toBe(1);
      expect(result.errors).toEqual([]);

      const stillRunningWarnings = vi
        .mocked(logger.warn)
        .mock.calls.filter(([msg]) =>
          String(msg).includes('still running after'),
        );
      expect(stillRunningWarnings).toHaveLength(1);
      expect(stillRunningWarnings[0][0]).toContain(
        'connection attempt(s) or close(s)',
      );
    });

    it('breaks immediately on zero timeoutMs without hanging or spinning', async () => {
      const logger = createDebugLogger('MCP_TRANSPORT_POOL');
      vi.mocked(logger.warn).mockClear();

      const hungClose = new Promise<void>(() => {});
      mockMcpSuccess();
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockImplementation(() => hungClose),
      } as unknown as SdkClientStdioLib.StdioClientTransport);

      const pool = mkPool();
      await acquire(pool, 'srv', new MCPServerConfig('node'), 's1');

      const result = await pool.drainAll({ timeoutMs: 0 });

      expect(result.drained).toBe(0);
      expect(result.forced).toBe(1);
      expect(result.errors).toEqual([]);

      const stillRunningWarnings = vi
        .mocked(logger.warn)
        .mock.calls.filter(([msg]) =>
          String(msg).includes('still running after'),
        );
      expect(stillRunningWarnings).toHaveLength(1);
      expect(stillRunningWarnings[0][0]).toContain(
        'connection attempt(s) or close(s)',
      );
    });

    describe('drainAll counts a teardown whose entry is already evicted', () => {
      /** One pool whose first transport closes on `gate`, later ones at once. */
      const gatedPool = (overrides: Partial<McpTransportPoolOptions> = {}) => {
        const gate = deferred();
        const mocked = mockMcpSuccess();
        vi.spyOn(SdkClientStdioLib, 'StdioClientTransport')
          .mockReturnValue({
            close: vi.fn().mockResolvedValue(undefined),
          } as unknown as SdkClientStdioLib.StdioClientTransport)
          .mockReturnValueOnce({
            close: vi.fn().mockImplementation(() => gate.promise),
          } as unknown as SdkClientStdioLib.StdioClientTransport);
        return { gate, mocked, pool: mkPool(overrides) };
      };
      const cfg = new MCPServerConfig('node');

      /** Each way an entry leaves `entries` while its close still runs. */
      const evictions = {
        'silent drop': async () => {
          const world = gatedPool();
          await acquire(world.pool, 'srv', cfg, 's1');
          sdkOnError(world.mocked, new Error('EPIPE'));
          return { ...world, healthy: 0 };
        },
        'release of an unpooled entry': async () => {
          const world = gatedPool({ pooledTransports: pooled() });
          (await acquire(world.pool, 'srv', cfg, 's1')).release();
          return { ...world, healthy: 0 };
        },
        'budget reclaim of an idle entry': async () => {
          const world = gatedPool({ budget: enforceBudget(1) });
          (await acquire(world.pool, 'srv', cfg, 's1')).release();
          await acquire(world.pool, 'other', cfg, 's1');
          return { ...world, healthy: 1 };
        },
        'respawn under the same id': async () => {
          const world = gatedPool();
          await acquire(world.pool, 'srv', cfg, 's1');
          sdkOnError(world.mocked, new Error('EPIPE'));
          await acquire(world.pool, 'srv', cfg, 's1');
          return { ...world, healthy: 1 };
        },
      };

      it.each(Object.entries(evictions))(
        'as forced when it outlives the deadline: %s',
        async (_name, evict) => {
          const { pool, healthy } = await evict();
          expect(entriesOf(pool).size).toBe(healthy);

          const draining = pool.drainAll({ force: true, timeoutMs: 20 });
          await vi.advanceTimersByTimeAsync(20);

          expect(await draining).toEqual({
            drained: healthy,
            forced: 1,
            errors: [],
          });
        },
      );

      it.each(Object.entries(evictions))(
        'as drained, once, when it finishes in time: %s',
        async (_name, evict) => {
          const { pool, gate, healthy } = await evict();

          const draining = pool.drainAll({ force: true, timeoutMs: 5000 });
          gate.resolve();

          expect(await draining).toEqual({
            drained: healthy + 1,
            forced: 0,
            errors: [],
          });
        },
      );
    });

    it('drainAll counts a connection attempt that outlives the deadline as forced', async () => {
      const mocked = mockMcpSuccess();
      mocked.connect.mockReturnValue(new Promise(() => {}));
      const pool = mkPool();
      const acquiring = acquire(
        pool,
        'srv',
        new MCPServerConfig('node'),
        's1',
      ).catch(() => {});

      const draining = pool.drainAll({ timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      await acquiring;

      expect(await draining).toEqual({ drained: 0, forced: 1, errors: [] });
    });

    it('drainAll counts an unpooled connection attempt that outlives the deadline as forced', async () => {
      const mocked = mockMcpSuccess();
      mocked.connect.mockReturnValue(new Promise(() => {}));
      const pool = mkPool({ pooledTransports: pooled() });
      const acquiring = acquire(
        pool,
        'srv',
        new MCPServerConfig('node'),
        's1',
      ).catch(() => {});
      await vi.waitFor(() => expect(mocked.connect).toHaveBeenCalled());

      const draining = pool.drainAll({ timeoutMs: 20 });
      await vi.advanceTimersByTimeAsync(20);
      await acquiring;

      expect(await draining).toEqual({ drained: 0, forced: 1, errors: [] });
    });

    it('drainAll puts an entry whose shutdown rejects in errors only', async () => {
      mockMcpSuccess();
      const pool = mkPool();
      const cfg = new MCPServerConfig('node');
      await acquire(pool, 'srv', cfg, 's1');
      await acquire(pool, 'other', cfg, 's1');
      vi.spyOn(entryOf(pool, cfg), 'forceShutdown').mockRejectedValue(
        new Error('close failed'),
      );

      const result = await pool.drainAll({ timeoutMs: 1000 });

      expect(result).toEqual({
        drained: 1,
        forced: 0,
        errors: [
          expect.objectContaining({
            serverName: 'srv',
            error: expect.stringContaining('close failed'),
          }),
        ],
      });
    });
  });

  describe('workspace budget integration (F2 commit 6)', () => {
    it('refuses acquire past cap under enforce mode and records the refusal', async () => {
      mockMcpSuccess();
      const onEvent = vi.fn();
      const budget = new WorkspaceMcpBudget({
        clientBudget: 2,
        mode: 'enforce',
        onEvent,
      });
      const pool = mkPool({ budget });
      const r = mkSessionRegistries();
      await acquire(pool, 'srvA', argCfg('-a'), 's1', r);
      await acquire(pool, 'srvB', argCfg('-b'), 's1', r);
      // Third name exceeds the cap → BudgetExhaustedError.
      await expect(
        acquire(pool, 'srvC', argCfg('-c'), 's1', r),
      ).rejects.toThrow(/budget exhausted/i);
      // Pool's spawn dedup is keyed by id, so the refusal records a
      // refusal entry on the budget controller.
      expect(budget.getRefusedServerNames()).toContain('srvC');
    });

    it('releases the slot when the only entry for a name closes', async () => {
      const budget = enforceBudget(1);
      const { conn } = await acquireOne({
        name: 'srvA',
        pool: { budget, drainDelayMs: 1 },
      });
      expect(budget.getReservedSlots()).toEqual(['srvA']);
      conn.release();
      // Drain timer (1ms) needs to fire to actually close the entry.
      await vi.advanceTimersByTimeAsync(50);
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('preserves slot when entry closes during a same-name in-flight spawn (R1 race fix)', async () => {
      // Wenshao R1 review fold-in: the close-callback's sibling check used
      // to inspect only `this.entries`. If entry A for 'srvA' closed while a
      // divergent-fingerprint entry B for the same 'srvA' was still in
      // `spawnInFlight` (not yet in `this.entries`), the close path released
      // the slot prematurely, letting a third name slip past the cap once B
      // finished. Fix: also check `spawnInFlight` keys for `${name}::*`.
      mockMcpSuccess();
      const budget = enforceBudget(1);
      const pool = mkPool({ budget });
      const r = mkSessionRegistries();
      // Entry A spawns and is in `entries`.
      const connA = await acquire(pool, 'srvA', argCfg('-a'), 's1', r);
      // Entry B for same name (different fingerprint): kick off the spawn
      // but DON'T await. Called synchronously, it becomes a second holder
      // of the slot A already holds.
      const acquireB = acquire(pool, 'srvA', argCfg('-b'), 's1', r);
      // Force-close A while B is still in flight.
      connA.release();
      await vi.advanceTimersByTimeAsync(50);
      // B's spawn finishes — should still be the only remaining
      // entry for 'srvA', slot still held.
      await acquireB;
      // Now a name-different acquire should be REFUSED (B holds the
      // sole slot for 'srvA' but cap is 1, so 'srvC' overflows).
      await expect(
        acquire(pool, 'srvC', argCfg('-c'), 's1', r),
      ).rejects.toThrow(/budget exhausted/i);
    });

    it("does NOT phantom-release when 'already_held' spawn fails (R24 T17)", async () => {
      // R24 T17: a failed spawn gives back only its own hold on the slot.
      // The sibling entry of the same name is another holder, so the slot
      // stays reserved until that entry closes too.
      const budget = enforceBudget(2);
      // Connect: first call (A's spawn) resolves; second call (B's
      // spawn) throws so B hits the catch path.
      let connectCallCount = 0;
      const mocked = mockMcpSuccess({ toolNames: ['t1'] });
      mocked.connect = vi.fn().mockImplementation(() => {
        connectCallCount += 1;
        if (connectCallCount === 1) return Promise.resolve(undefined);
        return Promise.reject(new Error('B spawn boom'));
      });

      const pool = mkPool({ budget });
      // A: reserves the slot, spawn succeeds.
      await acquire(pool, 'srvA', argCfg('-a'), 's1');
      expect(budget.getReservedSlots()).toEqual(['srvA']);

      // B: same name, different fingerprint → second holder of the same
      // slot. Spawn throws.
      await expect(acquire(pool, 'srvA', argCfg('-b'), 's2')).rejects.toThrow(
        /B spawn boom/,
      );

      // A still holds the slot.
      expect(budget.getReservedSlots()).toEqual(['srvA']);
    });

    it('rolls back the slot reservation on spawn failure', async () => {
      // Mock connect to throw → entry never reaches `markActive`,
      // pool's `entries.delete(id)` runs in the catch block.
      const failingClient = {
        connect: vi.fn().mockRejectedValue(new Error('boom')),
        disconnect: vi.fn(),
        close: vi.fn(),
        registerCapabilities: vi.fn(),
        setRequestHandler: vi.fn(),
      };
      vi.mocked(ClientLib.Client).mockReturnValue(
        failingClient as unknown as ClientLib.Client,
      );
      vi.spyOn(SdkClientStdioLib, 'StdioClientTransport').mockReturnValue({
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as SdkClientStdioLib.StdioClientTransport);
      const budget = enforceBudget(1);
      const pool = mkPool({ budget });
      await expect(
        acquire(pool, 'srvA', new MCPServerConfig('node'), 's1'),
      ).rejects.toThrow();
      // The slot was reserved pre-spawn, then released because spawn
      // failed and no other entry holds the name. A subsequent
      // acquire should succeed without hitting the cap.
      expect(budget.getReservedSlots()).toEqual([]);
    });
  });
});
