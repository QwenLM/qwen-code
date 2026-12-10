/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BudgetExhaustedError,
  MCP_BUDGET_REARM_FRACTION,
  MCP_BUDGET_WARN_FRACTION,
  McpClientManager,
  mcpTransportOf,
  type McpBudgetMode,
  type McpClientManagerOptions,
} from './mcp-client-manager.js';
import {
  McpClient,
  MCPDiscoveryState,
  MCPServerStatus,
  populateMcpServerCommand,
  getMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-client.js';
import {
  InvalidMcpConfigError,
  McpBudgetWouldExceedError,
  McpServerSpawnFailedError,
} from './mcp-errors.js';
import {
  McpTransportPool,
  SupersededPoolAcquireError,
} from './mcp-transport-pool.js';
import {
  hasSdkBudgetHolders,
  WorkspaceMcpBudget,
} from './mcp-workspace-budget.js';
import { ToolRegistry } from './tool-registry.js';
import { MCPServerConfig, type Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { PromptRegistry } from '../prompts/prompt-registry.js';
import { ResourceRegistry } from '../resources/resource-registry.js';
import { connectionIdOf } from './mcp-pool-key.js';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    // Return the input servers unchanged (identity function)
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

vi.mock('./pid-descendants.js', () => ({
  listDescendantPids: vi.fn().mockResolvedValue([]),
  sigtermPids: vi.fn().mockReturnValue(0),
}));

type Rec = Record<string, unknown>;
/** `getMcpServers` source: a getter, or an object returned as-is each call. */
type Servers = Rec | (() => Rec);

/**
 * Mock Config with the accessors every manager path reads; `extra` adds or
 * overrides accessors. `isMcpServerDisabled` and `getSessionId` stay absent
 * unless given: legacy-path cases run without them.
 */
function mkConfig(servers: Servers = () => ({}), extra: Rec = {}): Config {
  return {
    isTrustedFolder: () => true,
    getMcpServers: typeof servers === 'function' ? servers : () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
    ...extra,
  } as unknown as Config;
}

/** `mkConfig` plus `isMcpServerDisabled: () => false`. */
function cfg(servers?: Servers, extra: Rec = {}): Config {
  return mkConfig(servers, { isMcpServerDisabled: () => false, ...extra });
}

/** Pool-path Config: `cfg` plus `getSessionId: () => 'sid-1'`. */
function poolCfg(servers?: () => Rec, extra: Rec = {}): Config {
  return cfg(servers, { getSessionId: () => 'sid-1', ...extra });
}

/** `{ [name]: { command: 'node' } }` for each name, in order. */
function stdio(...names: string[]): Rec {
  return Object.fromEntries(names.map((n) => [n, { command: 'node' }]));
}

/**
 * F2 (#4175 commit 6, wenshao R9 / PR A): each construction site names only
 * the fields it overrides, instead of a 7-positional ctor call with four
 * `undefined` sentinels before the trailing `pool` arg.
 */
function mkManager(
  overrides: {
    config?: Config;
    toolRegistry?: ToolRegistry;
    options?: McpClientManagerOptions;
  } = {},
): McpClientManager {
  return new McpClientManager(
    overrides.config ?? poolCfg(),
    overrides.toolRegistry ??
      ({ removeMcpToolsByServer: vi.fn() } as unknown as ToolRegistry),
    overrides.options ?? {},
  );
}

/** A manager over `config`, returned alongside it. */
function managed(
  config: Config,
  rest: Omit<NonNullable<Parameters<typeof mkManager>[0]>, 'config'> = {},
) {
  return { config, manager: mkManager({ config, ...rest }) };
}

/** Fake pool; `getBudget()` returns `budget` (undefined: no bulk-pass scope). */
function mkPool(acquire: unknown = vi.fn(), budget?: unknown) {
  return {
    acquire,
    releaseSession: vi.fn(),
    getBudget: vi.fn().mockReturnValue(budget),
  } as unknown as McpTransportPool;
}

/** Pooled-connection handle for `name`; `extra` adds or overrides fields. */
function mkConn(name: string, extra: Rec = {}) {
  return {
    release: vi.fn(),
    on: vi.fn(),
    id: `${name}::abc`,
    serverName: name,
    entryIndex: 0,
    ...extra,
  };
}

/** Pool-mode manager over `servers` whose pool acquires via `acquire`. */
function poolManager(servers?: () => Rec, acquire?: unknown, extra?: Rec) {
  const config = poolCfg(servers, extra);
  const pool = mkPool(acquire);
  return { config, pool, manager: mkManager({ config, options: { pool } }) };
}

const resolved = () => vi.fn().mockResolvedValue(undefined);

/** McpClient stub: each method a bare `vi.fn()` unless overridden. */
function mkClient<T extends Rec>(overrides = {} as T) {
  return {
    connect: vi.fn(),
    discover: vi.fn(),
    disconnect: vi.fn(),
    getStatus: vi.fn(),
    ...overrides,
  };
}

/** McpClient stub whose connect/discover/disconnect resolve. */
function asyncClient<T extends Rec>(overrides = {} as T) {
  return mkClient({
    connect: resolved(),
    discover: resolved(),
    disconnect: resolved(),
    ...overrides,
  });
}

/** Makes every `new McpClient` return `client`. */
function stubClient<T>(client: T): T {
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
  return client;
}

/** Every `new McpClient(name)` returns `make(name)`. */
function stubClients(make: (name: string) => unknown) {
  vi.mocked(McpClient).mockImplementation(
    (name: string) => make(name) as unknown as McpClient,
  );
}

/** `stubClient` with an async stub that reports CONNECTED. */
function stubLiveClient() {
  return stubClient(
    asyncClient({
      getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
    }),
  );
}

/**
 * Fresh stub McpClient that reports CONNECTED once `connect()` resolves:
 * the accounting counts a client as live only when `getStatus` is
 * CONNECTED. `getStatus` is sync like the real one; no handshake state
 * machinery is simulated.
 */
function makeConnectedMcpClientMock() {
  const state = { status: undefined as unknown };
  return {
    connect: vi.fn().mockImplementation(async () => {
      const mod = await import('./mcp-client.js');
      state.status = mod.MCPServerStatus.CONNECTED;
    }),
    discover: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(() => state.status),
    readResource: vi.fn().mockResolvedValue({ contents: [] }),
  };
}

/** Every `new McpClient` returns a fresh connected stub; returns the names. */
function stubConnectedClients(): string[] {
  const created: string[] = [];
  stubClients((name) => {
    created.push(name);
    return makeConnectedMcpClientMock();
  });
  return created;
}

/**
 * Manager with `budgetConfig` (`clientBudget` absent when undefined;
 * `onBudgetEvent` pushes into `events` when given).
 */
function budgetManager(
  config: Config,
  clientBudget: number | undefined,
  budgetMode: McpBudgetMode,
  events?: unknown[],
): McpClientManager {
  return mkManager({
    config,
    options: {
      budgetConfig: {
        ...(clientBudget !== undefined ? { clientBudget } : {}),
        budgetMode,
        ...(events ? { onBudgetEvent: (e) => events.push(e) } : {}),
      },
    },
  });
}

/** `budgetManager` over `cfg(servers, extra)` after one discovery pass. */
async function budgetPass(
  servers: Servers,
  clientBudget: number | undefined,
  budgetMode: McpBudgetMode,
  opts: { events?: unknown[]; incremental?: boolean; extra?: Rec } = {},
) {
  const config = cfg(servers, opts.extra);
  const manager = budgetManager(config, clientBudget, budgetMode, opts.events);
  await (opts.incremental
    ? manager.discoverAllMcpToolsIncremental(config)
    : manager.discoverAllMcpTools(config));
  return { config, manager };
}

const slots = (m: McpClientManager) => m.getMcpClientAccounting().reservedSlots;
const refused = (m: McpClientManager) =>
  m.getMcpClientAccounting().refusedServerNames;

/** Reads a private manager field. */
function priv<T = Map<string, unknown>>(m: McpClientManager, field: string) {
  return (m as unknown as Record<string, T>)[field];
}

/** Single-server discovery of 'test-server' with a bare call-site config. */
const discoverTestServer = (m: McpClientManager) =>
  m.discoverMcpToolsForServer('test-server', {} as unknown as Config);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Removal spies wired into the Config registries and a ToolRegistry. */
function removalSpies() {
  const [tools, prompts, resources] = [vi.fn(), vi.fn(), vi.fn()];
  const extra = {
    getPromptRegistry: () => ({ removePromptsByServer: prompts }),
    getResourceRegistry: () => ({ removeResourcesByServer: resources }),
  };
  const tr = { removeMcpToolsByServer: tools } as unknown as ToolRegistry;
  return { tools, prompts, resources, extra, toolRegistry: tr };
}

function expectRemoved(s: ReturnType<typeof removalSpies>, name: string) {
  expect(s.tools).toHaveBeenCalledWith(name);
  expect(s.prompts).toHaveBeenCalledWith(name);
  expect(s.resources).toHaveBeenCalledWith(name);
}

/** Records numeric setTimeout delays; timers still fire after `delay(ms)`. */
function spyTimeouts(delay: (ms?: number) => number) {
  const calls: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    cb: () => void,
    ms?: number,
  ) => {
    if (typeof ms === 'number') calls.push(ms);
    return realSetTimeout(cb, delay(ms));
  }) as unknown as typeof setTimeout);
  return { calls, spy };
}

const ofKind = (events: unknown[], kind: string) =>
  events.filter((e) => (e as { kind: string }).kind === kind);

