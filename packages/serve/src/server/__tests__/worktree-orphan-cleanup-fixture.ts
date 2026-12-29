/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import type { WorktreeCleanupPlan } from '../worktree-orphan-cleanup.js';

export function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

export interface OrphanCleanupFixtureState {
  repoParent: string;
  repoRoot: string;
  caseSensitiveFilesystem: boolean;
}

export function setupOrphanCleanupFixture(options?: {
  onState?: (state: OrphanCleanupFixtureState) => void;
  onAfterEach?: () => void;
}) {
  // Repo sits one level down so afterEach removes the worktrees dir and
  // any siblings wholesale.
  let templateRoot: string;
  let templateRepo: string;
  let repoParent = '';
  let repoRoot = '';
  let caseSensitiveFilesystem = false;

  const publishState = () => {
    options?.onState?.({ repoParent, repoRoot, caseSensitiveFilesystem });
  };

  beforeAll(() => {
    templateRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-orphan-cleanup-tpl-')),
    );
    templateRepo = path.join(templateRoot, 'repo');
    fs.mkdirSync(templateRepo);
    git(templateRepo, 'init', '-q');
    // Name the initial branch without `git init -b` (git < 2.28 lacks it).
    git(templateRepo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(templateRepo, 'config', 'user.email', 't@e.com');
    git(templateRepo, 'config', 'user.name', 't');
    git(templateRepo, 'config', 'commit.gpgsign', 'false');
    const emptyExcludes = path.join(templateRoot, 'empty-excludes');
    fs.writeFileSync(emptyExcludes, '');
    git(templateRepo, 'config', 'core.excludesFile', emptyExcludes);
    fs.writeFileSync(
      path.join(templateRepo, '.gitignore'),
      'secret.env\nnode_modules/\n',
    );
    git(templateRepo, 'add', '.');
    git(templateRepo, 'commit', '-qm', 'init', '--no-verify');
    const caseProbe = path.join(templateRoot, 'case-probe');
    fs.writeFileSync(caseProbe, '');
    caseSensitiveFilesystem = !fs.existsSync(
      path.join(templateRoot, 'CASE-PROBE'),
    );
    fs.rmSync(caseProbe);
    publishState();
  });

  afterAll(() => {
    fs.rmSync(templateRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    repoParent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-orphan-cleanup-')),
    );
    repoRoot = path.join(repoParent, 'repo');
    fs.cpSync(templateRepo, repoRoot, {
      recursive: true,
      preserveTimestamps: true,
    });
    publishState();
  });

  afterEach(() => {
    options?.onAfterEach?.();
    fs.rmSync(repoParent, { recursive: true, force: true });
  });

  function archives(sessionId: string): string[] {
    return fs
      .readdirSync(repoParent)
      .filter(
        (n) =>
          n.startsWith(`${sessionId}.`) &&
          n.endsWith('.worktree-snapshot.tar.gz'),
      )
      .map((n) => path.join(repoParent, n));
  }

  function archiveMetas(sessionId: string): string[] {
    return fs
      .readdirSync(repoParent)
      .filter(
        (n) =>
          n.startsWith(`${sessionId}.`) &&
          n.endsWith('.worktree-snapshot.json'),
      )
      .map((n) => path.join(repoParent, n));
  }

  async function planFor(slug: string): Promise<WorktreeCleanupPlan> {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main');
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = `session-${slug}`;
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const sidecar: WorktreeSession = {
      slug,
      worktreePath,
      worktreeBranch: result.worktree!.branch,
      originalCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
    };
    return {
      sessionId,
      sidecar,
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
  }

  function editAtCaptureStart(sessionId: string, edit: () => void) {
    let edited = false;
    const timer = setInterval(() => {
      const name = fs
        .readdirSync(repoParent)
        .find(
          (entry) =>
            entry.startsWith(`${sessionId}.`) &&
            entry.includes('.worktree-snapshot.tar.gz.') &&
            entry.endsWith('.tmp'),
        );
      let captureStarted = false;
      try {
        // Wait until the large payload is streaming, not just creation of the
        // temp output: the small edited entries have then already been read.
        captureStarted =
          name !== undefined &&
          fs.statSync(path.join(repoParent, name)).size >= 1024 * 1024;
      } catch {
        return;
      }
      if (!captureStarted) return;
      clearInterval(timer);
      edit();
      edited = true;
    }, 5);
    return {
      edited: () => edited,
      stop: () => clearInterval(timer),
    };
  }

  async function carriedPlan(
    slug: string,
    recordOverlay: boolean,
  ): Promise<WorktreeCleanupPlan> {
    // A dirty source: a tracked edit plus an untracked file, both carried
    // into a detached session worktree. The overlay is the checkout's only
    // content (no commit was added inside it).
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(result.success).toBe(true);
    const carriedEntries = result.carriedEntries!;
    expect(carriedEntries.length).toBeGreaterThan(0);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = `session-${slug}`;
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const sidecar: WorktreeSession = {
      slug,
      worktreePath,
      worktreeBranch: '',
      originalCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
      ...(recordOverlay ? { carriedEntries } : {}),
    };
    return {
      sessionId,
      sidecar,
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
  }

  return {
    archives,
    archiveMetas,
    planFor,
    editAtCaptureStart,
    carriedPlan,
  };
}
