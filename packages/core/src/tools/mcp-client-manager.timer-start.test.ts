/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Which discovery attempt owns a discovery timer's start time, which bounds
// the prompt/resource page walk (see `discoveryPageOptions`).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClientManager } from './mcp-client-manager.js';
import { McpClient } from './mcp-client.js';
import type { ToolRegistry } from './tool-registry.js';
import type { Config } from '../config/config.js';

vi.mock('./mcp-client.js', async () => {
  const originalModule = await vi.importActual('./mcp-client.js');
  return {
    ...originalModule,
    McpClient: vi.fn(),
    populateMcpServerCommand: vi.fn((servers) => servers),
  };
});

type Rec = Record<string, unknown>;

function cfg(servers: Rec): Config {
  return {
    isTrustedFolder: () => true,
    isMcpServerDisabled: () => false,
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getResourceRegistry: () => ({ removeResourcesByServer: vi.fn() }),
    getPromptRegistry: () => ({ removePromptsByServer: vi.fn() }),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
  } as unknown as Config;
}

function mkManager(config: Config): McpClientManager {
  return new McpClientManager(
    config,
    { removeMcpToolsByServer: vi.fn() } as unknown as ToolRegistry,
    {},
  );
}

function asyncClient(overrides: Rec = {}) {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    discover: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getStatus: vi.fn(),
    ...overrides,
  };
}

function stubClient<T>(client: T): T {
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
  return client;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const timerStarts = (m: McpClientManager) =>
  (m as unknown as { discoveryTimerStarts: Map<string, number> })
    .discoveryTimerStarts;

type RunWithTimeout = (
  name: string,
  cfg: unknown,
  fn: () => Promise<void>,
) => Promise<void>;
const runWithTimeout = (m: McpClientManager) =>
  (
    m as unknown as { runWithDiscoveryTimeout: RunWithTimeout }
  ).runWithDiscoveryTimeout.bind(m);

const discoverTestServer = (m: McpClientManager) =>
  m.discoverMcpToolsForServer('test-server', {} as unknown as Config);

describe('McpClientManager discovery timer start', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes the start only to the attempt that owns the timer', async () => {
    const firstClient = asyncClient();
    const secondClient = asyncClient();
    vi.mocked(McpClient)
      .mockReturnValueOnce(firstClient as unknown as McpClient)
      .mockReturnValueOnce(secondClient as unknown as McpClient);
    const config = cfg({ 'test-server': {} });
    const manager = mkManager(config);

    await manager.discoverAllMcpToolsIncremental(config);
    // A later manual reconnect runs without a manager timer.
    await discoverTestServer(manager);

    expect(firstClient.discover).toHaveBeenCalledWith(expect.anything(), {
      discoveryStartedAt: expect.any(Number),
    });
    expect(secondClient.discover).toHaveBeenCalledWith(expect.anything(), {
      discoveryStartedAt: undefined,
    });
  });

  it('forgets the start when the timed attempt rejects', async () => {
    const manager = mkManager(cfg({ 'test-server': {} }));
    await expect(
      runWithTimeout(manager)('test-server', {}, () =>
        Promise.reject(new Error('boom')),
      ),
    ).rejects.toThrow('boom');
    expect(timerStarts(manager).has('test-server')).toBe(false);
  });

  it('forgets the start when the timer fires before the task settles', async () => {
    const manager = mkManager(cfg({ 'test-server': {} }));
    const hung = deferred();
    await expect(
      runWithTimeout(manager)(
        'test-server',
        { discoveryTimeoutMs: 100 },
        () => hung.promise,
      ),
    ).rejects.toThrow(/timed out/);
    // The task is still pending here.
    expect(timerStarts(manager).has('test-server')).toBe(false);
    hung.resolve();
  });

  it('keeps its own start for a timed attempt that connects after the timeout', async () => {
    const hung = deferred();
    const client = stubClient(
      asyncClient({ connect: vi.fn().mockReturnValue(hung.promise) }),
    );
    const config = cfg({
      slow: { command: 'node', args: [], discoveryTimeoutMs: 50 },
    });
    const manager = mkManager(config);

    const started = Date.now();
    await manager.discoverAllMcpToolsIncremental(config);
    // The timer has fired and cleared the shared entry; now connect ends.
    const released = Date.now();
    hung.resolve();
    await vi.waitFor(() => expect(client.discover).toHaveBeenCalled());

    // The original start, not a time taken after the late connect.
    const { discoveryStartedAt } = client.discover.mock.calls[0][1] as {
      discoveryStartedAt: number;
    };
    expect(discoveryStartedAt).toBeGreaterThanOrEqual(started);
    expect(discoveryStartedAt).toBeLessThanOrEqual(released - 40);
  });

  it("forgets a pending attempt's start when the server is disconnected", async () => {
    const manager = mkManager(cfg({ 'test-server': {} }));
    const hung = deferred();
    const pending = runWithTimeout(manager)(
      'test-server',
      { discoveryTimeoutMs: 60_000 },
      () => hung.promise,
    );
    expect(timerStarts(manager).has('test-server')).toBe(true);
    (manager as unknown as { clients: Map<string, unknown> }).clients.set(
      'test-server',
      asyncClient(),
    );

    await manager.disconnectServer('test-server');

    expect(timerStarts(manager).has('test-server')).toBe(false);
    hung.resolve();
    await pending;
  });
});
