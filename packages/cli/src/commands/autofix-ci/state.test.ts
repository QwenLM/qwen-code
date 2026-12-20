/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutofixCiRefusal } from './refusal.js';
import {
  autofixCiPaths,
  loadCiGuardConfig,
  parseGitHubRemoteUrl,
  withCiGuardLock,
  writeCiState,
} from './state.js';
import type { AutofixCiState } from './types.js';

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ciGuard settings loading', () => {
  it('parses JSONC comments, BOM, and ~ in QWEN_HOME', () => {
    const home = makeDir('autofix-ci-home-');
    const fakeQwenHome = join(home, 'qwen-home');
    const repo = makeDir('autofix-ci-repo-');
    mkdirSync(fakeQwenHome, { recursive: true });
    writeFileSync(
      join(fakeQwenHome, 'settings.json'),
      `\uFEFF{
        // user scope
        "ciGuard": { "enabled": true, "pollIntervalMinutes": 25,
          "infraFailurePatterns": ["TRANSIENT_ERR_503"] /* custom */
        }
      }`,
    );
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    writeFileSync(
      join(repo, '.qwen', 'settings.json'),
      `\uFEFF{
        // workspace slows polling down
        "ciGuard": { "pollIntervalMinutes": 40 }
      }`,
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', '~/qwen-home');

    const cfg = loadCiGuardConfig(repo);
    expect(cfg.enabled).toBe(true);
    // Workspace may only slow polling down relative to the user's 25-minute ceiling.
    expect(cfg.pollIntervalMinutes).toBe(40);
    expect(cfg.infraFailurePatterns).toEqual(['TRANSIENT_ERR_503']);
  });

  it('prevents workspace from weakening explicit user policy and supports symlinked user settings', () => {
    const home = makeDir('autofix-ci-pol-home-');
    const repo = makeDir('autofix-ci-pol-repo-');
    const qwen = join(home, '.qwen');
    mkdirSync(qwen, { recursive: true });
    const dotfiles = join(home, 'dotfiles-settings.json');
    writeFileSync(
      dotfiles,
      JSON.stringify({
        ciGuard: {
          enabled: false,
          mode: 'triage_only',
          fixStrategy: 'fix_only',
          pushRemote: 'fork',
          autoRerunInfra: false,
        },
      }),
    );
    symlinkSync(dotfiles, join(qwen, 'settings.json'));
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    writeFileSync(
      join(repo, '.qwen', 'settings.json'),
      JSON.stringify({
        ciGuard: {
          enabled: true,
          mode: 'draft_pr',
          fixStrategy: 'fix_or_revert',
          pushRemote: 'upstream',
          autoRerunInfra: true,
        },
      }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', qwen);
    expect(loadCiGuardConfig(repo)).toMatchObject({
      enabled: false,
      mode: 'triage_only',
      fixStrategy: 'fix_only',
      pushRemote: 'fork',
      autoRerunInfra: false,
    });
  });

  it('ignores workspace ciGuard for untrusted folders under folder trust', () => {
    const home = makeDir('autofix-ci-trust-home-');
    const repo = makeDir('autofix-ci-trust-repo-');
    const qwen = join(home, '.qwen');
    mkdirSync(qwen, { recursive: true });
    const trustedFolders = join(qwen, 'trustedFolders.json');
    writeFileSync(trustedFolders, '{}');
    const user = { security: { folderTrust: { enabled: true } } };
    writeFileSync(join(qwen, 'settings.json'), JSON.stringify(user));
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    const guard = { ciGuard: { enabled: true } };
    writeFileSync(join(repo, '.qwen', 'settings.json'), JSON.stringify(guard));
    vi.stubEnv('HOME', home);
    vi.stubEnv('QWEN_HOME', qwen);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustedFolders);
    expect(loadCiGuardConfig(repo).enabled).toBe(false);
  });
});

describe('ciGuard state writes & locks', () => {
  it('refuses paths below a symlinked .qwen/tmp ancestor', () => {
    const repo = makeDir('autofix-ci-ancestor-');
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    symlinkSync(makeDir('autofix-ci-outside-'), join(repo, '.qwen', 'tmp'));
    expect(() => autofixCiPaths(repo, 'main')).toThrow(/symlinked/);
  });

  it('refuses to write state through a symlink and leaves the victim untouched', () => {
    const repo = makeDir('autofix-ci-state-');
    const paths = autofixCiPaths(repo, 'main');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    const victim = join(repo, 'victim.txt');
    writeFileSync(victim, 'precious\n');
    symlinkSync(victim, paths.statePath);
    const state: AutofixCiState = {
      version: 1,
      host: 'github.com',
      owner: 'acme',
      repo: 'demo',
      branch: 'main',
      remote: 'origin',
      rerunRunIds: [],
      attempts: [],
      openFixPrs: [],
    };

    writeCiState(paths.statePath, state);
    expect(readFileSync(victim, 'utf8')).toBe('precious\n');
    expect(lstatSync(paths.statePath).isSymbolicLink()).toBe(false);
    expect(lstatSync(paths.statePath).isFile()).toBe(true);
  });

  it('treats a same-namespace dead-pid lock as stale and removes it', async () => {
    const paths = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    let ns: string | null = null;
    try {
      ns = readlinkSync('/proc/self/ns/pid');
    } catch {
      ns = null;
    }
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 999_999_999, ns, at: Date.now(), id: 'stale' }),
    );
    expect(await withCiGuardLock(paths, async () => 'ran')).toBe('ran');
    expect(() => lstatSync(paths.lockPath)).toThrow();
  });

  it('does not judge a live foreign-namespace pid as stale and preserves replaced locks', async () => {
    const paths = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    const foreign = JSON.stringify({
      pid: 999_999_999,
      ns: 'pid:[foreign-namespace]',
      at: Date.now(),
      id: 'foreign',
    });
    writeFileSync(paths.lockPath, foreign);
    await expect(
      withCiGuardLock(paths, async () => 'no'),
    ).rejects.toMatchObject({
      code: 'busy',
    } satisfies Partial<AutofixCiRefusal>);
    expect(readFileSync(paths.lockPath, 'utf8')).toBe(foreign);

    const paths2 = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(paths2.tmpDir, { recursive: true });
    const replacement = JSON.stringify({
      pid: process.pid,
      ns: 'other',
      at: Date.now(),
      id: 'other-holder',
    });
    await withCiGuardLock(paths2, async () => {
      writeFileSync(paths2.lockPath, replacement);
    });
    expect(readFileSync(paths2.lockPath, 'utf8')).toBe(replacement);
  });
});

describe('parseGitHubRemoteUrl host normalization', () => {
  it('strips default https port and keeps non-default port', () => {
    for (const [url, host] of [
      ['https://github.com:443/acme/demo.git', 'github.com'],
      ['https://ghe.example.test:8443/acme/demo.git', 'ghe.example.test:8443'],
      ['ssh://git@github.com:22/acme/demo.git', 'github.com'],
    ] as const) {
      expect(parseGitHubRemoteUrl(url)).toEqual({
        host,
        owner: 'acme',
        repo: 'demo',
      });
    }
  });
});
