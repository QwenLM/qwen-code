/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import type { DiskSpaceSnapshot } from './disk-space-monitor.js';

const GIB = 1024 ** 3;

function criticalSnapshot(): DiskSpaceSnapshot {
  return {
    enabled: true,
    level: 'critical',
    sampledAtMs: 1_700_000_000_000,
    mounts: [
      {
        deviceKey: 'dev:1',
        probePath: '/',
        paths: ['/'],
        roles: ['workspace'],
        level: 'critical',
        reason: 'bytes',
        freeBytes: 18 * GIB,
        totalBytes: 2048 * GIB,
        freeRatio: 18 / 2048,
        freeInodes: null,
        totalInodes: null,
        freeInodeRatio: null,
        warnEnterBytes: 50 * GIB,
        warnExitBytes: 60 * GIB,
        critEnterBytes: 20 * GIB,
        critExitBytes: 25 * GIB,
        warnEnterInodes: null,
        warnExitInodes: null,
        critEnterInodes: null,
        critExitInodes: null,
      },
    ],
  };
}

function warningSnapshot(): DiskSpaceSnapshot {
  return {
    ...criticalSnapshot(),
    level: 'warning',
    mounts: criticalSnapshot().mounts.map((mount) => ({
      ...mount,
      level: 'warning',
      freeBytes: 28 * GIB,
      freeRatio: 28 / 2048,
    })),
  };
}

const disabledSnapshot: DiskSpaceSnapshot = {
  enabled: false,
  level: 'ok',
  sampledAtMs: 0,
  mounts: [],
};

it('refuses worktree isolation while disk space is critical', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-disk-critical-')),
  );
  const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
    getDiskSpaceSnapshot: criticalSnapshot,
  });
  try {
    await expect(
      launcher.launch({
        prompt: 'edit',
        isolation: 'worktree',
        completion: 'first-turn',
        callerSessionId: 'parent',
      }),
    ).rejects.toMatchObject({
      code: 'disk_space_critical',
      message: expect.stringContaining('18.0 GB free of 2.0 TB'),
    });
    expect(fake.spawns).toHaveLength(0);
    expect(fake.relocations).toHaveLength(0);
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('still allows non-worktree sub-sessions while disk space is critical', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-plain-disk-critical-')),
  );
  const fake = makeFakeBridge({ events: (id) => [turnComplete(id)] });
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
    getDiskSpaceSnapshot: criticalSnapshot,
  });
  try {
    const result = await launcher.launch({
      prompt: 'plain',
      completion: 'first-turn',
      callerSessionId: 'parent',
    });
    expect(result.sessionId).toBe('sub-1');
    expect(result.worktreePath).toBeUndefined();
    expect(fake.spawns).toHaveLength(1);
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('allows worktree isolation at warning or when disk monitoring is disabled', async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-wt-disk-allow-')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const execution = { workspaceCwd: root, effectiveCwd: root };
  const fake = makeFakeBridge();
  fake.bridge.getSessionExecutionSnapshot = vi.fn(() => execution);
  fake.bridge.setSessionWorktree = vi.fn((_id, worktree) => {
    Object.assign(execution, {
      effectiveCwd: realpathSync.native(worktree.path),
      worktree,
    });
  });
  let snapshot: DiskSpaceSnapshot = warningSnapshot();
  const launcher = createSubSessionLauncher({
    boundWorkspace: root,
    getBridge: () => fake.bridge,
    isTrusted: () => true,
    getDiskSpaceSnapshot: () => snapshot,
  });
  try {
    git('init', '-q');
    await writeFile(path.join(root, 'tracked'), 'base');
    git('add', 'tracked');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'base',
    );
    const warningResult = await launcher.launch({
      prompt: 'edit',
      isolation: 'worktree',
      completion: 'sent',
      callerSessionId: 'parent',
    });
    expect(warningResult.worktreePath).toBe(fake.relocations[0]?.path);

    snapshot = disabledSnapshot;
    delete (execution as Record<string, unknown>)['worktree'];
    execution.effectiveCwd = root;
    const disabledResult = await launcher.launch({
      prompt: 'edit',
      isolation: 'worktree',
      completion: 'sent',
      callerSessionId: 'parent',
    });
    expect(disabledResult.worktreePath).toBe(fake.relocations[1]?.path);
    expect(fake.relocations).toHaveLength(2);
  } finally {
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
