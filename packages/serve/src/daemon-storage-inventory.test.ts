/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectDaemonStorageInventory,
  STORAGE_INVENTORY_TOP_LEVEL_DIRS,
  type StorageInventoryWorkspace,
} from './daemon-storage-inventory.js';

function writeSizedFile(filePath: string, bytes: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 1));
}

describe('collectDaemonStorageInventory', () => {
  let rootDir: string;
  let qwenHome: string;
  let workspace: string;
  const fixedNow = Date.parse('2026-12-17T00:00:00.000Z');

  beforeEach(() => {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-storage-inventory-')),
    );
    qwenHome = path.join(rootDir, 'qwen-home');
    workspace = path.join(rootDir, 'workspaces', 'project-a');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('reports top-level dirs, worktrees, large transcripts, backups and reclaimable totals', async () => {
    const chatsDir = path.join(
      new Storage(workspace, qwenHome).getProjectDir(),
      'chats',
    );
    writeSizedFile(path.join(chatsDir, 'big.jsonl'), 200);
    writeSizedFile(path.join(chatsDir, 'small.jsonl'), 50);
    writeSizedFile(path.join(chatsDir, 'other.txt'), 500);

    writeSizedFile(path.join(qwenHome, 'backups', 'a.bin'), 300);
    writeSizedFile(path.join(qwenHome, 'backups', 'sub', 'b.bin'), 400);
    writeSizedFile(path.join(qwenHome, 'backups', 'c.bin'), 100);
    writeSizedFile(path.join(qwenHome, 'file-history', 'f1'), 10);
    writeSizedFile(path.join(qwenHome, 'updates', 'u1'), 20);
    writeSizedFile(path.join(qwenHome, 'tmp', 't1'), 5);
    const schedule = path.join(
      qwenHome,
      'cron',
      'hash',
      'scheduled_tasks.json',
    );
    writeSizedFile(schedule, 100);
    writeSizedFile(`${schedule}.deletions`, 20);
    writeSizedFile(path.join(qwenHome, 'logs', 'l1'), 7);
    writeSizedFile(path.join(qwenHome, 'session-backups', 's1'), 8);
    writeSizedFile(path.join(qwenHome, 'daemon', 'd1'), 9);
    writeSizedFile(path.join(qwenHome, 'ignored-top', 'x'), 1000);

    const worktreesRoot = path.join(workspace, '.qwen', 'worktrees');
    const freeWorktree = path.join(worktreesRoot, 'wt-free');
    writeSizedFile(
      path.join(freeWorktree, 'node_modules', 'pkg', 'index.js'),
      1000,
    );
    writeSizedFile(path.join(freeWorktree, 'dist', 'bundle.js'), 500);
    writeSizedFile(path.join(freeWorktree, 'src', 'app.js'), 100);

    const activeWorktree = path.join(worktreesRoot, 'wt-active');
    writeSizedFile(path.join(activeWorktree, 'node_modules', 'x.js'), 300);
    writeSizedFile(path.join(activeWorktree, 'dist', 'x.js'), 200);
    writeSizedFile(path.join(activeWorktree, 'src', 'x.js'), 50);

    const registeredWorktree = path.join(worktreesRoot, 'wt-registered');
    writeSizedFile(path.join(registeredWorktree, 'node_modules', 'x.js'), 400);
    writeSizedFile(path.join(registeredWorktree, 'dist', 'x.js'), 100);
    writeSizedFile(path.join(registeredWorktree, 'src', 'x.js'), 25);

    const outsideFile = path.join(rootDir, 'outside-large.bin');
    writeSizedFile(outsideFile, 5000);
    fs.symlinkSync(
      outsideFile,
      path.join(freeWorktree, 'node_modules', 'outside-link'),
    );
    const outsideWorktree = path.join(rootDir, 'outside-worktree');
    writeSizedFile(path.join(outsideWorktree, 'node_modules', 'huge.js'), 9999);
    fs.symlinkSync(outsideWorktree, path.join(worktreesRoot, 'wt-link'));

    const workspaces: StorageInventoryWorkspace[] = [
      {
        workspaceCwd: workspace,
        sessionRuntimeBaseDir: qwenHome,
        activeSessionCwds: [path.join(activeWorktree, 'src')],
      },
      {
        workspaceCwd: registeredWorktree,
        sessionRuntimeBaseDir: qwenHome,
      },
    ];

    const inventory = await collectDaemonStorageInventory({
      qwenHome,
      workspaces,
      topN: 2,
      largeTranscriptThresholdBytes: 100,
      now: () => fixedNow,
    });

    expect(inventory.generatedAt).toBe('2026-12-17T00:00:00.000Z');
    expect(inventory.truncated).toBe(false);
    expect(inventory.qwenHome).toBe(qwenHome);

    expect(inventory.topLevelDirs.map((entry) => entry.name)).toEqual([
      ...STORAGE_INVENTORY_TOP_LEVEL_DIRS,
    ]);
    const byName = new Map(
      inventory.topLevelDirs.map((entry) => [entry.name, entry]),
    );
    expect(byName.get('projects')).toMatchObject({
      exists: true,
      bytes: 750,
      files: 3,
    });
    expect(byName.get('backups')).toMatchObject({
      exists: true,
      bytes: 800,
      files: 3,
    });
    expect(byName.get('file-history')).toMatchObject({
      exists: true,
      bytes: 10,
      files: 1,
    });
    expect(byName.get('cron')).toMatchObject({ bytes: 120, files: 2 });
    expect(byName.get('ignored-top')).toBeUndefined();

    expect(inventory.worktrees.map((entry) => entry.path)).toEqual([
      freeWorktree,
      activeWorktree,
    ]);
    const [free, active] = inventory.worktrees;
    expect(free).toMatchObject({
      bytes: 1600,
      reclaimableBytes: 1500,
      inUse: false,
      inUseReasons: [],
    });
    expect(active).toMatchObject({
      bytes: 550,
      reclaimableBytes: 500,
      inUse: true,
      inUseReasons: ['active-session'],
    });
    expect(
      inventory.worktrees.some((entry) => entry.path === registeredWorktree),
    ).toBe(false);

    expect(inventory.largeTranscripts).toEqual([
      expect.objectContaining({
        workspaceCwd: workspace,
        path: path.join(chatsDir, 'big.jsonl'),
        bytes: 200,
      }),
    ]);
    expect(inventory.backups.map((entry) => entry.path)).toEqual([
      path.join(qwenHome, 'backups', 'sub', 'b.bin'),
      path.join(qwenHome, 'backups', 'a.bin'),
    ]);
    expect(inventory.reclaimableSummary).toEqual({
      totalWorktreeBytes: 2675,
      reclaimableWorktreeBytes: 1500,
      inUseWorktreeBytes: 1075,
      worktreeCount: 3,
      inUseWorktreeCount: 2,
      topLevelDirsBytes: 1729,
      largeTranscriptsBytes: 200,
      backupBytes: 800,
    });
  });

  it('marks the inventory truncated without hanging when the entry or duration budget is exhausted', async () => {
    writeSizedFile(path.join(qwenHome, 'projects', 'a.jsonl'), 10);
    writeSizedFile(path.join(qwenHome, 'backups', 'b.bin'), 10);

    const entryLimited = await collectDaemonStorageInventory({
      qwenHome,
      maxEntries: 1,
      now: () => fixedNow,
    });
    expect(entryLimited.truncated).toBe(true);
    expect(entryLimited.reclaimableSummary.worktreeCount).toBe(0);

    const durationLimited = await collectDaemonStorageInventory({
      qwenHome,
      maxDurationMs: 0,
      now: () => fixedNow,
    });
    expect(durationLimited.truncated).toBe(true);
    expect(durationLimited.topLevelDirs).toEqual([]);
    expect(durationLimited.worktrees).toEqual([]);

    const controller = new AbortController();
    controller.abort();
    const aborted = await collectDaemonStorageInventory({
      qwenHome,
      now: () => fixedNow,
      signal: controller.signal,
    });
    expect(aborted.truncated).toBe(true);
    expect(aborted.largeTranscripts).toEqual([]);
  });

  it('flags truncation when maximum directory depth is exceeded', async () => {
    writeSizedFile(path.join(qwenHome, 'projects', 'root.txt'), 10);
    writeSizedFile(path.join(qwenHome, 'projects', 'a', 'b', 'deep.txt'), 100);

    const inventory = await collectDaemonStorageInventory({
      qwenHome,
      maxDepth: 1,
      now: () => fixedNow,
    });
    expect(inventory.truncated).toBe(true);
    const projects = inventory.topLevelDirs.find(
      (entry) => entry.name === 'projects',
    );
    expect(projects).toMatchObject({
      exists: true,
      bytes: 10,
      files: 1,
    });
  });

  it('marks a worktree registered as a workspace as in use with the registered reason', async () => {
    const worktreesRoot = path.join(workspace, '.qwen', 'worktrees');
    const registeredWorktree = path.join(worktreesRoot, 'wt-busy');
    writeSizedFile(path.join(registeredWorktree, 'node_modules', 'x.js'), 400);

    const inventory = await collectDaemonStorageInventory({
      qwenHome,
      workspaces: [
        {
          workspaceCwd: workspace,
          sessionRuntimeBaseDir: qwenHome,
        },
        {
          workspaceCwd: registeredWorktree,
          sessionRuntimeBaseDir: qwenHome,
        },
      ],
      now: () => fixedNow,
    });

    expect(inventory.worktrees).toEqual([
      expect.objectContaining({
        path: registeredWorktree,
        bytes: 400,
        reclaimableBytes: 400,
        inUse: true,
        inUseReasons: ['registered-workspace'],
      }),
    ]);
    expect(inventory.reclaimableSummary.reclaimableWorktreeBytes).toBe(0);
    expect(inventory.reclaimableSummary.inUseWorktreeBytes).toBe(400);
  });
});
