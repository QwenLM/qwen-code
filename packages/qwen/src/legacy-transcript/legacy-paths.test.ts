/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  alignAndResolveConfigHome,
  belongsToCurrentProject,
  extractConfigDirArg,
  getProjectHash,
  isSafeAbsolutePath,
  resolveProjectTranscriptDirs,
  sanitizeHarnessPath,
  sanitizeLegacyCwd,
} from './legacy-paths.js';

describe('legacy-paths', () => {
  it('extracts --config-dir from both flag forms and stops at --', () => {
    expect(extractConfigDirArg(['--config-dir', '/tmp/cfg'])).toBe('/tmp/cfg');
    expect(extractConfigDirArg(['--config-dir=/tmp/cfg2'])).toBe('/tmp/cfg2');
    expect(
      extractConfigDirArg(['--', '--config-dir', '/tmp/ignored']),
    ).toBeUndefined();
  });

  it('aligns QWEN_HOME into QWEN_CONFIG_DIR when Harness config dir is unset', () => {
    const env: NodeJS.ProcessEnv = { QWEN_HOME: '/tmp/my-qwen-home' };
    const resolved = alignAndResolveConfigHome([], env, '/Users/tester');
    expect(resolved).toBe(path.resolve('/tmp/my-qwen-home'));
    expect(env['QWEN_CONFIG_DIR']).toBe(path.resolve('/tmp/my-qwen-home'));
  });

  it('does not overwrite explicit QWEN_CONFIG_DIR or --config-dir', () => {
    const env: NodeJS.ProcessEnv = {
      QWEN_HOME: '/tmp/legacy-home',
      QWEN_CONFIG_DIR: '/tmp/harness-home',
    };
    expect(alignAndResolveConfigHome([], env, '/Users/tester')).toBe(
      path.resolve('/tmp/harness-home'),
    );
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

  it('handles Windows case-insensitive project hash and rejects UNC paths', () => {
    expect(
      belongsToCurrentProject('C:\\Work\\MyApp', 'c:\\work\\myapp', 'win32'),
    ).toBe(true);
    expect(isSafeAbsolutePath('\\\\server\\share\\repo')).toBe(false);
    expect(isSafeAbsolutePath('//server/share/repo')).toBe(false);
    expect(isSafeAbsolutePath('relative/path')).toBe(false);
    expect(isSafeAbsolutePath('/Users/dev/repo')).toBe(true);
  });

  it('resolves legacy chats/subagents and harness project directories', () => {
    const dirs = resolveProjectTranscriptDirs(
      '/tmp/qwen',
      '/Users/dev/app',
      'darwin',
    );
    expect(dirs.legacyChatsDir).toBe(
      path.join('/tmp/qwen', 'projects', '-Users-dev-app', 'chats'),
    );
    expect(dirs.legacySubagentsDir).toBe(
      path.join('/tmp/qwen', 'projects', '-Users-dev-app', 'subagents'),
    );
    expect(dirs.harnessProjectDir).toBe(
      path.join('/tmp/qwen', 'projects', '-Users-dev-app'),
    );
  });
});
