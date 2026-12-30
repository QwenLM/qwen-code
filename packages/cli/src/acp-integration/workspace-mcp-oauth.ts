/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  MCPServerConfig,
} from '@qwen-code/qwen-code-core/config/config.js';
import { resolveProjectMcpServerEnvVars } from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';
import { loadMcpApprovals } from '../config/mcpApprovals.js';

export function resolveWorkspaceMcpOAuthUrls(
  config: Config,
  serverName: string,
  server: MCPServerConfig,
): { url: string | undefined; template: string | undefined } {
  const authServer =
    server.scope === 'project' &&
    !config.isMcpServerDisabled(serverName) &&
    config.isTrustedFolder() &&
    loadMcpApprovals().getState(config.getWorkingDir(), serverName, server) ===
      'approved'
      ? resolveProjectMcpServerEnvVars(server)
      : server;
  const configuredUrl = server.httpUrl || server.url;
  const url = authServer.httpUrl || authServer.url;
  return { url, template: url === configuredUrl ? undefined : configuredUrl };
}
