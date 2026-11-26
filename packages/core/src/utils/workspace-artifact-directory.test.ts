/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtemp,
  chmod,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_DIRECTORY_ARTIFACT_DEPTH,
  collectRecordableWorkspaceFiles,
  pathHasSkippedArtifactDirectoryAncestor,
  pathHasSkippedDirectoryComponent,
  pathIsOrSitsUnderSkippedArtifactDirectory,
} from './workspace-artifact-directory.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

describe('collectRecordableWorkspaceFiles', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function workspace() {
    const root = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'artifact-dir-')),
    );
    dirs.push(root);
    return root;
  }

  it('skips junk directories, lock files, hidden names, and symlink entries', async () => {
    const root = await workspace();
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'junk.txt'), 'x');
    await mkdir(path.join(root, 'keep'), { recursive: true });
    await writeFile(path.join(root, 'keep', 'report.xlsx'), 'xlsx');
    await writeFile(path.join(root, '.hidden.xlsx'), 'hidden');
    await writeFile(path.join(root, '~$lock.xlsx'), 'lock');
    await writeFile(path.join(root, 'real.txt'), 'real');
    await symlink(path.join(root, 'real.txt'), path.join(root, 'link.txt'));

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files.sort()).toEqual(['keep/report.xlsx', 'real.txt']);
    expect(collected.truncated).toBe(false);
    expect(collected.depthLimited).toBe(false);
    expect(collected.unreadable).toBe(false);
    expect(collected.skippedUnrecordable).toBe(0);
  });

  it('counts files rejected by the recordable predicate', async () => {
    const root = await workspace();
    await writeFile(path.join(root, 'keep.txt'), 'ok');
    await writeFile(path.join(root, 'draft.txt'), 'bad');

    const collected = await collectRecordableWorkspaceFiles(
      root,
      '',
      root,
      (relativePath) => relativePath !== 'draft.txt',
    );
    expect(collected.files).toEqual(['keep.txt']);
    expect(collected.skippedUnrecordable).toBe(1);
  });

  it('passes the workspace-root-relative path to the recordable predicate', async () => {
    const root = await workspace();
    await mkdir(path.join(root, 'nested'), { recursive: true });
    await writeFile(path.join(root, 'nested', 'keep.txt'), 'ok');
    await writeFile(path.join(root, 'nested', 'hidden.txt'), 'bad');

    const seen: string[] = [];
    const collected = await collectRecordableWorkspaceFiles(
      path.join(root, 'nested'),
      'nested',
      root,
      (workspaceRelativePath) => {
        seen.push(workspaceRelativePath);
        return workspaceRelativePath !== 'nested/hidden.txt';
      },
    );
    // The predicate receives the workspace-root-relative form for every
    // child, so callers can judge the path the panel sees.
    expect(collected.files).toEqual(['nested/keep.txt']);
    expect(collected.skippedUnrecordable).toBe(1);
    expect(seen.sort()).toEqual(['nested/hidden.txt', 'nested/keep.txt']);
  });

  it('does not treat a worktree-prefixed subdirectory as skipped', () => {
    expect(
      pathHasSkippedDirectoryComponent('.qwen/worktrees/my-feature/reports'),
    ).toBe(false);
    expect(
      pathHasSkippedDirectoryComponent(
        '.qwen/worktrees/my-feature/node_modules',
      ),
    ).toBe(true);
    expect(pathHasSkippedDirectoryComponent('.qwen/skills')).toBe(true);
    expect(
      pathHasSkippedDirectoryComponent(
        '.worktrees/my-feature/reports',
        '.worktrees',
      ),
    ).toBe(false);
    expect(
      pathHasSkippedDirectoryComponent(
        '.worktrees/my-feature/.hidden/report.md',
        '.worktrees',
      ),
    ).toBe(true);
    expect(
      pathHasSkippedDirectoryComponent(
        '.worktrees/my-feature/reports',
        '../invalid',
      ),
    ).toBe(true);
    // R2-4: nested custom root ending in `.qwen/worktrees` strips the full 3-segment prefix.
    expect(
      pathHasSkippedDirectoryComponent(
        'sub/.qwen/worktrees/my-feature/reports',
        'sub/.qwen/worktrees',
      ),
    ).toBe(false);
    expect(
      pathHasSkippedDirectoryComponent(
        'sub/.qwen/worktrees/my-feature/.hidden/report.md',
        'sub/.qwen/worktrees',
      ),
    ).toBe(true);
  });

  it('flags a file under a skip-list ancestor, not a file named like one', () => {
    // Issue #17453 contract paths (worktree-stripped forms).
    expect(pathHasSkippedArtifactDirectoryAncestor('.qwen/tmp/shot.png')).toBe(
      true,
    );
    expect(pathHasSkippedArtifactDirectoryAncestor('__pycache__/mod.pyc')).toBe(
      true,
    );
    expect(pathHasSkippedArtifactDirectoryAncestor('dist/bundle.js')).toBe(
      true,
    );
    expect(
      pathHasSkippedArtifactDirectoryAncestor('node_modules/pkg/index.js'),
    ).toBe(true);
    // The file's own name does not count.
    expect(pathHasSkippedArtifactDirectoryAncestor('dist')).toBe(false);
    expect(pathHasSkippedArtifactDirectoryAncestor('.qwen')).toBe(false);
    expect(pathHasSkippedArtifactDirectoryAncestor('notes/.draft.md')).toBe(
      false,
    );
    // A dot directory outside the skip list is not a skipped directory.
    expect(
      pathHasSkippedArtifactDirectoryAncestor('.github/workflows/ci.yml'),
    ).toBe(false);
  });

  it('flags a directory locator the panel cannot surface (5-name contract)', () => {
    // Worktree-stripped forms; the directory's own name counts here,
    // unlike the direct-file gate where it is the file's own name.
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('node_modules')).toBe(
      true,
    );
    expect(
      pathIsOrSitsUnderSkippedArtifactDirectory('node_modules/react'),
    ).toBe(true);
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('.qwen')).toBe(true);
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('dist')).toBe(true);
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('__pycache__')).toBe(true);
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('.git')).toBe(true);
    // Dot directories outside the 5-name skip list stay expandable: the
    // panel's file browser lists them, and the direct-file gate records
    // their files.
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('.github')).toBe(false);
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('.github/workflows')).toBe(
      false,
    );
    expect(pathIsOrSitsUnderSkippedArtifactDirectory('reports')).toBe(false);
  });

  it('records a regular file named after a skipped directory', async () => {
    const root = await workspace();
    await writeFile(path.join(root, 'dist'), 'plain');
    await writeFile(path.join(root, 'keep.xlsx'), 'xlsx');

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files.sort()).toEqual(['dist', 'keep.xlsx']);
  });

  it('does not flag depth limits for an empty over-deep directory chain', async () => {
    const root = await workspace();
    await mkdir(path.join(root, 'a', 'b', 'c', 'd', 'e'), { recursive: true });
    await writeFile(path.join(root, 'shallow.xlsx'), 'xlsx');

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files).toEqual(['shallow.xlsx']);
    expect(collected.depthLimited).toBe(false);
  });

  it('does not flag depth limits when the over-deep directory only has skipped names', async () => {
    const root = await workspace();
    const deepDir = path.join(root, 'a', 'b', 'c', 'd', 'e');
    await mkdir(deepDir, { recursive: true });
    await writeFile(path.join(deepDir, '.DS_Store'), 'junk');
    await writeFile(path.join(root, 'shallow.xlsx'), 'xlsx');

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files).toEqual(['shallow.xlsx']);
    expect(collected.depthLimited).toBe(false);
  });

  it('does not flag depth limits for an empty directory nested below a skipped-empty parent', async () => {
    const root = await workspace();
    await mkdir(path.join(root, 'a', 'b', 'c', 'd', 'e', 'f'), {
      recursive: true,
    });
    await writeFile(path.join(root, 'shallow.xlsx'), 'xlsx');

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files).toEqual(['shallow.xlsx']);
    expect(collected.depthLimited).toBe(false);
  });

  it('signals depth-limited truncation instead of silently dropping deep files', async () => {
    const root = await workspace();
    const deepParts = Array.from(
      { length: MAX_DIRECTORY_ARTIFACT_DEPTH + 2 },
      (_, index) => `d${index}`,
    );
    const deepDir = path.join(root, ...deepParts);
    await mkdir(deepDir, { recursive: true });
    await writeFile(path.join(deepDir, 'deep.xlsx'), 'deep');
    await writeFile(path.join(root, 'shallow.xlsx'), 'shallow');

    const collected = await collectRecordableWorkspaceFiles(root, '', root);
    expect(collected.files).toEqual(['shallow.xlsx']);
    expect(collected.truncated).toBe(false);
    expect(collected.depthLimited).toBe(true);
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'treats an unreadable over-depth directory as depth-limited',
    async () => {
      const root = await workspace();
      const deepParts = Array.from(
        { length: MAX_DIRECTORY_ARTIFACT_DEPTH + 1 },
        (_, index) => `d${index}`,
      );
      const deepDir = path.join(root, ...deepParts);
      await mkdir(deepDir, { recursive: true });
      await writeFile(path.join(root, 'shallow.xlsx'), 'shallow');
      await chmod(deepDir, 0o000);
      try {
        const collected = await collectRecordableWorkspaceFiles(root, '', root);
        expect(collected.files).toEqual(['shallow.xlsx']);
        expect(collected.depthLimited).toBe(true);
      } finally {
        await chmod(deepDir, 0o755);
      }
    },
  );
});
