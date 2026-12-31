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
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', '~/qwen-home');
    expect(loadCiGuardConfig(repo)).toMatchObject({
      enabled: true,
      pollIntervalMinutes: 40,
      infraFailurePatterns: ['TRANSIENT_ERR_503'],
    });
  });
  it('resolves $VAR interpolation in ciGuard settings layers', () => {
    const home = makeTempDir('autofix-ci-env-home-');
    const repo = makeTempDir('autofix-ci-env-repo-');
    writeJson(join(home, '.qwen', 'settings.json'), {
      ciGuard: {
        enabled: true,
        branch: '$GUARD_BRANCH',
        pushRemote: '${AUTOFIX_REMOTE}',
      },
    });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', join(home, '.qwen'));
    vi.stubEnv('GUARD_BRANCH', 'main');
    vi.stubEnv('AUTOFIX_REMOTE', 'origin');
    expect(loadCiGuardConfig(repo)).toMatchObject({
      branch: 'main',
      pushRemote: 'origin',
    });
  });
  it('resolves workspace ciGuard env from supplied env without daemon fallback', () => {
    const home = makeTempDir('autofix-ci-ws-env-home-');
    const repo = makeTempDir('autofix-ci-ws-env-repo-');
    writeJson(join(repo, '.qwen', 'settings.json'), {
      ciGuard: {
        enabled: true,
        branch: '$GUARD_BRANCH',
        pushRemote: '$DAEMON_ONLY',
      },
    });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('DAEMON_ONLY', 'daemon-secret');
    const previous = process.env.GUARD_BRANCH;
    delete process.env.GUARD_BRANCH;
    try {
      const suppliedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QWEN_HOME: join(home, '.qwen'),
        GUARD_BRANCH: 'main',
      };
      delete suppliedEnv.DAEMON_ONLY;
      const config = loadCiGuardConfig(repo, {}, suppliedEnv);
      expect(config.branch).toBe('main');
      expect(config.pushRemote).not.toBe('daemon-secret');
    } finally {
      if (previous === undefined) delete process.env.GUARD_BRANCH;
      else process.env.GUARD_BRANCH = previous;
    }
  });
  it('coerces interpolated boolean env values and keeps operator false authoritative', () => {
    const home = makeTempDir('autofix-ci-bool-home-');
    const repo = makeTempDir('autofix-ci-bool-repo-');
    writeJson(join(home, '.qwen', 'settings.json'), {
      ciGuard: {
        enabled: '${CI_GUARD_ENABLED}',
        autoRerunInfra: '${CI_GUARD_AUTORERUN}',
      },
    });
    writeJson(join(repo, '.qwen', 'settings.json'), {
      ciGuard: { enabled: true, autoRerunInfra: true },
    });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', join(home, '.qwen'));
    vi.stubEnv('CI_GUARD_ENABLED', 'false');
    vi.stubEnv('CI_GUARD_AUTORERUN', 'false');
    expect(loadCiGuardConfig(repo)).toMatchObject({
      enabled: false,
      autoRerunInfra: false,
    });
  });
  it.skipIf(process.platform === 'win32')(
    'supports symlinked user settings',
    () => {
      const home = makeTempDir('autofix-ci-sym-home-');
      const repo = makeTempDir('autofix-ci-sym-repo-');
      const qwen = join(home, '.qwen');
      mkdirSync(qwen, { recursive: true });
      const dotfiles = join(home, 'dotfiles-settings.json');
      const config = { enabled: true, branch: 'main' };
      writeJson(dotfiles, { ciGuard: config });
      symlinkSync(dotfiles, join(qwen, 'settings.json'));
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('QWEN_HOME', qwen);
      expect(loadCiGuardConfig(repo)).toMatchObject(config);
    },
  );
  it('prevents workspace from weakening explicit user policy', () => {
    const home = makeTempDir('autofix-ci-pol-home-');
    const repo = makeTempDir('autofix-ci-pol-repo-');
    const qwen = join(home, '.qwen');
    mkdirSync(qwen, { recursive: true });
    const locked = {
      enabled: false,
      mode: 'triage_only',
      fixStrategy: 'fix_only',
      pushRemote: 'fork',
      autoRerunInfra: false,
    };
    writeJson(join(qwen, 'settings.json'), { ciGuard: locked });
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
    vi.stubEnv('USERPROFILE', home);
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
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('QWEN_HOME', qwen);
    vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', trustedFolders);
    expect(loadCiGuardConfig(repo).enabled).toBe(false);
  });
});
