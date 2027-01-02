/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import type * as ServerConfig from '@qwen-code/qwen-code-core';
import { loadCliConfig } from './config.js';
import { parseArguments } from './parse-arguments.js';
import type { Settings } from './settings.js';

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
  getTrustFileDecisionBelowIdeRoot: vi.fn(() => undefined),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = vi.fn(() => '/mock/home/user');
  return {
    ...actual,
    homedir,
    default: {
      ...actual,
      homedir,
    },
  };
});

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual = await importOriginal<typeof ServerConfig>();
  return {
    ...actual,
    loadEnvironment: vi.fn(),
    loadOutputStyleCatalog: vi.fn(),
    loadServerHierarchicalMemory: vi.fn((cwd?: string) =>
      Promise.resolve({
        memoryContent: '',
        fileCount: 0,
        contextFilePaths: [],
        ruleCount: 0,
        conditionalRules: [],
        projectRoot: cwd || '/tmp',
      }),
    ),
  };
});

describe('loadCliConfig todosDirectory', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    process.argv = ['node', 'script.js'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.restoreAllMocks();
  });

  it('should resolve relative todosDirectory against cwd', async () => {
    const argv = await parseArguments();
    const cwd = path.resolve('workspace', 'my-project');
    const settings: Settings = {
      todosDirectory: './project-todos',
    };

    const config = await loadCliConfig(settings, argv, cwd);

    expect(config.getTodosDir()).toBe(path.join(cwd, 'project-todos'));
  });

  it('should reject todosDirectory values outside cwd', async () => {
    const argv = await parseArguments();
    const cwd = path.resolve('workspace', 'my-project');
    const settings: Settings = {
      todosDirectory: '../todos',
    };

    await expect(loadCliConfig(settings, argv, cwd)).rejects.toThrow(
      'todosDirectory must resolve within the project root',
    );
  });
});