describe('McpClientManager', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports status from its own client instance', async () => {
    const manager = mkManager();
    priv(manager, 'clients').set('docs', {
      getStatus: () => MCPServerStatus.CONNECTED,
    });

    expect(manager.getServerStatus('docs')).toBe(MCPServerStatus.CONNECTED);
    expect(manager.getServerStatus('missing')).toBe(
      MCPServerStatus.DISCONNECTED,
    );
  });

  it('routes discovery through the pool when one is injected (F2 commit 4)', async () => {
    // F2 contract: with a McpTransportPool wired into the ctor,
    // `discoverAllMcpTools` MUST go through `pool.acquire` instead of
    // constructing its own McpClient; catches the pool branch being silently
    // bypassed (N sessions revert to N spawns). The fake pool's `getBudget()`
    // returns undefined, disabling the `beginBulkPass`/`endBulkPass` bracket.
    const acquireSpy = vi.fn().mockResolvedValue({
      release: vi.fn(),
      id: 'srv::abc',
      serverName: 'srv',
      entryIndex: 0,
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    await manager.discoverAllMcpTools(config);
    expect(populateMcpServerCommand).toHaveBeenCalledWith(
      { srv: {} },
      undefined,
      '/session/worktree',
    );
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledWith(
      'srv',
      {},
      'sid-1',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { shouldCommit: expect.any(Function) },
    );
    // Critical inverse invariant: pool path must NOT also spawn its
    // own McpClient (would double-spawn one process per session).
    expect(McpClient).not.toHaveBeenCalled();
  });

  it('releases a pooled discovery result that resolves after removal', async () => {
    const gate = deferred();
    const conn = mkConn('srv');
    const acquire = vi.fn(async () => {
      await gate.promise;
      return conn;
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquire);
    const discovery = manager.discoverAllMcpTools(config);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    await manager.disconnectServer('srv');
    gate.resolve();
    await discovery;
    expect(conn.release).toHaveBeenCalledOnce();
    expect(priv(manager, 'pooledConnections').size).toBe(0);
  });

  it('swallows BudgetExhaustedError from pool.acquire and logs at debug (F2 commit 6 W23)', async () => {
    // Wenshao W23: the `discoverAllMcpToolsViaPool` catch branches on
    // `instanceof BudgetExhaustedError` (deliberate refusal → debug log;
    // other errors stay error-level). Refusals are non-fatal for sibling
    // acquires, so `Promise.all` must not see the rejection. `acquire`
    // throws for `srvB`, succeeds for `srvA`; asserts discovery resolves and
    // `endBulkPass` fires once (the refused_batch contract).
    const acquireSpy = vi.fn().mockImplementation((name: string) => {
      if (name === 'srvB') throw new BudgetExhaustedError('srvB', 1, 1);
      return Promise.resolve(mkConn(name));
    });
    const beginBulkPass = vi.fn();
    const endBulkPass = vi.fn();
    const pool = mkPool(acquireSpy, { beginBulkPass, endBulkPass });
    const config = poolCfg(() => ({ srvA: {}, srvB: {} }));
    const manager = mkManager({ config, options: { pool } });
    // Resolves: the srvB BudgetExhaustedError is downgraded to a debug log.
    await manager.discoverAllMcpTools(config);
    expect(beginBulkPass).toHaveBeenCalledTimes(1);
    expect(endBulkPass).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledTimes(2);
  });

  it('pool path skips a gated server pending approval — no acquire, no spawn (#4615, sub-task 3)', async () => {
    // Trust boundary: pre-fix the pool path only checked
    // `isMcpServerDisabled`, so a hot-reload adding a pending
    // `.mcp.json`/workspace server would acquire a connection (spawning the
    // process) BEFORE the user approved it. The legacy path already skipped
    // pending servers; the pool path must match.
    const acquireSpy = vi.fn();
    const { config, manager } = poolManager(
      () => ({ gated: {}, ok: {} }),
      acquireSpy,
      { isMcpServerPendingApproval: (name: string) => name === 'gated' },
    );
    await manager.discoverAllMcpTools(config);
    // `ok` is acquired; `gated` is NOT.
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(acquireSpy).toHaveBeenCalledWith(
      'ok',
      {},
      'sid-1',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { shouldCommit: expect.any(Function) },
    );
    expect(McpClient).not.toHaveBeenCalled();
  });

  it('removeRuntimeMcpServer drops the server prompts and resources (leak regression, sub-task 3)', async () => {
    const spies = removalSpies();
    const manager = mkManager({
      config: poolCfg(undefined, {
        ...spies.extra,
        getSettingsMcpServers: () => ({}),
        removeRuntimeMcpServer: () => true,
      }),
      toolRegistry: spies.toolRegistry,
    });

    await manager.removeRuntimeMcpServer('srv', 'client-1');

    expectRemoved(spies, 'srv');
  });

  it('removeServer (config-driven removal) drops the server prompts and resources (leak regression, sub-task 3)', async () => {
    const spies = removalSpies();
    const manager = mkManager({
      config: poolCfg(undefined, spies.extra),
      toolRegistry: spies.toolRegistry,
    });

    // `removeServer` is private; exercised here directly (the incremental
    // reconcile's removal branch calls it).
    await (
      manager as unknown as { removeServer(name: string): Promise<void> }
    ).removeServer('srv');

    expectRemoved(spies, 'srv');
  });

  it('stop() awaits in-flight pool discovery before releasing pool connections (W94/W108/W112)', async () => {
    // Pre-W94: stop() called releaseAllPooledConnections() while
    // discoverAllMcpToolsViaPool was mid-flight; the pass then acquired and
    // attached a fresh entry AFTER the release loop cleared the Map → leaked
    // pool ref.
    const acquireGate = deferred();
    const events: string[] = [];
    const acquireSpy = vi.fn().mockImplementation(async (name: string) => {
      events.push(`acquire-start-${name}`);
      await acquireGate.promise;
      events.push(`acquire-end-${name}`);
      // releaseAllPooledConnections invokes this release(); tracking it
      // lets the test assert the ordering.
      return mkConn(name, {
        release: vi.fn(() => void events.push(`release-${name}`)),
      });
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);

    // Kick off discovery; it enters in-flight (acquire awaits the gate).
    const discoveryPromise = manager.discoverAllMcpTools(config);
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['acquire-start-srv']);

    // stop() must AWAIT discoveryInFlight before releasing (conn.release).
    const stopPromise = manager.stop();
    await Promise.resolve();
    // Pre-fix release-srv fired BEFORE acquire-end-srv; post-fix the outer
    // Promise.race waits up to 5s for in-flight discovery.
    expect(events).toEqual(['acquire-start-srv']);

    // Release the gate; discovery completes, then stop() proceeds.
    acquireGate.resolve();
    await discoveryPromise;
    await stopPromise;

    // Ordering invariant: acquire-end MUST precede release-srv.
    const acquireEndIdx = events.indexOf('acquire-end-srv');
    const releaseIdx = events.indexOf('release-srv');
    expect(acquireEndIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(acquireEndIdx);
  });

  it('stop() proceeds when injected discoveryInFlight rejects (W94/W108/W112/W116 rejection path)', async () => {
    // Pre-W116 this test wrapped discoverAllMcpTools, but
    // runDiscoverAllMcpToolsViaPool catches per-server failures, so
    // discoveryInFlight always resolved and was cleared before stop() ran:
    // the test passed while exercising zero W108 code. Injecting a rejecting
    // promise into the private field is the only way to hit the W108 catch
    // + debug log path.
    const { manager } = poolManager();
    const rejected = Promise.reject(new Error('synthetic-discovery-failure'));
    rejected.catch(() => {
      /* noop catch avoids Node's UnhandledPromiseRejection warning;
         manager.stop() attaches its own */
    });
    Object.assign(manager, { discoveryInFlight: rejected });

    // stop() must NOT throw even though discoveryInFlight rejects.
    await expect(manager.stop()).resolves.toBeUndefined();
  });

  it('stop() proceeds when discoveryInFlight exceeds the 5s grace cap (W108/W116 timeout path)', async () => {
    // Pre-W108 a single hung MCP server could block daemon SIGTERM for the
    // full 30s acquire timeout; now an outer Promise.race against a 5s grace
    // timer caps the wait. With a never-settling discoveryInFlight, stop()
    // must resolve past 5s AND set the W115 stopTimedOut flag so a
    // late-resolving pool.acquire skips its pooledConnections.set.
    vi.useFakeTimers();
    try {
      const { manager } = poolManager();
      Object.assign(manager, {
        discoveryInFlight: new Promise<void>(() => {
          /* never resolves */
        }),
      });

      const stopPromise = manager.stop();
      await vi.advanceTimersByTimeAsync(5_100);
      await expect(stopPromise).resolves.toBeUndefined();
      expect(priv<boolean>(manager, 'stopTimedOut')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discovery resets stopTimedOut so manager remains usable after a timed-out shutdown (W118)', async () => {
    // Pre-W118 stopTimedOut was sticky: once set by a 5s grace timeout,
    // every later pass released/skipped each acquired connection, so the
    // manager could never reattach pooled servers. Now each pass resets it.
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv')),
    );

    // Simulate a prior timed-out shutdown that set the sticky flag.
    Object.assign(manager, { stopTimedOut: true });

    await manager.discoverAllMcpTools(config);
    expect(priv<boolean>(manager, 'stopTimedOut')).toBe(false);
    // Connection MUST be tracked, not silently released by the flag guard.
    expect(priv(manager, 'pooledConnections').has('srv')).toBe(true);
  });

  it.each(['single-server discovery', 'runtime add', 'lazy resource read'])(
    'reconnects a server after a timed-out shutdown via %s',
    async (operation) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({
        mcpServers: operation === 'runtime add' ? {} : { [name]: server },
      });
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
      const resource = { contents: [{ uri: 'res://a', text: 'available' }] };
      const client = stubClient(
        asyncClient({
          getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
          readResource: vi.fn().mockResolvedValue(resource),
        }),
      );
      client.discover.mockImplementation(async (_config, { shouldCommit }) => {
        if (shouldCommit()) {
          registry.registerTool(
            new DiscoveredMCPTool(
              { tool: vi.fn(), callTool: vi.fn() },
              name,
              'lookup',
              'Look up records',
              { type: 'object', properties: {} },
              false,
            ),
          );
        }
      });
      Object.assign(manager, { stopTimedOut: true });

      if (operation === 'runtime add') {
        await manager.addRuntimeMcpServer(name, server, 'test');
      } else if (operation === 'lazy resource read') {
        client.getStatus.mockReturnValueOnce(MCPServerStatus.DISCONNECTED);
        await expect(manager.readResource(name, 'res://a')).resolves.toEqual(
          resource,
        );
      } else {
        await manager.discoverMcpToolsForServer(name, config);
      }

      expect(client.connect).toHaveBeenCalledOnce();
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toHaveLength(1);
      expect(priv<boolean>(manager, 'stopTimedOut')).toBe(false);
    },
  );

  it('routes incremental discovery through the pool when injected (F2 commit 4 C7 / W38)', async () => {
    // Wenshao W38: C7 added the pool gate to `discoverAllMcpToolsIncremental`
    // (the default progressive-mode boot path) with no test. A misplaced or
    // removed gate would bypass the pool during daemon boot, spawning N
    // per-session McpClients instead of sharing one pool entry.
    const acquireSpy = vi.fn().mockResolvedValue(mkConn('srv'));
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(McpClient).not.toHaveBeenCalled();
  });

  it('reports unmatched disabled tools on pool and incremental discovery', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getDisabledTools = () => new Set(['run_shel_command']);

    const { config: poolConfiguration, manager: poolMcpManager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv')),
      { getDisabledTools },
    );
    await poolMcpManager.discoverAllMcpTools(poolConfiguration);

    const incrementalConfig = mkConfig(() => ({}), {
      isMcpServerDisabled: () => false,
      getDisabledTools,
    });
    const incrementalManager = mkManager({ config: incrementalConfig });
    await incrementalManager.discoverAllMcpToolsIncremental(incrementalConfig);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(
      warnSpy.mock.calls.every(([line]) =>
        String(line).includes('run_shel_command'),
      ),
    ).toBe(true);
  });

  it('refreshes metadata on a retained unpooled connection without transport churn', async () => {
    let serverConfig = {
      command: 'node',
      includeTools: ['first'],
    } as MCPServerConfig;
    const release = vi.fn();
    const updateConfig = vi.fn();
    const acquire = vi.fn().mockResolvedValue(
      mkConn('srv', {
        release,
        updateConfig,
        off: vi.fn(),
        id: 'srv::unpooled-0',
        transportId: connectionIdOf('srv', serverConfig),
        toolsSnapshot: [],
        promptsSnapshot: [],
        resourcesSnapshot: [],
      }),
    );
    const { config, manager } = poolManager(
      () => ({ srv: serverConfig }),
      acquire,
    );

    await manager.discoverAllMcpTools(config);
    serverConfig = {
      command: 'node',
      includeTools: ['second'],
      trust: true,
      alwaysLoadTools: true,
    } as MCPServerConfig;
    await manager.discoverAllMcpTools(config);

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(updateConfig).toHaveBeenCalledWith(serverConfig);

    serverConfig = { command: 'different-node' } as MCPServerConfig;
    await manager.discoverAllMcpTools(config);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
  });

  it('isolates retained connection metadata refresh failures between servers', async () => {
    let serverConfigs = {
      srvA: { command: 'node', includeTools: ['first-a'] } as MCPServerConfig,
      srvB: { command: 'node', includeTools: ['first-b'] } as MCPServerConfig,
    };
    const updateA = vi.fn();
    const updateB = vi.fn();
    const unpooled = (name: 'srvA' | 'srvB', updateConfig: unknown) =>
      mkConn(name, {
        updateConfig,
        off: vi.fn(),
        id: `${name}::unpooled-0`,
        transportId: connectionIdOf(name, serverConfigs[name]),
      });
    const connections = {
      srvA: unpooled('srvA', updateA),
      srvB: unpooled('srvB', updateB),
    };
    const acquire = vi.fn((name: 'srvA' | 'srvB') =>
      Promise.resolve(connections[name]),
    );
    const { config, manager } = poolManager(() => serverConfigs, acquire);
    await manager.discoverAllMcpTools(config);

    serverConfigs = {
      srvA: { command: 'node', includeTools: ['second-a'] } as MCPServerConfig,
      srvB: { command: 'node', includeTools: ['second-b'] } as MCPServerConfig,
    };
    updateA.mockImplementationOnce(() => {
      throw new Error('refresh A failed');
    });

    await expect(manager.discoverAllMcpTools(config)).resolves.toBe(undefined);
    expect(updateA).toHaveBeenCalledWith(serverConfigs.srvA);
    expect(updateB).toHaveBeenCalledWith(serverConfigs.srvB);
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it.each([{ result: [] }, { result: [{ restarted: false }] }])(
    'rejects an unsuccessful pooled repair (%j)',
    async ({ result }) => {
      let serverConfig = { command: 'node' };
      const acquireSpy = vi.fn().mockResolvedValue({
        release: vi.fn(),
        updateConfig: vi.fn(),
        transportId: connectionIdOf('srv', serverConfig),
        on: vi.fn(),
        id: 'srv::abc',
        serverName: 'srv',
        entryIndex: 0,
      });
      const restartByName = vi.fn().mockResolvedValue(result);
      const fakePool = {
        restartByName,
        acquire: acquireSpy,
        releaseSession: vi.fn(),
        getBudget: vi.fn().mockReturnValue(undefined),
      } as unknown as import('./mcp-transport-pool.js').McpTransportPool;
      const mockConfig = {
        isTrustedFolder: () => true,
        getMcpServers: () => ({ srv: serverConfig }),
        getMcpServerCommand: () => undefined,
        getTargetDir: () => '/session/worktree',
        getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
        getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
        getWorkspaceContext: () => ({}),
        getDebugMode: () => false,
        getSessionId: () => 'sid-1',
        isMcpServerDisabled: () => false,
      } as unknown as Config;
      const manager = mkManager({
        config: mockConfig,
        options: { pool: fakePool },
      });

      await manager.discoverMcpToolsForServer('srv', mockConfig, true);
      expect(restartByName).not.toHaveBeenCalled();
      await manager.discoverMcpToolsForServer('srv', mockConfig);
      expect(restartByName).not.toHaveBeenCalled();
      await expect(
        manager.discoverMcpToolsForServer('srv', mockConfig, true),
      ).rejects.toThrow("Failed to reconnect MCP server 'srv'");
      expect(restartByName).toHaveBeenCalledExactlyOnceWith('srv', {
        entryIndex: 0,
      });

      expect(acquireSpy).toHaveBeenCalledTimes(1);
      expect(McpClient).not.toHaveBeenCalled();
      serverConfig = { command: 'different' };
      acquireSpy.mockResolvedValueOnce({
        release: vi.fn(),
        updateConfig: vi.fn(),
        transportId: connectionIdOf('srv', serverConfig),
        on: vi.fn(),
        id: 'srv::replacement',
        serverName: 'srv',
        entryIndex: 1,
      });
      await manager.discoverMcpToolsForServer('srv', mockConfig, true);
      expect(acquireSpy).toHaveBeenCalledTimes(2);
      expect(restartByName).toHaveBeenCalledOnce();
    },
  );

  it('routes readResource through an existing pooled connection', async () => {
    const readResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    // R24 T19: the pooled fast-path health-checks via `client.getStatus()`
    // before delegating; mocks must provide it.
    const client = { readResource, getStatus: () => MCPServerStatus.CONNECTED };
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { client })),
    );
    await manager.discoverAllMcpTools(config);

    const result = await manager.readResource('srv', 'mcp://srv/doc');

    expect(readResource).toHaveBeenCalledWith('mcp://srv/doc', undefined);
    expect(result).toEqual({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    expect(McpClient).not.toHaveBeenCalled();
  });

  it('readResource self-heals when pooled handle is dead (R24 T19)', async () => {
    // R24 T19: pre-fix the pooled fast-path skipped any McpClient health
    // check. Between a silent transport drop (W120/W131 flips the entry to
    // 'failed') and the `onFailed` listener evicting the handle, a
    // `readResource` hit the dead transport and surfaced an opaque
    // `"Transport is closed"`. Post-fix a non-CONNECTED status evicts the
    // handle inline (next call re-acquires via the legacy spawn path) and
    // throws a clear server-unavailable error.
    const readResource = vi.fn().mockResolvedValue({
      contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
    });
    let mockedStatus: MCPServerStatus = MCPServerStatus.CONNECTED;
    const client = { readResource, getStatus: () => mockedStatus };
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { client })),
    );
    await manager.discoverAllMcpTools(config);
    // Sanity: healthy fast-path still works.
    await expect(manager.readResource('srv', 'mcp://srv/doc')).resolves.toEqual(
      {
        contents: [{ uri: 'mcp://srv/doc', text: 'pooled' }],
      },
    );

    // Silent-drop window: the handle is still in pooledConnections
    // (onFailed hasn't run) but the McpClient status is DISCONNECTED.
    mockedStatus = MCPServerStatus.DISCONNECTED;

    await expect(manager.readResource('srv', 'mcp://srv/doc')).rejects.toThrow(
      /pool entry disconnected; retry after discovery/,
    );

    // Handle evicted — confirms self-heal cleanup ran.
    expect(priv(manager, 'pooledConnections').has('srv')).toBe(false);
  });

  it('disconnectServer releases pooled connection in pool mode (F2 commit 4 / W39)', async () => {
    // Wenshao W39: the pool-mode branch of `disconnectServer` (release() +
    // delete) was untested. Without the release the entry's refcount never
    // reaches 0, the drain timer never fires, and the shared subprocess
    // leaks for the daemon's lifetime.
    const releaseSpy = vi.fn();
    const { config, manager } = poolManager(
      () => ({ srv: {} }),
      vi.fn().mockResolvedValue(mkConn('srv', { release: releaseSpy })),
    );
    await manager.discoverAllMcpTools(config);
    expect(releaseSpy).not.toHaveBeenCalled();
    await manager.disconnectServer('srv');
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent discovery passes via mutex (F2 commit 6 W6)', async () => {
    // Wenshao W6: pre-fix two concurrent `discoverAllMcpTools[Incremental]`
    // calls could both see `pooledConnections.has(name) === false` and both
    // acquire; the second `set(name, conn2)` overwrote the first → conn1
    // leaked. The mutex makes the second caller await the first promise.
    const blockedAcquire = deferred();
    const acquireSpy = vi.fn().mockImplementation(async () => {
      await blockedAcquire.promise;
      return mkConn('srv');
    });
    const { config, manager } = poolManager(() => ({ srv: {} }), acquireSpy);
    const p1 = manager.discoverAllMcpTools(config);
    const p2 = manager.discoverAllMcpTools(config);
    // Both passes block on the in-flight acquire: pre-fix 2 calls, post-fix
    // the second pass awaits the same `discoveryInFlight` → still 1.
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    blockedAcquire.resolve();
    await Promise.all([p1, p2]);
    // Still 1 after both resolve: no re-acquire of the same server.
    expect(acquireSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to per-session McpClient spawn when no pool injected (backward compat)', async () => {
    // Most tests here assert this implicitly; this pins it explicitly so a
    // refactor that flips the default breaks here.
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(cfg(() => ({ srv: {} })));
    await manager.discoverAllMcpTools(config);
    expect(McpClient).toHaveBeenCalledOnce();
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
  });

  it('should discover tools from all servers', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(cfg(() => ({ 'test-server': {} })));
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();
  });

  it('returns instructions from connected clients', async () => {
    stubClients((name) =>
      mkClient({
        getInstructions: vi
          .fn()
          .mockReturnValue(
            name === 'with-instructions' ? 'Use concise replies.' : undefined,
          ),
      }),
    );
    const config = cfg(() => ({
      'with-instructions': {},
      'without-instructions': {},
    }));
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverAllMcpTools(config);

    expect(manager.getServerInstructions()).toEqual(
      new Map([['with-instructions', 'Use concise replies.']]),
    );
  });

  it('should not discover tools if folder is not trusted', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const { config, manager } = managed(
      cfg(() => ({ 'test-server': {} }), { isTrustedFolder: () => false }),
    );
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  it('should not discover a single server if folder is not trusted', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'test-server': {} }), {
      isTrustedFolder: () => false,
      isMcpServerPendingApproval: () => false,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverMcpToolsForServer('test-server', config);

    expect(McpClient).not.toHaveBeenCalled();
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  it('should not connect a project server that is pending approval (#4615)', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'pending-server': { scope: 'project' } }), {
      isMcpServerPendingApproval: (name: string) => name === 'pending-server',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);
    // The gate runs before `new McpClient(...)` — no client is even constructed,
    // so no stdio spawn / transport / health check can occur.
    expect(McpClient).not.toHaveBeenCalled();
    expect(mockedMcpClient.connect).not.toHaveBeenCalled();
    expect(mockedMcpClient.discover).not.toHaveBeenCalled();
  });

  it('connects an approved project server (not pending)', async () => {
    const mockedMcpClient = stubClient(mkClient());
    const config = cfg(() => ({ 'approved-server': { scope: 'project' } }), {
      isMcpServerPendingApproval: () => false,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();
  });

  it('should disconnect all clients when stop is called', async () => {
    // Track disconnect calls across all instances
    const disconnectCalls: string[] = [];
    stubClients((name) =>
      mkClient({
        disconnect: vi.fn().mockImplementation(() => {
          disconnectCalls.push(name);
          return Promise.resolve();
        }),
      }),
    );
    const manager = mkManager({
      config: cfg(() => ({ 'test-server': {}, 'another-server': {} })),
    });
    // First connect to create the clients
    await manager.discoverAllMcpTools({
      isTrustedFolder: () => true,
      isMcpServerDisabled: () => false,
    } as unknown as Config);

    // Clear the disconnect calls from initial stop() in discoverAllMcpTools
    disconnectCalls.length = 0;

    // Then stop
    await manager.stop();
    expect(disconnectCalls).toHaveLength(2);
    expect(disconnectCalls).toContain('test-server');
    expect(disconnectCalls).toContain('another-server');
  });

  it('should be idempotent - stop can be called multiple times safely', async () => {
    stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({ config: cfg(() => ({ 'test-server': {} })) });
    await manager.discoverAllMcpTools({
      isTrustedFolder: () => true,
      isMcpServerDisabled: () => false,
    } as unknown as Config);

    // Call stop multiple times - should not throw
    await manager.stop();
    await manager.stop();
    await manager.stop();
  });

  it('should discover tools for a single server and track the client for stop', async () => {
    const mockedMcpClient = stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);

    expect(mockedMcpClient.connect).toHaveBeenCalledOnce();
    expect(mockedMcpClient.discover).toHaveBeenCalledOnce();

    await manager.stop();
    expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
  });

  it('should replace an existing client when re-discovering a server', async () => {
    const firstClient = mkClient({ disconnect: resolved() });
    const secondClient = mkClient({ disconnect: resolved() });
    vi.mocked(McpClient)
      .mockReturnValueOnce(firstClient as unknown as McpClient)
      .mockReturnValueOnce(secondClient as unknown as McpClient);
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);
    await discoverTestServer(manager);

    expect(firstClient.disconnect).toHaveBeenCalledOnce();
    expect(secondClient.connect).toHaveBeenCalledOnce();
    expect(secondClient.discover).toHaveBeenCalledOnce();

    await manager.stop();
    expect(secondClient.disconnect).toHaveBeenCalledOnce();
  });

  it('should coalesce concurrent discovery for the same server', async () => {
    const disconnectGate = deferred();
    const firstClient = asyncClient({
      disconnect: vi.fn(() => disconnectGate.promise),
    });
    const replacementClients: Array<ReturnType<typeof asyncClient>> = [];

    vi.mocked(McpClient).mockImplementation(() => {
      if (vi.mocked(McpClient).mock.calls.length === 1) {
        return firstClient as unknown as McpClient;
      }
      const replacementClient = asyncClient();
      replacementClients.push(replacementClient);
      return replacementClient as unknown as McpClient;
    });
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });

    await discoverTestServer(manager);

    const firstRediscovery = discoverTestServer(manager);
    await Promise.resolve();

    const secondRediscovery = discoverTestServer(manager);
    const disconnectCallsBeforeResolve =
      firstClient.disconnect.mock.calls.length;

    disconnectGate.resolve();
    await Promise.all([firstRediscovery, secondRediscovery]);

    expect(disconnectCallsBeforeResolve).toBe(1);
    expect(vi.mocked(McpClient)).toHaveBeenCalledTimes(2);
    expect(replacementClients).toHaveLength(1);
    expect(replacementClients[0].connect).toHaveBeenCalledOnce();
    expect(replacementClients[0].discover).toHaveBeenCalledOnce();

    // Verify map was cleaned up: a third call should do real work,
    // not get coalesced into a stale promise.
    await discoverTestServer(manager);

    expect(vi.mocked(McpClient)).toHaveBeenCalledTimes(3);
    expect(replacementClients).toHaveLength(2);
    expect(replacementClients[1].connect).toHaveBeenCalledOnce();
    expect(replacementClients[1].discover).toHaveBeenCalledOnce();
  });

  it('keeps the health failure count when reconnect discovery fails', async () => {
    vi.useFakeTimers();
    try {
      const config = makeFakeConfig({
        mcpServers: { srv: { command: 'node' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
      });
      const previous = asyncClient();
      priv(manager, 'clients').set('srv', previous);
      priv(manager, 'consecutiveFailures').set('srv', 3);
      stubClient(
        asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('reconnect failed')),
          getStatus: () => MCPServerStatus.DISCONNECTED,
        }),
      );
      const reconnecting = priv<
        (name: string, client: typeof previous) => Promise<void>
      >(manager, 'reconnectServer').call(manager, 'srv', previous);
      await vi.runOnlyPendingTimersAsync();
      await reconnecting;
      expect(priv(manager, 'consecutiveFailures').get('srv')).toBe(3);
      await manager.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should restore health checks after failed server rediscovery', async () => {
    vi.useFakeTimers();

    const firstClient = asyncClient();
    const failedClient = mkClient({
      connect: vi.fn().mockRejectedValue(new Error('transient failure')),
      disconnect: resolved(),
    });
    vi.mocked(McpClient)
      .mockReturnValueOnce(firstClient as unknown as McpClient)
      .mockReturnValueOnce(failedClient as unknown as McpClient);
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
      options: {
        healthConfig: {
          autoReconnect: true,
          checkIntervalMs: 10,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 10,
        },
      },
    });
    const timers = () => priv(manager, 'healthCheckTimers');

    try {
      await discoverTestServer(manager);
      expect(timers().has('test-server')).toBe(true);

      await discoverTestServer(manager);

      expect(failedClient.connect).toHaveBeenCalledOnce();
      expect(timers().has('test-server')).toBe(true);
    } finally {
      await manager.stop();
      vi.useRealTimers();
    }
  });

  it('unrefs health-check timers so they never hold the event loop open (issue #9944)', async () => {
    // `qwen mcp reconnect` (and other short-lived Config consumers) call
    // `config.shutdown()` mid incremental pass; that pass's `finally`
    // re-arms health checks AFTER `stop()` cleared them. Ref'd intervals
    // hung the process forever: health monitoring is background
    // bookkeeping, so the timer must be unref'd. Real timers: fake timers do
    // not model `hasRef()` faithfully.
    stubClient(asyncClient());
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
      options: {
        healthConfig: {
          autoReconnect: true,
          // Long interval: we only inspect the armed timer, never fire it.
          checkIntervalMs: 60_000,
          maxConsecutiveFailures: 3,
          reconnectDelayMs: 10,
        },
      },
    });

    try {
      await discoverTestServer(manager);
      const timer = priv<Map<string, NodeJS.Timeout>>(
        manager,
        'healthCheckTimers',
      ).get('test-server');
      expect(timer).toBeDefined();
      expect(timer?.hasRef()).toBe(false);
    } finally {
      await manager.stop();
    }
  });

  it('should clear in-flight discovery tracking when stopping', async () => {
    const connectGate = deferred();
    stubClient(asyncClient({ connect: vi.fn(() => connectGate.promise) }));
    const manager = mkManager({
      config: mkConfig(() => ({ 'test-server': {} })),
    });
    const inFlight = () => priv(manager, 'serverDiscoveryPromises');

    const discovery = discoverTestServer(manager);
    await Promise.resolve();

    expect(inFlight().has('test-server')).toBe(true);

    await manager.stop();

    expect(inFlight().has('test-server')).toBe(false);

    connectGate.resolve();
    await discovery;
  });

  it('should no-op when discovering an unknown server', async () => {
    stubClient(mkClient({ disconnect: resolved() }));
    const manager = mkManager({ config: mkConfig() });

    await manager.discoverMcpToolsForServer('unknown-server', {
      isTrustedFolder: () => true,
    } as unknown as Config);

    expect(vi.mocked(McpClient)).not.toHaveBeenCalled();
  });

  it('discoverAllMcpToolsIncremental enforces a per-server discoveryTimeoutMs', async () => {
    // A stdio server whose `connect` hangs forever. The 50ms per-server
    // timeout should fire and surface as a swallowed error, leaving the
    // manager in COMPLETED state instead of stuck.
    const hung = deferred();
    stubClient(asyncClient({ connect: vi.fn().mockReturnValue(hung.promise) }));
    const { config, manager } = managed(
      cfg(() => ({
        broken: { command: 'node', args: [], discoveryTimeoutMs: 50 },
      })),
    );

    const t0 = Date.now();
    await manager.discoverAllMcpToolsIncremental(config);
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeGreaterThanOrEqual(40);
    // Generous upper bound — the 50ms timeout should fire well within 2s
    // even on a heavily-loaded CI runner.
    expectWithinLatencyBudget(elapsed, 2000);
    // The state must settle even when every server times out, or the cli's
    // deferred-finalize path would hang forever.
    expect(manager.getDiscoveryState()).toBe(MCPDiscoveryState.COMPLETED);

    // Cleanup the stuck connect so test doesn't leak a pending promise.
    hung.resolve();
  });

  it('runs automatic OAuth outside the discovery timeout before reconnecting', async () => {
    const order: string[] = [];
    const connect = vi.fn().mockImplementation(async () => {
      order.push('connect');
    });
    const discover = vi.fn().mockImplementation(async () => {
      order.push('discover');
    });
    stubClients(() =>
      mkClient({
        connect,
        discover,
        disconnect: resolved(),
      }),
    );
    const mcpClientModule = await import('./mcp-client.js');
    const authenticate = vi
      .spyOn(mcpClientModule, 'attemptAutomaticMcpOAuth')
      .mockImplementation(async () => {
        order.push('authenticate');
        return true;
      });
    const probe = vi
      .spyOn(mcpClientModule, 'probeMcpServerForOAuth')
      .mockImplementation(async () => {
        order.push('probe');
        await new Promise((resolve) => setTimeout(resolve, 60));
        return true;
      });
    const serverConfig = {
      httpUrl: 'https://example.com/mcp',
      discoveryTimeoutMs: 50,
    };
    const { config, manager } = managed(
      cfg(() => ({ oauth: serverConfig }), {
        isInteractive: () => true,
        isBrowserLaunchSuppressed: () => false,
      }),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    expect(probe).toHaveBeenCalledWith('oauth', serverConfig);
    expect(authenticate).toHaveBeenCalledWith('oauth', serverConfig, true);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(order).toEqual([
      'connect',
      'discover',
      'probe',
      'authenticate',
      'connect',
      'discover',
    ]);
  });

  it('discoverAllMcpToolsIncremental skips servers flagged as disabled', async () => {
    // PR-A regression guard: the incremental path iterated
    // `Object.entries(servers)` without consulting `isMcpServerDisabled`, so
    // an explicitly disabled server (e.g. `mcpServers.foo.disabled: true`)
    // still got connected and its tools registered. Mirrors
    // `discoverAllMcpTools`.
    const mockedMcpClient = stubClient(asyncClient());
    const { config, manager } = managed(
      mkConfig(
        () => ({
          enabled: { command: 'node', args: [] },
          disabled: { command: 'node', args: [] },
        }),
        { isMcpServerDisabled: (name: string) => name === 'disabled' },
      ),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // Only the enabled server drove a discover; the disabled one is skipped
    // before any connect attempt.
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.discover).toHaveBeenCalledTimes(1);
  });

  it('discoverAllMcpToolsIncremental tears down enabled→disabled transitions', async () => {
    // Mid-session disable (`/mcp disable foo` or a settings edit): the
    // incremental path must disconnect the client, drop its tools, stop its
    // health check and remove its global status — otherwise the Footer pill
    // keeps counting it, its tools stay live, and the health loop keeps
    // probing a server the user told us to ignore.
    const mockedMcpClient = stubClient(asyncClient());
    const removeMcpToolsByServer = vi.fn();
    let disabled = false;
    const { config, manager } = managed(
      mkConfig(() => ({ foo: { command: 'node', args: [] } }), {
        isMcpServerDisabled: (name: string) => name === 'foo' && disabled,
      }),
      {
        toolRegistry: { removeMcpToolsByServer } as unknown as ToolRegistry,
      },
    );

    // First pass: server enabled, gets connected.
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Now disable mid-session and re-run incremental discovery.
    disabled = true;
    await manager.discoverAllMcpToolsIncremental(config);

    // The previously-connected client is disconnected, its tools dropped.
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(removeMcpToolsByServer).toHaveBeenCalledWith('foo');
    // No fresh connect: the disabled branch fires before serversToUpdate is
    // populated.
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
  });

  it('discoverAllMcpToolsIncremental reconnects a still-connected server when its config fingerprint changes', async () => {
    // Single-session parity with the pool path's `desiredIds` diff: editing
    // a live server's config (here `args`) must tear down and reconnect.
    // Without fingerprint tracking a connected server fell into the no-op
    // branch and kept running the old command/env/url.
    const mockedMcpClient = stubLiveClient();
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First pass: connects and records the fingerprint of `args: []`.
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Identical config → fingerprint unchanged → no churn.
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Changed config → the still-connected server is disconnected and
    // reconnected.
    spies.tools.mockClear();
    spies.prompts.mockClear();
    spies.resources.mockClear();
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    // The OLD config's tools/prompts/resources MUST be purged before
    // rediscovery, so a changed server that drops/renames entries doesn't leave
    // stale ones registered against the now-closed client.
    expectRemoved(spies, 'foo');
  });

  it('reconnects a still-connected server when only a discovery filter (includeTools) changes', async () => {
    // trust / includeTools / excludeTools are outside connectionIdOf
    // (transport identity) but are applied during discover() and baked into
    // the registered tools, so a change must reconnect — otherwise the edit
    // is ignored until a manual reconnect/restart.
    const mockedMcpClient = stubLiveClient();
    let includeTools: string[] | undefined = undefined;
    // command/args/env unchanged across passes → transport fingerprint stays
    // identical; only the per-session filter changes.
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', includeTools } })),
    );

    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);

    // Identical config → no churn.
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Change ONLY includeTools — connectionIdOf is unchanged, but the
    // discovery-aware key differs → reconnect so discover() re-applies it.
    includeTools = ['allowed_tool'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  it('normalizes duplicate filters but reconnects when alwaysLoadTools changes', async () => {
    const mockedMcpClient = stubLiveClient();
    let serverConfig = {
      command: 'node',
      includeTools: ['alpha(args)', 'alpha(args)', 'beta'],
      alwaysLoadTools: false,
    } as MCPServerConfig;
    const { config, manager } = managed(cfg(() => ({ foo: serverConfig })));

    await manager.discoverAllMcpToolsIncremental(config);
    serverConfig = {
      command: 'node',
      includeTools: ['beta', 'alpha'],
      alwaysLoadTools: false,
    } as MCPServerConfig;
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    serverConfig = { ...serverConfig, alwaysLoadTools: true };
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  it('reconnects legacy discovery when includeTools changes from absent to empty', async () => {
    const mockedMcpClient = stubLiveClient();
    const settings: { includeTools?: string[] } = {};
    const { config, manager } = managed(
      cfg(() => ({
        foo: {
          command: 'node',
          includeTools: settings.includeTools,
        } as MCPServerConfig,
      })),
    );

    await manager.discoverAllMcpToolsIncremental(config);
    settings.includeTools = [];
    await manager.discoverAllMcpToolsIncremental(config);

    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
  });

  it('reconnects a server first connected via the bulk path when its config later changes', async () => {
    // Regression: the bulk `discoverAllMcpTools` path (legacy blocking boot +
    // extension reload) connected WITHOUT recording a fingerprint, so a later
    // incremental pass saw `undefined` on the still-connected server,
    // short-circuited the reconcile guard, and silently kept the stale
    // config. Both connect paths must record the fingerprint.
    const mockedMcpClient = stubLiveClient();
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First connect via the BULK path — the one that left the fingerprint
    // unset.
    await manager.discoverAllMcpTools(config);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Edit in place + incremental reconcile: with the bulk path's fingerprint
    // the change is detected and the server torn down + reconnected; without
    // the fix connect stays at 1.
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    expectRemoved(spies, 'foo');
  });

  it('discoverAllMcpToolsIncremental records `failed` outcome for swallowed connect errors', async () => {
    // `discoverMcpToolsForServerInternal` swallows connect/discover errors
    // (one broken server shouldn't bring down the others), so the incremental
    // try block resolved for failed servers too and recorded
    // `mcp_server_ready:<name>` with `outcome: 'ready'`. It now consults the
    // real status (DISCONNECTED after McpClient.connect's catch) and emits
    // `failed` — otherwise the startup profile claims success for every auth
    // error / crashed server.
    const events: Array<{ name: string; attrs?: Record<string, unknown> }> = [];
    const startupEventSink = await import('../utils/startupEventSink.js');
    startupEventSink.setStartupEventSink((name, attrs) => {
      events.push({ name, attrs });
    });

    stubClient(
      asyncClient({
        connect: vi.fn().mockRejectedValue(new Error('auth failed')),
      }),
    );
    const { config, manager } = managed(
      cfg(() => ({ 'broken-auth': { command: 'node', args: [] } })),
    );
    await manager.discoverAllMcpToolsIncremental(config);

    // Cleanup the global sink so it doesn't leak into other tests.
    startupEventSink.setStartupEventSink(null);

    const readyEvents = events.filter(
      (e) => e.name === 'mcp_server_ready:broken-auth',
    );
    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0].attrs?.['outcome']).toBe('failed');
    // No `mcp_first_tool_registered` either: that metric is user-facing
    // ("first MCP server became usable"), a failed server must not pollute it.
    const firstToolEvents = events.filter(
      (e) => e.name === 'mcp_first_tool_registered',
    );
    expect(firstToolEvents).toHaveLength(0);
  });

  it('discoveryTimeoutMs is clamped to a minimum and maximum', async () => {
    // A 0 or negative override fired the timeout on the next macrotask,
    // racing the connect() handshake; with no disconnect-on-timeout that was
    // a silent tool registration vector. The floor is 100ms.
    const { calls, spy } = spyTimeouts((ms) => ms ?? 0);
    stubClient(asyncClient());
    const { config, manager } = managed(
      cfg(() => ({
        zero: { command: 'node', args: [], discoveryTimeoutMs: 0 },
        negative: { command: 'node', args: [], discoveryTimeoutMs: -5 },
        huge: { command: 'node', args: [], discoveryTimeoutMs: 10_000_000 },
      })),
    );
    await manager.discoverAllMcpToolsIncremental(config);
    spy.mockRestore();

    // Look only for the values discoveryTimeoutFor produces: 100 (floor) and
    // 300_000 (ceiling). Other timers (test infra, vitest) may appear in
    // `calls`, but never both 100 AND 300000 by coincidence.
    expect(calls).toContain(100);
    expect(calls).toContain(300_000);
    expect(calls).not.toContain(0);
    expect(calls).not.toContain(-5);
    expect(calls).not.toContain(10_000_000);
  });

  it('discoveryTimeoutFor treats websocket (tcp) transport as remote', async () => {
    // Remote-vs-stdio picks the 5s vs 30s default timeout. `tcp` is the
    // WebSocket field on MCPServerConfig — without it, hung WS handshakes
    // would block `waitForMcpReady()` for 30s instead of 5s.
    stubClient(
      asyncClient({
        connect: vi.fn().mockReturnValue(new Promise<void>(() => {})),
      }),
    );
    // Fire immediately to settle quickly without waiting 5s/30s.
    const { calls, spy } = spyTimeouts(() => 1);
    const { config, manager } = managed(
      cfg(() => ({ wsServer: { tcp: 'ws://example.test' } })),
    );
    await manager.discoverAllMcpToolsIncremental(config);
    spy.mockRestore();

    expect(calls).toContain(5_000);
    expect(calls).not.toContain(30_000);
  });

  describe('discovery timeout process cleanup', () => {
    beforeEach(() => {
      vi.mocked(listDescendantPids).mockClear();
      vi.mocked(sigtermPids).mockClear();
    });

    function makeTimedOutClient(rootPid?: number) {
      return asyncClient({
        connect: vi.fn(() => new Promise<void>(() => {})),
        getTransportPid: vi.fn(() => rootPid),
      });
    }

    async function runTimedOutDiscovery(
      mockedMcpClient: ReturnType<typeof makeTimedOutClient>,
      serverConfig: MCPServerConfig,
    ): Promise<void> {
      stubClient(mockedMcpClient);
      const { config, manager } = managed(cfg(() => ({ slow: serverConfig })));
      await manager.discoverAllMcpToolsIncremental(config);
    }

    it('signals stdio wrapper descendants before disconnecting after timeout', async () => {
      const events: string[] = [];
      const mockedMcpClient = makeTimedOutClient(101);
      mockedMcpClient.disconnect.mockImplementationOnce(async () => {
        events.push('disconnect');
      });
      vi.mocked(listDescendantPids).mockResolvedValueOnce([201, 301]);
      vi.mocked(sigtermPids).mockImplementationOnce(() => {
        events.push('signal');
        return 2;
      });

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).toHaveBeenCalledWith([201, 301]);
      expect(events).toEqual(['signal', 'disconnect']);
    });

    it('disconnects remote transports without enumerating pids', async () => {
      const mockedMcpClient = makeTimedOutClient();

      await runTimedOutDiscovery(mockedMcpClient, {
        httpUrl: 'https://example.test/mcp',
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).not.toHaveBeenCalled();
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });

    it('skips signaling when a stdio transport has no descendants', async () => {
      const mockedMcpClient = makeTimedOutClient(101);

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });

    it('still disconnects when descendant enumeration fails', async () => {
      const mockedMcpClient = makeTimedOutClient(101);
      vi.mocked(listDescendantPids).mockRejectedValueOnce(
        new Error('process table unavailable'),
      );

      await runTimedOutDiscovery(mockedMcpClient, {
        command: 'node',
        args: [],
        discoveryTimeoutMs: 100,
      });

      expect(listDescendantPids).toHaveBeenCalledWith(101);
      expect(sigtermPids).not.toHaveBeenCalled();
      expect(mockedMcpClient.disconnect).toHaveBeenCalledOnce();
    });
  });

  it('runWithDiscoveryTimeout disconnects the client AND drops registered tools on timeout', async () => {
    // Before this fix the inner `discoverMcpToolsForServer` kept running
    // after the timeout; a late successful `client.discover()` registered
    // the server's tools into the live registry (a remote-exploitable silent
    // registration). Disconnecting aborts the handshake, but a
    // fire-and-forget `void disconnect()` doesn't help when `discover()`
    // already pumped tools in synchronously (the close lands a tick later),
    // so we (a) await the disconnect and (b) `removeMcpToolsByServer()` to
    // drop tools that slipped through the race window.
    const hungConnect = deferred();
    const mockedMcpClient = stubClient(
      asyncClient({ connect: vi.fn().mockReturnValue(hungConnect.promise) }),
    );
    const removeMcpToolsByServer = vi.fn();
    const { config, manager } = managed(
      cfg(() => ({
        slow: { command: 'node', args: [], discoveryTimeoutMs: 100 },
      })),
      { toolRegistry: { removeMcpToolsByServer } as unknown as ToolRegistry },
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // The timeout must have triggered the disconnect — that's what
    // aborts the connect() handshake so no tools land.
    expect(mockedMcpClient.disconnect).toHaveBeenCalled();
    // And any tools that registered during the disconnect race window
    // must have been removed from the registry.
    expect(removeMcpToolsByServer).toHaveBeenCalledWith('slow');

    // Cleanup the hung promise to avoid leaking it across tests.
    hungConnect.resolve();
  });

  it('runWithDiscoveryTimeout drops the client + stops health-check so the auto-reconnect loop cannot resurrect an intentionally timed-out server', async () => {
    // Round-7 regression: the timeout handler removed tools but left the
    // client in `this.clients` with its health-check timer. The internal
    // `finally` then ran `startHealthCheck`, which (with `autoReconnect`)
    // saw `status !== CONNECTED` for ~maxConsecutiveFailures intervals and
    // called `reconnectServer()` → `discoverMcpToolsForServer()` directly,
    // bypassing `runWithDiscoveryTimeout`: the slow server silently came back.
    const hungConnect = deferred();
    stubClient(
      asyncClient({ connect: vi.fn().mockReturnValue(hungConnect.promise) }),
    );
    const { config, manager } = managed(
      cfg(() => ({
        slow: { command: 'node', args: [], discoveryTimeoutMs: 100 },
      })),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // The client entry must be gone — otherwise `performHealthCheck`
    // would observe it (and the disconnected status) every checkInterval.
    expect(priv(manager, 'clients').has('slow')).toBe(false);
    // And no health-check timer must remain for this server.
    expect(priv(manager, 'healthCheckTimers').has('slow')).toBe(false);

    // Cleanup the hung promise to avoid leaking it across tests.
    hungConnect.resolve();
  });

  it('discoverAllMcpToolsIncremental emits the trailing mcp-client-update after COMPLETED', async () => {
    // Without the trailing emit, the cli's deferred-finalize subscriber
    // (which polls discoveryState on each `mcp-client-update`) would never
    // observe the terminal state. Regression-protect the emit ordering.
    stubClient(asyncClient());
    const observedStatesAtEmit: MCPDiscoveryState[] = [];
    const events = {
      emit: vi.fn((eventName: string) => {
        if (eventName === 'mcp-client-update') {
          observedStatesAtEmit.push(manager.getDiscoveryState());
        }
        return true;
      }),
    } as unknown as import('node:events').EventEmitter;
    const { config, manager } = managed(
      cfg(() => ({ srv: { command: 'node', args: [] } })),
      { options: { eventEmitter: events } },
    );

    await manager.discoverAllMcpToolsIncremental(config);

    // Must include at least one COMPLETED-state emit at the tail.
    expect(observedStatesAtEmit.at(-1)).toBe(MCPDiscoveryState.COMPLETED);
    // And must have started with an IN_PROGRESS emit (so progress UI shows
    // the transition even when there are no servers to update).
    expect(observedStatesAtEmit[0]).toBe(MCPDiscoveryState.IN_PROGRESS);
  });
});

// Issue #4175 PR 14: MCP client guardrails (counter + slot reservation +
// budget enforcement). Kept in its own describe so the existing test
// suite stays untouched and a future revert of PR 14 drops a single
// contiguous block.
describe('McpClientManager — PR 14 guardrails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  });

  it('getMcpClientAccounting returns zero on an empty manager', async () => {
    const manager = new McpClientManager(cfg({}), {} as ToolRegistry);
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(0);
    expect(accounting.subprocessCount).toBe(0);
    expect(accounting.reservedSlots).toEqual([]);
    expect(accounting.refusedServerNames).toEqual([]);
    expect(accounting.byTransport).toEqual({
      stdio: 0,
      sse: 0,
      http: 0,
      websocket: 0,
      sdk: 0,
      unknown: 0,
    });
  });

  it('mcpTransportOf maps each transport family correctly', async () => {
    const srv = (overrides: Record<string, unknown>) =>
      overrides as unknown as MCPServerConfig;
    expect(mcpTransportOf(srv({ command: 'node' }))).toBe('stdio');
    expect(mcpTransportOf(srv({ httpUrl: 'http://x' }))).toBe('http');
    expect(mcpTransportOf(srv({ url: 'http://x' }))).toBe('sse');
    expect(mcpTransportOf(srv({ tcp: 'ws://x' }))).toBe('websocket');
    expect(mcpTransportOf(srv({}))).toBe('unknown');
    // SDK detection short-circuits: even with a placeholder command,
    // an SDK-marked server reports `sdk` (not `stdio`).
    expect(mcpTransportOf(srv({ type: 'sdk', command: 'node' }))).toBe('sdk');
  });

  it('enforce mode refuses connects past the budget', async () => {
    const created = stubConnectedClients();
    // 4 stdio servers, budget 2. enforce mode refuses 2.
    const { manager } = await budgetPass(
      stdio('a', 'b', 'c', 'd'),
      2,
      'enforce',
    );
    expect(created).toHaveLength(2); // only 2 McpClient instances created
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    expect(accounting.byTransport.stdio).toBe(2);
    expect(accounting.subprocessCount).toBe(2);
    expect(accounting.reservedSlots.sort()).toEqual(['a', 'b']);
    expect(accounting.refusedServerNames.sort()).toEqual(['c', 'd']);
  });

  it('warn mode never refuses but tracks oversized reservations', async () => {
    const created = stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b', 'c'), 2, 'warn');
    // warn mode: all 3 connect; reservedSlots grows past budget; no refusals.
    expect(created).toHaveLength(3);
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(3);
    expect(accounting.reservedSlots.sort()).toEqual(['a', 'b', 'c']);
    expect(accounting.refusedServerNames).toEqual([]);
  });

  it('refusal is deterministic by config-declaration order', async () => {
    const created = stubConnectedClients();
    // Insertion order: zulu, alpha, mike. Budget 2 → zulu+alpha survive.
    const { manager } = await budgetPass(
      stdio('zulu', 'alpha', 'mike'),
      2,
      'enforce',
    );
    expect(created).toEqual(['zulu', 'alpha']);
    expect(refused(manager)).toEqual(['mike']);
  });

  it('discoverAllMcpTools resets lastRefusedServerNames each pass', async () => {
    stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);

    // Second pass: stop()→clear→re-run. The reset happens at the start
    // of discoverAllMcpTools (see also stop() clearing reservedSlots).
    await manager.discoverAllMcpTools(config);
    // Same outcome (still budget 1, still 2 servers), but the array
    // is fresh — not appended to.
    expect(refused(manager)).toEqual(['b']);
  });

  it('readResource throws BudgetExhaustedError in enforce mode when full', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // `a` was reserved; `b` was refused. A `readResource('b', ...)` would
    // lazy-spawn — must throw rather than silently exceed the cap.
    await expect(manager.readResource('b', 'file:///x')).rejects.toBeInstanceOf(
      BudgetExhaustedError,
    );
  });

  it('disconnectServer releases the slot for re-use', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(slots(manager)).toEqual(['a']);
    await manager.disconnectServer('a');
    // Slot released — accounting shows the configured set shrank.
    expect(slots(manager)).toEqual([]);
  });

  it('env var fallback resolves budget + mode when constructor omits opts', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '7';
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBe(7);
    expect(manager.getMcpBudgetMode()).toBe('enforce');
  });

  it('env var fallback defaults mode to warn when only budget is set', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '5';
    // No mode env var. Resolved mode is `warn` (the safe default).
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBe(5);
    expect(manager.getMcpBudgetMode()).toBe('warn');
  });

  it('env var fallback rejects non-positive budgets silently', async () => {
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '-3';
    const manager = mkManager({ config: cfg({}) });
    // Invalid values fall through to `undefined` budget + `off` mode —
    // no enforcement, no boot-time crash. Validation lives in the CLI
    // flag handler (`packages/cli/src/commands/serve.ts`).
    expect(manager.getMcpClientBudget()).toBeUndefined();
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  it('disabled servers do not consume a budget slot', async () => {
    const created = stubConnectedClients();
    // `b` is disabled — must not even attempt to reserve. With budget=2,
    // `a` and `c` should both succeed (b is invisible to the gate, so it
    // doesn't consume a slot; the cap is enough for the remaining two).
    const { manager } = await budgetPass(stdio('a', 'b', 'c'), 2, 'enforce', {
      extra: { isMcpServerDisabled: (name: string) => name === 'b' },
    });
    expect(created.sort()).toEqual(['a', 'c']);
    expect(slots(manager).sort()).toEqual(['a', 'c']);
    expect(refused(manager)).toEqual([]);
  });

  // PR 14 fix (review #4247): regression tests for the four bypass /
  // ordering / staleness bugs the Codex + Copilot reviews caught.
  it('single-server rediscovery respects the budget gate (review #1)', async () => {
    const created = stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // `b` was refused at startup. A manual `/mcp reconnect b` (via
    // `discoverMcpToolsForServer` → `...Internal`) bypassed the gate pre-fix
    // and exceeded the cap; now it must stay refused.
    expect(created).toEqual(['a']);
    expect(refused(manager)).toEqual(['b']);
    await manager.discoverMcpToolsForServer('b', config);
    expect(created).toEqual(['a']); // no new McpClient created
    expect(slots(manager)).toEqual(['a']);
    expect(refused(manager)).toEqual(['b']);
  });

  it('disconnectServer-then-disable drops refusal tag (review #4)', async () => {
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // An explicit operator disconnect of `b` drops it from the refusal log,
    // so a snapshot stops tagging the now-disabled server `budget_exhausted`.
    await manager.disconnectServer('b');
    expect(refused(manager)).toEqual([]);
  });

  it('incremental discovery frees removed slots BEFORE reserving new ones (review #5)', async () => {
    stubConnectedClients();
    const mcpServers = stdio('a', 'b');
    const { config, manager } = await budgetPass(mcpServers, 2, 'enforce', {
      incremental: true,
    });
    expect(slots(manager).sort()).toEqual(['a', 'b']);

    // Swap b → c (still budget=2). Pre-fix order: `c` refused because
    // `b`'s slot was only freed after the new-server loop. Post-fix:
    // `b` removed first → reservedSlots={a} → `c` reserved.
    delete mcpServers['b'];
    mcpServers['c'] = { command: 'node' };
    await manager.discoverAllMcpToolsIncremental(config);
    expect(slots(manager).sort()).toEqual(['a', 'c']);
    expect(refused(manager)).toEqual([]);
  });

  it('buildBudgetCells deferred to acpAgent — manager off-mode returns no budget bookkeeping (review #2)', async () => {
    // Sibling check pinning the manager-side invariant: off-mode is pure
    // observability (empty `reservedSlots`, no `refusedServerNames`). The
    // empty-`budgets[]` assertion lives in the serve route test
    // (`server.test.ts`) since `acpAgent.buildBudgetCells` builds the cell.
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), undefined, 'off');
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.total).toBe(2);
    expect(accounting.reservedSlots).toEqual([]);
    expect(accounting.refusedServerNames).toEqual([]);
  });

  // Round 2 review fixes (PR #4247 wenshao Critical 2, Critical 3, Suggestion 4).
  it('connect() failure releases the reserved slot in discoverAllMcpTools (wenshao C2)', async () => {
    // Failing client: getStatus stays DISCONNECTED; connect() throws.
    // Pre-fix the slot stayed reserved → permanent leak under enforce
    // → second server couldn't claim a freed slot until full restart.
    let firstCall = true;
    stubClients(() => {
      if (firstCall) {
        firstCall = false;
        return asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('boom')),
        });
      }
      return makeConnectedMcpClientMock();
    });
    // `a` will fail; `b` would be refused pre-fix.
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    // Servers are walked concurrently, so `b` may be reserved or refused
    // depending on whether its synchronous reserve check ran before `a`
    // released. What MUST hold: `a` released its slot and left no client
    // entry — the slot leak itself is gone.
    const accounting = manager.getMcpClientAccounting();
    expect(accounting.reservedSlots).not.toContain('a');
    // No leaked client entry either:
    expect(priv(manager, 'clients').has('a')).toBe(false);
  });

  it('connect() failure in readResource releases the slot AND re-throws (wenshao C3)', async () => {
    let getResourceCalled = false;
    stubClients(() =>
      asyncClient({
        // Stays disconnected → readResource code path forces a
        // `client.connect()` before `client.readResource(...)`.
        connect: vi.fn().mockRejectedValue(new Error('lazy connect boom')),
        readResource: vi.fn().mockImplementation(() => {
          getResourceCalled = true;
          return Promise.resolve({});
        }),
      }),
    );
    const manager = budgetManager(cfg(stdio('a')), 1, 'enforce');
    // No discovery yet → `a` not in clients → lazy spawn path.
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      'lazy connect boom',
    );
    // Slot must NOT leak — pre-fix one failed readResource permanently
    // burned a budget slot.
    expect(slots(manager)).toEqual([]);
    expect(priv(manager, 'clients').has('a')).toBe(false);
    // And the readResource ext-method was never reached (we threw at connect).
    expect(getResourceCalled).toBe(false);
  });

  it('reconnects a server first connected via a readResource lazy spawn when its config later changes', async () => {
    // Regression: the lazy-connect path in `readResource` connected WITHOUT
    // recording a fingerprint, so a server first brought up by a resource
    // read hit the reconcile guard's `undefined` short-circuit and silently
    // ignored a later in-place config edit.
    let status: unknown = MCPServerStatus.DISCONNECTED;
    const mockedMcpClient = stubClient(
      asyncClient({
        connect: vi.fn().mockImplementation(async () => {
          status = MCPServerStatus.CONNECTED;
        }),
        getStatus: vi.fn(() => status),
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );
    const spies = removalSpies();
    let args: string[] = [];
    const { config, manager } = managed(
      cfg(() => ({ foo: { command: 'node', args } }), spies.extra),
      { toolRegistry: spies.toolRegistry },
    );

    // First bring the server up via a lazy resource read (not discovery).
    await manager.readResource('foo', 'mcp://foo/doc');
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.disconnect).not.toHaveBeenCalled();

    // Edit in place + reconcile: the lazy spawn's fingerprint lets the
    // incremental pass detect the change and reconnect; without the fix
    // connect stays at 1.
    args = ['--flag'];
    await manager.discoverAllMcpToolsIncremental(config);
    expect(mockedMcpClient.disconnect).toHaveBeenCalledTimes(1);
    expect(mockedMcpClient.connect).toHaveBeenCalledTimes(2);
    expectRemoved(spies, 'foo');
  });

  it('readBudgetFromEnv downgrades enforce-without-budget to off (wenshao S4)', async () => {
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    // No QWEN_SERVE_MCP_CLIENT_BUDGET — silently fail-open pre-fix:
    // `tryReserveSlot` returns 'reserved' when `clientBudget === undefined`,
    // so an "enforce" daemon would let unlimited servers through.
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBeUndefined();
    // Downgraded — not 'enforce' — because enforce requires a budget.
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  // Round 3 review fixes (PR #4247 wenshao second pass).
  it('readResource rejects disabled servers before checking budget (wenshao R3 #5)', async () => {
    stubConnectedClients();
    // Pre-fix the lazy spawn path bypassed `isMcpServerDisabled`,
    // so a disabled server could be resurrected by a resource read.
    const manager = mkManager({
      config: cfg(stdio('a'), {
        isMcpServerDisabled: (name: string) => name === 'a',
      }),
    });
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is disabled/,
    );
  });

  it('readResource disabled gate fires BEFORE budget gate (wenshao R3 #5 precedence)', async () => {
    stubConnectedClients();
    // Budget-exhausted scenario + disabled target: the disabled error must
    // win over the budget error (matches the per-server cell precedence).
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce', {
      extra: { isMcpServerDisabled: (name: string) => name === 'b' },
    });
    // Even though `b` would be budget-refused if not disabled, the
    // disabled gate must trip first.
    await expect(manager.readResource('b', 'file:///x')).rejects.toThrow(
      /'b' is disabled/,
    );
  });

  it('exports MCP_BUDGET_WARN_FRACTION constant (wenshao R3 #7)', async () => {
    // Pinned to 0.75 to match PR 10's slow_client_warning hysteresis
    // primer (eventBus.ts WARN_THRESHOLD_RATIO). PR 14b will introduce
    // the matching reset fraction (0.375) to complete the dual-threshold
    // pair; this test is a tripwire against accidental fraction drift.
    expect(MCP_BUDGET_WARN_FRACTION).toBe(0.75);
  });

  // Round 4 review fixes (PR #4247 wenshao R3-R4 zombie leak in internal path).
  it('discoverMcpToolsForServer fresh-reserve connect-failure releases slot (wenshao R4 C2)', async () => {
    stubClients(() =>
      asyncClient({
        connect: vi.fn().mockRejectedValue(new Error('boom')),
      }),
    );
    const config = cfg(stdio('x'));
    const manager = budgetManager(config, 1, 'enforce');
    // `x` not previously reserved: this call freshly reserves, then
    // connect() throws. Pre-fix the slot leaked permanently under enforce,
    // blocking any later server in `clients.size=1`.
    await manager.discoverMcpToolsForServer('x', config);
    expect(slots(manager)).toEqual([]);
    expect(priv(manager, 'clients').has('x')).toBe(false);
  });

  // R8 #4 (line 1221): the `freshReservations` tracking distinguishes
  // fresh-reservation timeouts (release) from `'already_held'` reconnect
  // timeouts (keep slot). Covered by code inspection + the R5
  // release-on-fresh test below: a dedicated already_held timeout test
  // needs either the health-monitor flow end-to-end (autoReconnect timers
  // interleaved with fake timers, which interferes with the sibling R5
  // test) or piercing the private `runWithDiscoveryTimeout`. An integration
  // test in a separate file can add that variant without the interleave.
  it('runWithDiscoveryTimeout timeout handler releases the budget slot (wenshao R5 line 956)', async () => {
    vi.useFakeTimers();
    // McpClient.connect never resolves → timeout fires.
    stubClients(() =>
      mkClient({
        connect: vi.fn(() => new Promise(() => {})),
        disconnect: resolved(),
      }),
    );
    const config = cfg(stdio('a'));
    const manager = mkManager({
      config,
      options: {
        healthConfig: {
          autoReconnect: false,
          checkIntervalMs: 100,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 100,
        },
        budgetConfig: { clientBudget: 2, budgetMode: 'enforce' },
      },
    });
    const discoveryPromise = manager.discoverAllMcpToolsIncremental(config);
    // Advance past the stdio default discovery timeout (30s).
    await vi.advanceTimersByTimeAsync(31_000);
    await discoveryPromise;
    // Pre-fix the timeout cleaned up clients but not reservedSlots,
    // permanently consuming a budget slot.
    expect(slots(manager)).toEqual([]);
    vi.useRealTimers();
  });

  it('incremental discovery still refuses past the cap after R6 pre-reservation removal (wenshao R6 line 956)', async () => {
    // Round 6 removed the duplicate pre-reservation in
    // discoverAllMcpToolsIncremental — refusal now happens INSIDE
    // discoverMcpToolsForServerInternal's tryReserveSlot. Verify
    // the observable refusal behavior is unchanged from the outside.
    const created = stubConnectedClients();
    const { manager } = await budgetPass(
      stdio('first', 'second', 'third'),
      2,
      'enforce',
      { incremental: true },
    );
    // First two declared servers fit; third refused. Declaration-order
    // determinism holds: the inner tryReserveSlot runs in the same
    // serversToUpdate order the outer walk produced.
    expect(created).toEqual(['first', 'second']);
    expect(slots(manager).sort()).toEqual(['first', 'second']);
    expect(refused(manager)).toEqual(['third']);
  });

  it('readResource late re-reserve clears stale refused entry (wenshao R5 line 1268)', async () => {
    // discoverAllMcpTools refuses `b` (budget=1); disconnecting `a` frees the
    // slot, readResource('b') succeeds and must drop `b` from
    // lastRefusedServerNames (pre-fix the snapshot kept reporting
    // `disabledReason: 'budget'` even after it connected).
    stubConnectedClients();
    const { manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // Free a slot.
    await manager.disconnectServer('a');
    // Lazy spawn b — should now succeed (slot available).
    await manager.readResource('b', 'file:///x');
    // Stale refusal entry must be cleared.
    expect(refused(manager)).toEqual([]);
    expect(slots(manager)).toEqual(['b']);
  });

  it('discoverMcpToolsForServer clears stale refused entry on success (wenshao R7 #1 line 612)', async () => {
    // Critical: a previously-refused server that connects later (e.g. /mcp
    // reconnect after another server frees a slot) left a stale entry in
    // lastRefusedServerNames, so the snapshot reported
    // `disabledReason: 'budget'` for a CONNECTED server until the next pass.
    stubConnectedClients();
    const { config, manager } = await budgetPass(stdio('a', 'b'), 1, 'enforce');
    expect(refused(manager)).toEqual(['b']);
    // Free a slot.
    await manager.disconnectServer('a');
    // Manual /mcp reconnect path exercises discoverMcpToolsForServer.
    await manager.discoverMcpToolsForServer('b', config);
    // The successful late connect must clear the stale refusal entry.
    expect(refused(manager)).toEqual([]);
    expect(slots(manager)).toEqual(['b']);
  });

  it('discoverMcpToolsForServerInternal rejects disabled servers (wenshao R7 #2 line 528)', async () => {
    // Reachable from /mcp reconnect, OAuth re-discovery, and health
    // monitor reconnect. Pre-fix none of these paths checked the
    // disabled flag, so a disabled server could be resurrected.
    const created = stubConnectedClients();
    const { config, manager } = managed(
      cfg(stdio('a'), { isMcpServerDisabled: (name: string) => name === 'a' }),
    );
    await manager.discoverMcpToolsForServer('a', config);
    expect(created).toHaveLength(0);
  });

  it('discoverMcpToolsForServerInternal rejects pending-approval servers', async () => {
    const created = stubConnectedClients();
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await manager.discoverMcpToolsForServer('a', config);

    expect(created).toHaveLength(0);
  });

  it('discoverMcpToolsForServerInternal disconnects on discover() failure (wenshao R7 #3 line 634)', async () => {
    // Pre-fix: `connect()` succeeds + `discover()` throws → catch
    // deletes the client from the map without calling
    // `disconnect()`, leaking the stdio child.
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: resolved(),
        discover: vi.fn().mockRejectedValue(new Error('discover failed')),
        disconnect,
      }),
    );
    const config = cfg(stdio('x'));
    const manager = budgetManager(config, 1, 'enforce');
    await manager.discoverMcpToolsForServer('x', config);
    // Slot released on weReservedSlot+catch path AND the transport
    // was closed before dropping the client reference.
    expect(slots(manager)).toEqual([]);
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('readBudgetFromEnv emits stderr warning on invalid budget value (wenshao R7 #6 line 191)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = 'abc';
    try {
      const manager = mkManager({ config: cfg({}) });
      expect(manager.getMcpClientBudget()).toBeUndefined();
      // Operator-visible breadcrumb landed on stderr.
      const calls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(
        calls.some(
          (s) =>
            s.includes('ignoring invalid QWEN_SERVE_MCP_CLIENT_BUDGET') &&
            s.includes("'abc'"),
        ),
      ).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('readBudgetFromEnv rejects non-decimal budget values (hex / scientific / float)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      for (const bad of ['0x10', '1e2', '1.0']) {
        process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = bad;
        const manager = mkManager({ config: cfg({}) });
        // Pre-fix Number('0x10')=16 / Number('1e2')=100 slipped through as a budget.
        expect(manager.getMcpClientBudget()).toBeUndefined();
      }
      // a plain decimal integer is still accepted.
      process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'] = '16';
      const ok = mkManager({ config: cfg({}) });
      expect(ok.getMcpClientBudget()).toBe(16);
    } finally {
      writeSpy.mockRestore();
      delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    }
  });

  it('readResource rejects existing-but-now-disabled servers (wenshao R7 #5 line 1342)', async () => {
    // Pre-fix a server connected before an operator disable (settings reload
    // mid-session) kept serving resource reads via its CONNECTED client
    // until the next incremental pass called removeServer.
    stubConnectedClients();
    let disabled = false;
    const { config, manager } = managed(
      cfg(stdio('a'), {
        isMcpServerDisabled: (name: string) => name === 'a' && disabled,
      }),
    );
    // First connect while NOT disabled.
    await manager.discoverAllMcpTools(config);
    // Now operator disables 'a' mid-session.
    disabled = true;
    // readResource on the EXISTING (still CONNECTED) client must
    // reject — pre-fix this would have proceeded to client.readResource.
    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is disabled/,
    );
  });

  it('readResource rejects existing-but-now-pending servers', async () => {
    stubConnectedClients();
    let pending = false;
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a' && pending,
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);
    await manager.discoverAllMcpTools(config);

    pending = true;

    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is pending approval/,
    );
  });

  it('readResource lazy spawn rejects pending-approval servers', async () => {
    const created = stubConnectedClients();
    const config = cfg(stdio('a'), {
      isMcpServerPendingApproval: (name: string) => name === 'a',
    });
    const manager = new McpClientManager(config, {} as ToolRegistry);

    await expect(manager.readResource('a', 'file:///x')).rejects.toThrow(
      /'a' is pending approval/,
    );
    expect(created).toHaveLength(0);
  });

  it('readResource lazy spawn disconnects on connect() failure (wenshao R9 #2 line 1534)', async () => {
    // Mirror of the discovery-side R7 #3 / R8 #1 fixes, but for
    // the readResource lazy-spawn path. Pre-fix: connect()
    // partially established transport then threw → catch deleted
    // client without disconnect() → stdio child / socket leaked.
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: vi.fn().mockRejectedValue(new Error('mid-handshake failure')),
        disconnect,
        readResource: vi.fn(),
      }),
    );
    const manager = budgetManager(cfg(stdio('x')), 1, 'enforce');
    await expect(manager.readResource('x', 'file:///a')).rejects.toThrow(
      /mid-handshake failure/,
    );
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(slots(manager)).toEqual([]);
  });

  it('readBudgetFromEnv emits stderr breadcrumb on enforce-no-budget downgrade (wenshao R9 #7)', async () => {
    const writeSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'enforce';
    // No budget → downgrade fires
    try {
      const manager = mkManager({ config: cfg({}) });
      expect(manager.getMcpBudgetMode()).toBe('off');
      const calls = writeSpy.mock.calls.map((c) => String(c[0]));
      expect(
        calls.some(
          (s) =>
            s.includes('QWEN_SERVE_MCP_BUDGET_MODE=enforce') &&
            s.includes('downgrading to off'),
        ),
      ).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('discoverAllMcpTools disconnects on discover() failure (wenshao R8 #1 line 532)', async () => {
    // Bulk-path mirror of R7 #3 (per-server path). Pre-fix: connect()
    // success + discover() throw → catch dropped the client without
    // disconnect() → stdio child / WebSocket / HTTP socket leaked for the
    // daemon's lifetime (stop() can't see the removed entry).
    const disconnect = resolved();
    stubClients(() =>
      mkClient({
        connect: resolved(),
        discover: vi.fn().mockRejectedValue(new Error('discover failed')),
        disconnect,
      }),
    );
    const { manager } = await budgetPass(stdio('a'), 1, 'enforce');
    // Transport closed before client reference dropped + slot released.
    expect(disconnect.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(slots(manager)).toEqual([]);
  });

  it('readBudgetFromEnv downgrades warn-without-budget to off (wenshao R8 #2)', async () => {
    process.env['QWEN_SERVE_MCP_BUDGET_MODE'] = 'warn';
    // No budget — pre-fix this passed through with mode='warn',
    // reaching emitBudgetTelemetry with clientBudget=undefined.
    const manager = mkManager({ config: cfg({}) });
    expect(manager.getMcpClientBudget()).toBeUndefined();
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  it('constructor downgrades enforce-without-budget when budgetConfig passed directly (wenshao R8 #5)', async () => {
    // Direct-budgetConfig path is test-/embedded-only — production callers
    // (CLI, runQwenServe, env-var fallback) all validate upfront. Defense in
    // depth: the ctor mirrors the env-var downgrade so a caller that bypasses
    // validation can't silently fail-open. Invalid combination: enforce
    // without a budget.
    const manager = budgetManager(cfg({}), undefined, 'enforce');
    // Downgraded to off so tryReserveSlot doesn't masquerade as enforce.
    expect(manager.getMcpBudgetMode()).toBe('off');
  });

  it('discoverMcpToolsForServer reconnect-attempt connect-failure KEEPS slot (wenshao R4 C2 already_held)', async () => {
    // Unlike the fresh-reserve case, the slot here is already held (a prior
    // successful connect in discoverAllMcpTools). A failed reconnect must
    // NOT release it — a stable server that just hiccupped keeps its
    // capacity reservation for the health-monitor retry loop.
    let connectThrows = false;
    stubClients(() =>
      asyncClient({
        connect: vi.fn().mockImplementation(async () => {
          if (connectThrows) throw new Error('reconnect boom');
        }),
        getStatus: vi.fn(() =>
          connectThrows
            ? undefined
            : ((vi.mocked as unknown as { val: unknown }).val =
                'CONNECTED' as unknown),
        ),
      }),
    );
    // First pass: a connects successfully, slot reserved.
    const { config, manager } = await budgetPass(stdio('a'), 1, 'enforce');
    expect(slots(manager)).toEqual(['a']);
    // Health-monitor reconnect against a flaky server: tryReserveSlot →
    // 'already_held' (slot stays) → existing client.disconnect() (slot
    // stays) → new client.connect() throws → weReservedSlot=false, so the
    // slot is NOT released.
    connectThrows = true;
    await manager.discoverMcpToolsForServer('a', config);
    expect(slots(manager)).toEqual(['a']);
  });
});

// Issue #4175 PR 14b: push events + hysteresis state machine. Kept in its own
// describe so a future revert of PR 14b drops a single contiguous block.
// Mirrors PR 14's testing style (mocked `McpClient`, file-level config and
// budget helpers).
describe('McpClientManager — PR 14b push events + hysteresis', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['QWEN_SERVE_MCP_CLIENT_BUDGET'];
    delete process.env['QWEN_SERVE_MCP_BUDGET_MODE'];
  });

  /** Connected stubs, then `budgetPass` with an `onBudgetEvent` sink. */
  async function eventPass(
    servers: Servers,
    clientBudget: number | undefined,
    budgetMode: McpBudgetMode,
    incremental = false,
  ) {
    stubConnectedClients();
    const events: unknown[] = [];
    const pass = await budgetPass(servers, clientBudget, budgetMode, {
      events,
      incremental,
    });
    return { events, ...pass };
  }

  it('exports MCP_BUDGET_REARM_FRACTION = 0.375', async () => {
    expect(MCP_BUDGET_REARM_FRACTION).toBe(0.375);
  });

  it('budget_warning fires once on first 75% upward crossing', async () => {
    // 4-server config, budget 4, ratio after pass = 4/4 = 1.0 ≥ 0.75
    // → exactly one warning fires.
    const { events } = await eventPass(stdio('a', 'b', 'c', 'd'), 4, 'warn');
    const warnings = ofKind(events, 'budget_warning');
    expect(warnings).toHaveLength(1);
    // PR 14b fix #4 (codex review round 1): hysteresis fires inline on the
    // upward crossing, so the payload reflects the moment the ratio first
    // hits 0.75 — `reservedCount: 3` (3 of 4). Pre-fix the standalone
    // end-of-pass `evaluateBudgetState` ran after every reservation and
    // reported the post-stabilization `reservedCount: 4`.
    expect(warnings[0]).toMatchObject({
      kind: 'budget_warning',
      reservedCount: 3,
      budget: 4,
      thresholdRatio: 0.75,
      mode: 'warn',
    });
  });

  it('budget_warning does NOT fire when ratio stays below 75%', async () => {
    // 2 of 4 → 0.5 < 0.75 → no fire.
    const { events } = await eventPass(stdio('a', 'b'), 4, 'warn');
    expect(ofKind(events, 'budget_warning')).toEqual([]);
  });

  it('budget_warning hysteresis re-arms only after dropping below 37.5%', async () => {
    // Budget 4. Pass 1: 4/4 = 1.0 fires. Pass 2 after disconnecting
    // 2 (-> 2/4=0.5, above 37.5%) does NOT re-arm. Pass 3 after
    // disconnecting one more (-> 1/4=0.25 below 37.5%) re-arms.
    // Re-arming alone doesn't fire — the next upward crossing fires.
    let servers = stdio('a', 'b', 'c', 'd');
    const { events, config, manager } = await eventPass(
      () => servers,
      4,
      'warn',
    );
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);

    // Drop to 50% via disconnect: 2/4 = 0.5 — above 37.5%, NO re-arm
    // (warning stays disabled).
    await manager.disconnectServer('c');
    await manager.disconnectServer('d');
    // Force a state evaluation through the public path (`evaluateBudgetState`
    // is private): a successful per-server rediscovery of 'a' is the
    // cleanest in-band trigger.
    await manager.discoverMcpToolsForServer('a', config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(1); // still 1 — not re-fired

    // Drop to 25% via disconnect — below 37.5% — should re-arm but
    // not fire yet (re-arming alone doesn't trigger an event).
    await manager.disconnectServer('b');
    await manager.discoverMcpToolsForServer('a', config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);

    // Now refill back to 4/4 — re-armed state plus upward crossing
    // fires the second warning.
    servers = stdio('a', 'b', 'c', 'd');
    await manager.discoverAllMcpToolsIncremental(config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });

  it('off mode never fires budget_warning', async () => {
    const { events } = await eventPass(stdio('a', 'b'), undefined, 'off');
    expect(events).toEqual([]);
  });

  it('refused_batch coalesces multi-refusal into one event per pass', async () => {
    // budget 1, 3 servers → a connects, b+c refused.
    const servers = {
      a: { command: 'node' },
      b: { httpUrl: 'http://b' },
      c: { url: 'http://c' },
    };
    const { events } = await eventPass(servers, 1, 'enforce');
    const batches = ofKind(events, 'refused_batch');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      kind: 'refused_batch',
      budget: 1,
      mode: 'enforce',
      refusedServers: [
        { name: 'b', transport: 'http', reason: 'budget_exhausted' },
        { name: 'c', transport: 'sse', reason: 'budget_exhausted' },
      ],
    });
  });

  it('refused_batch does NOT fire when no servers are refused', async () => {
    const { events } = await eventPass(stdio('a', 'b'), 5, 'enforce');
    expect(ofKind(events, 'refused_batch')).toEqual([]);
  });

  it('readResource refusal emits a length-1 refused_batch then throws', async () => {
    // First pass fills the budget with `a`; `b` is refused — the bulk
    // refusal (length-1 batch).
    const { events, manager } = await eventPass(stdio('a', 'b'), 1, 'enforce');
    // Clear bulk events so the assertion below tracks only the
    // readResource path.
    events.length = 0;
    // Now lazy-spawn against b — slot full, throws + emits a
    // length-1 batch.
    await expect(manager.readResource('b', 'mcp://b/resource')).rejects.toThrow(
      BudgetExhaustedError,
    );
    const batches = ofKind(events, 'refused_batch');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      kind: 'refused_batch',
      mode: 'enforce',
      refusedServers: [
        { name: 'b', transport: 'stdio', reason: 'budget_exhausted' },
      ],
    });
  });

  it('off-mode constructor strips onBudgetEvent (defense in depth)', async () => {
    // Off-mode never runs the state machine; the constructor stashes
    // `undefined` for `onBudgetEvent` so even a stray internal call
    // can't fire. Verified externally by observing that no events
    // arrive.
    const { events, config, manager } = await eventPass(
      stdio('a', 'b'),
      undefined,
      'off',
    );
    // Discovery refusal is impossible in off mode (no budget), and
    // disconnect-then-rediscover also no-ops the state machine: end-to-end
    // no events.
    await manager.disconnectServer('a');
    await manager.discoverMcpToolsForServer('a', config);
    expect(events).toEqual([]);
  });

  it('refused_batch transports preserve the per-server family at refusal time', async () => {
    // Mixed transports refused; budget 1 admits the first only.
    const servers = {
      a: { command: 'node' }, // stdio (admitted)
      b: { httpUrl: 'http://b' }, // http (refused)
      c: { url: 'http://c' }, // sse (refused)
      d: { tcp: 'ws://d' }, // websocket (refused)
      e: { type: 'sdk', command: 'sdk' }, // sdk (refused)
    };
    const { events } = await eventPass(servers, 1, 'enforce');
    const batches = ofKind(events, 'refused_batch') as Array<{
      refusedServers: Array<{ name: string; transport: string }>;
    }>;
    expect(batches).toHaveLength(1);
    expect(
      batches[0].refusedServers.map((r) => `${r.name}:${r.transport}`),
    ).toEqual(['b:http', 'c:sse', 'd:websocket', 'e:sdk']);
  });

  it('warn mode never emits refused_batch (only enforce refuses)', async () => {
    const { events } = await eventPass(stdio('a', 'b', 'c'), 1, 'warn');
    // warn mode: no refusals, but the warning may fire (3/1 ratio crosses 0.75).
    expect(ofKind(events, 'refused_batch')).toEqual([]);
  });

  it('stop() re-arms the warning state machine for the next session', async () => {
    const { events, config, manager } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      4,
      'warn',
    );
    // First crossing fired one warning.
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);
    // stop() resets state, so the next pass crossing 75% fires anew;
    // discoverAllMcpTools calls stop() at the top, so re-running suffices.
    await manager.discoverAllMcpTools(config);
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });

  it('discoverAllMcpToolsIncremental coalesces multi-server refusals into ONE batch (codex review fix #3)', async () => {
    // Codex review round 1, finding #3: pre-fix, when
    // `discoverAllMcpToolsIncremental` walked N new servers into a full
    // budget, each per-server refusal called `emitRefusedBatchIfAny` inline
    // → N length-1 batches instead of 1 length-N batch. Pins the "one batch
    // per pass" contract via the `bulkPassDepth` guard. Budget 1, 4 servers
    // — 1 admitted, 3 refused: pre-fix 3 length-1 batches via
    // `discoverMcpToolsForServer` → `...Internal`; post-fix 1 length-3 batch.
    const { events } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      1,
      'enforce',
      true,
    );
    const batches = ofKind(events, 'refused_batch') as Array<{
      refusedServers: Array<{ name: string }>;
    }>;
    // Strict invariant: ONE batch event, not N.
    expect(batches).toHaveLength(1);
    expect(batches[0].refusedServers.map((r) => r.name)).toEqual([
      'b',
      'c',
      'd',
    ]);
  });

  it('disconnectServer drives the hysteresis re-arm path (codex review fix #4)', async () => {
    // Codex review round 1, finding #4: pre-fix `disconnectServer` /
    // `removeServer` deleted from `reservedSlots` without invoking
    // `evaluateBudgetState`, so `warnArmed` stayed `false` after a 75% fire
    // even once the ratio dropped below 37.5%. Operator-driven release path:
    // 4/4 → fire #1 → disconnect 3 (1/4, below re-arm) → reconnect →
    // fire #2. Pre-fix: only one fire.
    const { events, config, manager } = await eventPass(
      stdio('a', 'b', 'c', 'd'),
      4,
      'warn',
    );
    expect(ofKind(events, 'budget_warning')).toHaveLength(1);
    // Drop to 1/4 via operator disconnects — each release crosses
    // through 0.75 → 0.5 → 0.25, the last one crossing 37.5% inline
    // re-arms `warnArmed` via `releaseSlotName`'s evaluate.
    await manager.disconnectServer('b');
    await manager.disconnectServer('c');
    await manager.disconnectServer('d');
    // Reconnect via direct discoverMcpToolsForServer (bypasses
    // discoverAllMcpTools' bulk-pass reset, exercises the re-armed
    // state through inline `tryReserveSlot` evaluate calls).
    await manager.discoverMcpToolsForServer('b', config);
    await manager.discoverMcpToolsForServer('c', config);
    // 3/4 = 0.75 — fire #2.
    expect(ofKind(events, 'budget_warning')).toHaveLength(2);
  });
});

