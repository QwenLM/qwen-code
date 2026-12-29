/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CHILD_NOTIFICATIONS,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { PRIVATE_PARENT_CAPABILITY_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG,
} from './ext/runtime-mcp-control.js';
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
      {
        parentCapability: 'secret',
        primaryDirectory: '/runtime',
        toolGuardInstalled: false,
      },
    );
    vi.spyOn(
      server as unknown as {
        getCallContext(id: string): Record<string, unknown>;
      },
      'getCallContext',
    ).mockImplementation((sessionId: string) => ({ sessionId }));
    createdServers.push(server);
    await server.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: 'secret' },
    });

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
        cwd: '/runtime',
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

  it('threads sessionId into client_mcp/message and preserves runtime MCP state across stale sessionClosed', async () => {
    const live = new Set<string>([ID]);
    let observer:
      | ((event: { type: string; sessionId: string }) => void)
      | undefined;
    const extNotification = vi.fn(async () => {});
    const extMethod = vi.fn(async () => ({
      payload: { jsonrpc: '2.0', id: 1, result: { ok: true } },
    }));
    const sessionMcpManager = {
      onServerEvent: () => vi.fn(),
      getMcpServers: () => ({}),
      isServerEnabled: () => true,
      getServerStatus: () => 'connected',
      getMcpServerDenyMessage: () => undefined,
      registerSdkMcpClients: vi.fn(
        async (
          names: readonly string[],
          sendSdk: (server: string, msg: unknown) => Promise<unknown>,
        ) => {
          await sendSdk(names[0]!, {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
          });
          return {
            connectedServers: [...names],
            failedServers: [],
            blockedServers: [],
          };
        },
      ),
      unregisterSdkMcpClient: vi.fn(async () => {}),
      getClientByName: () => ({ getDiscoveredTools: () => [] }),
    };
    const config = {
      getTargetDir: () => '/work',
      getWorkingDir: () => '/work',
      getBlockedMcpServers: () => [],
      getDiskMcpServers: () => ({}),
      getSessionMcpManager: () => sessionMcpManager,
    };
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
      addDynamicMcpServer: vi.fn(async (_ctx, _sid, name) => ({
        ok: true,
        response: {
          name,
          replaced: false,
          shadowedSettings: false,
          status: 'connected',
          toolCount: 0,
        },
      })),
      removeDynamicMcpServer: vi.fn(async () => ({
        ok: true,
        response: { removed: true },
      })),
      reconnectMcp: vi.fn(async () => ({ ok: true })),
      toggleMcp: vi.fn(async () => ({ ok: true })),
      reloadMcp: vi.fn(async () => ({ ok: true })),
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

    // R1-1: SDK message includes sessionId so session-scoped senders resolve
    await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
      sessionId: ID,
      name: 'channel_loop',
      originatorClientId: 'c1',
      config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
    });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
      {
        sessionId: ID,
        server: 'channel_loop',
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      },
    );

    // R1-21: late sessionClosed while same sessionId is live must not wipe runtime state
    observer?.({ type: 'sessionClosed', sessionId: ID });
    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
        sessionId: ID,
        name: 'channel_loop',
        originatorClientId: 'c2',
        config: {
          command: 'node',
          args: ['other.js'],
          [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]: true,
        },
      }),
    ).toEqual({
      name: 'channel_loop',
      skipped: true,
      reason: 'runtime_name_conflict',
    });
  });
});
