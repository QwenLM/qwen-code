/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { escapeShellPath, shellPathInsertText } from './shell-path-escape';

describe('shell-path-escape', () => {
  it('keeps ordinary safe relative paths bare', () => {
    expect(escapeShellPath('packages/web-shell/client/App.tsx')).toBe(
      'packages/web-shell/client/App.tsx',
    );
    expect(escapeShellPath('src/a-b_c.ts')).toBe('src/a-b_c.ts');
  });

  it('single-quotes paths containing spaces or shell metacharacters', () => {
    expect(escapeShellPath('src/my file.ts')).toBe("'src/my file.ts'");
    expect(escapeShellPath('src/$HOME.ts')).toBe("'src/$HOME.ts'");
    expect(escapeShellPath('src/a;b.ts')).toBe("'src/a;b.ts'");
    expect(escapeShellPath('src/ünïcode.ts')).toBe("'src/ünïcode.ts'");
  });

  it('escapes embedded single quotes with the POSIX idiom', () => {
    expect(escapeShellPath("src/it's.ts")).toBe("'src/it'\\''s.ts'");
  });

  it('appends a trailing space for command composition', () => {
    expect(shellPathInsertText('src/my file.ts')).toBe("'src/my file.ts' ");
    expect(shellPathInsertText('src/index.ts')).toBe('src/index.ts ');
  });
});