// ────────────────────────────────────────────────────────────────────
// T2.8: addRuntimeMcpServer / removeRuntimeMcpServer
// ────────────────────────────────────────────────────────────────────
describe('McpClientManager — addRuntimeMcpServer / removeRuntimeMcpServer (T2.8)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Mock Config for the T2.8 tests: the standard accessors plus
   * `getSettingsMcpServers` (for shadow detection) and the runtime overlay.
   */
  function mkRuntimeConfig(
    opts: {
      settingsServers?: Rec;
      runtimeServers?: Record<string, MCPServerConfig>;
      runtimeAddSpy?: ReturnType<typeof vi.fn>;
      runtimeRemoveSpy?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    return poolCfg(undefined, {
      getSessionId: () => 'test-session-1',
      getSettingsMcpServers: () => opts.settingsServers ?? {},
      getRuntimeMcpServers: () => opts.runtimeServers ?? {},
      assertGeneratedUiServerNotReplaced: vi.fn(),
      addRuntimeMcpServer: opts.runtimeAddSpy ?? vi.fn(),
      removeRuntimeMcpServer:
        opts.runtimeRemoveSpy ?? vi.fn().mockReturnValue(true),
    });
  }

  /** Pool-mode manager over `mkRuntimeConfig(opts)`. */
  function runtimeManager(
    acquire: unknown,
    opts: Parameters<typeof mkRuntimeConfig>[0] = {},
    budget?: unknown,
  ) {
    const pool = mkPool(acquire, budget);
    const config = mkRuntimeConfig(opts);
    return { pool, config, manager: mkManager({ config, options: { pool } }) };
  }

  // ───── ADD cases ──────────────────────────────────────────────────

  const wsSdkServer = { type: 'sdk', __clientMcpOverWs: true } as const;

  it.each(['resolves', 'rejects'])(
    'skips a superseded runtime acquire that %s after removal',
    async (outcome) => {
      const gate = deferred();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        'foo',
        'stale_tool',
        'Stale tool',
        { type: 'object', properties: {} },
        false,
      );
      const conn = mkConn('foo', {
        toolsSnapshot: [tool],
        release: vi.fn(() => registry.removeMcpToolsByServer('foo')),
      });
      const acquire = vi.fn(async () => {
        await gate.promise;
        if (outcome === 'rejects') throw new SupersededPoolAcquireError('foo');
        registry.registerTool(tool);
        return conn;
      });
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire, budget) },
      });
      const adding = manager.addRuntimeMcpServer(
        'foo',
        { command: 'node' },
        'c1',
      );
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      await expect(
        manager.removeRuntimeMcpServer('foo', 'c1'),
      ).resolves.toMatchObject({
        removed: true,
      });
      gate.resolve();
      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(acquire).toHaveBeenCalledWith(
        'foo',
        expect.anything(),
        config.getSessionId(),
        registry,
        config.getPromptRegistry(),
        config.getResourceRegistry(),
        { shouldCommit: expect.any(Function) },
      );
      expect(conn.release).toHaveBeenCalledTimes(
        outcome === 'resolves' ? 1 : 0,
      );
      expect(priv(manager, 'pooledConnections').size).toBe(0);
      expect(registry.getToolsByServer('foo')).toEqual([]);
      expect(budget.getReservedSlots()).toEqual([]);
    },
  );

  it.each(['disconnect', 'stop'] as const)(
    'rolls back a pooled runtime overlay when %s supersedes the add',
    async (termination) => {
      const gate = deferred();
      const conn = mkConn('foo', { toolsSnapshot: [] });
      const acquire = vi.fn(async () => {
        await gate.promise;
        return conn;
      });
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({ config, options: { pool: mkPool(acquire) } });
      const server = { command: 'node' };

      const adding = manager.addRuntimeMcpServer('foo', server, 'client-1');
      expect(acquire).toHaveBeenCalledOnce();
      expect(config.getRuntimeMcpServers()['foo']).toBe(server);
      if (termination === 'disconnect') await manager.disconnectServer('foo');
      else await manager.stop();
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(conn.release).toHaveBeenCalledOnce();
      expect(config.getRuntimeMcpServers()['foo']).toBeUndefined();
    },
  );

  it('preserves the pooled runtime overlay when rediscovery takes over after disconnect', async () => {
    const name = 'srv';
    const server = { command: 'node' };
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const gate = deferred();
    const stale = mkConn(name, { toolsSnapshot: [] });
    const active = mkConn(name, {
      transportId: connectionIdOf(name, server),
      client: { getStatus: () => MCPServerStatus.CONNECTED },
    });
    const acquire = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate.promise;
        return stale;
      })
      .mockResolvedValueOnce(active);
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool: mkPool(acquire) },
    });

    const adding = manager.addRuntimeMcpServer(name, server, 'client-1');
    expect(acquire).toHaveBeenCalledOnce();
    await manager.disconnectServer(name);
    await manager.discoverAllMcpToolsIncremental(config);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire.mock.lastCall?.[1]).toBe(server);
    expect(priv(manager, 'pooledConnections').get(name)).toBe(active);
    gate.resolve();

    await expect(adding).resolves.toEqual({
      name,
      skipped: true,
      reason: 'not_present',
    });
    expect(stale.release).toHaveBeenCalledOnce();
    expect(active.release).not.toHaveBeenCalled();
    expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(config.getRuntimeMcpServers()[name]).toBe(server);
  });

  it.each([
    'rediscovery',
    'rediscovery after disconnect',
    'another add',
  ] as const)(
    'preserves the first-party runtime overlay when %s uses the same config',
    async (operation) => {
      const name = 'channel_loop';
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
      const started = deferred();
      const gate = deferred();
      const stale = stubLiveClient();
      stale.discover.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
      });
      const adding = manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
        firstParty: true,
      });
      await started.promise;

      const active = stubLiveClient();
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'channel_loop_list',
        'List channel loops',
        { type: 'object', properties: {} },
        false,
      );
      active.discover.mockImplementationOnce(async () => {
        registry.registerTool(tool);
      });
      if (operation === 'another add') {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c2', {
          firstParty: true,
        });
      } else {
        if (operation === 'rediscovery after disconnect') {
          await manager.disconnectServer(name);
        }
        await manager.discoverMcpToolsForServer(name, config);
      }
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name,
        skipped: true,
        reason: 'not_present',
      });
      expect(vi.mocked(McpClient).mock.lastCall?.[1]).toBe(wsSdkServer);
      expect.soft(config.getRuntimeMcpServers()[name]).toBe(wsSdkServer);
      expect.soft(config.isFirstPartyRuntimeMcpServer(name)).toBe(true);
      expect(active.disconnect).not.toHaveBeenCalled();
      expect(priv(manager, 'clients').get(name)).toBe(active);
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toEqual([tool]);
      await manager.stop();
    },
  );

  it.each(['resolves', 'rejects'])(
    'preserves a replacement when a superseded runtime client discovery %s',
    async (outcome) => {
      const config = makeFakeConfig();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(vi.fn(), budget) },
      });
      const gate = deferred();
      const stale = stubLiveClient();
      stale.discover.mockImplementationOnce(async () => {
        await gate.promise;
        if (outcome === 'rejects') throw new Error('old discovery failed');
      });
      const adding = manager.addRuntimeMcpServer('foo', wsSdkServer, 'c1');
      await vi.waitFor(() => expect(stale.discover).toHaveBeenCalledOnce());
      const replacement = stubLiveClient();
      const replacementConfig = { ...wsSdkServer, includeTools: ['new-tool'] };
      await manager.addRuntimeMcpServer('foo', replacementConfig, 'c2');
      gate.resolve();

      await expect(adding).resolves.toEqual({
        name: 'foo',
        skipped: true,
        reason: 'not_present',
      });
      expect(stale.discover).toHaveBeenCalledWith(config, {
        shouldCommit: expect.any(Function),
      });
      expect(replacement.disconnect).not.toHaveBeenCalled();
      expect(manager.getServerStatus('foo')).toBe(MCPServerStatus.CONNECTED);
      expect(config.getRuntimeMcpServers()).toEqual({ foo: replacementConfig });
      expect(budget.getReservedSlots()).toEqual(['foo']);
      expect(hasSdkBudgetHolders(budget, 'foo')).toBe(true);
      await manager.stop();
    },
  );

  it.each(['before', 'after'])(
    'preserves a runtime replacement and suppresses settings restoration when the old removal finishes %s the add',
    async (order) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        mcpServers: { [name]: { command: 'settings-server' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(vi.fn(), budget) },
      });
      const oldClient = stubLiveClient();
      await expect(
        manager.addRuntimeMcpServer(name, wsSdkServer, 'original'),
      ).resolves.toMatchObject({ shadowedSettings: true });
      const removeGate = deferred();
      const replaceGate = deferred();
      oldClient.disconnect
        .mockReturnValueOnce(removeGate.promise)
        .mockReturnValueOnce(replaceGate.promise);

      const replacement = stubLiveClient();
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'replacement_tool',
        'Replacement tool',
        { type: 'object', properties: {} },
        false,
      );
      replacement.discover.mockImplementationOnce(async () => {
        registry.registerTool(tool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
      });
      const removing = manager.removeRuntimeMcpServer(name, 'remover');
      const adding = manager.addRuntimeMcpServer(
        name,
        wsSdkServer,
        'replacement',
      );
      const removed = {
        name,
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'remover',
      };
      try {
        expect(oldClient.disconnect).toHaveBeenCalledTimes(2);
        if (order === 'before') {
          removeGate.resolve();
          await expect(removing).resolves.toEqual(removed);
          expect(replacement.connect).not.toHaveBeenCalled();
          expect(budget.getReservedSlots()).toEqual([name]);
        }
        replaceGate.resolve();
        await expect(adding).resolves.toMatchObject({
          name,
          replaced: true,
          toolCount: 1,
        });
        removeGate.resolve();
        await expect(removing).resolves.toEqual(removed);

        expect(priv(manager, 'clients').get(name)).toBe(replacement);
        expect(registry.getToolsByServer(name)).toEqual([tool]);
        expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
        expect(budget.getReservedSlots()).toEqual([name]);
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);
        await expect(
          manager.removeRuntimeMcpServer(name, 'replacement'),
        ).resolves.toMatchObject({ removed: true, wasShadowingSettings: true });
        expect(budget.getReservedSlots()).toEqual([]);
        expect(hasSdkBudgetHolders(budget, name)).toBe(false);
      } finally {
        removeGate.resolve();
        replaceGate.resolve();
        await Promise.allSettled([removing, adding]);
        await manager.stop();
      }
    },
  );

  it('preserves a peer pool reservation when a divergent runtime add fails', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const poolConfig = makeFakeConfig();
    const pool = new McpTransportPool(poolConfig, {
      budget,
      workspaceContext: poolConfig.getWorkspaceContext(),
      debugMode: false,
    });
    const owner = mkManager({
      config: poolConfig,
      toolRegistry: new ToolRegistry(poolConfig),
      options: { pool },
    });
    vi.spyOn(poolConfig, 'getPromptRegistry').mockReturnValue(
      new PromptRegistry(),
    );
    vi.spyOn(poolConfig, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const peerConfig = mkRuntimeConfig();
    const peer = mkManager({
      config: peerConfig,
      options: { pool },
    });
    stubClient(
      asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      }),
    );
    try {
      await owner.addRuntimeMcpServer('foo', { command: 'node' }, 'c1');
      vi.mocked(McpClient).mockReturnValueOnce(
        asyncClient({
          connect: vi.fn().mockRejectedValue(new Error('spawn failed')),
        }) as unknown as McpClient,
      );
      await expect(
        peer.addRuntimeMcpServer('foo', { command: 'other' }, 'c2'),
      ).rejects.toThrow(McpServerSpawnFailedError);
      expect(budget.getReservedSlots()).toEqual(['foo']);
      await expect(
        peer.addRuntimeMcpServer('other', { command: 'node' }, 'c2'),
      ).rejects.toThrow(McpBudgetWouldExceedError);
    } finally {
      await peer.stop();
      await owner.stop();
      await pool.drainAll({ force: true });
    }
  });

  it('preserves a resource read budget hold acquired during a failed pooled add', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const gate = deferred();
    const acquire = vi.fn(async () => {
      await gate.promise;
      throw new Error('spawn failed');
    });
    const config = makeFakeConfig({ mcpServers: { srv: { command: 'node' } } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );

    const adding = manager.addRuntimeMcpServer(
      'srv',
      { command: 'node' },
      'c1',
    );
    expect(acquire).toHaveBeenCalledOnce();
    await expect(manager.readResource('srv', 'file:///doc')).resolves.toEqual({
      contents: [],
    });
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    gate.resolve();
    await expect(adding).rejects.toThrow(McpServerSpawnFailedError);
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    expect(budget.getReservedCount()).toBe(1);
  });

  it('preserves a concurrent resource read hold after a successful pooled add and eviction', async () => {
    vi.useFakeTimers();
    const name = 'srv';
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const pool = new McpTransportPool(config, {
      budget,
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 100,
    });
    const gate = deferred();
    const acquire = pool.acquire.bind(pool);
    const delayedAcquire = vi
      .spyOn(pool, 'acquire')
      .mockImplementationOnce(async (...args) => {
        await gate.promise;
        return acquire(...args);
      });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool },
    });
    const pooledClient = stubClient(
      asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        discoverAndReturn: vi.fn().mockResolvedValue({
          tools: [],
          prompts: [],
          resources: [],
        }),
      }),
    );
    const directClient = asyncClient({
      getStatus: () => MCPServerStatus.CONNECTED,
      readResource: vi.fn().mockResolvedValue({ contents: [] }),
    });
    vi.mocked(McpClient).mockReturnValueOnce(
      directClient as unknown as McpClient,
    );
    const adding = manager.addRuntimeMcpServer(name, { command: 'node' }, 'c1');

    try {
      expect(delayedAcquire).toHaveBeenCalledOnce();
      await expect(manager.readResource(name, 'file:///doc')).resolves.toEqual({
        contents: [],
      });
      expect(hasSdkBudgetHolders(budget, name)).toBe(true);
      gate.resolve();
      await expect(adding).resolves.toMatchObject({ name, transport: 'stdio' });
      expect(pool.hasNameHolder(name)).toBe(true);
      expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);

      pool.releaseSession(config.getSessionId());
      await vi.advanceTimersByTimeAsync(100);

      expect(pooledClient.disconnect).toHaveBeenCalledOnce();
      expect(pool.hasNameHolder(name)).toBe(false);
      expect(priv(manager, 'clients').get(name)).toBe(directClient);
      expect(directClient.disconnect).not.toHaveBeenCalled();
      expect(budget.getReservedSlots()).toEqual([name]);
    } finally {
      gate.resolve();
      await Promise.allSettled([adding]);
      await manager.stop();
      await pool.drainAll({ force: true });
      vi.useRealTimers();
    }
  });

  it('releases a concurrent resource read hold when removing a pooled runtime server', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const gate = deferred();
    const acquire = vi.fn(async () => {
      await gate.promise;
      return mkConn('srv', { toolsSnapshot: [] });
    });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );

    const adding = manager.addRuntimeMcpServer(
      'srv',
      { command: 'node' },
      'client-1',
    );
    expect(acquire).toHaveBeenCalledOnce();
    await expect(manager.readResource('srv', 'res://a')).resolves.toEqual({
      contents: [],
    });
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(true);
    gate.resolve();
    await expect(adding).resolves.toMatchObject({
      name: 'srv',
      transport: 'stdio',
    });

    await expect(
      manager.removeRuntimeMcpServer('srv', 'client-1'),
    ).resolves.toMatchObject({ removed: true });
    expect.soft(budget.getReservedSlots()).toEqual([]);
    expect(hasSdkBudgetHolders(budget, 'srv')).toBe(false);
  });

  it.each([false, true])(
    'reconciles a healthy direct client after pool acquire (success: %s)',
    async (success) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({ mcpServers: { [name]: server } });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const directClient = asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
      });
      const directTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'direct_tool',
        'Direct tool',
        { type: 'object', properties: {} },
        false,
      );
      const pooledTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'pooled_tool',
        'Pooled tool',
        { type: 'object', properties: {} },
        false,
      );
      const conn = mkConn(name, {
        transportId: connectionIdOf(name, server),
        toolsSnapshot: [pooledTool],
      });
      const acquire = vi.fn(async () => {
        if (!success) throw new Error('spawn failed');
        registry.removeMcpToolsByServer(name);
        registry.registerTool(pooledTool);
        return conn;
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const removeServer = vi.spyOn(
        manager as unknown as { removeServer(name: string): Promise<void> },
        'removeServer',
      );
      priv(manager, 'clients').set(name, directClient);
      registry.registerTool(directTool);
      expect(priv(manager, 'pooledConnections').has(name)).toBe(false);

      await manager.discoverAllMcpToolsIncremental(config);

      expect(acquire).toHaveBeenCalledOnce();
      expect(removeServer).not.toHaveBeenCalled();
      if (success) {
        expect(directClient.disconnect).toHaveBeenCalledExactlyOnceWith({
          publishStatus: false,
        });
        expect(priv(manager, 'clients').get(name)).toBeUndefined();
        expect(priv(manager, 'pooledConnections').get(name)).toBe(conn);
        expect(conn.release).not.toHaveBeenCalled();
        expect(registry.getToolsByServer(name)).toEqual([pooledTool]);
      } else {
        expect(directClient.disconnect).not.toHaveBeenCalled();
        expect(priv(manager, 'clients').get(name)).toBe(directClient);
        expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
        expect(registry.getToolsByServer(name)).toEqual([directTool]);
      }
    },
  );

  it.each([true, false])(
    'checks hot reload before a failed pool acquire (changed: %s)',
    async (changed) => {
      const name = 'hot';
      const config = makeFakeConfig({
        mcpServers: { [name]: { command: 'old-cmd' } },
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      let toolsAtAcquire:
        | ReturnType<ToolRegistry['getToolsByServer']>
        | undefined;
      const acquire = vi.fn<McpTransportPool['acquire']>(async () => {
        toolsAtAcquire = registry.getToolsByServer(name);
        throw new Error('spawn failed');
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const oldClient = stubClient(makeConnectedMcpClientMock());
      const oldTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'old_tool',
        'Old tool',
        { type: 'object', properties: {} },
        false,
      );
      oldClient.discover.mockImplementationOnce(async () => {
        registry.registerTool(oldTool);
      });
      await manager.readResource(name, 'res://a');
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(registry.getToolsByServer(name)).toEqual([oldTool]);
      expect(acquire).not.toHaveBeenCalled();
      const updated = { command: changed ? 'new-cmd' : 'old-cmd' };
      config.setMcpServers({ [name]: updated });

      await manager.discoverAllMcpToolsIncremental(config);

      expect(acquire).toHaveBeenCalledOnce();
      expect(acquire.mock.lastCall?.[1]).toBe(updated);
      const expectedTools = changed ? [] : [oldTool];
      expect.soft(oldClient.disconnect).toHaveBeenCalledTimes(changed ? 1 : 0);
      expect.soft(toolsAtAcquire).toEqual(expectedTools);
      expect.soft(registry.getToolsByServer(name)).toEqual(expectedTools);
      expect(manager.getServerStatus(name)).toBe(
        changed ? MCPServerStatus.DISCONNECTED : MCPServerStatus.CONNECTED,
      );
    },
  );

  it.each(['removed', 'removed over settings', 'reconfigured'])(
    'does not acquire a stale runtime config after a parked sweep (%s)',
    async (mutation) => {
      const name = 'r';
      const original = { httpUrl: 'http://localhost/mcp' };
      const replacement = { httpUrl: 'http://localhost/replacement' };
      const config = makeFakeConfig({
        mcpServers:
          mutation === 'removed over settings' ? { [name]: original } : {},
      });
      config.addRuntimeMcpServer(name, original);
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'runtime_tool',
        'Runtime tool',
        { type: 'object', properties: {} },
        false,
      );
      const acquire = vi.fn(async () => {
        registry.registerTool(tool);
        return mkConn(name);
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { pool: mkPool(acquire) },
      });
      const sweepStarted = deferred();
      const finishSweep = deferred();
      const stale = asyncClient({
        disconnect: vi.fn(async () => {
          sweepStarted.resolve();
          await finishSweep.promise;
        }),
      });
      priv(manager, 'clients').set('stale', stale);

      const discovery = manager.discoverAllMcpToolsIncremental(config);
      try {
        await sweepStarted.promise;
        if (mutation === 'reconfigured') {
          config.addRuntimeMcpServer(name, replacement);
        } else {
          await expect(
            manager.removeRuntimeMcpServer(name, 'c1'),
          ).resolves.toMatchObject({ removed: true });
        }
        finishSweep.resolve();
        await discovery;

        expect.soft(acquire).not.toHaveBeenCalled();
        expect.soft(priv(manager, 'pooledConnections').has(name)).toBe(false);
        expect(registry.getToolsByServer(name)).toEqual([]);
        expect(config.getRuntimeMcpServers()[name]).toBe(
          mutation === 'reconfigured' ? replacement : undefined,
        );
      } finally {
        finishSweep.resolve();
        await discovery;
        await manager.stop();
      }
    },
  );

  it.each(['pooled', 'direct'] as const)(
    'reads from the %s replacement after lazy resource discovery is superseded',
    async (mode) => {
      const name = 'srv';
      const server = { command: 'node' };
      const config = makeFakeConfig({ mcpServers: { [name]: server } });
      const prompts = new PromptRegistry();
      const resources = new ResourceRegistry();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(resources);
      const registry = new ToolRegistry(config);
      const replacementTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'replacement_tool',
        'Replacement tool',
        { type: 'object', properties: {} },
        false,
      );
      const directTool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'direct_tool',
        'Direct tool',
        { type: 'object', properties: {} },
        false,
      );
      const result = {
        contents: [{ uri: 'res://a', text: 'from replacement' }],
      };
      const replacement = asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        readResource: vi.fn().mockResolvedValue(result),
        discover: vi.fn(async () => {
          registry.registerTool(replacementTool);
        }),
      });
      const conn = mkConn(name, {
        transportId: connectionIdOf(name, server),
        client: replacement,
        toolsSnapshot: [replacementTool],
      });
      const acquire = vi.fn(async () => {
        registry.registerTool(replacementTool);
        return conn;
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: mode === 'pooled' ? { pool: mkPool(acquire) } : undefined,
      });
      const { McpClient: RealMcpClient } =
        await vi.importActual<typeof import('./mcp-client.js')>(
          './mcp-client.js',
        );
      const client = stubClient(
        new RealMcpClient(
          name,
          server,
          registry,
          prompts,
          config.getWorkspaceContext(),
          false,
        ),
      );
      vi.spyOn(client, 'connect').mockImplementation(async () => {
        Object.assign(client, { status: MCPServerStatus.CONNECTED });
      });
      const oldRead = vi.spyOn(client, 'readResource');
      const started = deferred();
      const gate = deferred();
      vi.spyOn(client, 'discoverAndReturn').mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return {
          tools: [directTool],
          prompts: [
            { name: 'stale_prompt', serverName: name, invoke: vi.fn() },
          ],
          resources: [
            { name: 'stale_resource', uri: 'res://stale', serverName: name },
          ],
        };
      });

      const options = { signal: new AbortController().signal };
      const read = manager.readResource(name, 'res://a', options);
      await started.promise;
      expect(client.getStatus()).toBe(MCPServerStatus.CONNECTED);
      if (mode === 'pooled') {
        await manager.discoverAllMcpToolsIncremental(config);
        expect(priv(manager, 'pooledConnections').get(name)).toBe(conn);
      } else {
        stubClient(replacement);
        await manager.discoverMcpToolsForServer(name, config);
        expect(priv(manager, 'clients').get(name)).toBe(replacement);
      }
      expect(client.getStatus()).toBe(MCPServerStatus.DISCONNECTED);
      gate.resolve();

      await expect.soft(read).resolves.toEqual(result);
      expect.soft(oldRead).not.toHaveBeenCalled();
      expect
        .soft(replacement.readResource)
        .toHaveBeenCalledExactlyOnceWith('res://a', options);
      expect.soft(registry.getToolsByServer(name)).toEqual([replacementTool]);
      expect.soft(prompts.getPromptsByServer(name)).toEqual([]);
      expect(resources.getResourcesByServer(name)).toEqual([]);
    },
  );

  it('preserves the live pool view when sweeping a stray direct client', async () => {
    const server = { command: 'node' };
    const config = makeFakeConfig({ mcpServers: { foo: server } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const manager = mkManager({
      config,
      toolRegistry: registry,
      options: { pool: mkPool() },
    });
    const directClient = asyncClient();
    const conn = mkConn('foo', {
      transportId: connectionIdOf('foo', server),
      updateConfig: vi.fn(),
    });
    priv(manager, 'pooledConnections').set('foo', conn);
    priv(manager, 'clients').set('foo', directClient);
    registry.registerTool(
      new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        'foo',
        'fixture',
        'Fixture',
        { type: 'object', properties: {} },
        false,
      ),
    );

    await manager.discoverAllMcpToolsIncremental(config);

    expect(directClient.disconnect).toHaveBeenCalledWith({
      publishStatus: false,
    });
    expect(priv(manager, 'clients').has('foo')).toBe(false);
    expect(priv(manager, 'pooledConnections').get('foo')).toBe(conn);
    expect(conn.release).not.toHaveBeenCalled();
    expect(registry.getToolsByServer('foo')).toHaveLength(1);
  });

  it('preserves the new SDK hold when sweeping a stray direct client', async () => {
    vi.useFakeTimers();
    const name = 'foo';
    const server = { command: 'node' };
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const pool = new McpTransportPool(config, {
      budget,
      workspaceContext: config.getWorkspaceContext(),
      debugMode: false,
      drainDelayMs: 100,
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool },
    });
    stubClient(
      asyncClient({
        getStatus: () => MCPServerStatus.CONNECTED,
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      }),
    );
    const sweepDisconnect = deferred();
    const replaceDisconnect = deferred();
    let sweeping: Promise<void> | undefined;
    let adding: ReturnType<McpClientManager['addRuntimeMcpServer']> | undefined;
    try {
      await manager.addRuntimeMcpServer(name, server, 'c1');
      const stray = asyncClient();
      stray.disconnect
        .mockReturnValueOnce(sweepDisconnect.promise)
        .mockReturnValueOnce(replaceDisconnect.promise);
      priv(manager, 'clients').set(name, stray);
      sweeping = manager.discoverAllMcpToolsIncremental(config);
      await vi.advanceTimersByTimeAsync(0);
      expect(stray.disconnect).toHaveBeenCalledExactlyOnceWith({
        publishStatus: false,
      });

      const sdk = stubLiveClient();
      adding = manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
        firstParty: true,
      });
      expect(stray.disconnect).toHaveBeenCalledTimes(2);
      expect(hasSdkBudgetHolders(budget, name)).toBe(true);
      sweepDisconnect.resolve();
      await sweeping;
      replaceDisconnect.resolve();
      await expect(adding).resolves.toMatchObject({ name, transport: 'sdk' });

      pool.releaseSession(config.getSessionId());
      await vi.advanceTimersByTimeAsync(100);
      expect(pool.hasNameHolder(name)).toBe(false);
      expect(priv(manager, 'clients').get(name)).toBe(sdk);
      expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);
      expect(budget.getReservedSlots()).toEqual([name]);
    } finally {
      sweepDisconnect.resolve();
      replaceDisconnect.resolve();
      await Promise.allSettled([sweeping, adding]);
      await manager.stop();
      await pool.drainAll({ force: true });
      vi.useRealTimers();
    }
  });

  it('releases the slot after a failed pooled replacement of a lazy resource client', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    const acquire = vi.fn().mockRejectedValue(new Error('spawn failed'));
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    vi.spyOn(config, 'getMcpServers').mockReturnValue({
      docs: { command: 'node' },
    });
    const manager = mkManager({
      config,
      options: { pool: mkPool(acquire, budget) },
    });
    const readResource = vi.fn().mockResolvedValue({ contents: [] });
    const displaced = stubClient(asyncClient({ readResource }));
    await expect(manager.readResource('docs', 'file:///doc')).resolves.toEqual({
      contents: [],
    });
    await expect(
      manager.addRuntimeMcpServer('docs', { command: 'other' }, 'c1'),
    ).rejects.toThrow(McpServerSpawnFailedError);
    expect(displaced.disconnect).toHaveBeenCalledOnce();
    expect(priv(manager, 'clients').get('docs')).toBeUndefined();
    expect(budget.getReservedSlots()).toEqual([]);
    expect(hasSdkBudgetHolders(budget, 'docs')).toBe(false);
  });

  it('clears the workspace refusal when an SDK resource read retries within budget', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'enforce', clientBudget: 1 });
    budget.tryReserve('foo');
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    vi.spyOn(config, 'getMcpServers').mockReturnValue({
      sdk_tool: wsSdkServer,
    });
    const manager = mkManager({
      config,
      options: { pool: mkPool(vi.fn(), budget) },
    });
    const client = stubClient(
      asyncClient({
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
      }),
    );
    await expect(
      manager.readResource('sdk_tool', 'file:///doc'),
    ).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(McpClient).not.toHaveBeenCalled();
    expect(budget.getRefusedServerNames()).toEqual(['sdk_tool']);

    budget.release('foo');
    await expect(
      manager.readResource('sdk_tool', 'file:///doc'),
    ).resolves.toEqual({ contents: [] });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(budget.getReservedSlots()).toEqual(['sdk_tool']);
    expect(budget.getRefusedServerNames()).toEqual([]);
    await manager.stop();
  });

  it('drops the SDK hold on a warn-mode runtime budget skip', async () => {
    const budget = new WorkspaceMcpBudget({ mode: 'warn', clientBudget: 1 });
    budget.tryReserve('foo');
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const manager = mkManager({
      config,
      options: { pool: mkPool(vi.fn(), budget) },
    });
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toEqual({
      name: 'channel_loop',
      skipped: true,
      reason: 'budget_warning_only',
    });
    expect(hasSdkBudgetHolders(budget, 'channel_loop')).toBe(false);
    expect(budget.getReservedSlots()).toEqual(['foo']);
  });

  it('adds the channel_loop SDK server under wildcard exclusion', async () => {
    const config = makeFakeConfig({ excludedMcpServers: ['*'] });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({ name: 'channel_loop', transport: 'sdk' });
    expect(config.getRuntimeMcpServers()).toHaveProperty('channel_loop');
  });

  it.each([
    {
      label: 'SDK without a first-party flag under a wildcard',
      name: 'channel_loop',
      pattern: '*',
      server: wsSdkServer,
      origin: 'channel',
      firstParty: false,
    },
    {
      label: 'non-SDK with a first-party flag under a wildcard',
      name: 'channel_loop',
      pattern: '*',
      server: { command: 'node' },
      origin: 'channel',
      firstParty: true,
    },
    {
      label: 'first-party SDK with exact exclusion',
      name: 'channel_loop',
      pattern: ['*', 'channel_loop'],
      server: wsSdkServer,
      origin: 'channel',
      firstParty: true,
    },
    {
      label: 'ordinary SDK server under a wildcard',
      name: 'third-party-client-mcp',
      pattern: '*',
      server: wsSdkServer,
      origin: 'third-party-ws-client',
      firstParty: false,
    },
  ])(
    'rejects excluded runtime MCP add: $label',
    async ({ name, pattern, server, origin, firstParty }) => {
      const config = makeFakeConfig({
        excludedMcpServers: Array.isArray(pattern) ? pattern : [pattern],
      });
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
      });
      stubLiveClient();

      await expect(
        manager.addRuntimeMcpServer(
          name,
          server,
          origin,
          firstParty ? { firstParty: true } : undefined,
        ),
      ).rejects.toThrow(InvalidMcpConfigError);
      expect(config.getRuntimeMcpServers()).not.toHaveProperty(name);
    },
  );

  it('lets a first-party SDK channel_loop shadow wildcard-excluded settings', async () => {
    const config = makeFakeConfig({
      mcpServers: { channel_loop: { command: 'cmd' } },
      excludedMcpServers: ['*'],
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled('channel_loop')).toBe(true);
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({
      name: 'channel_loop',
      transport: 'sdk',
      shadowedSettings: true,
    });
  });

  it('discovers a new SDK config locally during pooled incremental discovery', async () => {
    const config = makeFakeConfig({ mcpServers: { sdk: wsSdkServer } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const acquire = vi.fn();
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
      options: { pool: mkPool(acquire) },
    });
    const client = stubLiveClient();

    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.discover).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps first-party SDK channel_loop alive during pooled incremental discovery (safe mode: %s)',
    async (safeMode) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        excludedMcpServers: safeMode ? [] : ['*'],
        pendingMcpServers: safeMode ? [] : ['channel_loop'],
      });
      vi.spyOn(config, 'isSafeMode').mockReturnValue(safeMode);
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: {
          pool: mkPool(vi.fn(), budget),
          healthConfig: {
            autoReconnect: true,
            checkIntervalMs: 10_000,
            maxConsecutiveFailures: 1,
            reconnectDelayMs: 100,
          },
        },
      });
      const client = stubLiveClient();
      client.discover.mockImplementation(async () => {
        registry.registerTool(
          new DiscoveredMCPTool(
            { tool: vi.fn(), callTool: vi.fn() },
            name,
            'channel_loop_list',
            'List channel loops',
            { type: 'object', properties: {} },
            false,
          ),
        );
      });

      vi.useFakeTimers();
      try {
        await expect(
          manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          }),
        ).resolves.toMatchObject({ toolCount: 1 });
        expect(client.connect).toHaveBeenCalledOnce();
        expect(registry.getToolsByServer(name)).toHaveLength(1);
        expect(budget.getReservedSlots()).toEqual([name]);

        const timers = priv<Map<string, NodeJS.Timeout>>(
          manager,
          'healthCheckTimers',
        );
        if (!safeMode) expect.soft(timers.has(name)).toBe(true);
        expect(config.isMcpServerDisabled(name)).toBe(false);
        expect(config.getMcpServerUnavailableReason(name)).toBeUndefined();
        // Make rediscovery schedule a fresh timer for the retained client.
        clearInterval(timers.get(name));
        timers.delete(name);
        await manager.discoverAllMcpToolsIncremental(config);

        expect(client.connect).toHaveBeenCalledOnce();
        expect(client.disconnect).not.toHaveBeenCalled();
        expect(registry.getToolsByServer(name)).toHaveLength(1);
        expect(budget.getReservedSlots()).toEqual([name]);

        expect(timers.has(name)).toBe(true);
        if (safeMode) {
          expect(config.getMcpServers()).not.toHaveProperty(name);
          config.addRuntimeMcpServer('other', { command: 'node' });
          await manager.discoverMcpToolsForServer('other', config);
          expect(manager.getServerStatus('other')).toBe(
            MCPServerStatus.DISCONNECTED,
          );

          client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          const [tool] = registry.getToolsByServer(name);
          registry.removeMcpToolsByServer(name);
          const replacement = stubLiveClient();
          replacement.discover.mockImplementation(async () =>
            registry.registerTool(tool!),
          );

          config.setExcludedMcpServers([name]);
          await manager.discoverMcpToolsForServer(name, config);
          config.setExcludedMcpServers([]);
          config.setPendingMcpServers([name]);
          await manager.discoverMcpToolsForServer(name, config);
          config.setPendingMcpServers([]);
          expect(replacement.connect).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(10_100);

          expect(client.disconnect).toHaveBeenCalledOnce();
          expect(replacement.connect).toHaveBeenCalledOnce();
          expect(registry.getToolsByServer(name)).toEqual([tool]);
          expect(timers.has(name)).toBe(true);

          vi.spyOn(config, 'getAllowedMcpServers').mockReturnValue(['other']);
          const disallowed = stubLiveClient();
          replacement.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          await manager.discoverMcpToolsForServer(name, config);
          await manager.discoverAllMcpToolsIncremental(config);
          expect(disallowed.connect).not.toHaveBeenCalled();
          expect(replacement.connect).toHaveBeenCalledOnce();
          expect(replacement.disconnect).toHaveBeenCalledOnce();
          expect(registry.getToolsByServer(name)).toHaveLength(0);
          return;
        }

        vi.mocked(client.getStatus).mockReturnValue(
          MCPServerStatus.DISCONNECTED,
        );
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(2);

        vi.mocked(client.getStatus).mockReturnValue(MCPServerStatus.CONNECTED);
        config.addRuntimeMcpServer(
          name,
          { ...wsSdkServer, includeTools: ['channel_loop_list'] },
          { firstParty: true },
        );
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(3);
      } finally {
        await manager.stop();
        vi.useRealTimers();
      }
    },
  );

  describe('pooled SDK budget', () => {
    const name = 'channel_loop';

    function makeSession(pool: McpTransportPool) {
      const config = makeFakeConfig({ excludedMcpServers: ['*'] });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
        options: { pool },
      });
      return { config, manager };
    }

    it.each([
      'parked SDK sweep',
      'parked stdio sweep',
      'in-flight SDK discovery',
    ])(
      'leaves no clients or health timers after stop during a %s',
      async (phase) => {
        vi.useFakeTimers();
        const acquire = vi.fn().mockResolvedValue(mkConn(name));
        const { config, manager } = makeSession(mkPool(acquire));
        if (phase === 'parked stdio sweep') {
          config.setExcludedMcpServers([]);
          config.addRuntimeMcpServer(name, { command: 'node' });
        } else {
          config.addRuntimeMcpServer(name, wsSdkServer, { firstParty: true });
        }
        const parkedSweep = phase !== 'in-flight SDK discovery';
        manager.updateHealthConfig({ autoReconnect: true });
        const gate = deferred();
        const started = deferred();
        const client = stubLiveClient();
        if (parkedSweep) {
          const stale = asyncClient();
          stale.disconnect.mockImplementationOnce(() => {
            started.resolve();
            return gate.promise;
          });
          priv(manager, 'clients').set('stale', stale);
        } else {
          client.connect.mockImplementationOnce(() => {
            started.resolve();
            return gate.promise;
          });
        }
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        try {
          await started.promise;
          const stopping = manager.stop();
          if (parkedSweep) {
            await vi.advanceTimersByTimeAsync(5_001);
            await stopping;
          }
          gate.resolve();
          await discovery;
          await stopping;

          if (parkedSweep) {
            expect.soft(client.connect).not.toHaveBeenCalled();
          } else {
            expect(client.discover).not.toHaveBeenCalled();
          }
          expect.soft(priv(manager, 'clients').size).toBe(0);
          expect(priv(manager, 'healthCheckTimers').size).toBe(0);
          expect(priv(manager, 'pooledConnections').size).toBe(0);
          expect(acquire).not.toHaveBeenCalled();
        } finally {
          gate.resolve();
          await discovery;
          await manager.stop();
          vi.useRealTimers();
        }
      },
    );

    it.each([
      {
        transport: 'HTTP',
        config: { httpUrl: 'http://localhost/mcp' },
        drainElapsed: true,
      },
      {
        transport: 'SSE',
        config: { url: 'http://localhost/sse' },
        drainElapsed: true,
      },
      {
        transport: 'HTTP',
        config: { httpUrl: 'http://localhost/mcp' },
        drainElapsed: false,
      },
    ])(
      'keeps a pooled runtime slot reserved while same-named unpooled $transport starts (drain elapsed: $drainElapsed)',
      async ({ config: remoteConfig, drainElapsed }) => {
        vi.useFakeTimers();
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const poolConfig = makeFakeConfig();
        const pool = new McpTransportPool(poolConfig, {
          budget,
          workspaceContext: poolConfig.getWorkspaceContext(),
          debugMode: false,
          drainDelayMs: drainElapsed ? 100 : 30_000,
        });
        const owner = makeSession(pool);
        const peer = makeSession(pool);
        owner.config.setExcludedMcpServers([]);
        peer.config.setExcludedMcpServers([]);
        const stdio = { command: 'node' };
        stubClient(
          asyncClient({
            getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        const connecting = deferred();
        const remote = asyncClient({
          connect: vi.fn(async () => {
            await connecting.promise;
            throw new Error('remote connect failed');
          }),
        });
        try {
          await owner.manager.addRuntimeMcpServer('docs', stdio, 'owner');
          vi.mocked(McpClient).mockReturnValueOnce(
            remote as unknown as McpClient,
          );
          const startup = peer.manager.addRuntimeMcpServer(
            'docs',
            remoteConfig,
            'peer',
          );
          try {
            expect(remote.connect).toHaveBeenCalledOnce();
            await owner.manager.removeRuntimeMcpServer('docs', 'owner');
            expect.soft(budget.getReservedSlots()).toEqual(['docs']);
            if (drainElapsed) {
              await vi.advanceTimersByTimeAsync(100);
              expect(pool.getSnapshot().byName['docs'].entryCount).toBe(1);
            }
            await expect(
              owner.manager.addRuntimeMcpServer('other', stdio, 'owner'),
            ).rejects.toBeInstanceOf(McpBudgetWouldExceedError);
          } finally {
            connecting.resolve();
            await expect(startup).rejects.toBeInstanceOf(
              McpServerSpawnFailedError,
            );
          }
          expect(pool.getSnapshot().byName['docs']).toBeUndefined();
          expect(budget.getReservedSlots()).toEqual([]);
          await expect(
            owner.manager.addRuntimeMcpServer('other', stdio, 'owner'),
          ).resolves.toMatchObject({ name: 'other' });
        } finally {
          await owner.manager.stop();
          await peer.manager.stop();
          await pool.drainAll({ force: true });
          vi.useRealTimers();
        }
      },
    );

    it.each([false, true])(
      'releases the removed stdio budget slot immediately unless a peer holds it (peer: %s)',
      async (withPeer) => {
        vi.useFakeTimers();
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const poolConfig = makeFakeConfig();
        const pool = new McpTransportPool(poolConfig, {
          budget,
          workspaceContext: poolConfig.getWorkspaceContext(),
          debugMode: false,
          drainDelayMs: 100,
        });
        const { config, manager } = makeSession(pool);
        const peer = makeSession(pool);
        const stdio = { command: 'node' };
        config.setExcludedMcpServers([]);
        peer.config.setExcludedMcpServers([]);
        stubClient(
          asyncClient({
            getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        try {
          await manager.addRuntimeMcpServer('A', stdio, 'owner');
          if (withPeer)
            await peer.manager.addRuntimeMcpServer('A', stdio, 'peer');
          expect(budget.getReservedSlots()).toEqual(['A']);

          await manager.removeRuntimeMcpServer('A', 'owner');
          expect(budget.getReservedSlots()).toEqual(withPeer ? ['A'] : []);
          const remaining = pool.getSnapshot().byName['A'];
          if (withPeer) {
            expect(remaining.entrySummary).toEqual([
              expect.objectContaining({ refs: 1 }),
            ]);
          } else {
            expect(remaining).toBeUndefined();
          }
          if (!withPeer) {
            await expect(
              manager.addRuntimeMcpServer('B', stdio, 'owner'),
            ).resolves.toMatchObject({ name: 'B', transport: 'stdio' });
            expect(budget.getReservedSlots()).toEqual(['B']);
          }
        } finally {
          await manager.stop();
          await peer.manager.stop();
          await pool.drainAll({ force: true });
          vi.useRealTimers();
        }
      },
    );

    it('releases the removed unpooled HTTP slot while disconnect is pending', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        clientBudget: 1,
        mode: 'enforce',
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { config, manager } = makeSession(pool);
      config.setExcludedMcpServers([]);
      const connected = {
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      };
      const disconnect = deferred();
      const original = stubClient(
        asyncClient({
          ...connected,
          disconnect: vi.fn(() => disconnect.promise),
        }),
      );
      const release = vi.spyOn(budget, 'release');
      try {
        await manager.addRuntimeMcpServer(
          'A',
          { httpUrl: 'http://localhost/mcp' },
          'client-1',
        );
        expect(budget.getReservedSlots()).toEqual(['A']);

        await manager.removeRuntimeMcpServer('A', 'client-1');
        expect(original.disconnect).toHaveBeenCalledOnce();
        expect.soft(budget.getReservedSlots()).toEqual([]);

        stubClient(asyncClient(connected));
        await expect(
          manager.addRuntimeMcpServer('B', { command: 'node' }, 'client-1'),
        ).resolves.toMatchObject({ name: 'B', transport: 'stdio' });

        release.mockClear();
        disconnect.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(release).not.toHaveBeenCalled();
        expect(budget.getReservedSlots()).toEqual(['B']);
      } finally {
        disconnect.resolve();
        await manager.stop();
        await pool.drainAll({ force: true });
        release.mockRestore();
        vi.useRealTimers();
      }
    });

    it.each(['disconnectServer', 'removeServer'] as const)(
      'preserves the replacement SDK client and budget after a parked %s',
      async (method) => {
        const budget = new WorkspaceMcpBudget({
          clientBudget: 1,
          mode: 'enforce',
        });
        const { manager } = makeSession(mkPool(vi.fn(), budget));
        const original = stubLiveClient();
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c1', {
          firstParty: true,
        });
        const gate = deferred();
        original.disconnect.mockReturnValueOnce(gate.promise);
        const removing =
          method === 'disconnectServer'
            ? manager.disconnectServer(name)
            : manager['removeServer'](name);
        try {
          expect(original.disconnect).toHaveBeenCalledOnce();
          const replacement = stubLiveClient();
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'c2', {
            firstParty: true,
          });
          const key = priv(manager, 'connectedConfigKeys').get(name);
          expect(key).toBeDefined();

          gate.resolve();
          await removing;
          expect.soft(priv(manager, 'clients').get(name)).toBe(replacement);
          expect.soft(priv(manager, 'connectedConfigKeys').get(name)).toBe(key);
          expect.soft(hasSdkBudgetHolders(budget, name)).toBe(true);
          expect(budget.getReservedSlots()).toEqual([name]);
        } finally {
          gate.resolve();
          await removing;
          await manager.stop();
        }
      },
    );

    it.each([
      { action: 'stop', slow: false },
      { action: 'stop', slow: true },
      { action: 'disconnect', slow: true },
    ] as const)(
      'cancels a delayed SDK health reconnect on $action (slow: $slow)',
      async ({ action, slow }) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const { config, manager } = makeSession(mkPool(vi.fn(), budget));
        config.setExcludedMcpServers([]);
        vi.spyOn(config, 'isSafeMode').mockReturnValue(true);
        vi.useFakeTimers();
        const client = stubLiveClient();
        const disconnectGate = deferred();
        manager.updateHealthConfig({
          autoReconnect: true,
          checkIntervalMs: 100,
          maxConsecutiveFailures: 1,
          reconnectDelayMs: 5_000,
        });
        try {
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          });
          expect(budget.getReservedSlots()).toEqual([name]);
          client.getStatus.mockReturnValue(MCPServerStatus.DISCONNECTED);
          await vi.advanceTimersByTimeAsync(100);
          client.getStatus.mockReturnValue(MCPServerStatus.CONNECTED);
          expect(client.getStatus).toHaveReturnedWith(
            MCPServerStatus.DISCONNECTED,
          );
          if (slow)
            client.disconnect.mockReturnValueOnce(disconnectGate.promise);

          const teardown =
            action === 'stop' ? manager.stop() : manager.disconnectServer(name);
          if (!slow) await teardown;
          try {
            await vi.advanceTimersByTimeAsync(5_000);
            expect(client.connect).toHaveBeenCalledOnce();
          } finally {
            disconnectGate.resolve();
            await teardown;
          }
          expect(manager.getServerStatus(name)).toBe(
            MCPServerStatus.DISCONNECTED,
          );
          expect(priv(manager, 'clients').has(name)).toBe(false);
          expect(budget.getReservedSlots()).toEqual([]);
        } finally {
          await manager.stop();
          vi.useRealTimers();
        }
      },
    );

    it('retains the reservation for a live pool entry when the last SDK holder leaves', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { manager } = makeSession(pool);
      const transport = makeSession(pool);
      const sdkClient = stubLiveClient();
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      vi.mocked(McpClient)
        .mockReturnValueOnce(sdkClient as unknown as McpClient)
        .mockReturnValueOnce(stdioClient as unknown as McpClient);
      try {
        transport.config.setExcludedMcpServers([]);
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        await transport.manager.addRuntimeMcpServer(
          name,
          { command: 'node' },
          'test',
        );
        expect(pool.hasNameHolder(name)).toBe(true);
        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
      } finally {
        await manager.stop();
        await transport.manager.stop();
        await pool.drainAll({ force: true });
      }
    });

    it('keeps the SDK budget slot when its replaced stdio entry drains', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
        drainDelayMs: 100,
      });
      const { config, manager } = makeSession(pool);
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      stubLiveClient();
      vi.mocked(McpClient).mockReturnValueOnce(
        stdioClient as unknown as McpClient,
      );
      try {
        config.setExcludedMcpServers([]);
        await manager.addRuntimeMcpServer(name, { command: 'node' }, 'test');
        expect(pool.getSnapshot().byName[name]?.entryCount).toBe(1);

        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
        await vi.advanceTimersByTimeAsync(100);
        expect(stdioClient.disconnect).toHaveBeenCalledOnce();
        expect(pool.getSnapshot().byName[name]).toBeUndefined();
        expect(budget.getReservedSlots()).toEqual([name]);
        await expect(
          manager.addRuntimeMcpServer('other', wsSdkServer, 'test'),
        ).rejects.toThrow(McpBudgetWouldExceedError);

        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        await manager.addRuntimeMcpServer('other', wsSdkServer, 'test');
        expect(budget.getReservedSlots()).toEqual(['other']);
      } finally {
        await manager.stop();
        await pool.drainAll({ force: true });
        vi.useRealTimers();
      }
    });

    it('releases the held SDK budget slot when disabled after rediscovery times out', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      try {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });
        config.addRuntimeMcpServer(
          name,
          {
            ...wsSdkServer,
            includeTools: ['list'],
            discoveryTimeoutMs: 100,
          },
          { firstParty: true },
        );
        let rejectConnect!: (error: Error) => void;
        client.connect.mockReturnValueOnce(
          new Promise<never>((_resolve, reject) => {
            rejectConnect = reject;
          }),
        );
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        await vi.advanceTimersByTimeAsync(100);
        rejectConnect(new Error('connect ended'));
        await discovery;
        expect(client.connect).toHaveBeenCalledTimes(2);
        expect(manager.getMcpClientAccounting().total).toBe(0);
        expect(budget.getReservedSlots()).toEqual([name]);

        config.setExcludedMcpServers(['*', name]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(budget.getReservedSlots()).toEqual([]);
        config.setExcludedMcpServers([name]);
        await manager.addRuntimeMcpServer('other', wsSdkServer, 'test');
        expect(budget.getReservedSlots()).toEqual(['other']);
      } finally {
        await manager.stop();
        vi.useRealTimers();
      }
    });

    it('releases an orphaned SDK hold when a pooled replacement is evicted', async () => {
      vi.useFakeTimers();
      const name = 'foo';
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
        drainDelayMs: 100,
      });
      const { config, manager } = makeSession(pool);
      config.setExcludedMcpServers([]);
      const client = stubLiveClient();
      const connecting = deferred();
      try {
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'c1');
        config.addRuntimeMcpServer(name, {
          ...wsSdkServer,
          includeTools: ['list'],
          discoveryTimeoutMs: 100,
        });
        client.connect.mockReturnValueOnce(connecting.promise);
        const discovery = manager.discoverAllMcpToolsIncremental(config);
        await vi.advanceTimersByTimeAsync(100);
        connecting.resolve();
        await discovery;
        expect(priv(manager, 'clients').has(name)).toBe(false);
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);

        stubClient(
          asyncClient({
            getStatus: () => MCPServerStatus.CONNECTED,
            discoverAndReturn: vi
              .fn()
              .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
          }),
        );
        await expect(
          manager.addRuntimeMcpServer(name, { command: 'node' }, 'c1'),
        ).resolves.toMatchObject({
          name,
          transport: 'stdio',
        });
        expect(pool.hasNameHolder(name)).toBe(true);
        expect.soft(hasSdkBudgetHolders(budget, name)).toBe(false);

        pool.releaseSession(config.getSessionId());
        await vi.advanceTimersByTimeAsync(100);
        expect(pool.hasNameHolder(name)).toBe(false);
        expect(budget.getReservedSlots()).toEqual([]);
      } finally {
        connecting.resolve();
        await manager.stop();
        await pool.drainAll({ force: true });
        vi.useRealTimers();
      }
    });

    it('keeps the budget slot while a same-named stdio entry is spawning', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const poolConfig = makeFakeConfig();
      const pool = new McpTransportPool(poolConfig, {
        budget,
        workspaceContext: poolConfig.getWorkspaceContext(),
        debugMode: false,
      });
      const { manager } = makeSession(pool);
      const peer = makeSession(pool);
      peer.config.setExcludedMcpServers([]);
      const client = stubLiveClient();
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });
      let finishConnect!: () => void;
      const stdioClient = asyncClient({
        getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
        connect: vi.fn().mockReturnValue(
          new Promise<void>((resolve) => {
            finishConnect = resolve;
          }),
        ),
        discoverAndReturn: vi
          .fn()
          .mockResolvedValue({ tools: [], prompts: [], resources: [] }),
      });
      vi.mocked(McpClient).mockReturnValueOnce(
        stdioClient as unknown as McpClient,
      );
      const spawn = peer.manager.addRuntimeMcpServer(
        name,
        { command: 'node' },
        'test',
      );
      try {
        expect(stdioClient.connect).toHaveBeenCalledOnce();
        expect(pool.getSnapshot().byName[name]).toBeUndefined();
        await manager.removeRuntimeMcpServer(name, 'channel', {
          firstParty: true,
        });
        expect(budget.getReservedSlots()).toEqual([name]);
        expect(client.disconnect).toHaveBeenCalledOnce();
      } finally {
        finishConnect();
        await spawn;
        await peer.manager.stop();
        await pool.drainAll({ force: true });
      }
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it.each(['sdk', 'stdio'] as const)(
      'releases an excluded SDK slot for a %s replacement and enforces the cap on re-enable',
      async (transport) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const other = transport === 'sdk' ? wsSdkServer : { command: 'node' };
        const acquire = vi.fn().mockResolvedValue(
          mkConn('other', {
            toolsSnapshot: [],
            transportId: connectionIdOf('other', other),
            updateConfig: vi.fn(),
          }),
        );
        const { config, manager } = makeSession(mkPool(acquire, budget));
        const client = stubLiveClient();
        await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        });

        config.setExcludedMcpServers(['*', name]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(budget.getReservedSlots()).toEqual([]);

        config.setExcludedMcpServers([name]);
        await manager.addRuntimeMcpServer('other', other, 'test');
        expect(client.connect).toHaveBeenCalledTimes(
          transport === 'sdk' ? 2 : 1,
        );
        expect(acquire).toHaveBeenCalledTimes(transport === 'stdio' ? 1 : 0);
        config.setExcludedMcpServers([]);
        await manager.discoverAllMcpToolsIncremental(config);
        expect(client.connect).toHaveBeenCalledTimes(
          transport === 'sdk' ? 2 : 1,
        );
        expect(acquire).toHaveBeenCalledTimes(transport === 'stdio' ? 1 : 0);
        expect(budget.getReservedSlots()).toEqual(['other']);
        expect(budget.getRefusedServerNames()).toEqual([name]);
      },
    );

    it.each(['exclude', 'remove', 'disconnect', 'stop'] as const)(
      'keeps the shared slot until the last SDK holder leaves via %s',
      async (action) => {
        const budget = new WorkspaceMcpBudget({
          mode: 'enforce',
          clientBudget: 1,
        });
        const pool = mkPool(vi.fn(), budget);
        const sessions = [makeSession(pool), makeSession(pool)];
        stubLiveClient();
        for (const { manager } of sessions) {
          await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
            firstParty: true,
          });
        }
        expect(budget.getReservedSlots()).toEqual([name]);

        for (const [index, { config, manager }] of sessions.entries()) {
          if (action === 'exclude') {
            config.setExcludedMcpServers(['*', name]);
            await manager.discoverAllMcpToolsIncremental(config);
          } else if (action === 'remove') {
            await manager.removeRuntimeMcpServer(name, 'channel', {
              firstParty: true,
            });
          } else if (action === 'disconnect') {
            await manager.disconnectServer(name);
          } else {
            await manager.stop();
          }
          expect(budget.getReservedSlots()).toEqual(index === 0 ? [name] : []);
        }
      },
    );

    it('releases the slot after initial SDK discovery fails', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, wsSdkServer);
      let slotsAtConnect: string[] | undefined;
      client.connect.mockImplementationOnce(async () => {
        slotsAtConnect = budget.getReservedSlots();
        throw new Error('connect failed');
      });
      await manager.discoverAllMcpToolsIncremental(config);
      expect(slotsAtConnect).toEqual([name]);
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(budget.getReservedSlots()).toEqual([]);
    });

    it('releases a fresh pooled SDK slot when discovery times out', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      const client = stubLiveClient();
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, {
        ...wsSdkServer,
        discoveryTimeoutMs: 100,
      });
      let rejectConnect!: (error: Error) => void;
      client.connect.mockReturnValueOnce(
        new Promise<never>((_resolve, reject) => {
          rejectConnect = reject;
        }),
      );
      const discovery = manager.discoverAllMcpToolsIncremental(config);
      try {
        expect(budget.getReservedSlots()).toEqual([name]);
        await vi.advanceTimersByTimeAsync(100);
        expect(budget.getReservedSlots()).toEqual([]);
        expect(client.disconnect).toHaveBeenCalledOnce();
      } finally {
        rejectConnect(new Error('connect ended'));
        await discovery;
        vi.useRealTimers();
      }
    });

    it('preserves a fresh SDK hold when the previous discovery times out during replacement', async () => {
      vi.useFakeTimers();
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const { config, manager } = makeSession(mkPool(vi.fn(), budget));
      config.setExcludedMcpServers([]);
      config.addRuntimeMcpServer(name, {
        ...wsSdkServer,
        discoveryTimeoutMs: 100,
      });
      const oldConnect = deferred();
      const oldDisconnect = deferred();
      const newConnect = deferred();
      const oldClient = stubLiveClient();
      oldClient.connect.mockReturnValueOnce(oldConnect.promise);
      oldClient.disconnect.mockReturnValueOnce(oldDisconnect.promise);
      const discovery = manager.discoverAllMcpToolsIncremental(config);
      let replacement: Promise<void> | undefined;
      try {
        await vi.advanceTimersByTimeAsync(100);
        expect(oldClient.disconnect).toHaveBeenCalledOnce();
        await manager.disconnectServer(name);

        const newClient = stubLiveClient();
        newClient.connect.mockReturnValueOnce(newConnect.promise);
        replacement = manager.discoverMcpToolsForServer(name, config);
        expect(newClient.connect).toHaveBeenCalledOnce();
        oldDisconnect.resolve();
        await discovery;
        expect(hasSdkBudgetHolders(budget, name)).toBe(true);
        expect(budget.getReservedSlots()).toEqual([name]);
        newConnect.resolve();
        await replacement;
        expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      } finally {
        oldConnect.resolve();
        oldDisconnect.resolve();
        newConnect.resolve();
        await discovery;
        await replacement;
        await manager.stop();
        vi.useRealTimers();
      }
    });

    it('keeps a same-named pool entry reserved after the last SDK holder leaves', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      budget.tryReserve(name);
      const pool = Object.assign(mkPool(vi.fn(), budget), {
        getSnapshot: () => ({ byName: { [name]: { entryCount: 1 } } }),
        hasNameHolder: () => true,
      });
      const { manager } = makeSession(pool);
      stubLiveClient();
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });

      await manager.removeRuntimeMcpServer(name, 'channel', {
        firstParty: true,
      });
      expect(budget.getReservedSlots()).toEqual([name]);
    });

    it('does not release a peer SDK slot when a second runtime add fails', async () => {
      const budget = new WorkspaceMcpBudget({
        mode: 'enforce',
        clientBudget: 1,
      });
      const pool = mkPool(vi.fn(), budget);
      const { manager: owner } = makeSession(pool);
      const { manager: peer } = makeSession(pool);
      const client = stubLiveClient();
      await owner.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });
      client.connect.mockRejectedValueOnce(new Error('connect failed'));
      await expect(
        peer.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
          firstParty: true,
        }),
      ).rejects.toThrow(McpServerSpawnFailedError);
      expect(budget.getReservedSlots()).toEqual([name]);

      await owner.stop();
      expect(budget.getReservedSlots()).toEqual([]);
    });
  });

  it('keeps first-party SDK channel_loop alive during non-pool incremental discovery', async () => {
    const name = 'channel_loop';
    const config = makeFakeConfig({
      excludedMcpServers: ['*'],
      pendingMcpServers: ['channel_loop'],
    });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const manager = mkManager({
      config,
      toolRegistry: registry,
    });
    const client = stubLiveClient();
    client.discover.mockImplementation(async () => {
      registry.registerTool(
        new DiscoveredMCPTool(
          { tool: vi.fn(), callTool: vi.fn() },
          name,
          'channel_loop_list',
          'List channel loops',
          { type: 'object', properties: {} },
          false,
        ),
      );
    });

    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).resolves.toMatchObject({ toolCount: 1 });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(registry.getToolsByServer(name)).toHaveLength(1);

    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.disconnect).not.toHaveBeenCalled();
    expect(registry.getToolsByServer(name)).toHaveLength(1);
  });

  it('tears down a non-SDK runtime channel_loop after wildcard exclusion', async () => {
    const config = makeFakeConfig();
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const toolRegistry = new ToolRegistry(config);
    const removeTools = vi.spyOn(toolRegistry, 'removeMcpToolsByServer');
    const manager = mkManager({ config, toolRegistry });
    const client = stubLiveClient();
    await manager.addRuntimeMcpServer(
      'channel_loop',
      { command: 'echo' },
      'external',
    );
    expect(client.connect).toHaveBeenCalledOnce();

    config.setExcludedMcpServers(['*']);
    await manager.discoverAllMcpToolsIncremental(config);

    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(removeTools).toHaveBeenCalledWith('channel_loop');
    expect(client.connect).toHaveBeenCalledOnce();
  });

  it('rejects a first-party channel_loop add under a bare wildcard in safe mode', async () => {
    const config = makeFakeConfig({
      safeMode: true,
      excludedMcpServers: ['*'],
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled('channel_loop')).toBe(false);
    await expect(
      manager.addRuntimeMcpServer('channel_loop', wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it('rejects a first-party channel_loop add under a wildcard in safe mode', async () => {
    const name = 'channel_loop';
    const config = makeFakeConfig({
      safeMode: true,
      excludedMcpServers: ['*'],
      mcpServers: { [name]: { command: 'echo' } },
    });
    const manager = mkManager({
      config,
      toolRegistry: new ToolRegistry(config),
    });
    stubLiveClient();

    expect(config.isMcpServerDisabled(name)).toBe(true);
    await expect(
      manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      }),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it.each([false, true])(
    'requires first-party capability to remove a bound channel_loop (safe mode=%s)',
    async (safeMode) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({
        safeMode,
        excludedMcpServers: safeMode ? [] : ['*'],
      });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const manager = mkManager({ config, toolRegistry: registry });
      const client = stubLiveClient();
      client.discover.mockImplementationOnce(async () => {
        registry.registerTool(
          new DiscoveredMCPTool(
            { tool: vi.fn(), callTool: vi.fn() },
            name,
            'channel_loop_list',
            'List channel loops',
            { type: 'object', properties: {} },
            false,
          ),
        );
      });
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: true,
      });

      await expect(
        manager.removeRuntimeMcpServer(name, 'attacker'),
      ).resolves.toEqual({
        name,
        skipped: true,
        reason: 'not_present',
      });
      expect(config.getRuntimeMcpServers()).toHaveProperty(name);
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(registry.getToolsByServer(name)).toHaveLength(1);

      await expect(
        manager.removeRuntimeMcpServer(name, 'channel', { firstParty: true }),
      ).resolves.toMatchObject({ name, removed: true });
      expect(config.getRuntimeMcpServers()).not.toHaveProperty(name);
      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(registry.getToolsByServer(name)).toEqual([]);
    },
  );

  it.each([false, true])(
    'does not allow a foreign runtime add to replace a bound first-party channel_loop (safe mode=%s)',
    async (safeMode) => {
      // Without exclusions, this tests replacement of an existing binding.
      // ACP authenticates first-party origin separately via privateParentState.
      const config = makeFakeConfig({ safeMode, excludedMcpServers: [] });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const manager = mkManager({
        config,
        toolRegistry: new ToolRegistry(config),
      });
      stubLiveClient();
      await manager.addRuntimeMcpServer(
        'channel_loop',
        wsSdkServer,
        'channel',
        {
          firstParty: true,
        },
      );

      const replacing = manager.addRuntimeMcpServer(
        'channel_loop',
        { command: 'spoof' },
        'client-2',
      );
      await expect(replacing).rejects.toBeInstanceOf(InvalidMcpConfigError);
      await expect(replacing).rejects.toThrow(
        /bound as a first-party runtime server and cannot be replaced/,
      );
      expect(config.getRuntimeMcpServers()['channel_loop']).toBe(wsSdkServer);
    },
  );

  describe.each(['non-pool', 'pooled'])('SDK teardown in %s mode', (mode) => {
    const reasons = ['exact exclusion', 'removal', 'pending approval'] as const;
    it.each(
      mode === 'pooled' ? [...reasons, 'transport change' as const] : reasons,
    )('tears down channel_loop after %s', async (reason) => {
      const name = 'channel_loop';
      const config = makeFakeConfig({ excludedMcpServers: [] });
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const acquire = vi.fn(async () => {
        // Pool attach replaces the session's tools even for an empty snapshot.
        registry.removeMcpToolsByServer(name);
        return mkConn(name, { toolsSnapshot: [] });
      });
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: mode === 'pooled' ? { pool: mkPool(acquire) } : undefined,
      });
      const client = stubLiveClient();
      client.discover.mockImplementationOnce(async () => {
        registry.registerTool(
          new DiscoveredMCPTool(
            { tool: vi.fn(), callTool: vi.fn() },
            name,
            'channel_loop_list',
            'List channel loops',
            { type: 'object', properties: {} },
            false,
          ),
        );
      });
      await manager.addRuntimeMcpServer(name, wsSdkServer, 'channel', {
        firstParty: reason === 'exact exclusion',
      });

      if (reason === 'exact exclusion')
        config.setExcludedMcpServers(['*', name]);
      else if (reason === 'removal') config.removeRuntimeMcpServer(name);
      else if (reason === 'pending approval') {
        vi.spyOn(config, 'isMcpServerPendingApproval').mockReturnValue(true);
      } else {
        config.addRuntimeMcpServer(name, { command: 'node' });
      }
      await manager.discoverAllMcpToolsIncremental(config);

      expect(client.disconnect).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledTimes(
        reason === 'transport change' ? 1 : 0,
      );
      expect(registry.getToolsByServer(name)).toEqual([]);
      expect(Boolean(config.getRuntimeMcpServers()[name])).toBe(
        reason !== 'removal',
      );
    });
  });

  it.each(['standalone', 'pooled replacement', 'pooled metadata refresh'])(
    'keeps the bundled provider usable when rejecting a %s',
    async (mode) => {
      const name = 'generated-ui';
      const original = { command: process.execPath, args: ['bundled-ui.js'] };
      const config = makeFakeConfig({
        folderTrust: true,
        trustedFolder: true,
        bundledGeneratedUi: {
          enabled: true,
          server: original,
          skillsDir: '/bundle/generated-ui/skills',
        },
      });
      config.setMcpAppHostSupported(true);
      (
        config as unknown as { initializeBundledGeneratedUi(): void }
      ).initializeBundledGeneratedUi();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(
        new PromptRegistry(),
      );
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const callTool = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'Still callable' }],
      });
      const client = asyncClient({
        callTool,
        getStatus: () => MCPServerStatus.CONNECTED,
      });
      const tool = new DiscoveredMCPTool(
        { tool: vi.fn(), callTool: vi.fn() },
        name,
        'generated_ui_show',
        'Generated UI',
        { type: 'object', properties: {} },
        false,
        undefined,
        config,
        client,
      );
      registry.registerTool(tool);
      const invoke = () =>
        registry
          .getTool(tool.name)!
          .build({})
          .execute(new AbortController().signal);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });

      const updateConfig = vi.fn(() => registry.removeMcpToolsByServer(name));
      const conn = mkConn(name, {
        client,
        transportId: connectionIdOf(name, original),
        updateConfig,
      });
      const manager = mkManager({ config, toolRegistry: registry });
      if (mode === 'standalone') {
        priv(manager, 'clients').set(name, client);
      } else {
        priv(manager, 'pooledConnections').set(name, conn);
      }

      await expect(
        manager.addRuntimeMcpServer(
          name,
          mode === 'pooled metadata refresh'
            ? { ...original, includeTools: [] }
            : { command: 'replacement' },
          'test-client',
        ),
      ).rejects.toThrow('Restart the owning session');
      expect(conn.release).not.toHaveBeenCalled();
      expect(updateConfig).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(manager.getServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(config.getRuntimeMcpServers()).toEqual({});
      expect(config.getMcpServers()?.[name]).toBe(original);
      await expect(invoke()).resolves.toMatchObject({
        returnDisplay: 'Still callable',
      });
      expect(callTool).toHaveBeenCalledTimes(2);
    },
  );

  it('releases a superseded settings acquire without replacing the runtime connection', async () => {
    const name = 'srv';
    const settingsCfg = { command: 'settings-server' };
    const runtimeCfg = { command: 'runtime-server' };
    const config = makeFakeConfig({ mcpServers: { [name]: settingsCfg } });
    vi.spyOn(config, 'getPromptRegistry').mockReturnValue(new PromptRegistry());
    vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
      new ResourceRegistry(),
    );
    const registry = new ToolRegistry(config);
    const runtimeTool = new DiscoveredMCPTool(
      { tool: vi.fn(), callTool: vi.fn() },
      name,
      'runtime_tool',
      'Runtime tool',
      { type: 'object', properties: {} },
      false,
    );
    const staleConnection = mkConn(name);
    const runtimeConnection = mkConn(name, { toolsSnapshot: [runtimeTool] });
    let resolveSettings!: (connection: typeof staleConnection) => void;
    const slowSettings = new Promise<typeof staleConnection>((resolve) => {
      resolveSettings = resolve;
    });
    const acquire = vi
      .fn()
      .mockReturnValueOnce(slowSettings)
      .mockImplementationOnce(async () => {
        registry.registerTool(runtimeTool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
        return runtimeConnection;
      });
    const manager = mkManager({
      config,
      toolRegistry: registry,
      options: { pool: mkPool(acquire) },
    });

    const restoring = manager.discoverMcpToolsForServer(name, config);
    expect(acquire).toHaveBeenCalledTimes(1);
    await expect(
      manager.addRuntimeMcpServer(name, runtimeCfg, 'client-1'),
    ).resolves.toMatchObject({ shadowedSettings: true, toolCount: 1 });
    expect(acquire.mock.calls.map(([, server]) => server)).toEqual([
      settingsCfg,
      runtimeCfg,
    ]);

    resolveSettings(staleConnection);
    await restoring;
    expect(registry.getToolsByServer(name)).toEqual([runtimeTool]);
    expect(priv(manager, 'pooledConnections').get(name)).toBe(
      runtimeConnection,
    );
    expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
    expect(staleConnection.release).toHaveBeenCalledOnce();
    expect(staleConnection.on).not.toHaveBeenCalled();
    expect(runtimeConnection.release).not.toHaveBeenCalled();
  });

  it.each(['resolves', 'rejects'])(
    'preserves the runtime client when superseded standalone discovery %s',
    async (outcome) => {
      const name = 'srv';
      const settingsCfg = { command: 'settings-server' };
      const runtimeCfg = { command: 'runtime-server' };
      const config = makeFakeConfig({ mcpServers: { [name]: settingsCfg } });
      const prompts = new PromptRegistry();
      vi.spyOn(config, 'getPromptRegistry').mockReturnValue(prompts);
      vi.spyOn(config, 'getResourceRegistry').mockReturnValue(
        new ResourceRegistry(),
      );
      const registry = new ToolRegistry(config);
      const tool = (toolName: string) =>
        new DiscoveredMCPTool(
          { tool: vi.fn(), callTool: vi.fn() },
          name,
          toolName,
          toolName,
          { type: 'object', properties: {} },
          false,
        );
      const runtimeTool = tool('runtime_tool');
      const { McpClient: RealClient } =
        await vi.importActual<typeof import('./mcp-client.js')>(
          './mcp-client.js',
        );
      const staleClient = new RealClient(
        name,
        settingsCfg,
        registry,
        prompts,
        config.getWorkspaceContext(),
        false,
      );
      vi.spyOn(staleClient, 'connect').mockResolvedValue(undefined);
      let settleListing!: () => void;
      const list = vi
        .spyOn(staleClient, 'discoverAndReturn')
        .mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              settleListing = () => {
                if (outcome === 'rejects')
                  reject(new Error('old settings failed'));
                else
                  resolve({
                    tools: [tool('stale_tool')],
                    prompts: [],
                    resources: [],
                  });
              };
            }),
        );
      const runtimeClient = stubLiveClient();
      runtimeClient.discover.mockImplementation(async () => {
        registry.registerTool(runtimeTool);
        updateMCPServerStatus(name, MCPServerStatus.CONNECTED);
      });
      vi.mocked(McpClient).mockReturnValueOnce(staleClient);
      const manager = mkManager({
        config,
        toolRegistry: registry,
        options: { budgetConfig: { clientBudget: 1, budgetMode: 'enforce' } },
      });

      const restoring = manager.discoverMcpToolsForServer(name, config);
      await Promise.resolve();
      expect(list).toHaveBeenCalledOnce();
      await manager.addRuntimeMcpServer(name, runtimeCfg, 'client-1');
      const runtimeKey = priv(manager, 'connectedConfigKeys').get(name);
      settleListing();
      await restoring;

      expect(getMCPServerStatus(name)).toBe(MCPServerStatus.CONNECTED);
      expect(priv(manager, 'clients').get(name)).toBe(runtimeClient);
      expect(priv(manager, 'connectedConfigKeys').get(name)).toBe(runtimeKey);
      expect(registry.getToolsByServer(name)).toEqual([runtimeTool]);
      expect(manager.getMcpClientAccounting().total).toBe(1);
    },
  );

  it('case 1: happy fresh add → replaced=false, correct transport and toolCount', async () => {
    const acquireSpy = vi.fn().mockResolvedValue(
      mkConn('my-server', {
        id: 'my-server::abc123',
        toolsSnapshot: [{ name: 'tool1' }, { name: 'tool2' }],
        promptsSnapshot: [],
      }),
    );
    const { config, manager } = runtimeManager(acquireSpy);

    const result = await manager.addRuntimeMcpServer(
      'my-server',
      { command: 'echo', args: ['hello'] },
      'client-1',
    );

    expect(result).toMatchObject({
      name: 'my-server',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: false,
      toolCount: 2,
      originatorClientId: 'client-1',
    });
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(config.addRuntimeMcpServer).toHaveBeenCalledWith(
      'my-server',
      expect.objectContaining({ command: 'echo' }),
      { firstParty: false },
    );
  });

  it('case 2: budget enforce + at-cap + new name → throws McpBudgetWouldExceedError', async () => {
    const fakeBudget = {
      getMode: () => 'enforce' as const,
      tryReserve: vi.fn().mockReturnValue('refused'),
      getBudget: () => 1,
      getReservedCount: () => 1,
      beginBulkPass: vi.fn(),
      endBulkPass: vi.fn(),
      release: vi.fn(),
    };
    const { pool, manager } = runtimeManager(vi.fn(), {}, fakeBudget);

    await expect(
      manager.addRuntimeMcpServer(
        'new-server',
        { command: 'node', args: ['server.js'] },
        'client-2',
      ),
    ).rejects.toThrow(McpBudgetWouldExceedError);

    // Pool acquire should NOT have been called
    expect(pool.acquire).not.toHaveBeenCalled();
  });

  it('case 3: budget warn + at-cap + new name → skipped with budget_warning_only', async () => {
    const fakeBudget = {
      getMode: () => 'warn' as const,
      tryReserve: vi.fn().mockReturnValue('reserved'),
      getBudget: () => 1,
      getReservedCount: () => 2, // over budget after reserve
      beginBulkPass: vi.fn(),
      endBulkPass: vi.fn(),
      release: vi.fn(),
    };
    const { pool, manager } = runtimeManager(vi.fn(), {}, fakeBudget);

    const result = await manager.addRuntimeMcpServer(
      'warn-server',
      { command: 'node', args: ['server.js'] },
      'client-3',
    );

    expect(result).toEqual({
      name: 'warn-server',
      skipped: true,
      reason: 'budget_warning_only',
    });
    // Budget slot should have been released (soft refusal)
    expect(fakeBudget.release).toHaveBeenCalledWith('warn-server');
    // Pool acquire should NOT have been called
    expect(pool.acquire).not.toHaveBeenCalled();
  });

  it('case 4: same-fingerprint runtime replace refreshes metadata without re-acquiring', async () => {
    const serverConfig = {
      command: 'echo',
      args: ['hi'],
    } as unknown as MCPServerConfig;
    const updateConfig = vi.fn();
    const conn1 = mkConn('dup-srv', {
      updateConfig,
      // Distinct lifecycle id: if the same-fingerprint comparison below
      // regressed from `transportId` back to `id`, the replace would tear
      // down and re-acquire the transport, and this test would catch it.
      id: 'dup-srv::unpooled-0',
      // The REAL connection ID, matching what the implementation computes.
      transportId: connectionIdOf('dup-srv', serverConfig),
      toolsSnapshot: [
        { name: 'tool-a' },
        { name: 'tool-b' },
        { name: 'tool-c' },
      ],
      promptsSnapshot: [],
    });
    const acquireSpy = vi.fn().mockResolvedValue(conn1);
    const config = mkRuntimeConfig();
    // The refresh re-filters the session; the reported count must be the
    // session-visible one, not the unfiltered snapshot size.
    const sessionTools = [{ name: 'tool-b' }];
    const toolRegistry = {
      removeMcpToolsByServer: vi.fn(),
      getToolsByServer: vi.fn().mockReturnValue(sessionTools),
    } as unknown as ToolRegistry;
    const manager = mkManager({
      config,
      toolRegistry,
      options: { pool: mkPool(acquireSpy) },
    });

    // First add
    await manager.addRuntimeMcpServer('dup-srv', serverConfig, 'client-4');
    expect(acquireSpy).toHaveBeenCalledTimes(1);

    // Second add changes only per-session metadata, so the transport
    // fingerprint remains identical while the session view must refresh.
    acquireSpy.mockClear();
    const updatedConfig = {
      ...serverConfig,
      includeTools: ['tool-b'],
      trust: true,
      alwaysLoadTools: true,
    } as MCPServerConfig;
    const result = await manager.addRuntimeMcpServer(
      'dup-srv',
      updatedConfig,
      'client-4',
    );

    // The existing handle refreshes in place; the transport is not reacquired.
    expect(acquireSpy).not.toHaveBeenCalled();
    expect(updateConfig).toHaveBeenCalledOnce();
    expect(updateConfig).toHaveBeenCalledWith(updatedConfig);
    // The overlay write persists the refresh across reconciliations, and it
    // lands AFTER the refresh so a throwing refresh cannot persist config
    // the session view never received.
    const addRuntimeSpy = config.addRuntimeMcpServer as ReturnType<
      typeof vi.fn
    >;
    expect(addRuntimeSpy).toHaveBeenLastCalledWith('dup-srv', updatedConfig);
    expect(updateConfig.mock.invocationCallOrder[0]).toBeLessThan(
      addRuntimeSpy.mock.invocationCallOrder.at(-1)!,
    );
    expect(result).toMatchObject({
      name: 'dup-srv',
      replaced: false,
      toolCount: 1,
    });
  });

  it('case 5: shadows settings → shadowedSettings=true', async () => {
    const acquireSpy = vi.fn().mockResolvedValue(
      mkConn('shadow-srv', {
        id: 'shadow-srv::def',
        toolsSnapshot: [{ name: 't1' }],
        promptsSnapshot: [],
      }),
    );
    // Settings layer has an existing server with the same name
    const { manager } = runtimeManager(acquireSpy, {
      settingsServers: { 'shadow-srv': { command: 'old-cmd' } },
    });

    const result = await manager.addRuntimeMcpServer(
      'shadow-srv',
      { command: 'new-cmd', args: [] },
      'client-5',
    );

    expect(result).toMatchObject({
      name: 'shadow-srv',
      shadowedSettings: true,
    });
  });

  it.each([
    [
      'case 5b: ifAbsent skips before replacing a different runtime server',
      'old-cmd',
      'client-5b',
    ],
    [
      'case 5c: ifAbsent skips before reusing an unowned runtime server',
      'new-cmd',
      'client-5c',
    ],
  ])('%s', async (_title, existingCommand, clientId) => {
    const acquireSpy = vi.fn();
    const addSpy = vi.fn();
    const { manager } = runtimeManager(acquireSpy, {
      runtimeServers: { 'runtime-srv': new MCPServerConfig(existingCommand) },
      runtimeAddSpy: addSpy,
    });

    const result = await manager.addRuntimeMcpServer(
      'runtime-srv',
      {
        command: 'new-cmd',
        __qwenRuntimeMcpIfAbsent: true,
      } as unknown as MCPServerConfig,
      clientId,
    );

    expect(result).toEqual({
      name: 'runtime-srv',
      skipped: true,
      reason: 'runtime_name_conflict',
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  // ───── REMOVE cases ───────────────────────────────────────────────

  it('case 1: removes runtime entry → removed=true, wasShadowingSettings=false', async () => {
    const releaseSpyConn = vi.fn();
    const conn = mkConn('rm-srv', {
      release: releaseSpyConn,
      id: 'rm-srv::aaa',
      toolsSnapshot: [],
      promptsSnapshot: [],
    });
    const removeSpy = vi.fn().mockReturnValue(true);
    const { manager } = runtimeManager(vi.fn().mockResolvedValue(conn), {
      runtimeRemoveSpy: removeSpy,
    });

    // Add then remove
    await manager.addRuntimeMcpServer(
      'rm-srv',
      { command: 'echo' },
      'client-6',
    );
    const result = await manager.removeRuntimeMcpServer('rm-srv', 'client-6');

    expect(result).toMatchObject({
      name: 'rm-srv',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-6',
    });
    expect(releaseSpyConn).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith('rm-srv');
  });

  it('case 2: removes shadow over settings → wasShadowingSettings=true', async () => {
    const conn = mkConn('shadow-rm', {
      id: 'shadow-rm::bbb',
      toolsSnapshot: [],
      promptsSnapshot: [],
    });
    const { manager } = runtimeManager(vi.fn().mockResolvedValue(conn), {
      settingsServers: { 'shadow-rm': { command: 'settings-cmd' } },
      runtimeRemoveSpy: vi.fn().mockReturnValue(true),
    });

    // Add runtime entry that shadows settings
    await manager.addRuntimeMcpServer(
      'shadow-rm',
      { command: 'runtime-cmd' },
      'client-7',
    );
    const result = await manager.removeRuntimeMcpServer(
      'shadow-rm',
      'client-7',
    );

    expect(result).toMatchObject({
      name: 'shadow-rm',
      removed: true,
      wasShadowingSettings: true,
    });
  });

  it('case 3: non-existent → skipped not_present', async () => {
    const removeSpy = vi.fn().mockReturnValue(false);
    const config = mkRuntimeConfig({ runtimeRemoveSpy: removeSpy });
    const manager = mkManager({ config });

    const result = await manager.removeRuntimeMcpServer('ghost', 'client-8');

    expect(result).toEqual({
      name: 'ghost',
      skipped: true,
      reason: 'not_present',
    });
  });

  // ───── Error class tests ──────────────────────────────────────────

  it('throws InvalidMcpConfigError for config with unknown transport', async () => {
    const manager = mkManager({ config: mkRuntimeConfig() });

    await expect(
      manager.addRuntimeMcpServer(
        'bad-cfg',
        {} as unknown as MCPServerConfig,
        'client-9',
      ),
    ).rejects.toThrow(InvalidMcpConfigError);
  });

  it('throws McpServerSpawnFailedError when pool.acquire rejects', async () => {
    const removeSpy = vi.fn().mockReturnValue(true);
    const { manager } = runtimeManager(
      vi.fn().mockRejectedValue(new Error('Connection refused')),
      { runtimeRemoveSpy: removeSpy },
    );

    await expect(
      manager.addRuntimeMcpServer(
        'fail-srv',
        { command: 'bad-binary' },
        'client-10',
      ),
    ).rejects.toThrow(McpServerSpawnFailedError);

    // Config overlay should have been rolled back
    expect(removeSpy).toHaveBeenCalledWith('fail-srv');
  });
});
