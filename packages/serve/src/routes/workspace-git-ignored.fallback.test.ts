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

beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ignore-fallback-')),
  );
  repo = path.join(directory, 'repo');
  await fs.mkdir(repo);
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
  await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
});

afterEach(async () => {
  clearGitIgnoredCacheForTesting();
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

const stanzas = (prefix: string, n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `[branch "${prefix}-${i}"]\n\tremote = origin\n\tmerge = refs/heads/${prefix}-${i}\n`,
  ).join('');

type ExecCb = (
  error: Parameters<NonNullable<Parameters<typeof execFile>[3]>>[0],
  stdout: string,
  stderr: string,
) => void;

/**
 * Hold the first probe's callback after real git has already read its rules,
 * so a rule edit can land inside the in-flight window. Later probes pass
 * through untouched.
 */
async function holdFirstProbe() {
  const exec = vi.mocked(execFile);
  const actualCp =
    await vi.importActual<typeof import('node:child_process')>(
      'node:child_process',
    );
  let started!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((r) => {
    started = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let held = false;
  exec.mockImplementation(((
    file: string,
    args: readonly string[] | undefined,
    options: Parameters<typeof execFile>[2],
    callback: ExecCb,
  ) =>
    actualCp.execFile(file, args, options, (error, stdout, stderr) => {
      if (held) {
        callback(error, String(stdout), String(stderr));
        return;
      }
      held = true;
      started();
      void gate.then(() => callback(error, String(stdout), String(stderr)));
    })) as typeof execFile);
  return { ready, release: () => release() };
}

const query = (paths: string[]) => getGitIgnoredPaths(repo, paths, process.env);

// Git config on Windows rejects backslash-separated absolute paths; write
// POSIX separators into config while using native paths for filesystem calls.
const toConfigPath = (filePath: string): string => filePath.replace(/\\/g, '/');

describe('unfingerprinted git-ignore fallback', () => {
  it('probes per call instead of coalescing when .git/config exceeds the parse cap', async () => {
    await fs.appendFile(
      path.join(repo, '.git', 'config'),
      stanzas('big', 20000),
    );
    expect(
      (await fs.stat(path.join(repo, '.git', 'config'))).size,
    ).toBeGreaterThan(1024 * 1024);

    const exec = vi.mocked(execFile);
    exec.mockClear();
    const held = await holdFirstProbe();
    const first = query(['a.log', 'a.tmp']);
    await held.ready;
    // A rule edit lands while the first probe is still in flight.
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n*.tmp\n');
    const concurrent = query(['a.log', 'a.tmp']);
    // Let the concurrent caller join the in-flight probe before releasing.
    await new Promise((r) => setTimeout(r, 50));
    held.release();
    expect(await first).toEqual(['a.log']);
    expect(await concurrent).toEqual(['a.log', 'a.tmp']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('does not reuse an in-flight verdict after an external core.excludesFile edit', async () => {
    const excludes = path.join(directory, 'global-excludes');
    await fs.writeFile(excludes, '*.secret\n');
    await fs.appendFile(
      path.join(repo, '.git', 'config'),
      `[core]\n\texcludesFile = ${toConfigPath(excludes)}\n` +
        stanzas('big', 20000),
    );

    const held = await holdFirstProbe();
    const first = query(['a.log', 'secret.x']);
    await held.ready;
    await fs.writeFile(excludes, '*.secret\n*.x\n');
    const concurrent = query(['a.log', 'secret.x']);
    // Let the concurrent caller join the in-flight probe before releasing.
    await new Promise((r) => setTimeout(r, 50));
    held.release();
    expect(await first).toEqual(['a.log']);
    expect(await concurrent).toEqual(['a.log', 'secret.x']);
    expect(await query(['a.log', 'secret.x'])).toEqual(['a.log', 'secret.x']);
  });

  it('does not reuse an in-flight verdict after an included config edit beyond the include cap', async () => {
    const excludes = path.join(directory, 'included-excludes');
    await fs.writeFile(excludes, '*.secret\n');
    const incDir = path.join(repo, '.git', 'inc');
    await fs.mkdir(incDir);
    const parts: string[] = [];
    for (let i = 0; i < 17; i += 1) {
      const file = path.join(incDir, `c${i}.cfg`);
      await fs.writeFile(
        file,
        i === 0
          ? `[core]\n\texcludesFile = ${toConfigPath(excludes)}\n`
          : '# pad\n',
      );
      parts.push(`[include]\n\tpath = ${toConfigPath(file)}\n`);
    }
    await fs.appendFile(path.join(repo, '.git', 'config'), parts.join(''));
    // Include count exceeds MAX_INCLUDED_CONFIG_FILES, so the repo cannot be
    // fingerprinted even though the config itself is small.
    expect(
      (await fs.stat(path.join(repo, '.git', 'config'))).size,
    ).toBeLessThan(1024 * 1024);

    const held = await holdFirstProbe();
    const first = query(['a.log', 'secret.x']);
    await held.ready;
    await fs.writeFile(excludes, '*.secret\n*.x\n');
    const concurrent = query(['a.log', 'secret.x']);
    // Let the concurrent caller join the in-flight probe before releasing.
    await new Promise((r) => setTimeout(r, 50));
    held.release();
    expect(await first).toEqual(['a.log']);
    expect(await concurrent).toEqual(['a.log', 'secret.x']);
    expect(await query(['a.log', 'secret.x'])).toEqual(['a.log', 'secret.x']);
  });
});
