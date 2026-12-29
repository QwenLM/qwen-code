/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';

import { glob } from 'glob';

import type { MCPServerConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { assertMcpServerEntriesArePresent } from './extension-mcp-config.js';

const debugLogger = createDebugLogger('EXTENSIONS');

export function ensureLeadingAndTrailingSlash(dirPath: string): string {
  let result = dirPath.replace(/\\/g, '/');
  if (result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result.charAt(result.length - 1) !== '/') {
    result = result + '/';
  }
  return result;
}

export function filterMcpConfig(original: MCPServerConfig): MCPServerConfig {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { trust, ...rest } = original;
  return Object.freeze(rest);
}

export function filterExtensionMcpServers(
  mcpServers: Record<string, MCPServerConfig> | undefined,
  options?: { nullPrototype?: boolean },
): Record<string, MCPServerConfig> | undefined {
  if (!mcpServers) {
    return undefined;
  }
  assertMcpServerEntriesArePresent(mcpServers);
  const filtered: Record<string, MCPServerConfig> = options?.nullPrototype
    ? (Object.create(null) as Record<string, MCPServerConfig>)
    : {};
  for (const [name, spec] of Object.entries(mcpServers)) {
    Object.defineProperty(filtered, name, {
      value: filterMcpConfig(spec),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return filtered;
}

export async function loadCommandsFromDir(dir: string): Promise<string[]> {
  const globOptions = {
    nodir: true,
    dot: true,
    follow: true,
  };

  try {
    const allFiles = await glob('**/*.{md,toml}', {
      ...globOptions,
      cwd: dir,
    });

    const commandNames = allFiles.map((file) => {
      const ext = path.extname(file);
      const relativePath = file.substring(0, file.length - ext.length);
      const commandName = relativePath
        .split(/[/\\]/)
        .map((segment) => segment.replaceAll(':', '_'))
        .join(':');

      return commandName;
    });

    return commandNames;
  } catch (error) {
    const isEnoent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const isAbortError = error instanceof Error && error.name === 'AbortError';
    if (!isEnoent && !isAbortError) {
      debugLogger.error(`Error loading commands from ${dir}:`, error);
    }
    return [];
  }
}
