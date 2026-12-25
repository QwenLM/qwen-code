/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearGitIgnoredCacheForTesting,
  getGitIgnoredPaths,
} from '../server/git-ignored.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

let directory: string;
let repo: string;
let rulesPath: string;

function branchStanzas(count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `[branch "bulk-${i}"]\n\tremote = origin\n\tmerge = refs/heads/bulk-${i}\n`,
  ).join('');
}

async function appendConfig(text: string): Promise<void> {
  await fs.appendFile(path.join(repo, '.git', 'config'), text);
}

// Git config on Windows rejects backslash-separated absolute paths; write
// POSIX separators into config while using native paths for filesystem calls.
const toConfigPath = (filePath: string): string => filePath.replace(/\\/g, '/');

const query = (paths: string[]) => getGitIgnoredPaths(repo, paths, process.env);

beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ignore-config-')),
  );
  repo = path.join(directory, 'repo');
  rulesPath = path.join(directory, 'rules');
  await fs.mkdir(repo);
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
  await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
  await fs.writeFile(rulesPath, '*.bak\n');
});

afterEach(async () => {
  clearGitIgnoredCacheForTesting();
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('git config ignore directive parsing', () => {
  it('keeps core.excludesFile authoritative after a comment line ending in a backslash', async () => {
    // >64 KiB so the config is fingerprinted; the trailing backslash lives in a
    // comment and must not swallow the following [core] section.
    await appendConfig(
      `${branchStanzas(1200)}# copy from C:\\old\\\n[core]\n\texcludesFile = ${toConfigPath(rulesPath)}\n`,
    );
    expect(
      (await fs.stat(path.join(repo, '.git', 'config'))).size,
    ).toBeGreaterThan(64 * 1024);

    const exec = vi.mocked(execFile);
    exec.mockClear();
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    await fs.writeFile(rulesPath, '*.bak\n*.tmp\n');
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log', 'a.tmp']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('treats an escaped trailing backslash as a literal value, not a continuation', async () => {
    await appendConfig(
      `${branchStanzas(1200)}[alias]\n\tx = a\\\\\n[core]\n\texcludesFile = ${toConfigPath(rulesPath)}\n`,
    );

    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    await fs.writeFile(rulesPath, '*.bak\n*.tmp\n');
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log', 'a.tmp']);
  });

  it('joins backslash-continued config values before reading core.excludesFile', async () => {
    const configRulesPath = toConfigPath(rulesPath);
    const head = configRulesPath.slice(0, configRulesPath.lastIndexOf('/') + 1);
    const tail = configRulesPath.slice(head.length);
    expect(`${head}${tail}`).toBe(configRulesPath);
    await appendConfig(
      `${branchStanzas(1200)}[core]\n\texcludesFile = ${head}\\\n${tail}\n`,
    );

    const exec = vi.mocked(execFile);
    exec.mockClear();
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    await fs.writeFile(rulesPath, '*.bak\n*.tmp\n');
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log', 'a.tmp']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('falls back to per-call probes when a logical line exceeds the continuation limit', async () => {
    // A legal [alias] value continued across 1500 physical lines exceeds the
    // 1024-line join budget, so the repo stays unfingerprintable and each
    // request delegates to real git instead of blocking the parser.
    await appendConfig(
      `[alias]\n\tlong = ${'x\\\n'.repeat(1500)}end\n[core]\n\texcludesFile = ${toConfigPath(rulesPath)}\n`,
    );

    const exec = vi.mocked(execFile);
    exec.mockClear();
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  // A trailing-space filename is only representable on POSIX filesystems.
  it.skipIf(process.platform === 'win32')(
    'preserves a quoted trailing space in core.excludesFile',
    async () => {
      const spacedRules = `${rulesPath} `;
      await fs.writeFile(spacedRules, '*.bak\n');
      await appendConfig(
        `${branchStanzas(1200)}[core]\n\texcludesFile = "${toConfigPath(spacedRules)}"\n`,
      );

      const exec = vi.mocked(execFile);
      exec.mockClear();
      expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log']);
      expect(exec).toHaveBeenCalledTimes(1);

      await fs.writeFile(spacedRules, '*.bak\n*.tmp\n');
      expect(await query(['a.log', 'a.tmp'])).toEqual(['a.log', 'a.tmp']);
      expect(exec).toHaveBeenCalledTimes(2);
    },
  );
});
