/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  expandMcpEnvVars,
  getMcpProcessEnvironment,
  getPluginEnvironment,
  McpManager,
  type MCPServerConfig,
  type McpServerKey,
} from '@qwen-code/core';
import { mcpEndpointId } from '@qwen-code/settings/config/mcp-endpoint.js';

export function workspaceMcpEndpointId(config?: MCPServerConfig) {
  const url = config?.httpUrl ?? config?.url;
  if (!config || !url) return undefined;
  return mcpEndpointId({
    url: expandMcpEnvVars(url, {
      ...getMcpProcessEnvironment(config),
      ...getPluginEnvironment(config.plugin),
    }),
  });
}

interface DaemonRestartRequest {
  readonly action: 'restart' | 'inspect';
  endpointId?: string;
}

export class WorkspaceMcpPool extends McpManager {
  private readonly daemonRestart =
    new AsyncLocalStorage<DaemonRestartRequest>();

  async withDaemonRestartTarget<T>(
    action: DaemonRestartRequest['action'],
    resolveServer: () => Promise<T>,
  ): Promise<{ result: T; endpointId?: string }> {
    const request: DaemonRestartRequest = { action };
    const result = await this.daemonRestart.run(request, resolveServer);
    return { result, endpointId: request.endpointId };
  }

  override async reconnect(
    key: McpServerKey,
    allowAuthentication?: boolean,
  ): Promise<void> {
    const request = this.daemonRestart.getStore();
    if (!request) return super.reconnect(key, allowAuthentication);

    // Harness resolves the daemon server ID here, including the workspace and
    // plugin registration. Its display summary cannot identify the connection.
    const previous = this.getClient(key);
    const endpointId = workspaceMcpEndpointId(previous?.getServerConfig());
    if (request.action === 'restart') {
      await this.daemonRestart.exit(() =>
        super.reconnect(key, allowAuthentication),
      );
    }
    if (this.getClient(key) === previous) request.endpointId = endpointId;
  }
}
