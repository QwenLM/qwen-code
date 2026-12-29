/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { MCPServerConfig } from '../config/config.js';
import { getErrorMessage } from '../utils/errors.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { QODER_PLUGIN_MANIFEST } from './variables.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkServerEntries(
  servers: Record<string, unknown>,
  configPath: string,
): Record<string, MCPServerConfig> {
  if (Object.values(servers).some((server) => !isRecord(server))) {
    throw new Error(
      `Invalid Qoder MCP configuration at ${configPath}: server entries must be JSON objects`,
    );
  }
  return servers as Record<string, MCPServerConfig>;
}

export async function readQoderMcpServers(
  extensionDir: string,
  configured: unknown,
  readFile: (relativePath: string) => Promise<string | undefined>,
): Promise<Record<string, MCPServerConfig> | undefined> {
  if (configured != null && typeof configured !== 'string') {
    if (!isRecord(configured)) {
      throw new Error('Qoder plugin mcpServers must be an object or file path');
    }
    return checkServerEntries(
      configured,
      stripAnsiAndControl(path.join(extensionDir, QODER_PLUGIN_MANIFEST)),
    );
  }

  const relativePath = configured ?? '.mcp.json';
  const configPath = stripAnsiAndControl(
    path.resolve(extensionDir, relativePath),
  );
  let parsed: unknown;
  try {
    const content = await readFile(relativePath);
    if (content === undefined) return undefined;
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    throw new Error(
      stripAnsiAndControl(
        `Invalid Qoder MCP configuration at ${configPath}: ${getErrorMessage(error)}`,
      ),
    );
  }

  if (!isRecord(parsed)) {
    throw new Error(
      `Invalid Qoder MCP configuration at ${configPath}: expected a JSON object`,
    );
  }
  // The default file requires a wrapper. An explicit path can name a server map.
  const servers = Object.hasOwn(parsed, 'mcpServers')
    ? parsed['mcpServers']
    : configured == null
      ? undefined
      : parsed;
  if (!isRecord(servers)) {
    throw new Error(
      `Invalid Qoder MCP configuration at ${configPath}: expected an "mcpServers" object`,
    );
  }
  return checkServerEntries(servers, configPath);
}
