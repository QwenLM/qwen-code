/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import {
  McpClientManager,
  type McpClientManagerOptions,
} from './mcp-client-manager.js';
import { McpClient, MCPServerStatus } from './mcp-client.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';
import type { Config, MCPServerConfig } from '../config/config.js';

export type Rec = Record<string, unknown>;
export type Servers = Rec | (() => Rec);

export function mkConfig(
  servers: Servers = () => ({}),
  extra: Rec = {},
): Config {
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

export function cfg(servers?: Servers, extra: Rec = {}): Config {
  return mkConfig(servers, { isMcpServerDisabled: () => false, ...extra });
}

export function poolCfg(servers?: () => Rec, extra: Rec = {}): Config {
  return cfg(servers, { getSessionId: () => 'sid-1', ...extra });
}

export function mkManager(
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

export function mkPool(acquire: unknown = vi.fn(), budget?: unknown) {
  return {
    acquire,
    releaseSession: vi.fn(),
    getBudget: vi.fn().mockReturnValue(budget),
  } as unknown as McpTransportPool;
}

export function mkConn(name: string, extra: Rec = {}) {
  return {
    release: vi.fn(),
    on: vi.fn(),
    id: `${name}::abc`,
    serverName: name,
    entryIndex: 0,
    ...extra,
  };
}

export const resolved = () => vi.fn().mockResolvedValue(undefined);

export function mkClient<T extends Rec>(overrides = {} as T) {
  return {
    connect: vi.fn(),
    discover: vi.fn(),
    disconnect: vi.fn(),
    getStatus: vi.fn(),
    ...overrides,
  };
}

export function asyncClient<T extends Rec>(overrides = {} as T) {
  return mkClient({
    connect: resolved(),
    discover: resolved(),
    disconnect: resolved(),
    ...overrides,
  });
}

export function stubClient<T>(client: T): T {
  vi.mocked(McpClient).mockReturnValue(client as unknown as McpClient);
  return client;
}

export function stubLiveClient() {
  return stubClient(
    asyncClient({
      getStatus: vi.fn().mockReturnValue(MCPServerStatus.CONNECTED),
    }),
  );
}

export function makeConnectedMcpClientMock() {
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

export function priv<T = Map<string, unknown>>(
  m: McpClientManager,
  field: string,
) {
  return (m as unknown as Record<string, T>)[field];
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

export function mkRuntimeConfig(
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

export function runtimeManager(
  acquire: unknown,
  opts: Parameters<typeof mkRuntimeConfig>[0] = {},
  budget?: unknown,
) {
  const pool = mkPool(acquire, budget);
  const config = mkRuntimeConfig(opts);
  return { pool, config, manager: mkManager({ config, options: { pool } }) };
}
