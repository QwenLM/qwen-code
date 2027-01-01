/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  windowsEnv,
  windowsPathDirs,
  windowsPathExtensions,
} from './windows-command-path.js';

describe('Windows command search', () => {
  it('uses the first spelling in lexical order regardless of insertion order', () => {
    expect(windowsEnv({ Path: 'old', PATH: 'new' }, 'PATH')).toBe('new');
    expect(windowsEnv({ PATH: 'new', Path: 'old' }, 'PATH')).toBe('new');
    expect(windowsEnv({ PaThExT: '.CMD' }, 'PATHEXT')).toBe('.CMD');
    expect(windowsEnv({}, 'PATH')).toBeUndefined();
  });

  it('uses the Windows default extensions only when PATHEXT is absent', () => {
    expect(windowsPathExtensions(undefined)).toEqual([
      '.COM',
      '.EXE',
      '.BAT',
      '.CMD',
    ]);
    expect(windowsPathExtensions('.cmd;;.EXE;')).toEqual(['.cmd', '.EXE']);
  });

  it('preserves quoted semicolons and skips empty directories', () => {
    expect(
      windowsPathDirs(';; "C:\\a;b"; \'D:\\two words\';;C:\\bin;'),
    ).toEqual(['C:\\a;b', 'D:\\two words', 'C:\\bin']);
  });
});
