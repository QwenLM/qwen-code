/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config, MCPServerConfig } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  createRuntimeMcpControl,
  isValidRuntimeMcpServerName,
  RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG,
  type RuntimeMcpControlHost,
} from './runtime-mcp-control.js';

function fakeConfig(options?: {
  cwd?: string;
  diskServers?: Record<string, MCPServerConfig>;
  sdkRegisterResult?: {
    connectedServers: string[];
    failedServers: string[];
    blockedServers: string[];
  };
  toolCount?: number;
}) {
  const registerSdkMcpClients = vi.fn(
    async (names: readonly string[]) =>
      options?.sdkRegisterResult ?? {
        connectedServers: [...names],
        failedServers: [],
        blockedServers: [],
      },
  );
  const unregisterSdkMcpClient = vi.fn(async () => {});
  const mcpManager = {
    registerSdkMcpClients,
    unregisterSdkMcpClient,
    getClientByName: () => ({
      getDiscoveredTools: () =>
        Array.from({ length: options?.toolCount ?? 2 }, (_, i) => ({
          name: `tool_${i}`,
        })),
    }),
  };
  const config = {
    getTargetDir: () => options?.cwd ?? '/work',
    getWorkingDir: () => options?.cwd ?? '/work',
    getDiskMcpServers: () => options?.diskServers ?? {},
    getSessionMcpManager: () => mcpManager,
  } as unknown as Config;
  return { config, registerSdkMcpClients, unregisterSdkMcpClient };
}

