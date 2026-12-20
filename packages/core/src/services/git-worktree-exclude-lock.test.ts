/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureWorktreeSessionMarkerExcluded,
  GitWorktreeService,
} from './gitWorktreeService.js';

const writeHold = vi.hoisted(() => ({
  holdNextExcludeWrite: false,
  started: undefined as undefined | (() => void),
  release: undefined as undefined | (() => void),
  holdNextTmpWrite: false,
  tmpStarted: undefined as undefined | (() => void),
  tmpRelease: undefined as undefined | (() => void),
  appendDone: undefined as undefined | (() => void),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = (async (...args: unknown[]) => {
    const target = String(args[0]);
    if (
      writeHold.holdNextExcludeWrite &&
      target.endsWith(path.join('info', 'exclude'))
    ) {
      writeHold.holdNextExcludeWrite = false;
      const release = new Promise<void>((resolve) => {
        writeHold.release = resolve;
      });
      writeHold.started?.();
      await release;
    } else if (
      writeHold.holdNextTmpWrite &&
      target.endsWith('.tmp') &&
      target.includes(`${path.sep}exclude.`)
    ) {
      writeHold.holdNextTmpWrite = false;
      const release = new Promise<void>((resolve) => {
        writeHold.tmpRelease = resolve;
      });
      writeHold.tmpStarted?.();
      await release;
    }
    return (actual.writeFile as (...inner: unknown[]) => Promise<void>)(
      ...args,
    );
  }) as typeof actual.writeFile;
  const appendFile = (async (...args: unknown[]) => {
    const result = await (
      actual.appendFile as (...inner: unknown[]) => Promise<void>
    )(...args);
    writeHold.appendDone?.();
    return result;
  }) as typeof actual.appendFile;
  return {
    ...actual,
    writeFile,
    appendFile,
    default: { ...actual, writeFile, appendFile },
  };
});

const tempDirs: string[] = [];

async function makeRepo(prefix: string): Promise<string> {
  const repo = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(repo);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
    cwd: repo,
  });
  await fs.writeFile(path.join(repo, 'README.md'), '# fixture\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'initial'], { cwd: repo });
  return repo;
}

async function readExclude(repo: string): Promise<string> {
  return fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('worktree info/exclude mutation lock', () => {
  it('keeps the standby/worktree rule when the marker rewrite races the append', async () => {
    const repo = await makeRepo('qwen-wt-exclude-lock-');
    const service = new GitWorktreeService(repo, {
      worktreeRoot: '.worktrees',
    });
    const started = new Promise<void>((resolve) => {
      writeHold.started = resolve;
    });
    writeHold.holdNextExcludeWrite = true;
    const markerPromise = ensureWorktreeSessionMarkerExcluded(repo);
    await started;

    const appended = new Promise<void>((resolve) => {
      writeHold.appendDone = resolve;
    });
    const warmPromise = service.ensureWorktreesGitignored('race-slug');
    await Promise.race([
      appended,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
    writeHold.release?.();
    await Promise.all([markerPromise, warmPromise]);

    const excluded = await readExclude(repo);
    expect(excluded).toContain('/.qwen-session');
    expect(excluded).toContain('/.worktrees/race-slug/');
  }, 15000);

  it('shares the lock across symlinked workspace path spellings', async () => {
    const repo = await makeRepo('qwen-wt-exclude-alias-');
    const aliasRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-exclude-link-')),
    );
    tempDirs.push(aliasRoot);
    const aliasRepo = path.join(aliasRoot, 'workspace-link');
    await fs.symlink(repo, aliasRepo, 'dir');
    const service = new GitWorktreeService(repo, {
      worktreeRoot: '.worktrees',
    });
    const started = new Promise<void>((resolve) => {
      writeHold.started = resolve;
    });
    writeHold.holdNextExcludeWrite = true;
    const markerPromise = ensureWorktreeSessionMarkerExcluded(aliasRepo);
    await started;

    const appended = new Promise<void>((resolve) => {
      writeHold.appendDone = resolve;
    });
    const warmPromise = service.ensureWorktreesGitignored('alias-slug');
    await Promise.race([
      appended,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
    writeHold.release?.();
    await Promise.all([markerPromise, warmPromise]);

    const excluded = await readExclude(repo);
    expect(excluded).toContain('/.qwen-session');
    expect(excluded).toContain('/.worktrees/alias-slug/');
  }, 15000);

  it('serializes removeCustomWorktreeExcludeRule with a concurrent rule append', async () => {
    const repo = await makeRepo('qwen-wt-exclude-remove-');
    const service = new GitWorktreeService(repo, {
      worktreeRoot: '.worktrees',
    });
    await service.ensureWorktreesGitignored('gone');
    await service.ensureWorktreesGitignored('kept');
    const started = new Promise<void>((resolve) => {
      writeHold.tmpStarted = resolve;
    });
    writeHold.holdNextTmpWrite = true;
    const removePromise = service.removeCustomWorktreeExcludeRule('gone');
    await started;

    const appended = new Promise<void>((resolve) => {
      writeHold.appendDone = resolve;
    });
    const ensurePromise = service.ensureWorktreesGitignored('added');
    await Promise.race([
      appended,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
    writeHold.tmpRelease?.();
    await Promise.all([removePromise, ensurePromise]);

    const excluded = await readExclude(repo);
    expect(excluded).not.toContain('/.worktrees/gone/');
    expect(excluded).toContain('/.worktrees/kept/');
    expect(excluded).toContain('/.worktrees/added/');
  }, 15000);
});
