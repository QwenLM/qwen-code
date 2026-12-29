/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { isPathWithin } from './agent-plugins-v1/paths.js';

const debugLogger = createDebugLogger('CLAUDE_CONVERTER');

export function assertMcpServerEntriesArePresent(servers: unknown): void {
  if (!servers || typeof servers !== 'object') return;
  const missing = Object.entries(servers).find(([, server]) => server == null);
  if (missing) {
    throw new Error(
      `Invalid MCP server configuration for "${stripAnsiAndControl(missing[0])}": expected a server object.`,
    );
  }
}

export async function readClaudeMcpConfig(
  root: string,
  configured: unknown,
  useDefaultFile: boolean,
): Promise<{ declaration: unknown; servers: unknown }> {
  const readJson = async (relative: string): Promise<unknown> => {
    const candidate = path.resolve(root, relative);
    try {
      if (path.isAbsolute(relative) || !isPathWithin(root, candidate)) {
        debugLogger.warn(
          `Ignoring MCP servers file outside the plugin: ${candidate}`,
        );
        return undefined;
      }
      const entry = await realpath(candidate);
      if (!isPathWithin(await realpath(root), entry)) {
        debugLogger.warn(
          `Ignoring MCP servers file outside the plugin: ${candidate}`,
        );
        return undefined;
      }
      const handle = await openNoFollow(entry, { nonBlocking: true });
      try {
        if (!(await handle.stat()).isFile()) return undefined;
        return JSON.parse(await handle.readFile('utf-8')) as unknown;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isUnverifiableIdentityError(error)) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      debugLogger.warn(
        `Failed to read MCP servers file ${candidate}: ${getErrorMessage(error)}`,
      );
      return undefined;
    }
  };

  let declaration = configured;
  if (useDefaultFile && !declaration) {
    const parsed = (await readJson('.mcp.json')) as { mcpServers?: unknown };
    const map = parsed?.mcpServers;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      declaration = map;
    } else if (parsed !== undefined) {
      debugLogger.warn(
        `.mcp.json at ${path.join(root, '.mcp.json')} has no valid "mcpServers" object; skipping.`,
      );
    }
  }

  const servers =
    typeof declaration === 'string' && declaration
      ? await readJson(declaration)
      : declaration;
  return {
    declaration,
    servers: servers === undefined ? declaration : servers,
  };
}
