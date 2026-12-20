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
    const repo = makeDir('autofix-ci-lock-');
    const paths = autofixCiPaths(repo, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    let ns: string | null = null;
    try {
      ns = readlinkSync('/proc/self/ns/pid');
    } catch {
      ns = null;
    }
    writeFileSync(
      paths.lockPath,
      JSON.stringify({
        pid: 999_999_999,
        ns,
        at: Date.now(),
        id: 'stale-token',
      }),
    );

    const result = await withCiGuardLock(paths, async () => 'ran');
    expect(result).toBe('ran');
    expect(() => lstatSync(paths.lockPath)).toThrow();
  });

  it('does not judge a live foreign-namespace pid as stale', async () => {
    const repo = makeDir('autofix-ci-lock-');
    const paths = autofixCiPaths(repo, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    const token = JSON.stringify({
      pid: 999_999_999,
      ns: 'pid:[foreign-namespace]',
      at: Date.now(),
      id: 'foreign-token',
    });
    writeFileSync(paths.lockPath, token);

    await expect(
      withCiGuardLock(paths, async () => 'no'),
    ).rejects.toMatchObject({
      code: 'busy',
    } satisfies Partial<AutofixCiRefusal>);
    expect(readFileSync(paths.lockPath, 'utf8')).toBe(token);
  });

  it('does not delete a lock that another holder replaced while fn ran', async () => {
    const repo = makeDir('autofix-ci-lock-');
    const paths = autofixCiPaths(repo, 'main');
    mkdirSync(paths.tmpDir, { recursive: true });
    const replacement = JSON.stringify({
      pid: process.pid,
      ns: 'other',
      at: Date.now(),
      id: 'other-holder',
    });

    await withCiGuardLock(paths, async () => {
      writeFileSync(paths.lockPath, replacement);
    });

    expect(readFileSync(paths.lockPath, 'utf8')).toBe(replacement);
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
