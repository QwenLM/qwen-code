/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Storage,
  getAutoMemoryDir,
  getConfigHomeDir,
  resolveConfigDirectoryNames,
} from '@qwen-code/core';
import { qwenServeHost, resolveHarnessConfigHomeDir } from './serve-host.js';

describe('qwenServeHost.resolveMemoryImportTarget', () => {
  let root: string;
  let projectDir: string;
  let workspaceConfigDir: string;
  let workspaceCliHome: string;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-host-mem-')),
    );
    projectDir = path.join(root, 'project');
    workspaceConfigDir = path.join(root, 'ws-config');
    workspaceCliHome = path.join(root, 'ws-cli-home');
    await fs.mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('resolves harness target inside runtime QWEN_CONFIG_DIR without mutating process globals', async () => {
    const beforeGlobal = getConfigHomeDir();
    const expectedStorage = new Storage(projectDir);
    await expectedStorage.initialize();
    const expectedRel = path.relative(
      beforeGlobal,
      getAutoMemoryDir(expectedStorage),
    );

    const target = await qwenServeHost.resolveMemoryImportTarget!(projectDir, {
      ...process.env,
      QWEN_CONFIG_DIR: workspaceConfigDir,
    });

    expect(target.layout).toBe('harness');
    expect(target.anchorDir).toBe(workspaceConfigDir.normalize('NFC'));
    expect(target.userDir).toBe(
      path.join(workspaceConfigDir.normalize('NFC'), 'memory'),
    );
    expect(target.projectDir).toBe(path.join(target.anchorDir, expectedRel));
    expect(getConfigHomeDir()).toBe(beforeGlobal);

    // R4-3: linked git worktrees must derive the exact same project memory key
    // as the primary clone via the harness Storage identity.
    const repoDir = path.join(root, 'repo-main');
    const worktreeDir = path.join(root, 'repo-worktree');
    await fs.mkdir(repoDir, { recursive: true });
    const gitOpts = {
      cwd: repoDir,
      stdio: 'ignore' as const,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: os.devNull,
      },
    };
    execFileSync('git', ['init', '-b', 'main'], gitOpts);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], gitOpts);
    execFileSync('git', ['config', 'user.name', 'Test'], gitOpts);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], gitOpts);
    await fs.writeFile(path.join(repoDir, 'README.md'), 'hi\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], gitOpts);
    execFileSync('git', ['commit', '-m', 'init'], gitOpts);
    execFileSync('git', ['worktree', 'add', '-b', 'wt', worktreeDir], gitOpts);
    const repoStorage = new Storage(repoDir);
    await repoStorage.initialize();
    const expectedRepoRel = path.relative(
      beforeGlobal,
      getAutoMemoryDir(repoStorage),
    );
    const repoTarget = await qwenServeHost.resolveMemoryImportTarget!(repoDir, {
      ...process.env,
      QWEN_CONFIG_DIR: workspaceConfigDir,
    });
    const wtTarget = await qwenServeHost.resolveMemoryImportTarget!(
      worktreeDir,
      {
        ...process.env,
        QWEN_CONFIG_DIR: workspaceConfigDir,
      },
    );
    expect(repoTarget.projectDir).toBe(
      path.join(workspaceConfigDir.normalize('NFC'), expectedRepoRel),
    );
    expect(wtTarget.projectDir).toBe(repoTarget.projectDir);
  });

  it('honors QWEN_CLI_HOME and HOME overrides from runtime env', async () => {
    const fromCliHome = await qwenServeHost.resolveMemoryImportTarget!(
      projectDir,
      {
        HOME: path.join(root, 'ignored-home'),
        QWEN_CLI_HOME: workspaceCliHome,
      },
    );
    expect(fromCliHome.anchorDir).toBe(
      path.join(workspaceCliHome, '.qwen').normalize('NFC'),
    );
    expect(fromCliHome.userDir).toBe(
      path.join(fromCliHome.anchorDir, 'memory'),
    );

    const customHome = path.join(root, 'custom-home');
    const fromHome = await qwenServeHost.resolveMemoryImportTarget!(
      projectDir,
      {
        HOME: customHome,
      },
    );
    expect(fromHome.anchorDir).toBe(
      path.join(customHome, '.qwen').normalize('NFC'),
    );
    expect(fromHome.projectDir.startsWith(fromHome.anchorDir + path.sep)).toBe(
      true,
    );
  });

  it('ignores daemon-only --config-dir override and aligns QWEN_HOME like spawned ACP children', async () => {
    const overrideKey = Symbol.for('cli.configHomeDirOverride');
    const globalObj = globalThis as Record<symbol, string | undefined>;
    const prevOverride = globalObj[overrideKey];
    const daemonOnlyDir = path.join(root, 'daemon-only-config-dir');
    const customHome = path.join(root, 'child-home');
    const legacyQwenHome = path.join(root, 'legacy-qwen-home');
    try {
      globalObj[overrideKey] = daemonOnlyDir;
      const fromParentEnv = await qwenServeHost.resolveMemoryImportTarget!(
        projectDir,
        { HOME: customHome },
      );
      expect(fromParentEnv.anchorDir).toBe(
        path.join(customHome, '.qwen').normalize('NFC'),
      );
      expect(fromParentEnv.userDir).toBe(
        path.join(customHome, '.qwen', 'memory').normalize('NFC'),
      );

      const fromQwenHome = await qwenServeHost.resolveMemoryImportTarget!(
        projectDir,
        { HOME: customHome, QWEN_HOME: legacyQwenHome },
      );
      expect(fromQwenHome.anchorDir).toBe(legacyQwenHome.normalize('NFC'));
      expect(fromQwenHome.userDir).toBe(
        path.join(legacyQwenHome, 'memory').normalize('NFC'),
      );

      const fromTildeQwenHome = await qwenServeHost.resolveMemoryImportTarget!(
        projectDir,
        { HOME: customHome, QWEN_HOME: '~/custom-qwen' },
      );
      expect(fromTildeQwenHome.anchorDir).toBe(
        path.join(customHome, 'custom-qwen').normalize('NFC'),
      );
    } finally {
      if (prevOverride === undefined) {
        delete globalObj[overrideKey];
      } else {
        globalObj[overrideKey] = prevOverride;
      }
    }
  });

  it('prefers USERPROFILE over HOME on win32 and resolves relative QWEN_CONFIG_DIR/QWEN_CLI_HOME against projectRoot (R3-10, R3-13)', () => {
    const winHome = resolveHarnessConfigHomeDir(
      { HOME: '/c/Users/gitbash', USERPROFILE: 'C:\\Users\\dev' },
      resolveConfigDirectoryNames,
      projectDir,
      'win32',
    );
    expect(winHome).toBe(path.join('C:\\Users\\dev', '.qwen').normalize('NFC'));

    const relConfig = resolveHarnessConfigHomeDir(
      { QWEN_CONFIG_DIR: './custom-config' },
      resolveConfigDirectoryNames,
      projectDir,
    );
    expect(path.isAbsolute(relConfig)).toBe(true);
    expect(relConfig).toBe(
      path.resolve(projectDir, 'custom-config').normalize('NFC'),
    );

    const relCliHome = resolveHarnessConfigHomeDir(
      { QWEN_CLI_HOME: './cli-home' },
      resolveConfigDirectoryNames,
      projectDir,
    );
    expect(path.isAbsolute(relCliHome)).toBe(true);
    expect(relCliHome).toBe(
      path.join(path.resolve(projectDir, 'cli-home'), '.qwen').normalize('NFC'),
    );
  });
});
