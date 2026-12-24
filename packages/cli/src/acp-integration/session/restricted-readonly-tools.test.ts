/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  executeRestrictedReadOnlyTool,
  isSensitiveWorkspacePath,
  RESTRICTED_READONLY_LIMITS,
} from './restricted-readonly-tools.js';
import { createWorkspaceFixture } from './restricted-readonly-tools.test-helper.js';

describe('restricted read-only workspace tools', () => {
  it('supports read_file, list_directory, glob and grep_search inside the workspace', () => {
    const { ws } = createWorkspaceFixture();

    const readWhole = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'README.md' }),
    );
    expect(readWhole).toEqual({
      path: 'README.md',
      totalLines: 3,
      startLine: 1,
      endLine: 3,
      content: '# Sample\nline 2\nline 3',
    });

    const readPaged = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        file_path: join(ws, 'src', 'app.ts'),
        offset: 1,
        limit: 2,
      }),
    );
    expect(readPaged).toEqual({
      path: 'src/app.ts',
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      content: 'export function greet(name: string) {\n  return `hi ${name}`;',
    });

    // Safe env templates, .gitignore, .github, in-workspace symlinks and empty files remain readable.
    for (const allowed of [
      '.env.example',
      '.env.sample',
      '.env.template',
      '.gitignore',
      '.github/workflows/ci.yml',
      'link-safe.ts',
    ]) {
      const res = JSON.parse(
        executeRestrictedReadOnlyTool(ws, 'read_file', { path: allowed }),
      );
      expect(res.error).toBeUndefined();
      expect(res.content.length).toBeGreaterThan(0);
    }

    const empty = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'src/empty.txt' }),
    );
    expect(empty).toMatchObject({
      path: 'src/empty.txt',
      totalLines: 0,
      content: '',
    });

    const missing = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'src/nonexistent.ts',
      }),
    );
    expect(missing).toEqual({
      error: 'File not found',
      path: 'src/nonexistent.ts',
    });

    const binary = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'src/binary.bin',
      }),
    );
    expect(binary).toEqual({
      path: 'src/binary.bin',
      skipped: true,
      reason: 'Binary file skipped',
    });

    const listed = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'list_directory', {}),
    );
    const names = listed.entries.map((e: { name: string }) => e.name);
    expect(names).toContain('README.md');
    expect(names).toContain('src');
    expect(names).toContain('.env.example');
    expect(names).toContain('link-safe.ts');
    expect(names).not.toContain('.env');
    expect(names).not.toContain('.env.local');
    expect(names).not.toContain('.env.production');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('link-outside.txt');
    expect(names).not.toContain('link-outside-dir');
    expect(names).not.toContain('link-env.txt');
    expect(names).not.toContain('link-git-config.txt');
    expect(names).not.toContain('broken-link.txt');

    const globbed = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*.ts' }),
    );
    expect(globbed.files).toEqual(['src/app.ts', 'src/nested/util.ts']);

    const globbedEnv = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '.env*' }),
    );
    expect(globbedEnv.files).toEqual([
      '.env.example',
      '.env.sample',
      '.env.template',
    ]);
    const globbedBinary = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*.bin' }),
    );
    expect(globbedBinary.files).toEqual(['src/binary.bin']);

    const grepped = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'FIND_ME_42|SECRET',
      }),
    );
    expect(grepped.matches).toEqual([
      {
        path: 'src/nested/util.ts',
        line: 1,
        text: 'export const NEEDLE = "FIND_ME_42";',
      },
    ]);
    expect(grepped.skippedBinaryFiles).toBeGreaterThanOrEqual(1);

    const greppedFiltered = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'VERSION',
        path: 'src',
        glob: '*.ts',
      }),
    );
    expect(greppedFiltered.matches).toEqual([
      {
        path: 'src/app.ts',
        line: 1,
        text: 'export const VERSION = "1.2.3";',
      },
    ]);

    const greppedSingleFile = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'greet',
        path: 'src/app.ts',
      }),
    );
    expect(greppedSingleFile.matches).toHaveLength(1);
  });

  it('rejects path traversal, out-of-workspace absolute paths, symlink escapes, sensitive files and FIFOs', () => {
    const { ws, outside } = createWorkspaceFixture();

    const deniedReadPaths = [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      join(outside, 'secret.txt'),
      '/etc/passwd',
      'link-outside.txt',
      'link-outside-dir/secret.txt',
      'link-outside-dir/does-not-exist.txt',
      'broken-link.txt',
      '.env',
      '.ENV',
      '.env.local',
      '.env.production',
      '.envrc',
      'src/.env',
      'src/../.env',
      'link-env.txt',
      '.git',
      '.git/config',
      '.git/credentials',
      '.git/hooks/pre-commit',
      '.git-credentials',
      'link-git-config.txt',
      'src\0app.ts',
    ];

    for (const denied of deniedReadPaths) {
      expect(
        () => executeRestrictedReadOnlyTool(ws, 'read_file', { path: denied }),
        `read_file should reject ${denied}`,
      ).toThrow();
    }

    for (const deniedDir of [
      '..',
      outside,
      'link-outside-dir',
      '.git',
      '.git/hooks',
    ]) {
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'list_directory', {
            path: deniedDir,
          }),
        `list_directory should reject ${deniedDir}`,
      ).toThrow();
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'glob', {
            pattern: '**/*',
            path: deniedDir,
          }),
        `glob should reject path ${deniedDir}`,
      ).toThrow();
      expect(
        () =>
          executeRestrictedReadOnlyTool(ws, 'grep_search', {
            pattern: '.*',
            path: deniedDir,
          }),
        `grep_search should reject path ${deniedDir}`,
      ).toThrow();
    }

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '../*' }),
    ).toThrow();
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '/etc/*' }),
    ).toThrow();
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'a',
        glob: '../secret*',
      }),
    ).toThrow();

    if (process.platform === 'linux') {
      const fifoPath = join(ws, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);
      expect(() =>
        executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'pipe.fifo' }),
      ).toThrow(/Non-regular/i);
    }

    expect(isSensitiveWorkspacePath('.env.example')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.sample')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.template')).toBe(false);
    expect(isSensitiveWorkspacePath('.env.example.local')).toBe(true);
    expect(isSensitiveWorkspacePath('nested/.git/config')).toBe(true);
  });

  it('skips oversized directories during glob/grep and truncates oversized list_directory', () => {
    const { ws } = createWorkspaceFixture();
    const hugeDir = join(ws, 'huge');
    mkdirSync(hugeDir);
    for (let i = 0; i < RESTRICTED_READONLY_LIMITS.maxDirScanEntries + 5; i++) {
      writeFileSync(join(hugeDir, `f-${i}.txt`), 'MARKER\n');
    }

    const globRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: '**/*.txt' }),
    );
    expect(globRes.skippedLargeDirs).toBe(1);
    expect(globRes.truncated).toBe(true);
    expect(globRes.files.some((f: string) => f.startsWith('huge/'))).toBe(
      false,
    );

    const grepRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', { pattern: 'MARKER' }),
    );
    expect(grepRes.skippedLargeDirs).toBe(1);
    expect(grepRes.matches).toEqual([]);

    const listRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'list_directory', { path: 'huge' }),
    );
    expect(listRes.truncated).toBe(true);
    expect(listRes.entries).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxDirEntries,
    );
  });

  it('skips vendor and dependency directories even when addressed explicitly by path', () => {
    const { ws } = createWorkspaceFixture();
    const globResult = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', {
        pattern: '**/*',
        path: 'node_modules',
      }),
    );
    expect(globResult.files).toEqual([]);
    const grepResult = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'IN_NODE_MODULES',
        path: 'node_modules/pkg',
      }),
    );
    expect(grepResult.matches).toEqual([]);

    const vendorGlob = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', {
        pattern: '**/*',
        path: 'vendor',
      }),
    );
    expect(vendorGlob.files).toEqual([]);
    const vendorGrep = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'IN_VENDOR',
        path: 'vendor/inner',
      }),
    );
    expect(vendorGrep.matches).toEqual([]);

    const nodeFileGrep = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'IN_NODE_MODULES',
        path: 'node_modules/pkg/index.js',
      }),
    );
    expect(nodeFileGrep.matches).toEqual([]);
    const vendorFileGrep = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'IN_VENDOR',
        path: 'vendor/inner/lib.ts',
      }),
    );
    expect(vendorFileGrep.matches).toEqual([]);
  });

  it('distinguishes an exact grep match cap from cross-file truncation', () => {
    const { ws } = createWorkspaceFixture();
    const matchingLines = Array.from(
      { length: RESTRICTED_READONLY_LIMITS.maxGrepMatches },
      (_, i) => `LIMIT_HIT line ${i + 1}`,
    ).join('\n');
    writeFileSync(join(ws, 'a.txt'), `${matchingLines}\n`);
    writeFileSync(join(ws, 'b.txt'), 'no match\n');

    const exact = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'LIMIT_HIT',
      }),
    );
    expect(exact.matches).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxGrepMatches,
    );
    expect(exact.truncated).toBe(false);

    writeFileSync(join(ws, 'b.txt'), 'LIMIT_HIT extra\n');
    const overflow = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'LIMIT_HIT',
      }),
    );
    expect(overflow.matches).toHaveLength(
      RESTRICTED_READONLY_LIMITS.maxGrepMatches,
    );
    expect(
      overflow.matches.every(
        (match: { path: string }) => match.path === 'a.txt',
      ),
    ).toBe(true);
    expect(overflow.truncated).toBe(true);
  });

  it('rejects single files exceeding 64 KiB on read_file while skipping them in grep_search', () => {
    const { ws } = createWorkspaceFixture();
    writeFileSync(
      join(ws, 'oversized.txt'),
      'A'.repeat(RESTRICTED_READONLY_LIMITS.maxFileBytes + 1),
    );

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'read_file', { path: 'oversized.txt' }),
    ).toThrow(/size limit/i);

    const grepRes = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', { pattern: 'AAA' }),
    );
    expect(grepRes.skippedLargeFiles).toBe(1);
    expect(grepRes.matches).toEqual([]);
  });
  it('returns recoverable tool errors and rejects invalid argument schemas', () => {
    const { ws } = createWorkspaceFixture();

    const invalidRegex = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', { pattern: '(' }),
    );
    expect(invalidRegex.error).toBe('Invalid regular expression pattern');
    expect(invalidRegex.matches).toEqual([]);

    const missingList = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'list_directory', {
        path: 'missing-dir',
      }),
    );
    expect(missingList).toEqual({
      error: 'Directory not found',
      path: 'missing-dir',
    });

    const missingGlob = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'glob', {
        pattern: '**/*',
        path: 'missing-dir',
      }),
    );
    expect(missingGlob).toEqual({
      path: 'missing-dir',
      pattern: '**/*',
      files: [],
      truncated: false,
      error: 'Directory not found',
    });

    const missingGrep = JSON.parse(
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: 'FIND_ME_42',
        path: 'missing-path',
      }),
    );
    expect(missingGrep).toEqual({
      path: 'missing-path',
      pattern: 'FIND_ME_42',
      matches: [],
      truncated: false,
      error: 'Path not found',
    });

    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'README.md',
        file_path: 'src/app.ts',
      }),
    ).toThrow(/Invalid arguments for read_file/);
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'read_file', {
        path: 'README.md',
        unexpected: true,
      }),
    ).toThrow(/Invalid arguments for read_file/);

    const overlongPattern = 'a'.repeat(
      RESTRICTED_READONLY_LIMITS.maxPatternLength + 1,
    );
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'glob', { pattern: overlongPattern }),
    ).toThrow(/Invalid arguments for glob/);
    expect(() =>
      executeRestrictedReadOnlyTool(ws, 'grep_search', {
        pattern: overlongPattern,
      }),
    ).toThrow(/Invalid arguments for grep_search/);
  });
});