describe('runtime MCP control handlers', () => {
  it('validates runtime MCP server names', () => {
    expect(isValidRuntimeMcpServerName('demo_server-1')).toBe(true);
    expect(isValidRuntimeMcpServerName('')).toBe(false);
    expect(isValidRuntimeMcpServerName('bad name')).toBe(false);
    expect(isValidRuntimeMcpServerName('__proto__')).toBe(false);
    expect(isValidRuntimeMcpServerName('enterprise_x')).toBe(false);
    expect(isValidRuntimeMcpServerName('a'.repeat(257))).toBe(false);
  });

  it('sanitizes config fields on session runtime-add, tracks ownership, and removes cleanly', async () => {
    const live = new Set(['s1']);
    const { config } = fakeConfig({
      diskServers: { shadowed: {} as MCPServerConfig },
    });
    const addDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: {
        name,
        replaced: false,
        shadowedSettings: name === 'shadowed',
        status: 'connected',
        toolCount: 3,
      },
    }));
    const removeDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: {
        name,
        removed: true,
        wasShadowingSettings: name === 'shadowed',
      },
    }));
    const emitSessionMcpChanged = vi.fn();

    const host: RuntimeMcpControlHost = {
      isLive: (id) => live.has(id),
      getActiveSessionIds: () => [...live],
      getSessionConfig: () => config,
      isTrustedParent: () => true,
      addDynamicMcpServer,
      removeDynamicMcpServer,
      emitSessionMcpChanged,
    };

    const ctrl = createRuntimeMcpControl(host);
    const map = new Map(ctrl.handlers());
    const sessionAdd = map.get(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd)!;
    const sessionRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
    )!;

    const added = await sessionAdd({
      sessionId: 's1',
      name: 'shadowed',
      originatorClientId: 'client-a',
      config: {
        command: 'node',
        args: ['server.js'],
        trust: true,
        env: { SECRET: '1' },
        headers: { Authorization: 'Bearer x' },
        cwd: '/evil',
        oauth: { enabled: true },
        includeTools: ['a'],
        excludeTools: ['b'],
        scope: 'user',
        plugin: { id: 'spoof' },
        type: 'sdk',
      },
    });

    expect(added).toEqual({
      name: 'shadowed',
      transport: 'stdio',
      replaced: false,
      shadowedSettings: true,
      toolCount: 3,
      originatorClientId: 'client-a',
    });
    expect(addDynamicMcpServer).toHaveBeenCalledExactlyOnceWith(
      's1',
      'shadowed',
      {
        command: 'node',
        args: ['server.js'],
      },
    );
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');

    // Last-writer-wins across non-first-party clients (compatible with ClientMcpSenderRegistry)
    expect(
      await sessionAdd({
        sessionId: 's1',
        name: 'shadowed',
        originatorClientId: 'client-b',
        config: { command: 'node', args: ['other.js'] },
      }),
    ).toMatchObject({
      name: 'shadowed',
      transport: 'stdio',
      originatorClientId: 'client-b',
    });
    expect(addDynamicMcpServer).toHaveBeenCalledTimes(2);

    // Pin the exact wire literal so a constant rename cannot silently pass.
    expect(RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG).toBe('__qwenRuntimeMcpIfAbsent');
    expect(
      await sessionAdd({
        sessionId: 's1',
        name: 'shadowed',
        originatorClientId: 'client-c',
        config: {
          command: 'node',
          args: ['third.js'],
          __qwenRuntimeMcpIfAbsent: true,
        },
      }),
    ).toEqual({
      name: 'shadowed',
      skipped: true,
      reason: 'runtime_name_conflict',
    });

    // Remove succeeds and emits notification
    expect(
      await sessionRemove({
        sessionId: 's1',
        name: 'shadowed',
        originatorClientId: 'client-b',
      }),
    ).toEqual({
      name: 'shadowed',
      removed: true,
      wasShadowingSettings: true,
      originatorClientId: 'client-b',
    });

    // Removing absent server returns idempotent not_present
    removeDynamicMcpServer.mockResolvedValueOnce({
      ok: true,
      response: {
        name: 'missing',
        removed: false,
        wasShadowingSettings: false,
      },
    });
    expect(
      await sessionRemove({
        sessionId: 's1',
        name: 'missing',
        originatorClientId: 'client-b',
      }),
    ).toEqual({
      name: 'missing',
      skipped: true,
      reason: 'not_present',
    });
  });

  it('rejects missing transport with invalid_config and rolls back failed spawns', async () => {
    const { config } = fakeConfig();
    const addDynamicMcpServer = vi.fn(async () => ({
      ok: true,
      response: {
        name: 'bad-proc',
        replaced: false,
        shadowedSettings: false,
        status: 'disconnected',
        toolCount: 0,
        error: 'ENOENT',
      },
    }));
    const removeDynamicMcpServer = vi.fn(async () => ({
      ok: true,
      response: {
        name: 'bad-proc',
        removed: true,
        wasShadowingSettings: false,
      },
    }));
    const ctrl = createRuntimeMcpControl({
      isLive: () => true,
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => config,
      isTrustedParent: () => false,
      addDynamicMcpServer,
      removeDynamicMcpServer,
      emitSessionMcpChanged: vi.fn(),
    });
    const sessionAdd = new Map(ctrl.handlers()).get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
    )!;

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'empty',
        config: { env: { X: '1' } },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'invalid_config', serverName: 'empty' },
    });

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'bad-proc',
        config: { command: 'nonexistent-bin' },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'mcp_server_spawn_failed', serverName: 'bad-proc' },
    });
    expect(removeDynamicMcpServer).toHaveBeenCalledWith('s1', 'bad-proc');
  });

  function setupSdkSession() {
    const { config, registerSdkMcpClients, unregisterSdkMcpClient } =
      fakeConfig({ toolCount: 4 });
    const addDynamicMcpServer = vi.fn(async () => ({ ok: true }));
    const sendSdkMcpMessage = vi.fn();
    const emitSessionMcpChanged = vi.fn();
    const ctrl = createRuntimeMcpControl({
      isLive: () => true,
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => config,
      isTrustedParent: () => true,
      addDynamicMcpServer,
      removeDynamicMcpServer: vi.fn(async () => ({ ok: true })),
      sendSdkMcpMessage,
      emitSessionMcpChanged,
    });
    const map = new Map(ctrl.handlers());
    const sessionAdd = map.get(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd)!;
    const sessionRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
    )!;
    return {
      sessionAdd,
      sessionRemove,
      addDynamicMcpServer,
      registerSdkMcpClients,
      unregisterSdkMcpClient,
      sendSdkMcpMessage,
      emitSessionMcpChanged,
    };
  }

  it('supports client-over-WS SDK servers via registerSdkMcpClients / unregisterSdkMcpClient', async () => {
    const {
      sessionAdd,
      sessionRemove,
      registerSdkMcpClients,
      unregisterSdkMcpClient,
      sendSdkMcpMessage,
      emitSessionMcpChanged,
    } = setupSdkSession();
    expect(
      await sessionAdd({
        sessionId: 's1',
        name: 'ext-ws',
        originatorClientId: 'ws-1',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).toEqual({
      name: 'ext-ws',
      transport: 'sdk',
      replaced: false,
      shadowedSettings: false,
      toolCount: 4,
      originatorClientId: 'ws-1',
    });
    expect(registerSdkMcpClients).toHaveBeenCalledTimes(1);
    const [registeredNames, boundSender] = registerSdkMcpClients.mock
      .calls[0] as unknown as [
      readonly string[],
      (serverName: string, message: unknown) => Promise<unknown>,
    ];
    expect(registeredNames).toEqual(['ext-ws']);
    await boundSender('ext-ws', { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(sendSdkMcpMessage).toHaveBeenCalledExactlyOnceWith('s1', 'ext-ws', {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
    });

    expect(
      await sessionRemove({
        sessionId: 's1',
        name: 'ext-ws',
        originatorClientId: 'ws-1',
      }),
    ).toEqual({
      name: 'ext-ws',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'ws-1',
    });
    expect(unregisterSdkMcpClient).toHaveBeenCalledExactlyOnceWith('ext-ws');
    expect(emitSessionMcpChanged).toHaveBeenCalledTimes(2);
  });

  it.each(['blocked', 'shadowed'])(
    'reports the old SDK transport as gone when a replacement is %s',
    async (reason) => {
      const { sessionAdd, registerSdkMcpClients, unregisterSdkMcpClient } =
        setupSdkSession();
      const request = {
        sessionId: 's1',
        name: 'ext-ws',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      };
      await sessionAdd({ ...request, originatorClientId: 'ws-1' });
      registerSdkMcpClients.mockResolvedValueOnce({
        connectedServers: [],
        failedServers: [],
        blockedServers: reason === 'blocked' ? [request.name] : [],
      });
      await expect(
        sessionAdd({ ...request, originatorClientId: 'ws-2' }),
      ).rejects.toMatchObject({
        data: { errorKind: 'invalid_config', priorIntact: false },
      });
      expect(unregisterSdkMcpClient).toHaveBeenCalledWith(request.name);
    },
  );

  it.each(['blocked', 'shadowed', 'failed', 'thrown', 'restore failed'])(
    'reports a dynamic rollback only when the previous server was restored (%s)',
    async (mode) => {
      const { sessionAdd, addDynamicMcpServer, registerSdkMcpClients } =
        setupSdkSession();
      const server = { sessionId: 's1', name: 'local' };
      await sessionAdd({ ...server, config: { command: 'node' } });
      if (mode === 'restore failed') {
        addDynamicMcpServer.mockResolvedValueOnce({ ok: false });
      }
      if (mode === 'thrown') {
        registerSdkMcpClients.mockRejectedValueOnce(new Error('unavailable'));
      } else {
        registerSdkMcpClients.mockResolvedValueOnce({
          connectedServers: [],
          blockedServers: mode === 'blocked' ? [server.name] : [],
          failedServers: mode === 'failed' ? [server.name] : [],
        });
      }
      const result = sessionAdd({
        ...server,
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      });
      if (mode === 'restore failed') {
        await expect(result).rejects.toMatchObject({
          data: { errorKind: 'invalid_config', priorIntact: false },
        });
        await expect(result).rejects.not.toHaveProperty('data.restoredDynamic');
      } else {
        await expect(result).rejects.toMatchObject({
          data: {
            errorKind:
              mode === 'failed' || mode === 'thrown'
                ? 'mcp_server_spawn_failed'
                : 'invalid_config',
            restoredDynamic: true,
          },
        });
      }
      expect(addDynamicMcpServer).toHaveBeenLastCalledWith(
        's1',
        'local',
        expect.objectContaining({ command: 'node' }),
      );
    },
  );

  it('fans out workspace runtime-add/remove across live sessions and replays to new sessions', async () => {
    const live = new Set(['s1', 's2']);
    const configs = new Map<string, Config>([
      ['s1', fakeConfig({ cwd: '/work' }).config],
      ['s2', fakeConfig({ cwd: '/work' }).config],
      ['s3', fakeConfig({ cwd: '/work' }).config],
    ]);
    const addDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: {
        name,
        replaced: false,
        shadowedSettings: false,
        status: 'connected',
        toolCount: 1,
      },
    }));
    const removeDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: { name, removed: true, wasShadowingSettings: false },
    }));
    const emitSessionMcpChanged = vi.fn();

    const ctrl = createRuntimeMcpControl({
      isLive: (id) => live.has(id),
      getActiveSessionIds: () => [...live],
      getSessionConfig: (id) => configs.get(id),
      isTrustedParent: () => true,
      addDynamicMcpServer,
      removeDynamicMcpServer,
      emitSessionMcpChanged,
    });
    const map = new Map(ctrl.handlers());
    const wsAdd = map.get(SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd)!;
    const wsRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
    )!;

    expect(
      await wsAdd({
        name: 'dyn',
        originatorClientId: 'client-1',
        config: { httpUrl: 'https://mcp.example.com/http' },
      }),
    ).toEqual({
      name: 'dyn',
      transport: 'http',
      replaced: false,
      shadowedSettings: false,
      toolCount: 1,
      originatorClientId: 'client-1',
    });
    expect(addDynamicMcpServer).toHaveBeenCalledTimes(2);
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s1');
    expect(emitSessionMcpChanged).toHaveBeenCalledWith('s2');

    // Replay into a newly opened session s3
    live.add('s3');
    await ctrl.replayWorkspaceServersToSession('s3');
    expect(addDynamicMcpServer).toHaveBeenCalledWith('s3', 'dyn', {
      httpUrl: 'https://mcp.example.com/http',
    });

    // Fan out removal across all 3 live sessions
    expect(
      await wsRemove({
        name: 'dyn',
        originatorClientId: 'client-1',
      }),
    ).toEqual({
      name: 'dyn',
      removed: true,
      wasShadowingSettings: false,
      originatorClientId: 'client-1',
    });
    expect(removeDynamicMcpServer).toHaveBeenCalledTimes(3);

    // Second remove is idempotent
    removeDynamicMcpServer.mockResolvedValue({
      ok: true,
      response: { name: 'dyn', removed: false, wasShadowingSettings: false },
    });
    expect(
      await wsRemove({
        name: 'dyn',
        originatorClientId: 'client-1',
      }),
    ).toEqual({
      name: 'dyn',
      skipped: true,
      reason: 'not_present',
    });
  });

  it('isolates cwd-scoped workspace runtime-add from other workspaces and surfaces session ownership conflicts', async () => {
    const live = new Set(['sA']);
    const configs = new Map<string, Config>([
      ['sA', fakeConfig({ cwd: '/work-a' }).config],
      ['sB', fakeConfig({ cwd: '/work-b' }).config],
    ]);
    const addDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: {
        name,
        replaced: false,
        shadowedSettings: false,
        status: 'connected',
        toolCount: 1,
      },
    }));
    const ctrl = createRuntimeMcpControl({
      isLive: (id) => live.has(id),
      getActiveSessionIds: () => [...live],
      getSessionConfig: (id) => configs.get(id),
      isTrustedParent: () => false,
      addDynamicMcpServer,
      removeDynamicMcpServer: vi.fn(async () => ({
        ok: true,
        response: { removed: true },
      })),
      emitSessionMcpChanged: vi.fn(),
    });
    const map = new Map(ctrl.handlers());
    const sessionAdd = map.get(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd)!;
    const wsAdd = map.get(SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd)!;

    // Workspace B add does not fan out to session in Workspace A
    await wsAdd({
      cwd: '/work-b',
      name: 'only_b',
      originatorClientId: 'c1',
      config: { command: 'node', args: ['b.js'] },
    });
    expect(addDynamicMcpServer).not.toHaveBeenCalled();

    // Replay into a new session in Workspace B applies it
    live.add('sB');
    await ctrl.replayWorkspaceServersToSession('sB');
    expect(addDynamicMcpServer).toHaveBeenCalledWith('sB', 'only_b', {
      command: 'node',
      args: ['b.js'],
    });

    // Session-level server blocks workspace-level ifAbsent add with runtime_name_conflict
    await sessionAdd({
      sessionId: 'sA',
      name: 'owned_a',
      originatorClientId: 'c1',
      config: { command: 'node', args: ['a.js'] },
    });
    expect(
      await wsAdd({
        cwd: '/work-a',
        name: 'owned_a',
        originatorClientId: 'c2',
        config: {
          command: 'node',
          args: ['other.js'],
          [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]: true,
        },
      }),
    ).toEqual({
      name: 'owned_a',
      skipped: true,
      reason: 'runtime_name_conflict',
    });

    // Independent workspaces can use the same server name and remove independently
    expect(
      await wsAdd({
        cwd: '/work-a',
        name: 'shared_name',
        originatorClientId: 'c1',
        config: { type: 'http', url: 'https://a.example.com/mcp' },
      }),
    ).toMatchObject({
      name: 'shared_name',
      transport: 'http',
    });
    expect(addDynamicMcpServer).toHaveBeenCalledWith('sA', 'shared_name', {
      type: 'http',
      url: 'https://a.example.com/mcp',
    });
    expect(
      await wsAdd({
        cwd: '/work-b',
        name: 'shared_name',
        originatorClientId: 'c2',
        config: { type: 'http', url: 'https://b.example.com/mcp' },
      }),
    ).toMatchObject({
      name: 'shared_name',
      transport: 'http',
    });
    const wsRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
    )!;
    expect(
      await wsRemove({
        cwd: '/work-b',
        name: 'shared_name',
        originatorClientId: 'c2',
      }),
    ).toMatchObject({ name: 'shared_name', removed: true });
    // Workspace A entry still replays to new Workspace A sessions
    live.add('sA2');
    configs.set('sA2', fakeConfig({ cwd: '/work-a' }).config);
    await ctrl.replayWorkspaceServersToSession('sA2');
    expect(addDynamicMcpServer).toHaveBeenCalledWith('sA2', 'shared_name', {
      type: 'http',
      url: 'https://a.example.com/mcp',
    });
  });
});
