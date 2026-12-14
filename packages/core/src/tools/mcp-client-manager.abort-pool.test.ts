/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config, MCPServerConfig } from '../config/config.js';
import { McpClientManager } from './mcp-client-manager.js';
import { connectionIdOf } from './mcp-pool-key.js';
import type { McpTransportPool } from './mcp-transport-pool.js';
import type { ToolRegistry } from './tool-registry.js';

function fixture(blockedServer = 'a') {
  let unblock = () => {};
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let blocked = false;
  const handles: Array<{
    name: string;
    on: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  }> = [];
  const servers: Record<string, MCPServerConfig> = {
    a: { command: 'a', cwd: '/session/worktree' },
    b: { command: 'b', cwd: '/session/worktree' },
  };
  const config = {
    isTrustedFolder: () => true,
    getMcpServers: () => servers,
    getMcpServerCommand: () => undefined,
    getTargetDir: () => '/session/worktree',
    getSessionId: () => 'sid',
    getPromptRegistry: () => ({}),
    getResourceRegistry: () => ({}),
    getWorkspaceContext: () => ({}),
    getDebugMode: () => false,
    isMcpServerDisabled: () => false,
  } as unknown as Config;
  const acquire = vi.fn(async (name: string, serverConfig: MCPServerConfig) => {
    if (name === blockedServer && !blocked) {
      blocked = true;
      await gate;
    }
    const handle = {
      name,
      on: vi.fn(),
      release: vi.fn(),
      updateConfig: vi.fn(),
      transportId: connectionIdOf(name, serverConfig),
    };
    handles.push(handle);
    return handle;
  });
  const pool = {
    acquire,
    getBudget: () => undefined,
  } as unknown as McpTransportPool;
  const manager = new McpClientManager(config, {} as ToolRegistry, { pool });
  return { acquire, config, handles, manager, unblock };
}

describe('scoped pooled abort recovery', () => {
  it('serializes repairs for different servers without dropping either', async () => {
    const { acquire, config, manager, unblock } = fixture();
    const a = manager.captureAbortRepairToken('a');
    const b = manager.captureAbortRepairToken('b');
    const first = manager.recoverPooledServerAfterAbort('a', config, a);
    const second = manager.recoverPooledServerAfterAbort('b', config, b);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a']);

    unblock();
    await Promise.all([first, second]);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a', 'b']);
    await manager.stop();
  });

  it('runs a requested full discovery after a scoped repair', async () => {
    const { acquire, config, manager, unblock } = fixture();
    const token = manager.captureAbortRepairToken('a');
    const repair = manager.recoverPooledServerAfterAbort('a', config, token);
    const full = manager.discoverAllMcpTools(config);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a']);

    unblock();
    await Promise.all([repair, full]);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a', 'b']);
    await manager.stop();
  });

  it('runs a repair after an in-flight full pass already visited that server', async () => {
    const { acquire, config, handles, manager, unblock } = fixture('b');
    const full = manager.discoverAllMcpTools(config);
    await vi.waitFor(() =>
      expect(handles.find((h) => h.name === 'a')?.on).toHaveBeenCalledOnce(),
    );
    await manager.disconnectServer('a');
    const token = manager.captureAbortRepairToken('a');
    const repair = manager.recoverPooledServerAfterAbort('a', config, token);

    unblock();
    await Promise.all([full, repair]);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a', 'b', 'a']);
    await manager.stop();
  });

  it.each(['repair', 'full'] as const)(
    'does not start a queued %s after the session stops',
    async (kind) => {
      const { acquire, config, handles, manager, unblock } = fixture();
      const a = manager.captureAbortRepairToken('a');
      const b = manager.captureAbortRepairToken('b');
      const first = manager.recoverPooledServerAfterAbort('a', config, a);
      const queued =
        kind === 'repair'
          ? manager.recoverPooledServerAfterAbort('b', config, b)
          : manager.discoverAllMcpTools(config);
      const stopping = manager.stop();

      unblock();
      await Promise.all([first, queued, stopping]);
      expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a']);
      expect(handles[0].release).toHaveBeenCalledOnce();
    },
  );

  it('drops a queued repair when that server is disconnected', async () => {
    const { acquire, config, manager, unblock } = fixture();
    const a = manager.captureAbortRepairToken('a');
    const b = manager.captureAbortRepairToken('b');
    const first = manager.recoverPooledServerAfterAbort('a', config, a);
    const second = manager.recoverPooledServerAfterAbort('b', config, b);
    await manager.disconnectServer('b');

    unblock();
    await Promise.all([first, second]);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a']);
    await manager.stop();
  });

  it('does not coalesce a new owner with an old in-flight repair', async () => {
    const { acquire, config, handles, manager, unblock } = fixture();
    const oldToken = manager.captureAbortRepairToken('a');
    const oldRepair = manager.recoverPooledServerAfterAbort(
      'a',
      config,
      oldToken,
    );
    await manager.disconnectServer('a');
    const newToken = manager.captureAbortRepairToken('a');
    const newRepair = manager.recoverPooledServerAfterAbort(
      'a',
      config,
      newToken,
    );

    unblock();
    await Promise.all([oldRepair, newRepair]);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['a', 'a']);
    expect(handles[0].release).toHaveBeenCalledOnce();
    expect(handles[1].release).not.toHaveBeenCalled();
    await manager.stop();
    expect(handles[1].release).toHaveBeenCalledOnce();
  });
});
