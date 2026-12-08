/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getWorktreeInitialCwdRejectionKind,
  resolveWorktreeCreateAllowedRoots,
} from './worktree-initial-cwd.js';

describe('worktree-initial-cwd helpers', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-initial-cwd-')),
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('resolves canonical allowed roots for workspace and distinct repo top-level', async () => {
    const repoTop = path.join(tmpRoot, 'repo');
    const subWorkspace = path.join(repoTop, 'packages', 'app');
    const wsWtRoot = path.join(subWorkspace, '.qwen', 'worktrees');
    const topWtRoot = path.join(repoTop, '.qwen', 'worktrees');
    await fs.mkdir(wsWtRoot, { recursive: true });
    await fs.mkdir(topWtRoot, { recursive: true });

    const roots = await resolveWorktreeCreateAllowedRoots(
      subWorkspace,
      ['.qwen', 'worktrees'],
      async () => repoTop,
    );
    expect(roots).toEqual([wsWtRoot, topWtRoot]);
  });

  it('falls back gracefully when getRepoTopLevel rejects or matches workspace', async () => {
    const ws = path.join(tmpRoot, 'ws');
    await fs.mkdir(ws, { recursive: true });

    const sameTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => ws,
    );
    expect(sameTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);

    const failedTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => {
        throw new Error('git unavailable');
      },
    );
    expect(failedTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);
  });

  it('classifies only known initialCwd rejection errorKinds', () => {
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_found' },
      }),
    ).toBe('directory_not_found');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_trusted' },
      }),
    ).toBe('directory_not_trusted');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'restrictive_sandbox' },
      }),
    ).toBe('restrictive_sandbox');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'containment_violation' },
      }),
    ).toBe('containment_violation');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'auth_type_enforced' },
      }),
    ).toBeUndefined();
    expect(getWorktreeInitialCwdRejectionKind(null)).toBeUndefined();
    expect(
      getWorktreeInitialCwdRejectionKind(new Error('boom')),
    ).toBeUndefined();
  });
});
