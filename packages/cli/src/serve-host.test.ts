/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliServeHost } from './serve-host.js';
import { getExtensionManager } from './commands/extensions/utils.js';

describe('cliServeHost', () => {
  let rootDir: string | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (rootDir) fs.rmSync(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  });

  it('takes the default sandbox image from the CLI package manifest', async () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { config: { sandboxImageUri: string } };

    await expect(cliServeHost.getDefaultSandboxImage?.()).resolves.toBe(
      manifest.config.sandboxImageUri,
    );
  });

  it('advertises ACP support for lazy worktrees', () => {
    expect(cliServeHost.supportsLazyWorktree).toBe(true);
  });

  it('advertises ACP support for context item and message reads', () => {
    expect(cliServeHost.supportsContextUsageItem).toBe(true);
    expect(cliServeHost.supportsContextUsageMessages).toBe(true);
  });

  it('builds extension managers with the CLI extension support', async () => {
    await expect(cliServeHost.loadExtensionManagerFactory?.()).resolves.toBe(
      getExtensionManager,
    );
  });

  it('prunes old managed npm versions and keeps the active one', async () => {
    rootDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'qwen-serve-host-'),
    );
    const updateRoot = path.join(rootDir, 'updates/npm');
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_ROOT', updateRoot);
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
    const launcher = path.join(updateRoot, '574c8526593fb595');
    const versions = path.join(launcher, 'versions');
    for (const version of ['0.29.9', '0.29.8', '0.29.7', '0.29.6']) {
      const dir = path.join(versions, version);
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'bundle.js'), 'payload');
      const old = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(dir, old, old);
    }
    fs.writeFileSync(
      path.join(launcher, 'active.json'),
      JSON.stringify({ version: '0.29.7' }),
    );

    const result = await cliServeHost.selfUpdate?.pruneManagedNpmVersions({
      keepVersions: 2,
      now: () => nowMs,
    });

    expect(result).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(path.join(versions, '0.29.6'))).toBe(false);
    expect(fs.existsSync(path.join(versions, '0.29.7'))).toBe(true);
  });
});
