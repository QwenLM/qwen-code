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
  'oauth',
  'authProviderType',
  'targetAudience',
  'targetServiceAccount',
  'versionNegotiation',
  'appResourceMaxBytes',
  'appResourceTimeoutMs',
  'extensionName',
  'extensionArtifactRevision',
  'agentPluginV1',
]);

export function mcpConfigNeedsCheckout(
  server: MCPServerConfig | undefined,
): boolean {
  if (!server) return true;
  if (server.type === 'sdk') return false;
  const endpoint = server.httpUrl ?? server.url;
  if (
    Object.entries(server).some(
      ([key, value]) =>
        value !== undefined && !key.startsWith('__') && !REMOTE_FIELDS.has(key),
    ) ||
    (server.httpUrl !== undefined && server.url !== undefined)
  ) {
    return true;
  }
  return (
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
