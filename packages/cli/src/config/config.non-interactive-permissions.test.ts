/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import type * as ServerConfig from '@qwen-code/qwen-code-core';
import { ToolNames } from '@qwen-code/qwen-code-core';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';
import { isWorkspaceTrusted } from './trustedFolders.js';

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
  };
});

vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
  getTrustFileDecisionBelowIdeRoot: vi.fn(() => undefined),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actualServer = await importOriginal<typeof ServerConfig>();
  return {
    ...actualServer,
    loadEnvironment: vi.fn(),
    loadServerHierarchicalMemory: vi.fn(
      (cwd: string, _dirs: unknown, _fileService: unknown, ext?: string[]) =>
        Promise.resolve({
          memoryContent: ext?.join(',') || '',
          fileCount: ext?.length || 0,
          contextFilePaths: ext || [],
          ruleCount: 0,
          conditionalRules: [],
          projectRoot: cwd || '/tmp',
        }),
    ),
    IdeClient: {
      getInstance: vi.fn().mockResolvedValue({
        getConnectionStatus: vi.fn(),
        initialize: vi.fn(),
        shutdown: vi.fn(),
      }),
    },
  };
});

describe('loadCliConfig non-interactive permission allowlists (#19760)', () => {
  const originalArgv = process.argv;
  const originalIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(os.homedir).mockReturnValue('/mock/home/user');
    vi.stubEnv('GEMINI_API_KEY', 'test-api-key');
    process.stdin.isTTY = false;
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.stdin.isTTY = originalIsTTY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps shell and write tools allowed in non-interactive default mode when allow rules use Bash/Write aliases', async () => {
    process.argv = ['node', 'script.js', '-p', 'test'];
    const argv = await parseArguments();
    const config = await loadCliConfig(
      {
        permissions: {
          allow: ['Bash(qwen review:*)', 'Write(./.qwen/**)'],
        },
      },
      argv,
      undefined,
      [],
    );
    expect(config.getPermissionsDeny()).not.toContain('run_shell_command');
    expect(config.getPermissionsDeny()).not.toContain('write_file');
    expect(config.getPermissionsDeny()).toContain('edit');
  });

  it('applies rule meta-categories for Edit allow rules while keeping Monitor denied for Bash allow rules in non-interactive default mode', async () => {
    process.argv = ['node', 'script.js', '-p', 'test'];
    const argv = await parseArguments();
    const editConfig = await loadCliConfig(
      {
        permissions: {
          allow: ['Edit(./.qwen/**)'],
        },
      },
      argv,
      undefined,
      [],
    );
    expect(editConfig.getPermissionsDeny()).not.toContain('write_file');
    expect(editConfig.getPermissionsDeny()).not.toContain('edit');
    expect(editConfig.getPermissionsDeny()).toContain('run_shell_command');

    const bashConfig = await loadCliConfig(
      {
        permissions: {
          allow: ['Bash(git *)'],
        },
      },
      argv,
      undefined,
      [],
    );
    expect(bashConfig.getPermissionsDeny()).not.toContain('run_shell_command');
    expect(bashConfig.getPermissionsDeny()).toContain('monitor');
  });

  it('keeps Monitor disabled in one-shot YOLO when allow rules only cover Bash', async () => {
    process.argv = ['node', 'script.js', '--yolo', '-p', 'test'];
    const argv = await parseArguments();
    const config = await loadCliConfig(
      { permissions: { allow: ['Bash(git *)'] } },
      argv,
      undefined,
      [],
    );

    expect(config.getDisabledTools().has(ToolNames.MONITOR)).toBe(true);
    expect(config.getPermissionsDeny()).not.toContain(ToolNames.MONITOR);
  });

  it('rejects malformed Shell allow rules with unbalanced parentheses before startup allow matching', async () => {
    process.argv = ['node', 'script.js', '-p', 'test'];
    const argv = await parseArguments();
    const config = await loadCliConfig(
      {
        permissions: {
          allow: ['Shell(git *'],
        },
      },
      argv,
      undefined,
      [],
    );

    expect(config.getPermissionsDeny()).toContain('run_shell_command');
  });

  it('ignores non-string or blank entries in permissions.allow without throwing', async () => {
    process.argv = ['node', 'script.js', '-p', 'test'];
    const argv = await parseArguments();
    const configWithValid = await loadCliConfig(
      {
        permissions: {
          allow: [null, 'Bash(git *)'] as unknown as string[],
        },
      },
      argv,
      undefined,
      [],
    );
    expect(configWithValid.getPermissionsDeny()).not.toContain(
      'run_shell_command',
    );

    const configOnlyNull = await loadCliConfig(
      {
        permissions: {
          allow: [null] as unknown as string[],
        },
      },
      argv,
      undefined,
      [],
    );
    expect(configOnlyNull.getPermissionsDeny()).toContain('run_shell_command');
  });
});
