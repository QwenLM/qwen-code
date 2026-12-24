/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

it('reads tools from the verified HEAD snapshot while worktree files change', () => {
  const ws = mkdtempSync(join(tmpdir(), 'ro-git-snapshot-'));
  roots.push(ws);
  git(ws, 'init', '-q');
  git(ws, 'config', 'user.email', 'test@example.invalid');
  git(ws, 'config', 'user.name', 'Test');
  const committed: Record<string, string> = {
    'state.ts': 'COMMITTED_A\n',
    'nested/util.ts': 'export const value = 1;\n',
  };
  for (const [path, content] of Object.entries(committed)) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), content);
  }
  git(ws, 'add', '-A');
  git(ws, 'commit', '-q', '-m', 'COMMITTED_A');
  writeFileSync(join(ws, 'state.ts'), 'LOCAL_ONLY\n');
  writeFileSync(join(ws, 'nested/util.ts'), 'STAGED_ONLY\n');
  writeFileSync(join(ws, 'untracked.ts'), 'UNTRACKED_ONLY\n');
  git(ws, 'add', 'nested/util.ts');
  const call = (name: string, args: object) =>
    JSON.parse(executeRestrictedReadOnlyTool(ws, name, args));
  expect(call('read_file', { path: 'state.ts' }).content).toBe('COMMITTED_A');
  expect(call('read_file', { path: 'nested/util.ts' }).content).toBe(
    'export const value = 1;',
  );
  expect(
    call('list_directory', {}).entries.map((e: { name: string }) => e.name),
  ).toEqual(['nested', 'state.ts']);
  expect(call('glob', { pattern: '**/*.ts' }).files).toEqual([
    'nested/util.ts',
    'state.ts',
  ]);
  expect(
    call('grep_search', { pattern: 'LOCAL_ONLY|STAGED_ONLY|UNTRACKED_ONLY' })
      .matches,
  ).toEqual([]);
  expect(call('grep_search', { pattern: 'COMMITTED_A' }).matches).toEqual([
    { path: 'state.ts', line: 1, text: 'COMMITTED_A' },
  ]);
});
