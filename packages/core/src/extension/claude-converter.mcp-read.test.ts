/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as noFollow from '../utils/no-follow-open.js';
import { inspectMod } from '../mods/inspect.js';
import {
  convertClaudePluginPackage,
  convertClaudePluginStandalone,
} from './claude-converter.js';

describe('Claude MCP file read errors', () => {
  let root: string;
  const convertedDirs: string[] = [];

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-claude-mcp-')),
    );
    await fs.mkdir(path.join(root, '.claude-plugin'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      [root, ...convertedDirs.splice(0)].map((directory) =>
        fs.rm(directory, { recursive: true, force: true }),
      ),
    );
  });

  it.each([
    'standalone explicit',
    'standalone default',
    'marketplace explicit',
  ])('reports an identity error for a %s file', async (entry) => {
    const isDefault = entry === 'standalone default';
    const marketplace = entry === 'marketplace explicit';
    const name = 'example';
    const version = '1.0.0';
    const relativeFile = isDefault ? '.mcp.json' : 'servers.json';
    const mcpFile = path.join(root, relativeFile);
    const mcpServers = { fixture: { command: 'fixture' } };
    await fs.writeFile(
      mcpFile,
      JSON.stringify(isDefault ? { mcpServers } : mcpServers),
    );
    const manifest = {
      name,
      version,
      ...(!isDefault && { mcpServers: relativeFile }),
    };
    if (marketplace) {
      await fs.writeFile(
        path.join(root, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          name,
          owner: { name: 'Example' },
          plugins: [{ ...manifest, source: './' }],
        }),
      );
    } else {
      await fs.writeFile(
        path.join(root, '.claude-plugin', 'plugin.json'),
        JSON.stringify(manifest),
      );
    }
    const error = Object.assign(
      new Error('Cannot verify this file’s identity'),
      {
        code: noFollow.UNVERIFIABLE_IDENTITY_CODE,
      },
    );
    const open = noFollow.openNoFollow;
    vi.spyOn(noFollow, 'openNoFollow').mockImplementation((file, options) =>
      file === mcpFile ? Promise.reject(error) : open(file, options),
    );
    const conversion = marketplace
      ? convertClaudePluginPackage(root, name)
      : convertClaudePluginStandalone(root);
    await expect(
      conversion.then((result) => {
        convertedDirs.push(result.convertedDir);
        return result;
      }),
    ).rejects.toBe(error);
    if (!marketplace) {
      await expect(inspectMod(root)).rejects.toBe(error);
    }
  });
});
