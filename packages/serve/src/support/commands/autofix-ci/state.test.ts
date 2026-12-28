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
import { afterEach, describe, expect, it } from 'vitest';
import type { AutofixCiRefusal } from './refusal.js';
import {
  autofixCiPaths,
  listGitRemotes,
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});
describe('ciGuard state writes, locks, and URL normalization', () => {
  it('refuses symlinked ancestors/targets and handles stale vs foreign/replaced locks', async () => {
    if (process.platform !== 'win32') {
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
    }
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
    const foreign = `{"pid":999999999,"ns":"pid:[foreign-namespace]","at":${Date.now()},"id":"foreign"}`;
    writeFileSync(lp.lockPath, foreign);
    await expect(withCiGuardLock(lp, async () => 'no')).rejects.toMatchObject({
      code: 'busy',
    } satisfies Partial<AutofixCiRefusal>);
    expect(readFileSync(lp.lockPath, 'utf8')).toBe(foreign);
    const lp2 = autofixCiPaths(makeDir('autofix-ci-lock-'), 'main');
    mkdirSync(lp2.tmpDir, { recursive: true });
    const replacement = `{"pid":${process.pid},"ns":"other","at":${Date.now()},"id":"other-holder"}`;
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
