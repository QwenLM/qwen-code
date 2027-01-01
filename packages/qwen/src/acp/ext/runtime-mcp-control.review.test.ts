/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { MCPServerStatus, type Config } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_MCP_OVER_WS_CONFIG_FLAG,
  createRuntimeMcpControl,
  isValidRuntimeMcpServerName,
  type RuntimeMcpControlHost,
} from './runtime-mcp-control.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeConfig(options?: {
  cwd?: string;
  sdkRegister?: (names: readonly string[]) => Promise<{
    connectedServers: string[];
    failedServers: string[];
    blockedServers: string[];
  }>;
  toolCount?: number;
}) {
  const registerSdkMcpClients = vi.fn(
    options?.sdkRegister ??
      (async (names: readonly string[]) => ({
        connectedServers: [...names],
        failedServers: [],
        blockedServers: [],
      })),
  );
  const unregisterSdkMcpClient = vi.fn(async () => {});
  const mcpManager = {
    registerSdkMcpClients,
    unregisterSdkMcpClient,
    getClientByName: () => ({
      getDiscoveredTools: () =>
        Array.from({ length: options?.toolCount ?? 1 }, () => ({})),
    }),
  };
  const config = {
    getSessionArtifactProjectRoot: () => options?.cwd ?? '/work',
    getTargetDir: () => options?.cwd ?? '/work',
    getWorkingDir: () => options?.cwd ?? '/work',
    getDiskMcpServers: () => ({}),
    getSessionMcpManager: () => mcpManager,
  } as unknown as Config;
  return { config, registerSdkMcpClients, unregisterSdkMcpClient };
}

