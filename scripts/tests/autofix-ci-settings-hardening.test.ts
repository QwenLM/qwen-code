/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCiGuardConfig } from '../../packages/serve/src/support/commands/autofix-ci/state.js';
const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
describe('ciGuard settings loading', () => {
  it('parses JSONC comments, BOM, and ~ in QWEN_HOME', () => {
    const home = makeTempDir('autofix-ci-home-');
    const repo = makeTempDir('autofix-ci-repo-');
    writeJson(
      join(home, 'qwen-home', 'settings.json'),
      `\uFEFF{ // user scope\n "ciGuard": { "enabled": true, "pollIntervalMinutes": 25, "infraFailurePatterns": ["TRANSIENT_ERR_503"] /* custom */ } }`,
    );
    writeJson(
      join(repo, '.qwen', 'settings.json'),
      `\uFEFF{ // workspace slows polling down\n "ciGuard": { "pollIntervalMinutes": 40 } }`,
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', '~/qwen-home');
    expect(loadCiGuardConfig(repo)).toMatchObject({
      enabled: true,
      pollIntervalMinutes: 40,
      infraFailurePatterns: ['TRANSIENT_ERR_503'],
    });
  });
  it('prevents workspace from weakening explicit user policy and supports symlinked user settings', () => {
    const home = makeTempDir('autofix-ci-pol-home-');
    const repo = makeTempDir('autofix-ci-pol-repo-');
    const qwen = join(home, '.qwen');
    mkdirSync(qwen, { recursive: true });
    const dotfiles = join(home, 'dotfiles-settings.json');
    const locked = {
      enabled: false,
      mode: 'triage_only',
      fixStrategy: 'fix_only',
      pushRemote: 'fork',
      autoRerunInfra: false,
    };
    writeJson(dotfiles, { ciGuard: locked });
    symlinkSync(dotfiles, join(qwen, 'settings.json'));
    writeJson(join(repo, '.qwen', 'settings.json'), {
      ciGuard: {
        enabled: true,
        mode: 'draft_pr',
        fixStrategy: 'fix_or_revert',
        pushRemote: 'upstream',
        autoRerunInfra: true,
      },
    });
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', qwen);
    expect(loadCiGuardConfig(repo)).toMatchObject(locked);
  });
  it('ignores workspace ciGuard for untrusted folders under folder trust', () => {
    const home = makeTempDir('autofix-ci-trust-home-');
    const repo = makeTempDir('autofix-ci-trust-repo-');
    const qwen = join(home, '.qwen');
    const trustedFolders = join(qwen, 'trustedFolders.json');
    writeJson(trustedFolders, {});
    writeJson(join(qwen, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    writeJson(join(repo, '.qwen', 'settings.json'), {
      ciGuard: { enabled: true },
    });
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', qwen);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustedFolders);
    expect(loadCiGuardConfig(repo).enabled).toBe(false);
  });
});
