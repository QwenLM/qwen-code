/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from './mcp-server-config.js';

const REMOTE_FIELDS = new Set([
  'url',
  'httpUrl',
  'headers',
  'timeout',
  'discoveryTimeoutMs',
  'trust',
  'description',
  'includeTools',
  'excludeTools',
  'scope',
  'alwaysLoadTools',
]);

export function mcpConfigNeedsCheckout(
  server: MCPServerConfig | undefined,
): boolean {
  if (
    !server ||
    Object.entries(server).some(
      ([key, value]) => value !== undefined && !REMOTE_FIELDS.has(key),
    )
  ) {
    return true;
  }
  const endpoint = server.httpUrl ?? server.url;
  return (
    (server.httpUrl !== undefined && server.url !== undefined) ||
    typeof endpoint !== 'string' ||
    !/^https?:\/\//.test(endpoint) ||
    !URL.canParse(endpoint)
  );
}

export function mcpServersNeedCheckout(
  servers: Record<string, MCPServerConfig> | undefined,
): boolean {
  return Object.values(servers ?? {}).some((server) =>
    mcpConfigNeedsCheckout(server),
  );
}
