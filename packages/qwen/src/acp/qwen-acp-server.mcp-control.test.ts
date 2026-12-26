/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CHILD_NOTIFICATIONS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer } from './qwen-acp-server.js';

const ID = '11111111-1111-4111-8111-11111111111a';
const createdServers: QwenAcpServer[] = [];

afterEach(async () => {
  while (createdServers.length > 0) {
    await createdServers.pop()!.dispose();
  }
  vi.restoreAllMocks();
});

describe('QwenAcpServer MCP control ext methods wiring', () => {
  it('routes workspace and session MCP control methods, emits mcp-changed, and replays runtime servers on sessionOpened', async () => {
    const live = new Set<string>([ID]);
    let observer:
      | ((event: { type: string; sessionId: string }) => void)
      | undefined;
    const extNotification = vi.fn(async () => {});
    const extMethod = vi.fn(async () => ({
      payload: { jsonrpc: '2.0', id: 1, result: {} },
    }));
    const blocked: string[] = [];
    const srvCfg = { command: 'node', args: ['srv.js'] };
    const sessionMcpManager = {
      onServerEvent: () => vi.fn(),
      getMcpServers: () => ({ demo: srvCfg }),
      isServerEnabled: () => true,
      getServerStatus: () => 'connected',
      getMcpServerDenyMessage: () => undefined,
      registerSdkMcpClients: vi.fn(async (names: readonly string[]) => ({
        connectedServers: [...names],
        failedServers: [],
        blockedServers: [],
      })),
      unregisterSdkMcpClient: vi.fn(async () => {}),
      getClientByName: () => ({ getDiscoveredTools: () => [{ name: 't1' }] }),
    };
    const config = {
      getTargetDir: () => '/work',
      getWorkingDir: () => '/work',
      getBlockedMcpServers: () => blocked,
      getDiskMcpServers: () => ({}),
      getSessionMcpManager: () => sessionMcpManager,
    };

    const addDynamicMcpServer = vi.fn(async (_ctx, _sid, name) => ({
      ok: true,
      response: {
        name,
        replaced: false,
        shadowedSettings: false,
        status: 'connected',
        toolCount: 1,
      },
    }));
    const removeDynamicMcpServer = vi.fn(async (_ctx, _sid, name) => ({
      ok: true,
      response: { name, removed: true, wasShadowingSettings: false },
    }));
    const reconnectMcp = vi.fn(async () => ({ ok: true }));
    const reloadMcpForAllSessions = vi.fn(async () => []);
    const loadProject = vi.fn(async () => []);

    const manager = {
      provideHost: vi.fn(),
      subscribe: vi.fn((cb) => {
        observer = cb;
        return vi.fn();
      }),
      isLive: (id: string) => live.has(id),
      getActiveSessionIds: () => [...live],
      get: (id: string) =>
        live.has(id)
          ? {
              requireConfig: () => config,
              getSessionMcpManager: () => sessionMcpManager,
            }
          : undefined,
      requireSession: () => ({ requireConfig: () => config }),
      addDynamicMcpServer,
      removeDynamicMcpServer,
      reconnectMcp,
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
      reloadMcpForAllSessions,
      loadProject,
      close: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };

    const server = new QwenAcpServer(
      {
        argv: {},
        connection: { extNotification, extMethod },
        manager,
        managerReady: Promise.resolve(),
      } as unknown as AcpServerParams,
      { parentCapability: 'secret', toolGuardInstalled: false },
    );
    vi.spyOn(
      server as unknown as {
        getCallContext(id: string): Record<string, unknown>;
      },
      'getCallContext',
    ).mockImplementation((sessionId: string) => ({ sessionId }));
    createdServers.push(server);

    expect(
      await server.extMethod('qwen/control/workspace/mcp/initialize', {
        cwd: '/work',
      }),
    ).toEqual({ accepted: true });

    expect(
      await server.extMethod('qwen/control/workspace/mcp/reload', {}),
    ).toEqual({ accepted: true });

    expect(
      await server.extMethod('qwen/control/workspace/mcp/restart', {
        serverName: 'demo',
      }),
    ).toMatchObject({ serverName: 'demo', restarted: true });
    expect(reconnectMcp).toHaveBeenCalledTimes(1);

    await expect(
      server.extMethod('qwen/control/workspace/mcp/manage', {
        serverName: 'demo',
        action: 'approve',
      }),
    ).rejects.toMatchObject({ code: -32601 });

    expect(
      await server.extMethod('qwen/control/session/mcp/runtime-add', {
        sessionId: ID,
        name: 'sess-dyn',
        originatorClientId: 'c1',
        config: { command: 'node', args: ['a.js'] },
      }),
    ).toMatchObject({ name: 'sess-dyn', transport: 'stdio', toolCount: 1 });

    expect(
      await server.extMethod('qwen/control/session/mcp/runtime-remove', {
        sessionId: ID,
        name: 'sess-dyn',
        originatorClientId: 'c1',
      }),
    ).toMatchObject({ name: 'sess-dyn', removed: true });

    expect(
      await server.extMethod('qwen/control/workspace/mcp/runtime-add', {
        name: 'ws-dyn',
        originatorClientId: 'c1',
        config: { command: 'node', args: ['b.js'] },
      }),
    ).toMatchObject({ name: 'ws-dyn', transport: 'stdio', toolCount: 1 });

    // Newly opened session receives replayed workspace runtime server
    const ID2 = '22222222-2222-4222-8222-222222222222';
    live.add(ID2);
    observer?.({ type: 'sessionOpened', sessionId: ID2 });
    await vi.waitFor(() => {
      expect(addDynamicMcpServer).toHaveBeenCalledWith(
        expect.anything(),
        ID2,
        'ws-dyn',
        { command: 'node', args: ['b.js'] },
      );
    });

    expect(
      await server.extMethod('qwen/control/workspace/mcp/runtime-remove', {
        name: 'ws-dyn',
        originatorClientId: 'c1',
      }),
    ).toMatchObject({ name: 'ws-dyn', removed: true });

    expect(extNotification).toHaveBeenCalledWith(
      CHILD_NOTIFICATIONS.mcpChanged,
      { sessionId: ID },
    );
  });
});
