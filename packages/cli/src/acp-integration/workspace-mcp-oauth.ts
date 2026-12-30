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

export function resolveWorkspaceMcpOAuthUrl(
  config: Config,
  serverName: string,
  server: MCPServerConfig,
): string | undefined {
  const authServer =
    server.scope === 'project' &&
    !config.isMcpServerDisabled(serverName) &&
    config.isTrustedFolder() &&
    loadMcpApprovals().getState(config.getWorkingDir(), serverName, server) ===
      'approved'
      ? resolveProjectMcpServerEnvVars(server)
      : server;
  return authServer.httpUrl || authServer.url;
}
