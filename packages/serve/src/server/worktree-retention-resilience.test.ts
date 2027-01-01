/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  clearRuntimeBaseCacheForTesting,
  createSessionRuntimeBaseIndex,
  inspectSessionRuntimeLiveness,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { writeRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { WorkspaceRetentionIdleGuard } from './worktree-retention-idle-guard.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

const readdirObserver = vi.hoisted(() => ({
  enabled: false,
  paths: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (readdirObserver.enabled) {
        readdirObserver.paths.push(path.resolve(String(args[0])));
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
  };
});

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  try {
    return await run();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

describe('worktree retention liveness and prune regressions', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    clearRuntimeBaseCacheForTesting();
    readdirObserver.enabled = false;
    readdirObserver.paths = [];
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-retention-resilience-')),
    );
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    readdirObserver.enabled = false;
    vi.restoreAllMocks();
    clearRuntimeBaseCacheForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps an active session protected when its chats symlink target is restored', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const oldSession = await makeRetainedSession(target, {
      slug: 'symlink-old',
      sessionId: '00000000-0000-4000-8000-000000000041',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newSession = await makeRetainedSession(target, {
      slug: 'symlink-new',
      sessionId: '00000000-0000-4000-8000-000000000042',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const projectsDir = path.join(
      target.runtime.sessionRuntimeBaseDir,
      'projects',
    );
    const danglingProject = path.join(projectsDir, '-tmp-dangling-owner');
    const restoredChats = path.join(root, 'restored-runtime-chats');
    fs.mkdirSync(danglingProject, { recursive: true });
    fs.symlinkSync(restoredChats, path.join(danglingProject, 'chats'));

    let fakeMonoNs = 10_000_000_000n;
    const hrtimeSpy = vi
      .spyOn(process.hrtime, 'bigint')
      .mockImplementation(() => fakeMonoNs);
    const scanLiveness = async () =>
      Storage.runWithRuntimeBaseDir(
        target.runtime.sessionRuntimeBaseDir,
        target.repo,
        async () =>
          inspectSessionRuntimeLiveness(
            oldSession.id,
            [target.repo, oldSession.worktreePath],
            { scanProjectRoots: false },
          ),
      );
    await expect(scanLiveness()).resolves.toBe('missing');
    fakeMonoNs += 3_000_000_000n;
    await expect(scanLiveness()).resolves.toBe('missing');
    hrtimeSpy.mockRestore();

    fs.mkdirSync(restoredChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(restoredChats, `${oldSession.id}.runtime.json`),
      {
        sessionId: oldSession.id,
        pid: process.pid,
        workDir: oldSession.worktreePath,
      },
    );

    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
    );

    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(oldSession.worktreePath)).toBe(true);
    expect(fs.existsSync(newSession.worktreePath)).toBe(true);
  });

  it('rechecks ranking sessions with a fresh snapshot when a newer session starts between workspace scans', async () => {
    const wA = makeRetentionRepo(root, 'primary');
    configureRetention(wA, 1);
    const wB = makeRetentionRepo(root, 'secondary');
    const sharedRuntimeBase = wA.runtime.sessionRuntimeBaseDir;
    Object.assign(wB.runtime, {
      sessionRuntimeBaseDir: sharedRuntimeBase,
      env: {
        ...wB.runtime.env,
        effectiveEnv: {
          ...wB.runtime.env.effectiveEnv,
          QWEN_RUNTIME_DIR: sharedRuntimeBase,
        },
      },
    });
    wB.service = new SessionService(wB.repo, {
      runtimeBaseDir: sharedRuntimeBase,
    });
    configureRetention(wB, 1);

    await makeRetainedSession(wA, {
      slug: 'a-session',
      sessionId: '00000000-0000-4000-8000-000000000031',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const oldB = await makeRetainedSession(wB, {
      slug: 'b-old',
      sessionId: '00000000-0000-4000-8000-000000000032',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newB = await makeRetainedSession(wB, {
      slug: 'b-new',
      sessionId: '00000000-0000-4000-8000-000000000033',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([wA.runtime, wB.runtime]);
    const sharedIndex = createSessionRuntimeBaseIndex();
    const reportA = await sweepWorktreeRetentionOnce(
      wA.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      { runtimeBaseIndex: sharedIndex },
    );
    expect(reportA.removed).toEqual([]);

    const thirdChats = path.join(
      sharedRuntimeBase,
      'projects',
      '-tmp-third-live',
      'chats',
    );
    fs.mkdirSync(thirdChats, { recursive: true });
    await writeRuntimeStatus(path.join(thirdChats, `${newB.id}.runtime.json`), {
      sessionId: newB.id,
      pid: process.pid,
      workDir: newB.worktreePath,
    });

    const reportB = await sweepWorktreeRetentionOnce(
      wB.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      { runtimeBaseIndex: sharedIndex },
    );
    expect(reportB.issues).toEqual([]);
    expect(reportB.removed).toEqual([]);
    expect(fs.existsSync(oldB.worktreePath)).toBe(true);
    expect(fs.existsSync(newB.worktreePath)).toBe(true);
  });

  it('keeps a session active when only the second case-distinct runtime base holds its record', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const caseDir = path.join(root, 'CaseStorage');
    const upperBase = path.join(caseDir, 'Storage');
    const lowerBase = path.join(caseDir, 'storage');
    fs.mkdirSync(upperBase, { recursive: true });
    fs.mkdirSync(lowerBase, { recursive: true });
    const upperStat = fs.statSync(upperBase);
    const lowerStat = fs.statSync(lowerBase);
    if (upperStat.dev === lowerStat.dev && upperStat.ino === lowerStat.ino) {
      return;
    }
    target.service = new SessionService(target.repo, {
      runtimeBaseDir: upperBase,
    });
    configureRetention(target, 1);
    const oldSession = await makeRetainedSession(target, {
      slug: 'case-old',
      sessionId: '00000000-0000-4000-8000-000000000051',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newSession = await makeRetainedSession(target, {
      slug: 'case-new',
      sessionId: '00000000-0000-4000-8000-000000000052',
      activity: '2026-01-02T00:00:00.000Z',
    });
    fs.symlinkSync(upperBase, path.join(target.repo, '.runtime'));
    fs.symlinkSync(lowerBase, path.join(oldSession.worktreePath, '.runtime'));
    fs.symlinkSync(lowerBase, path.join(newSession.worktreePath, '.runtime'));
    Object.assign(target.runtime, {
      sessionRuntimeBaseDir: path.join(target.repo, '.runtime'),
    });
    const lowerChats = path.join(
      lowerBase,
      'projects',
      '-tmp-case-lower-owner',
      'chats',
    );
    fs.mkdirSync(lowerChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(lowerChats, `${oldSession.id}.runtime.json`),
      {
        sessionId: oldSession.id,
        pid: process.pid,
        pidNs: null,
        workDir: oldSession.worktreePath,
      },
    );

    const registry = createWorkspaceRegistry([target.runtime]);
    await withPlatform('darwin', async () => {
      const report = await sweepWorktreeRetentionOnce(
        target.runtime,
        registry,
        coordinator,
      );
      expect(report.issues).toEqual([]);
      expect(report.removed).toEqual([]);
      expect(fs.existsSync(oldSession.worktreePath)).toBe(true);
      expect(fs.existsSync(newSession.worktreePath)).toBe(true);
    });
  });

  it('treats missing chats directories as a completed prune check and allows idle skip', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const registry = createWorkspaceRegistry([target.runtime]);
    const guard = new WorkspaceRetentionIdleGuard(30_000);
    const activeDir = path.resolve(
      path.dirname(
        target.service.getWorktreeSessionPathForArchiveState('', 'active'),
      ),
    );
    const archivedDir = path.resolve(
      path.dirname(
        target.service.getWorktreeSessionPathForArchiveState('', 'archived'),
      ),
    );

    readdirObserver.paths = [];
    readdirObserver.enabled = true;
    const first = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      { idleGuard: guard, pruneSnapshots: true },
    );
    const firstDirReads = readdirObserver.paths.filter(
      (p) => p === activeDir || p === archivedDir,
    ).length;
    expect(first.issues).toEqual([]);
    expect(first.prunedSnapshots).toBe(true);
    expect(firstDirReads).toBeGreaterThanOrEqual(1);

    readdirObserver.paths = [];
    const second = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      { idleGuard: guard, pruneSnapshots: false },
    );
    readdirObserver.enabled = false;
    expect(second.idleSkipped).toBe(true);
    expect(
      readdirObserver.paths.filter((p) => p === activeDir || p === archivedDir),
    ).toHaveLength(0);
  });
});
