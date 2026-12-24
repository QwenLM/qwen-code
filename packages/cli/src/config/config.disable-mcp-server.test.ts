/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';

describe('loadCliConfig with --disable-mcp-server', () => {
  const originalArgv = process.argv;
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-disable-mcp-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('QWEN_HOME', path.join(root, '.qwen'));
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const baseSettings: Settings = {
    mcpServers: {
      server1: { url: 'http://localhost:8080' },
      server2: { url: 'http://localhost:8081' },
      server3: { url: 'http://localhost:8082' },
    },
  };

  it('should keep only the de-duplicated flag names on Config for runtime recomputes', async () => {
    process.argv = [
      'node',
      'script.js',
      '--disable-mcp-server',
      'server2, server1',
      '--disable-mcp-server',
      'server2',
    ];
    const argv = await parseArguments();
    const settings: Settings = {
      ...baseSettings,
      mcp: { excluded: ['server3'] },
    };
    const config = await loadCliConfig(settings, argv, root, []);
    // The flag only, not the settings-derived `mcp.excluded` entry.
    expect(config.getCliExcludedMcpServerNames()).toEqual([
      'server2',
      'server1',
    ]);
  });

  it('should leave getCliExcludedMcpServerNames undefined when the flag is absent', async () => {
    process.argv = ['node', 'script.js'];
    const argv = await parseArguments();
    const config = await loadCliConfig(baseSettings, argv, root, []);
    expect(config.getCliExcludedMcpServerNames()).toBeUndefined();
  });

  it('should not swallow a trailing positional prompt as a server name', async () => {
    process.argv = [
      'node',
      'script.js',
      '--disable-mcp-server',
      'server1',
      'do the thing',
    ];
    const argv = await parseArguments();
    expect(argv.disableMcpServer).toEqual(['server1']);
    expect(argv.query).toBe('do the thing');
  });
});