describe('runtime MCP control review regressions', () => {
  it('rejects server names whose normalized segment collides with another name (R1-28)', () => {
    expect(isValidRuntimeMcpServerName('channel_loop')).toBe(true);
    expect(isValidRuntimeMcpServerName('my-server_1')).toBe(true);
    expect(isValidRuntimeMcpServerName('_safe')).toBe(false);
    expect(isValidRuntimeMcpServerName('safe_')).toBe(false);
    expect(isValidRuntimeMcpServerName('sa__fe')).toBe(false);
  });

  it('normalizes bare url, streamable-http, and ws tcp configs and rejects non-ws tcp (R1-13)', async () => {
    const { config } = fakeConfig();
    const addDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: { name, status: 'connected', toolCount: 1 },
    }));
    const ctrl = createRuntimeMcpControl({
      isLive: () => true,
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => config,
      isTrustedParent: () => true,
      addDynamicMcpServer,
      removeDynamicMcpServer: vi.fn(async () => ({
        ok: true,
        response: { removed: true },
      })),
      emitSessionMcpChanged: vi.fn(),
    });
    const sessionAdd = new Map(ctrl.handlers()).get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
    )!;

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'legacy-sse',
        config: { url: 'https://legacy.example/sse' },
      }),
    ).resolves.toMatchObject({ transport: 'sse' });
    expect(addDynamicMcpServer).toHaveBeenCalledWith('s1', 'legacy-sse', {
      url: 'https://legacy.example/sse',
      type: 'sse',
    });

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'stream-http',
        config: { type: 'streamable-http', url: 'https://api.example/mcp' },
      }),
    ).resolves.toMatchObject({ transport: 'http' });
    expect(addDynamicMcpServer).toHaveBeenCalledWith('s1', 'stream-http', {
      type: 'http',
      url: 'https://api.example/mcp',
    });

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'ws-srv',
        config: { tcp: 'wss://ws.example/mcp' },
      }),
    ).resolves.toMatchObject({ transport: 'websocket' });
    expect(addDynamicMcpServer).toHaveBeenCalledWith('s1', 'ws-srv', {
      type: 'ws',
      url: 'wss://ws.example/mcp',
    });

    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'raw-tcp',
        config: { tcp: '127.0.0.1:9000' },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'invalid_config', serverName: 'raw-tcp' },
    });
  });

  it('detects settings.local.json and daemon plugin servers for shadowedSettings with no live sessions (R1-6)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'qwen-rt-shadow-'));
    tempDirs.push(root);
    const userSettingsPath = path.join(root, 'user.json');
    const workspaceCwd = path.join(root, 'ws');
    await mkdir(path.join(workspaceCwd, '.qwen'), { recursive: true });
    const workspaceLocalSettingsPath = path.join(
      workspaceCwd,
      '.qwen',
      'settings.local.json',
    );
    await writeFile(
      workspaceLocalSettingsPath,
      JSON.stringify({
        mcpServers: { localSrv: { command: 'node', args: ['l.js'] } },
      }),
      'utf8',
    );

    const ctrl = createRuntimeMcpControl({
      isLive: () => false,
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      isTrustedParent: () => true,
      addDynamicMcpServer: vi.fn(),
      removeDynamicMcpServer: vi.fn(),
      listDaemonMcpServers: async () => ({
        servers: [
          {
            serverId: 'plugin:plugSrv',
            configKey: 'plugSrv',
            source: 'plugin',
            writable: false,
            transport: 'stdio',
            config: { command: 'node' },
            enabled: true,
            status: MCPServerStatus.CONNECTED,
            hasCredentials: false,
          },
        ],
      }),
      emitSessionMcpChanged: vi.fn(),
      getUserSettingsPath: () => userSettingsPath,
      getWorkspaceLocalSettingsPath: () => workspaceLocalSettingsPath,
    });
    const wsAdd = new Map(ctrl.handlers()).get(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
    )!;

    expect(
      await wsAdd({
        cwd: workspaceCwd,
        name: 'localSrv',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).toMatchObject({ name: 'localSrv', shadowedSettings: true });

    expect(
      await wsAdd({
        cwd: workspaceCwd,
        name: 'plugSrv',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).toMatchObject({ name: 'plugSrv', shadowedSettings: true });
  });

  it('cleans up old dynamic server when replaced by SDK, handles SDK failures/managed-shadow, and restores prior servers on failed replacement (R1-7, R1-8, R1-9, R1-14, R1-22, R1-25, R1-30)', async () => {
    let sdkBehavior: 'ok' | 'fail' | 'shadowed' = 'ok';
    const { config, registerSdkMcpClients, unregisterSdkMcpClient } =
      fakeConfig({
        sdkRegister: async (names) => {
          if (sdkBehavior === 'fail') {
            return {
              connectedServers: [],
              failedServers: [...names],
              blockedServers: [],
            };
          }
          if (sdkBehavior === 'shadowed') {
            return {
              connectedServers: [],
              failedServers: [],
              blockedServers: [],
            };
          }
          return {
            connectedServers: [...names],
            failedServers: [],
            blockedServers: [],
          };
        },
      });
    let dynamicBehavior: 'ok' | 'blocked' | 'disconnected' = 'ok';
    const addDynamicMcpServer = vi.fn(
      async (_sid: string, name: string, cfg: unknown) => {
        if (dynamicBehavior === 'blocked') {
          return {
            ok: true,
            response: {
              name,
              status: 'blocked',
              error: 'Blocked by policy',
            },
          };
        }
        if (
          dynamicBehavior === 'disconnected' &&
          (cfg as { command?: string }).command === 'bad-bin'
        ) {
          return {
            ok: true,
            response: {
              name,
              status: 'disconnected',
              error: 'ENOENT',
            },
          };
        }
        return {
          ok: true,
          response: { name, status: 'connected', toolCount: 2 },
        };
      },
    );
    const removeDynamicMcpServer = vi.fn(async (_sid, name) => ({
      ok: true,
      response: { name, removed: true, wasShadowingSettings: false },
    }));
    const emitSessionMcpChanged = vi.fn();

    const ctrl = createRuntimeMcpControl({
      isLive: () => true,
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => config,
      isTrustedParent: () => true,
      addDynamicMcpServer,
      removeDynamicMcpServer,
      sendSdkMcpMessage: vi.fn(),
      emitSessionMcpChanged,
    });
    const map = new Map(ctrl.handlers());
    const sessionAdd = map.get(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd)!;
    const sessionRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
    )!;

    // R1-7: stdio -> SDK removes old dynamic server first
    await sessionAdd({
      sessionId: 's1',
      name: 'morph',
      originatorClientId: 'c1',
      config: { command: 'node', args: ['a.js'] },
    });
    await sessionAdd({
      sessionId: 's1',
      name: 'morph',
      originatorClientId: 'c1',
      config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
    });
    expect(removeDynamicMcpServer).toHaveBeenCalledWith('s1', 'morph');

    // R1-14: SDK -> failed non-SDK restores previous SDK client
    dynamicBehavior = 'disconnected';
    registerSdkMcpClients.mockClear();
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'morph',
        originatorClientId: 'c1',
        config: { command: 'bad-bin' },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'mcp_server_spawn_failed' },
    });
    expect(registerSdkMcpClients).toHaveBeenCalledTimes(1);

    // R1-8: failed SDK re-add clears stale map entry and emits mcp-changed
    const emitsBefore = emitSessionMcpChanged.mock.calls.length;
    sdkBehavior = 'fail';
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'morph',
        originatorClientId: 'c1',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'mcp_server_spawn_failed' },
    });
    expect(emitSessionMcpChanged.mock.calls.length).toBe(emitsBefore + 1);
    removeDynamicMcpServer.mockResolvedValueOnce({
      ok: true,
      response: { name: 'morph', removed: false, wasShadowingSettings: false },
    });
    expect(
      await sessionRemove({
        sessionId: 's1',
        name: 'morph',
        originatorClientId: 'c1',
      }),
    ).toEqual({ name: 'morph', skipped: true, reason: 'not_present' });

    // R1-22: managed-shadowed SDK add (empty lists) rejects as invalid_config
    sdkBehavior = 'shadowed';
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'managed-srv',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'invalid_config', serverName: 'managed-srv' },
    });
    expect(unregisterSdkMcpClient).toHaveBeenCalledWith('managed-srv');

    // R1-9: policy-blocked dynamic add rolls back and throws invalid_config
    dynamicBehavior = 'blocked';
    removeDynamicMcpServer.mockClear();
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'blocked-srv',
        config: { command: 'node', args: ['b.js'] },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'invalid_config', serverName: 'blocked-srv' },
    });
    expect(removeDynamicMcpServer).toHaveBeenCalledWith('s1', 'blocked-srv');

    // R1-25 & R1-30: failed non-SDK re-add over connected non-SDK server restores previous config without removing
    dynamicBehavior = 'ok';
    await sessionAdd({
      sessionId: 's1',
      name: 'steady',
      originatorClientId: 'c1',
      config: { command: 'node', args: ['good.js'] },
    });
    dynamicBehavior = 'disconnected';
    addDynamicMcpServer.mockClear();
    removeDynamicMcpServer.mockClear();
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'steady',
        originatorClientId: 'c1',
        config: { command: 'bad-bin' },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'mcp_server_spawn_failed' },
    });
    expect(removeDynamicMcpServer).not.toHaveBeenCalledWith('s1', 'steady');
    expect(addDynamicMcpServer).toHaveBeenLastCalledWith('s1', 'steady', {
      command: 'node',
      args: ['good.js'],
    });
  });

  it('protects firstParty servers from non-first-party replace/remove and keeps workspace bucket on failed remove (R1-15, R1-29)', async () => {
    const { config, unregisterSdkMcpClient } = fakeConfig();
    let failRemove = true;
    const removeDynamicMcpServer = vi.fn(async () =>
      failRemove
        ? { ok: false, error: 'remove failed' }
        : { ok: true, response: { removed: true } },
    );
    const host: RuntimeMcpControlHost = {
      isLive: () => true,
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => config,
      isTrustedParent: () => true,
      addDynamicMcpServer: vi.fn(async (_sid, name) => ({
        ok: true,
        response: { name, status: 'connected', toolCount: 1 },
      })),
      removeDynamicMcpServer,
      sendSdkMcpMessage: vi.fn(),
      emitSessionMcpChanged: vi.fn(),
    };
    const ctrl = createRuntimeMcpControl(host);
    const map = new Map(ctrl.handlers());
    const sessionAdd = map.get(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd)!;
    const sessionRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
    )!;
    const wsAdd = map.get(SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd)!;
    const wsRemove = map.get(
      SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
    )!;

    // R1-29: firstParty SDK server cannot be replaced or removed without firstParty:true
    await sessionAdd({
      sessionId: 's1',
      name: 'channel_loop',
      originatorClientId: 'channel-worker',
      firstParty: true,
      config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
    });
    await expect(
      sessionAdd({
        sessionId: 's1',
        name: 'channel_loop',
        originatorClientId: 'browser-client',
        config: { [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true },
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'invalid_config', serverName: 'channel_loop' },
    });
    expect(
      await sessionRemove({
        sessionId: 's1',
        name: 'channel_loop',
        originatorClientId: 'browser-client',
      }),
    ).toEqual({
      name: 'channel_loop',
      skipped: true,
      reason: 'not_present',
    });
    expect(unregisterSdkMcpClient).not.toHaveBeenCalled();

    // R1-15: workspace remove keeps bucket entry when per-session removal fails so retry succeeds
    await wsAdd({
      cwd: '/work',
      name: 'retry-srv',
      originatorClientId: 'c1',
      config: { command: 'node', args: ['r.js'] },
    });
    await expect(
      wsRemove({
        cwd: '/work',
        name: 'retry-srv',
        originatorClientId: 'c1',
      }),
    ).rejects.toThrow(/remove failed/);
    failRemove = false;
    expect(
      await wsRemove({
        cwd: '/work',
        name: 'retry-srv',
        originatorClientId: 'c1',
      }),
    ).toMatchObject({ name: 'retry-srv', removed: true });
  });
});
