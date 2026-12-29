/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupStaleAgentWorktreesWithStats } from './worktreeCleanup.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';

// The containment check realpath's the root before this access call, so every
// permission-denied shape a real fixture can produce is refused there first.
// An I/O error on a root containment could still resolve is the only shape that
// reaches this branch, and it needs a spy: the real `node:fs/promises` namespace
// is frozen, so the automock keeps every implementation and only makes the
// exports replaceable.
vi.mock('node:fs/promises', { spy: true });

describe('cleanupStaleAgentWorktreesWithStats pre-enumeration access', () => {
  const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  let parent: string;
  let repoRoot: string;
  let worktreesDir: string;

  beforeEach(async () => {
    parent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-access-')),
    );
    repoRoot = path.join(parent, 'repo');
    await fs.mkdir(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    worktreesDir = path.join(repoRoot, '.qwen', 'worktrees');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(parent, { recursive: true, force: true });
  });

  it('marks a non-ENOENT access failure incomplete', async () => {
    await fs.mkdir(worktreesDir, { recursive: true });
    const originalAccess = fs.access;
    vi.spyOn(fs, 'access').mockImplementation(((
      target: Parameters<typeof fs.access>[0],
      mode?: number,
    ) => {
      if (String(target) === worktreesDir) {
        return Promise.reject(
          Object.assign(new Error('injected EIO'), { code: 'EIO' }),
        );
      }
      return originalAccess(target, mode);
    }) as typeof fs.access);

    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot);
    expect(res).toEqual({ removed: 0, reclaimedBytes: 0, completed: false });
  });

  it('still certifies a workspace whose worktrees directory is absent', async () => {
    // Control for the injection above: ENOENT is the ordinary "never used
    // worktrees" result and must stay completed-absent, or every workspace
    // without worktrees would fail its pass and never stamp the marker.
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot);
    expect(res).toEqual({ removed: 0, reclaimedBytes: 0 });
    expect(res.completed).toBeUndefined();
  });
});
