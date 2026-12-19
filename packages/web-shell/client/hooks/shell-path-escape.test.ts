/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  canInsertShellPath,
  escapeShellPath,
  resolveShellKind,
  shellDirectoryInsertText,
  shellPathInsertText,
} from './shell-path-escape';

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
    expect(escapeShellPath('src/a,b.ts', 'powershell')).toBe("'src/a,b.ts'");
    expect(escapeShellPath('src/100%.ts', 'cmd')).toBe('"src/100%.ts"');
  });

  it('escapes embedded single quotes with the POSIX idiom', () => {
    expect(escapeShellPath("src/it's.ts")).toBe("'src/it'\\''s.ts'");
  });

  it('uses PowerShell single-quote doubling', () => {
    expect(escapeShellPath("src/it's a note.md", 'powershell')).toBe(
      "'src/it''s a note.md'",
    );
    expect(escapeShellPath('src/plain-file.ts', 'powershell')).toBe(
      'src/plain-file.ts',
    );
  });

  it('uses cmd.exe double quotes instead of POSIX quoting', () => {
    expect(escapeShellPath("docs/it's a note.md", 'cmd')).toBe(
      `"docs/it's a note.md"`,
    );
    expect(escapeShellPath('docs/say "hi".md', 'cmd')).toBe(
      '"docs/say ""hi"".md"',
    );
  });

  it('refuses cmd paths with paired %VAR% references that cmd.exe expands', () => {
    expect(canInsertShellPath('reports/100%TEMP%.txt', 'cmd')).toBe(false);
    expect(() => escapeShellPath('reports/100%TEMP%.txt', 'cmd')).toThrow(
      /paired %VAR%/,
    );
    expect(() => shellPathInsertText('reports/100%TEMP%.txt', 'cmd')).toThrow(
      /paired %VAR%/,
    );
    expect(escapeShellPath('src/100%TEMP%.ts', 'bash')).toBe(
      "'src/100%TEMP%.ts'",
    );
  });

  it('prefixes a leading dash so paths cannot be parsed as options', () => {
    expect(escapeShellPath('-rf.txt')).toBe('./-rf.txt');
    expect(escapeShellPath('-rf note.txt')).toBe("'./-rf note.txt'");
    expect(escapeShellPath('-rf note.txt', 'cmd')).toBe('"./-rf note.txt"');
  });

  it('preserves leading and trailing spaces inside the quoted path', () => {
    expect(shellPathInsertText(' lead.ts')).toBe("' lead.ts' ");
    expect(shellPathInsertText('trail.ts ')).toBe("'trail.ts ' ");
  });

  it('appends a trailing space for files and a trailing slash for directories', () => {
    expect(shellPathInsertText('src/my file.ts')).toBe("'src/my file.ts' ");
    expect(shellPathInsertText('src/index.ts')).toBe('src/index.ts ');
    expect(shellDirectoryInsertText('src/components')).toBe('src/components/');
    expect(shellDirectoryInsertText('src/my dir')).toBe("'src/my dir/'");
    expect(shellDirectoryInsertText('src/my dir', 'powershell')).toBe(
      "'src/my dir/'",
    );
    expect(shellDirectoryInsertText('src/my dir', 'cmd')).toBe('"src/my dir/"');
    expect(shellDirectoryInsertText('./')).toBe('./');
  });

  it('normalizes the daemon shell capability value', () => {
    expect(resolveShellKind('cmd')).toBe('cmd');
    expect(resolveShellKind('powershell')).toBe('powershell');
    expect(resolveShellKind('bash')).toBe('bash');
    expect(resolveShellKind(undefined)).toBeUndefined();
    expect(resolveShellKind('unknown')).toBeUndefined();
  });
});
