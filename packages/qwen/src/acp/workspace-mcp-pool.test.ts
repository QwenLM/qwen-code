/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createDefaultMcpConnectorMap,
  MCP_PROCESS_ENV,
  McpManager,
  mcpServerKey,
  type McpClient,
  type ResourceService,
} from '@qwen-code/core';
import { mcpEndpointId } from '@qwen-code/settings/config/mcp-endpoint.js';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceMcpPool } from './workspace-mcp-pool.js';

afterEach(() => vi.restoreAllMocks());

it('uses the exact daemon registration for overlapping inspections and reconnects', async () => {
  const pool = new WorkspaceMcpPool(
    {} as ResourceService,
    createDefaultMcpConnectorMap(),
    'test',
    false,
    {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: false,
    },
  );
  const settingsKey = mcpServerKey('file:project', 'docs');
  const pluginKey = mcpServerKey('plugin:example@local~plugin-config', 'docs');
  const clients = new Map([
    [
      settingsKey,
      {
        getServerConfig: () => ({
          httpUrl: '${MCP_SERVER_URL}',
          [MCP_PROCESS_ENV]: () => ({
            MCP_SERVER_URL: 'https://settings.example/mcp',
          }),
        }),
      } as McpClient,
    ],
    [
      pluginKey,
      {
        getServerConfig: () => ({
          url: 'https://plugin.example/sse?plugin=${CLAUDE_PLUGIN_ROOT}',
          plugin: {
            id: 'example@local',
            name: 'example',
            path: '/plugins/example',
          },
        }),
      } as McpClient,
    ],
  ]);
  const reconnect = vi
    .spyOn(McpManager.prototype, 'reconnect')
    .mockResolvedValue();
  vi.spyOn(pool, 'getClient').mockImplementation((key) => clients.get(key));
  const inspectReady = Promise.withResolvers<void>();

  const status = pool.withDaemonRestartTarget('inspect', async () => {
    await inspectReady.promise;
    await pool.reconnect(settingsKey, false);
    return 'connecting';
  });
  const restarted = pool.withDaemonRestartTarget('restart', async () => {
    await pool.reconnect(pluginKey, false);
    return 'connected';
  });
  inspectReady.resolve();

  await expect(status).resolves.toEqual({
    result: 'connecting',
    endpointId: mcpEndpointId({ url: 'https://settings.example/mcp' }),
  });
  await expect(restarted).resolves.toEqual({
    result: 'connected',
    endpointId: mcpEndpointId({
      url: 'https://plugin.example/sse?plugin=/plugins/example',
    }),
  });
  expect(reconnect).toHaveBeenCalledExactlyOnceWith(pluginKey, false);
});
