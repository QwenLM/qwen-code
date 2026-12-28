/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isInfrastructureSnapshotAnchorError,
  withWorktreeSnapshotAnchorOp,
} from './worktree-snapshot-anchor-lock.js';

describe('worktree snapshot anchor lock backend failures', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-backend-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('continues the operation when the workspace directory was deleted', async () => {
    const missing = path.join(root, 'removed-workspace');
    await expect(
      withWorktreeSnapshotAnchorOp(missing, async () => 'executed'),
    ).resolves.toBe('executed');
  });

  it('continues safely when the directory exists but Git is absent', async () => {
    const originalPath = process.env['PATH'];
    const withoutGit = path.join(root, 'without-git');
    fs.mkdirSync(withoutGit);
    try {
      process.env['PATH'] = withoutGit;
      await expect(
        withWorktreeSnapshotAnchorOp(root, async () => 'executed'),
      ).resolves.toBe('executed');
    } finally {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
    }
  });

  it('classifies only infrastructure failures as fatal probe errors', () => {
    expect(isInfrastructureSnapshotAnchorError({ killed: true })).toBe(true);
    for (const code of ['ENOENT', 'EACCES', 'EAGAIN', 'ENOMEM', 'ETIMEDOUT']) {
      expect(isInfrastructureSnapshotAnchorError({ code })).toBe(true);
    }
    expect(isInfrastructureSnapshotAnchorError({ code: 128 })).toBe(false);
    expect(
      isInfrastructureSnapshotAnchorError(
        Object.assign(new Error('dubious ownership'), {
          stderr: 'fatal: detected dubious ownership in repository at /repo',
        }),
      ),
    ).toBe(false);
  });
});
