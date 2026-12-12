/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import { withWorkspaceRegistrationContainment } from './worktree-registration-containment.js';

describe('workspace registration containment', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-reg-containment-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('serializes publication with checkout cleanup ownership', async () => {
    const base = makeRetentionRepo(root, 'reg-lock');
    const retained = await makeRetainedSession(base, {
      slug: 'reg-lock',
      dirty: true,
    });
    const nested = path.join(retained.worktreePath, 'packages', 'inner');
    fs.mkdirSync(nested, { recursive: true });
    const release = await acquireWorktreeOwnershipOp(retained.worktreePath);
    let published = false;
    const pending = withWorkspaceRegistrationContainment(nested, () => {
      published = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(published).toBe(false);
    release();
    await pending;
    expect(published).toBe(true);
  });

  it('rejects publication when the workspace directory vanished while waiting', async () => {
    const base = makeRetentionRepo(root, 'reg-vanish');
    const retained = await makeRetainedSession(base, {
      slug: 'reg-vanish',
      dirty: true,
    });
    const nested = path.join(retained.worktreePath, 'packages', 'inner');
    fs.mkdirSync(nested, { recursive: true });
    const release = await acquireWorktreeOwnershipOp(retained.worktreePath);
    const pending = withWorkspaceRegistrationContainment(nested, () => {});
    fs.rmSync(nested, { recursive: true, force: true });
    release();
    await expect(pending).rejects.toThrow(
      'workspace directory vanished before registration',
    );
  });
});
