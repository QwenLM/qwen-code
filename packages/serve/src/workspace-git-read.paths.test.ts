/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isUnsafeIndexPath, privateLinkMode } from './workspace-git-read.js';

describe('private path rules', () => {
  it('rejects win32-normalized aliases of the git directory in the index', () => {
    for (const entry of [
      '.git/config',
      '.GIT/config',
      '.git./config',
      '.git /config',
      '.git:stream/config',
      'GIT~1/config',
    ])
      expect(isUnsafeIndexPath(entry, 'win32')).toBe(true);
    expect(isUnsafeIndexPath('src/.gitignore', 'win32')).toBe(false);
    expect(isUnsafeIndexPath('back\\slash.txt', 'linux')).toBe(false);
    expect(isUnsafeIndexPath('ctrl\x01char.txt', 'linux')).toBe(false);
    expect(isUnsafeIndexPath('a:b.txt', 'linux')).toBe(false);
    expect(isUnsafeIndexPath('back\\slash.txt', 'win32')).toBe(true);
    expect(isUnsafeIndexPath('.git./config', 'darwin')).toBe(false);
  });

  it('picks a Windows-safe overlay link for each entry kind', () => {
    expect(privateLinkMode('dir', 'win32')).toBe('junction');
    expect(privateLinkMode('file', 'win32')).toBe('copy');
    expect(privateLinkMode('dir', 'darwin')).toBe('symlink');
    expect(privateLinkMode('file', 'linux')).toBe('symlink');
  });
});
