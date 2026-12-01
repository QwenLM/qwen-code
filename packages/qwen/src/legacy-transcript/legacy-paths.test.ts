/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alignAndResolveConfigHome,
  belongsToCurrentProject,
  expandTilde,
  extractConfigDirArg,
  getProjectHash,
  isFsTouchUnsafePath,
  isSafeAbsolutePath,
  resolveLegacyAndHarnessConfigHomes,
  resolveProjectTranscriptDirs,
  sanitizeHarnessPath,
  sanitizeLegacyCwd,
} from './legacy-paths.js';

describe('legacy-paths', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts --config-dir including single-dash directory names and stops at -- (R1-13)', () => {
    expect(extractConfigDirArg(['--config-dir', '/tmp/cfg'])).toBe('/tmp/cfg');
    expect(extractConfigDirArg(['--config-dir=/tmp/cfg2'])).toBe('/tmp/cfg2');
    expect(extractConfigDirArg(['--config-dir', '-cfgdir'])).toBe('-cfgdir');
    expect(extractConfigDirArg(['--config-dir', '--other'])).toBeUndefined();
    expect(
      extractConfigDirArg(['--', '--config-dir', '/tmp/ignored']),
    ).toBeUndefined();
  });

  it('expands leading tilde in QWEN_HOME and QWEN_RUNTIME_DIR (R1-1)', () => {
    expect(expandTilde('~/qwen-home', '/Users/tester')).toBe(
      path.join('/Users/tester', 'qwen-home'),
    );
    expect(expandTilde('~\\qwen-home', '/Users/tester')).toBe(
      path.join('/Users/tester', 'qwen-home'),
    );
    expect(expandTilde('~', '/Users/tester')).toBe('/Users/tester');

    const env: NodeJS.ProcessEnv = { QWEN_HOME: '~/qwen-home' };
    const resolved = alignAndResolveConfigHome([], env, '/Users/tester');
    const expected = path.resolve(path.join('/Users/tester', 'qwen-home'));
    expect(resolved).toBe(expected);
    expect(env['QWEN_CONFIG_DIR']).toBe(expected);
  });

  it('resolves QWEN_CLI_HOME and QWEN_CONFIG_DIR_NAME separately from legacy source (R1-2, R1-10)', () => {
    const env: NodeJS.ProcessEnv = {
      QWEN_HOME: '/tmp/legacy-home',
      QWEN_CLI_HOME: '/tmp/cli-home',
      QWEN_CONFIG_DIR_NAME: 'TeamConfig',
    };
    const homes = resolveLegacyAndHarnessConfigHomes([], env, '/Users/tester');
    expect(homes.legacyRuntimeDir).toBe(path.resolve('/tmp/legacy-home'));
    expect(homes.harnessConfigHomeDir).toBe(
      path.resolve(path.join('/tmp/cli-home', 'TeamConfig')),
    );
    expect(env['QWEN_CONFIG_DIR']).toBeUndefined();
  });

  it('does not overwrite explicit QWEN_CONFIG_DIR or --config-dir and keeps legacy source independent (R1-10)', () => {
    const env: NodeJS.ProcessEnv = {
      QWEN_HOME: '/tmp/legacy-home',
      QWEN_CONFIG_DIR: '/tmp/harness-home',
    };
    const homes = resolveLegacyAndHarnessConfigHomes([], env, '/Users/tester');
    expect(homes.legacyRuntimeDir).toBe(path.resolve('/tmp/legacy-home'));
    expect(homes.harnessConfigHomeDir).toBe(path.resolve('/tmp/harness-home'));
    expect(env['QWEN_CONFIG_DIR']).toBe('/tmp/harness-home');

    const env2: NodeJS.ProcessEnv = { QWEN_HOME: '/tmp/legacy-home' };
    expect(
      alignAndResolveConfigHome(
        ['--config-dir', '/tmp/flag-home'],
        env2,
        '/Users/tester',
      ),
    ).toBe(path.resolve('/tmp/flag-home'));
    expect(env2['QWEN_CONFIG_DIR']).toBeUndefined();
  });

  it('reads advanced.runtimeOutputDir from legacy settings.json (R1-22)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-runtime-dir-'));
    try {
      const legacyHome = path.join(tmp, 'legacy-home');
      const customRuntime = path.join(tmp, 'custom-runtime');
      fs.mkdirSync(legacyHome, { recursive: true });
      fs.writeFileSync(
        path.join(legacyHome, 'settings.json'),
        JSON.stringify({ advanced: { runtimeOutputDir: customRuntime } }),
        'utf8',
      );
      const homes = resolveLegacyAndHarnessConfigHomes(
        [],
        { QWEN_HOME: legacyHome, QWEN_CONFIG_DIR: path.join(tmp, 'harness') },
        tmp,
      );
      expect(homes.legacyRuntimeDir).toBe(path.resolve(customRuntime));
      expect(homes.harnessConfigHomeDir).toBe(
        path.resolve(path.join(tmp, 'harness')),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes distinct legacy vs harness project keys on Windows and >200 char paths', () => {
    const winPath = 'C:\\Users\\Alice\\MyProject';
    expect(sanitizeLegacyCwd(winPath, 'win32')).toBe(
      'c--users-alice-myproject',
    );
    expect(sanitizeHarnessPath(winPath)).toBe('C--Users-Alice-MyProject');

    const longPath = '/Users/alice/' + 'segment-'.repeat(35);
    const legacyKey = sanitizeLegacyCwd(longPath, 'darwin');
    const harnessKey = sanitizeHarnessPath(longPath);
    expect(legacyKey.length).toBeGreaterThan(200);
    expect(harnessKey.length).toBeLessThan(220);
    expect(harnessKey).not.toBe(legacyKey);
  });

  it('disambiguates colliding sanitized paths via getProjectHash', () => {
    const a = '/Users/dev/foo-bar';
    const b = '/Users/dev/foo_bar';
    expect(sanitizeLegacyCwd(a, 'darwin')).toBe(sanitizeLegacyCwd(b, 'darwin'));
    expect(getProjectHash(a, 'darwin')).not.toBe(getProjectHash(b, 'darwin'));
    expect(belongsToCurrentProject(a, a, 'darwin')).toBe(true);
    expect(belongsToCurrentProject(b, a, 'darwin')).toBe(false);
    expect(belongsToCurrentProject(undefined, a, 'darwin')).toBe(true);
  });

  it('rejects UNC and /net automount paths without calling fs.realpathSync (R1-7)', () => {
    const realpathSpy = vi.fn((p: string) => fs.realpathSync(p));
    expect(isFsTouchUnsafePath('\\\\srv\\share\\repo')).toBe(true);
    expect(isFsTouchUnsafePath('/net/host/repo')).toBe(true);
    expect(isSafeAbsolutePath('\\\\server\\share\\repo')).toBe(false);
    expect(isSafeAbsolutePath('//server/share/repo')).toBe(false);
    expect(isSafeAbsolutePath('/net/host/repo')).toBe(false);
    expect(isSafeAbsolutePath('relative/path')).toBe(false);
    expect(isSafeAbsolutePath('/Users/dev/repo')).toBe(true);

    expect(
      belongsToCurrentProject(
        '\\\\srv\\share\\repo',
        '/Users/dev/app',
        'win32',
        realpathSpy,
      ),
    ).toBe(false);
    expect(
      belongsToCurrentProject(
        '/net/host/repo',
        '/Users/dev/app',
        'darwin',
        realpathSpy,
      ),
    ).toBe(false);
    expect(realpathSpy).not.toHaveBeenCalled();
  });

  it('resolves independent legacy and harness project directories', () => {
    const dirs = resolveProjectTranscriptDirs(
      '/tmp/legacy',
      '/Users/dev/app',
      'darwin',
      '/tmp/harness',
    );
    expect(dirs.legacyChatsDir).toBe(
      path.join('/tmp/legacy', 'projects', '-Users-dev-app', 'chats'),
    );
    expect(dirs.legacySubagentsDir).toBe(
      path.join('/tmp/legacy', 'projects', '-Users-dev-app', 'subagents'),
    );
    expect(dirs.harnessProjectDir).toBe(
      path.join('/tmp/harness', 'projects', '-Users-dev-app'),
    );
  });
});
