/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tar from 'tar';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  restoreWorktreeSnapshot,
  WORKTREE_SNAPSHOT_SCHEMA_VERSION,
} from './worktree-snapshot-service.js';

const meta = {
  version: WORKTREE_SNAPSHOT_SCHEMA_VERSION,
  sessionId: 'session',
  slug: 'work',
  baseCommit: 'a'.repeat(40),
  headCommit: 'a'.repeat(40),
  branch: 'main',
  dirty: { tracked: 0, untracked: 0, deleted: [] },
  createdAt: 1,
};

describe('restoreWorktreeSnapshot progress', () => {
  let cwd: string;
  let file: string;
  let target: string;

  beforeEach(async () => {
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-progress-'));
    file = path.join(cwd, 'snapshot.tar.gz');
    target = path.join(cwd, 'target');
    return () => fs.rm(cwd, { recursive: true, force: true });
  });

  it('counts file bytes once and defers links even when the observer throws', async () => {
    await fs.writeFile(path.join(cwd, 'first'), 'abc');
    await fs.writeFile(path.join(cwd, 'empty'), '');
    await fs.writeFile(path.join(cwd, 'last'), '123456789');
    await fs.link(path.join(cwd, 'last'), path.join(cwd, 'alias'));
    await tar.create({ cwd, file, gzip: true }, [
      'first',
      'empty',
      'last',
      'alias',
    ]);
    const report = vi.fn(() => {
      throw new Error('observer failed');
    });
    await restoreWorktreeSnapshot(file, target, meta, report);
    expect(report.mock.calls).toEqual([
      [{ stage: 'scanning' }],
      [{ stage: 'extracting', percent: 0 }],
      [{ stage: 'extracting', percent: 25 }],
      [{ stage: 'extracting', percent: 100 }],
      [{ stage: 'links' }],
    ]);
    expect(await fs.readFile(path.join(target, 'first'), 'utf8')).toBe('abc');
    expect(await fs.readFile(path.join(target, 'alias'), 'utf8')).toBe(
      '123456789',
    );
  });

  it('omits percentages for zero bytes and ignores rejected callbacks', async () => {
    await fs.writeFile(path.join(cwd, 'empty'), '');
    await tar.create({ cwd, file, gzip: true }, ['empty']);
    const report = vi.fn().mockRejectedValue(new Error('observer rejected'));
    await restoreWorktreeSnapshot(file, target, meta, report);
    expect(report.mock.calls).toEqual([
      [{ stage: 'scanning' }],
      [{ stage: 'extracting' }],
    ]);
    expect(await fs.readFile(path.join(target, 'empty'), 'utf8')).toBe('');
  });

  it('does not advance beyond scanning when validation fails', async () => {
    await fs.writeFile(path.join(cwd, '.git'), 'protected');
    await tar.create({ cwd, file, gzip: true }, ['.git']);
    const report = vi.fn();
    await expect(
      restoreWorktreeSnapshot(file, target, meta, report),
    ).rejects.toThrow(/protected path/);
    expect(report.mock.calls).toEqual([[{ stage: 'scanning' }]]);
    expect(await fs.readdir(target)).toEqual([]);
  });
});
