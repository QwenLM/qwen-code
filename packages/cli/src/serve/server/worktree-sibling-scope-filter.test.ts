/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { buildWorktreeSidecarIndex } from './worktree-sidecar-index.js';
import {
  collectSiblingSidecarDirs,
  mergeRepoSiblingDirs,
  type RetentionScopeDescriptor,
} from './worktree-retention-shared-root.js';

describe('fresh repository sibling filtering', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sibling-scope-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('includes same-repo active and historical siblings, not unrelated corrupt records', async () => {
    const repoX = path.join(root, 'repo-x');
    const repoY = path.join(root, 'repo-y');
    const runtime = (name: string, repo: string) =>
      ({
        workspaceId: name,
        workspaceCwd: path.join(repo, 'packages', name),
        sessionRuntimeBaseDir: path.join(root, `storage-${name}`),
        primary: name === 'operator',
      }) as WorkspaceRuntime;
    const operator = runtime('operator', repoX);
    const activeX = runtime('active-x', repoX);
    const oldX = runtime('old-x', repoX);
    const activeY = runtime('active-y', repoY);
    const oldY = runtime('old-y', repoY);
    for (const dir of collectSiblingSidecarDirs([
      activeX,
      oldX,
      activeY,
      oldY,
    ])) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const unrelated = new SessionService(oldY.workspaceCwd, {
      runtimeBaseDir: oldY.sessionRuntimeBaseDir,
    }).getWorktreeSessionPathForArchiveState('corrupt', 'active');
    fs.writeFileSync(unrelated, '{not-json');
    const repoSiblings = [
      {
        runtime: activeX,
        repoTop: repoX,
        nonActiveRepoSiblings: [oldX],
      },
      {
        runtime: activeY,
        repoTop: repoY,
        nonActiveRepoSiblings: [oldY],
      },
    ] as unknown as RetentionScopeDescriptor[];

    const dirs = mergeRepoSiblingDirs(repoSiblings, [], repoX, operator);
    expect(dirs.sort()).toEqual(
      collectSiblingSidecarDirs([activeX, oldX]).sort(),
    );
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(unrelated.endsWith('.worktree.json')).toBe(true);
    expect((await buildWorktreeSidecarIndex(dirs)).invalidFiles.size).toBe(0);

    const included = new SessionService(oldX.workspaceCwd, {
      runtimeBaseDir: oldX.sessionRuntimeBaseDir,
    }).getWorktreeSessionPathForArchiveState('corrupt', 'active');
    fs.writeFileSync(included, '{not-json');
    expect((await buildWorktreeSidecarIndex(dirs)).invalidFiles.size).toBe(1);
  });
});
