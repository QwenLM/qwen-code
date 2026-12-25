/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { executeRestrictedReadOnlyTool } from './restricted-readonly-tools.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}
function gitWorkspace(files: Record<string, string>) {
  const ws = mkdtempSync(join(tmpdir(), 'ro-git-snapshot-'));
  roots.push(ws);
  git(ws, 'init', '-q');
  git(ws, 'config', 'user.email', 'test@example.invalid');
  git(ws, 'config', 'user.name', 'Test');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), content);
  }
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'COMMITTED_A');
  return { ws, head: git(ws, 'rev-parse', 'HEAD').trim() };
}
function withGitPath<T>(dir: string, fn: () => T): T {
  const old = process.env['PATH'];
  process.env['PATH'] = `${dir}:${old ?? '/usr/bin:/bin'}`;
  try {
    return fn();
  } finally {
    process.env['PATH'] = old;
  }
}
function callTool(ws: string, name: string, args: object) {
  return JSON.parse(executeRestrictedReadOnlyTool(ws, name, args));
}
const realGit = (process.env['PATH'] ?? '')
  .split(delimiter)
  .map((dir) => join(dir, process.platform === 'win32' ? 'git.exe' : 'git'))
  .find((candidate) => existsSync(candidate))!;

it('reads tools and relative matches from the verified HEAD snapshot while worktree files change', () => {
  const { ws } = gitWorkspace({
    'root.ts': 'COMMITTED_A\n',
    'src/direct.ts': 'export const value = 1; // marker\n',
    'src/nested/deep.ts': 'DEPTH_A // marker\n',
  });
  writeFileSync(join(ws, 'root.ts'), 'LOCAL_ONLY\n');
  writeFileSync(join(ws, 'src/direct.ts'), 'STAGED_ONLY\n');
  writeFileSync(join(ws, 'untracked.ts'), 'UNTRACKED_ONLY\n');
  git(ws, 'add', 'src/direct.ts');
  expect(
    ['root.ts', 'src/direct.ts'].map(
      (path) => callTool(ws, 'read_file', { path }).content,
    ),
  ).toEqual(['COMMITTED_A', 'export const value = 1; // marker']);
  const files = (pattern: string, path = '.') =>
    callTool(ws, 'glob', { pattern, ...(path === '.' ? {} : { path }) }).files;
  expect(files('*.ts')).toEqual(['root.ts']);
  expect(files('src/**/*.ts')).toEqual(['src/direct.ts', 'src/nested/deep.ts']);
  expect(files('src/*.ts')).toEqual(['src/direct.ts']);
  expect(files('nested/*.ts', 'src')).toEqual(['src/nested/deep.ts']);
  expect(
    callTool(ws, 'grep_search', {
      pattern: 'LOCAL_ONLY|STAGED_ONLY|UNTRACKED_ONLY',
    }).matches,
  ).toEqual([]);
  expect(
    callTool(ws, 'grep_search', {
      path: 'src',
      pattern: 'marker',
      glob: 'nested/*.ts',
    }).matches,
  ).toEqual([
    { path: 'src/nested/deep.ts', line: 1, text: 'DEPTH_A // marker' },
  ]);
});
it('keeps an empty subdirectory snapshot and leading-space Git prefixes', () => {
  const { ws } = gitWorkspace({
    'root.txt': 'ROOT_LOCKED\n',
    ' demo/state.ts': 'LEADING_SPACE_OK\n',
  });
  const sub = join(ws, 'subdir');
  mkdirSync(sub);
  writeFileSync(join(sub, 'state.ts'), 'LOCAL_ONLY\n');
  expect(callTool(sub, 'read_file', { path: 'state.ts' })).toEqual({
    error: 'File not found',
    path: 'state.ts',
  });
  expect(callTool(sub, 'list_directory', {}).entries).toEqual([]);
  expect(
    callTool(sub, 'grep_search', { pattern: 'LOCAL_ONLY' }).matches,
  ).toEqual([]);
  const spaced = join(ws, ' demo');
  expect(callTool(spaced, 'read_file', { path: 'state.ts' }).content).toBe(
    'LEADING_SPACE_OK',
  );
});

it.skipIf(process.platform === 'win32')(
  'pins the validated commit and batches blob reads when HEAD flips mid-probe',
  () => {
    const files: Record<string, string> = {
      'state.ts': 'COMMITTED_A\n',
      'large.ts': `${'L'.repeat(132 * 1024)}\n`,
    };
    for (let i = 0; i < 70; i++) files[`small/f${i}.ts`] = `small ${i}\n`;
    const { ws, head: first } = gitWorkspace(files);
    writeFileSync(join(ws, 'state.ts'), 'COMMITTED_B\n');
    git(ws, 'add', '-A');
    git(ws, 'commit', '-q', '-m', 'B');
    const second = git(ws, 'rev-parse', 'HEAD').trim();
    git(ws, 'reset', '--hard', first);
    const bin = join(ws, 'bin');
    const log = join(ws, 'cat-file.log');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = "ls-tree" ] && { "${realGit}" checkout -q "${second}"; "${realGit}" "$@"; code=$?; "${realGit}" checkout -q "${first}"; exit $code; }; [ "$arg" = "cat-file" ] && echo x >> "${log}"; done\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const result = withGitPath(bin, () => {
      expect(callTool(ws, 'read_file', { path: 'state.ts' }).content).toBe(
        'COMMITTED_A',
      );
      return callTool(ws, 'grep_search', { pattern: 'NO_SUCH_TEXT' });
    });
    expect(result).toMatchObject({
      skippedLargeFiles: 1,
      matches: [],
      truncated: false,
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').length;
    expect(calls).toBeLessThan(10);
  },
);

it('applies the per-directory scan cap to snapshot glob and grep', () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 1001; i++) files[`many/f${i}.txt`] = 'x\n';
  files['many/marker.ts'] = 'MARKER\n';
  const { ws } = gitWorkspace(files);
  expect(callTool(ws, 'glob', { pattern: '**/marker.ts' })).toMatchObject({
    files: [],
    truncated: true,
    skippedLargeDirs: 1,
  });
  expect(callTool(ws, 'grep_search', { pattern: 'MARKER' })).toMatchObject({
    matches: [],
    truncated: true,
    skippedLargeDirs: 1,
  });
});
