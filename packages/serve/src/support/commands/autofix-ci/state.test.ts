/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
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
  listGitRemotes,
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
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
};
describe('ciGuard settings loading', () => {
  it('parses JSONC comments, BOM, and ~ in QWEN_HOME', () => {
    const home = makeDir('autofix-ci-home-');
    const repo = makeDir('autofix-ci-repo-');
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
    const home = makeDir('autofix-ci-pol-home-');
    const repo = makeDir('autofix-ci-pol-repo-');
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
    const home = makeDir('autofix-ci-trust-home-');
    const repo = makeDir('autofix-ci-trust-repo-');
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
describe('ciGuard state writes, locks, and URL normalization', () => {
  it('refuses symlinked ancestors/targets and handles stale vs foreign/replaced locks', async () => {
    const repo = makeDir('autofix-ci-ancestor-');
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    symlinkSync(makeDir('autofix-ci-outside-'), join(repo, '.qwen', 'tmp'));
    expect(() => autofixCiPaths(repo, 'main')).toThrow(/symlinked/);
    const repo2 = makeDir('autofix-ci-state-');
    const paths = autofixCiPaths(repo2, 'main');
    mkdirSync(join(repo2, '.qwen', 'tmp'), { recursive: true });
    const victim = join(repo2, 'victim.txt');
    writeFileSync(victim, 'precious\n');
    symlinkSync(victim, paths.statePath);
    writeCiState(paths.statePath, {
      version: 1,
      host: 'github.com',
      owner: 'acme',
      repo: 'demo',
      branch: 'main',
      remote: 'origin',
      rerunRunIds: [],
      attempts: [],
      openFixPrs: [],
    } satisfies AutofixCiState);
    expect([
      readFileSync(victim, 'utf8'),
      lstatSync(paths.statePath).isSymbolicLink(),
      lstatSync(paths.statePath).isFile(),
    ]).toEqual(['precious\n', false, true]);
    const lp = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(lp.tmpDir, { recursive: true });
    let ns: string | null = null;
    try {
      ns = readlinkSync('/proc/self/ns/pid');
    } catch {
      ns = null;
    }
    writeFileSync(
      lp.lockPath,
      JSON.stringify({ pid: 999_999_999, ns, at: Date.now(), id: 'stale' }),
    );
    expect(await withCiGuardLock(lp, async () => 'ran')).toBe('ran');
    expect(() => lstatSync(lp.lockPath)).toThrow();
    const foreign = JSON.stringify({
      pid: 999_999_999,
      ns: 'pid:[foreign-namespace]',
      at: Date.now(),
      id: 'foreign',
    });
    writeFileSync(lp.lockPath, foreign);
    await expect(withCiGuardLock(lp, async () => 'no')).rejects.toMatchObject({
      code: 'busy',
    } satisfies Partial<AutofixCiRefusal>);
    expect(readFileSync(lp.lockPath, 'utf8')).toBe(foreign);
    const lp2 = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(lp2.tmpDir, { recursive: true });
    const replacement = JSON.stringify({
      pid: process.pid,
      ns: 'other',
      at: Date.now(),
      id: 'other-holder',
    });
    await withCiGuardLock(
      lp2,
      async () => void writeFileSync(lp2.lockPath, replacement),
    );
    expect(readFileSync(lp2.lockPath, 'utf8')).toBe(replacement);
    const remoteDir = makeDir('autofix-ci-remote-');
    execFileSync('git', ['init', remoteDir]);
    writeFileSync(
      join(remoteDir, '.git', 'config'),
      '[remote "--x=1"]\n\turl = https://github.com/acme/demo.git\n[remote "origin"]\n\turl = https://github.com/acme/demo.git\n',
    );
    expect(listGitRemotes(remoteDir)).toEqual(['origin']);
    for (const [url, host] of [
      ['https://github.com:443/acme/demo.git', 'github.com'],
      ['https://ghe.example.test:8443/acme/demo.git', 'ghe.example.test:8443'],
      ['ssh://git@github.com:22/acme/demo.git', 'github.com'],
      ['ssh://git@code.example.org:2222/acme/demo.git', 'code.example.org'],
    ] as const) {
      expect(parseGitHubRemoteUrl(url)).toEqual({
        host,
        owner: 'acme',
        repo: 'demo',
      });
    }
  });
});
