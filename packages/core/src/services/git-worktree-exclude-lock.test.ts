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

let repo: string | undefined;

afterEach(async () => {
  if (repo) {
    await fs.rm(repo, { recursive: true, force: true });
    repo = undefined;
  }
});

describe('worktree info/exclude mutation lock', () => {
  it('keeps the standby/worktree rule when the marker rewrite races the append', async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-exclude-lock-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
      cwd: repo,
    });
    await fs.writeFile(path.join(repo, 'README.md'), '# fixture\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'initial'], { cwd: repo });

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

    const excluded = await fs.readFile(
      path.join(repo, '.git', 'info', 'exclude'),
      'utf8',
    );
    expect(excluded).toContain('/.qwen-session');
    expect(excluded).toContain('/.worktrees/race-slug/');
  }, 15000);
});
