/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import * as sessionListModule from './session-list.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import {
  SessionArchiveCoordinator,
  deleteDaemonSessions,
} from './session-archive.js';
import { restoreWorktreeFromSessionSnapshot } from './session-worktree-restore.js';
import {
  startWorktreeRetention,
  sweepWorktreeRetentionOnce,
} from './worktree-retention.js';
import {
  getActiveRetentionSchedulerCountForTesting,
  registerWorkspaceRetention,
  triggerWorktreeRetentionSweep,
} from './worktree-retention-scheduler.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

const captureBarrier = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  calls: 0,
  delayMs: 0,
}));

const readdirObserver = vi.hoisted(() => ({
  targetDir: undefined as string | undefined,
  count: 0,
  failWhenMissing: undefined as string | undefined,
  afterRefEnumeration: false,
  refsEnumerated: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (
        readdirObserver.targetDir !== undefined &&
        path.resolve(String(args[0])) === readdirObserver.targetDir
      ) {
        readdirObserver.count += 1;
        if (
          readdirObserver.failWhenMissing !== undefined &&
          (!readdirObserver.afterRefEnumeration ||
            readdirObserver.refsEnumerated) &&
          !fs.existsSync(readdirObserver.failWhenMissing)
        ) {
          throw Object.assign(
            new Error('archive is unreadable after pruning'),
            {
              code: 'EACCES',
            },
          );
        }
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
  };
});

vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    return {
      ...actual,
      captureWorktreeSnapshot: vi.fn(
        async (
          options: Parameters<typeof actual.captureWorktreeSnapshot>[0],
        ) => {
          captureBarrier.calls += 1;
          captureBarrier.active += 1;
          captureBarrier.maxActive = Math.max(
            captureBarrier.maxActive,
            captureBarrier.active,
          );
          try {
            if (captureBarrier.delayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, captureBarrier.delayMs),
              );
            }
            return await actual.captureWorktreeSnapshot(options);
          } finally {
            captureBarrier.active -= 1;
          }
        },
      ),
    };
  },
);

function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function listSnapshots(dir: string, sessionId: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter(
      (f) => f.startsWith(`${sessionId}.`) && f.includes('.worktree-snapshot.'),
    )
    .sort();
}

describe('shared daemon worktree retention scheduler and snapshot lifecycle', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    captureBarrier.active = 0;
    captureBarrier.maxActive = 0;
    captureBarrier.calls = 0;
    captureBarrier.delayMs = 0;
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-wt-retention-scheduler-'),
    );
    coordinator = new SessionArchiveCoordinator();
    readdirObserver.targetDir = undefined;
    readdirObserver.count = 0;
    readdirObserver.failWhenMissing = undefined;
  });

  afterEach(() => {
    readdirObserver.targetDir = undefined;
    readdirObserver.count = 0;
    readdirObserver.failWhenMissing = undefined;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses a single shared timer, O(W) scope discovery, serialized captures, and change-only scope logs across multiple workspaces', async () => {
    const w1 = makeRetentionRepo(root, 'primary');
    const w2 = makeRetentionRepo(root, 'ws-2');
    const w3 = makeRetentionRepo(root, 'ws-3');
    configureRetention(w1, 1);
    configureRetention(w2, 1);
    configureRetention(w3, 1);

    const old1 = await makeRetainedSession(w1, {
      slug: 'old-1',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(w1, {
      slug: 'new-1',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const old2 = await makeRetainedSession(w2, {
      slug: 'old-2',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(w2, {
      slug: 'new-2',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const old3 = await makeRetainedSession(w3, {
      slug: 'old-3',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(w3, {
      slug: 'new-3',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([
      w1.runtime,
      w2.runtime,
      w3.runtime,
    ]);
    captureBarrier.delayMs = 40;
    const scopeLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('retention scopes=')) {
          scopeLines.push(text);
        }
        return true;
      });
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );

    const c1 = startWorktreeRetention(w1.runtime, registry, coordinator, 40);
    const c2 = startWorktreeRetention(w2.runtime, registry, coordinator, 40);
    const c3 = startWorktreeRetention(w3.runtime, registry, coordinator, 40);

    try {
      expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(1);
      await vi.waitFor(
        () => {
          expect(fs.existsSync(old1.worktreePath)).toBe(false);
          expect(fs.existsSync(old2.worktreePath)).toBe(false);
          expect(fs.existsSync(old3.worktreePath)).toBe(false);
        },
        { timeout: 15_000, interval: 25 },
      );

      // Wait for at least two full discovery cycles (3 workspaces * 2 = 6 calls)
      // after initial evictions while scope configuration is unchanged:
      // dedup must hold scopeLines at 1 (kills the always-log mutant).
      const callsAfterEviction = repoTopSpy.mock.calls.length;
      await vi.waitFor(
        () => {
          expect(repoTopSpy.mock.calls.length).toBeGreaterThanOrEqual(
            callsAfterEviction + 6,
          );
        },
        { timeout: 10_000, interval: 25 },
      );

      expect(captureBarrier.calls).toBe(3);
      expect(captureBarrier.maxActive).toBe(1);
      expect(scopeLines).toHaveLength(1);

      // Mutating a workspace's retention limit changes the scope signature and
      // must emit a second `retention scopes=` log line.
      configureRetention(w1, 2);
      await vi.waitFor(
        () => {
          expect(scopeLines).toHaveLength(2);
        },
        { timeout: 10_000, interval: 25 },
      );

      // Stopping one workspace preserves the shared timer for remaining ones.
      await c1.stop();
      expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(1);
      await c2.stop();
      expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(1);
      await c3.stop();
      expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(0);
    } finally {
      await Promise.all([c1.stop(), c2.stop(), c3.stop()]);
      stderrSpy.mockRestore();
    }
  });

  it('skips git repo discovery completely when all registered workspaces have maxRetained=0', async () => {
    const w1 = makeRetentionRepo(root, 'primary');
    const w2 = makeRetentionRepo(root, 'disabled-2');
    configureRetention(w1, 0);
    configureRetention(w2, 0);

    const registry = createWorkspaceRegistry([w1.runtime, w2.runtime]);
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );
    const c1 = startWorktreeRetention(w1.runtime, registry, coordinator, 30);
    const c2 = startWorktreeRetention(w2.runtime, registry, coordinator, 30);
    try {
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(repoTopSpy).not.toHaveBeenCalled();
    } finally {
      await Promise.all([c1.stop(), c2.stop()]);
    }
  });

  it('removes retained snapshot pairs when the user explicitly deletes the session', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'old-retained',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'new-retained',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([target.runtime]);
    const sweepReport = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () => sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(sweepReport.removed).toEqual([old.id]);
    const chatsDir = path.dirname(old.sidecarPath);
    expect(listSnapshots(chatsDir, old.id)).toHaveLength(2);

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const deleted = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [old.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );
    expect(deleted.removed).toEqual([old.id]);
    expect(listSnapshots(chatsDir, old.id)).toEqual([]);
  });

  it('anchors detached commits orphaned by branch rewrite against git gc so delta snapshots restore cleanly', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    // Commit a unique file on main, create the detached worktree there, then
    // rewrite main so that the worktree's detached HEAD becomes unreachable
    // from every branch ref once the worktree is removed.
    fs.writeFileSync(
      path.join(target.repo, 'orphaned-base.txt'),
      'only-in-orphaned-detached-commit\n',
    );
    git(target.repo, target.home, 'add', 'orphaned-base.txt');
    git(
      target.repo,
      target.home,
      'commit',
      '-qm',
      'base commit to orphan',
      '--no-verify',
    );
    const originalHead = target.head;
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const old = await makeRetainedSession(target, {
      slug: 'detached-orphaned',
      dirty: false,
      activity: '2026-01-01T00:00:00.000Z',
    });
    fs.writeFileSync(
      path.join(old.worktreePath, 'uncommitted-note.txt'),
      'dirty-overlay\n',
    );
    // Rewrite main away from the commit old was created on.
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
    target.head = originalHead;
    await makeRetainedSession(target, {
      slug: 'newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
      withWorkspaceSnapshotConsumers(registry, repoDir, operation),
    );
    const sweepReport = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () => sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(sweepReport.removed).toEqual([old.id]);
    expect(fs.existsSync(old.worktreePath)).toBe(false);

    // Aggressively garbage-collect unreachable objects.
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--prune=now');

    const restored = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      restoreWorktreeFromSessionSnapshot({
        runtime: target.runtime,
        sessionId: old.id,
        archiveCoordinator: coordinator,
      }),
    );
    expect(restored.reconstructed).toBe(true);
    expect(
      fs.readFileSync(path.join(old.worktreePath, 'orphaned-base.txt'), 'utf8'),
    ).toBe('only-in-orphaned-detached-commit\n');
    expect(
      fs.readFileSync(
        path.join(old.worktreePath, 'uncommitted-note.txt'),
        'utf8',
      ),
    ).toBe('dirty-overlay\n');

    // Verify the old anchor before the second eviction, then distinguish
    // durable restore evidence from a consumerless ref at final deletion.
    const anchorRef = `refs/qwen-worktree-snapshots/${old.id}`;
    expect(
      git(target.repo, target.home, 'rev-parse', '--verify', anchorRef),
    ).toMatch(/^[0-9a-f]{40,64}$/);
    const secondEviction = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () => sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(secondEviction.removed).toEqual([old.id]);
    const rescueDir = path.dirname(old.sidecarPath);
    expect(listSnapshots(rescueDir, old.id)).not.toEqual([]);
    expect(
      git(target.repo, target.home, 'rev-parse', '--verify', anchorRef),
    ).toMatch(/^[0-9a-f]{40,64}$/);
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const deleted = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [old.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    expect(deleted.removed).toEqual([old.id]);
    // The same explicit record deletion removes the newly captured rescue
    // pair. Once no artifact needs the base, release its now-consumerless ref.
    expect(listSnapshots(rescueDir, old.id)).toEqual([]);
    expect(
      git(
        target.repo,
        target.home,
        'for-each-ref',
        '--format=%(refname)',
        anchorRef,
      ),
    ).toBe('');
  });

  it('discovers a workspace registered mid-discovery in a fresh follow-up scope pass', async () => {
    const first = makeRetentionRepo(root, 'primary');
    const second = makeRetentionRepo(root, 'second');
    configureRetention(first, 1);
    configureRetention(second, 1);
    await makeRetainedSession(first, {
      slug: 'first-oldest',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(first, {
      slug: 'first-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const secondOld = await makeRetainedSession(second, {
      slug: 'second-oldest',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(second, {
      slug: 'second-newest',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([first.runtime]);
    const actualGetRepoTop = GitWorktreeService.prototype.getRepoTopLevel;
    let releaseDiscovery!: () => void;
    const discoveryBarrier = new Promise<void>((resolve) => {
      releaseDiscovery = resolve;
    });
    const repoTopSpy = vi
      .spyOn(GitWorktreeService.prototype, 'getRepoTopLevel')
      .mockImplementationOnce(async function (this: GitWorktreeService) {
        await discoveryBarrier;
        return actualGetRepoTop.call(this);
      });
    const scopeLines: string[] = [];
    const staleScopeAttempts: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      const text = String(chunk);
      if (text.includes('retention scopes=')) scopeLines.push(text);
      if (text.includes('management root cannot be uniquely attested')) {
        staleScopeAttempts.push(text);
      }
      return true;
    });
    const firstController = startWorktreeRetention(
      first.runtime,
      registry,
      coordinator,
      25,
    );
    let secondController: ReturnType<typeof startWorktreeRetention> | undefined;
    try {
      await vi.waitFor(() => {
        expect(repoTopSpy).toHaveBeenCalledTimes(1);
      });
      registry.add(second.runtime);
      secondController = startWorktreeRetention(
        second.runtime,
        registry,
        coordinator,
        25,
      );
      const callsBeforeRelease = repoTopSpy.mock.calls.length;
      releaseDiscovery();
      await vi.waitFor(
        () => {
          expect(repoTopSpy.mock.calls.length).toBeGreaterThan(
            callsBeforeRelease,
          );
          expect(fs.existsSync(secondOld.worktreePath)).toBe(false);
          expect(
            scopeLines.some((line) =>
              line.includes(`"id":"${second.runtime.workspaceId}"`),
            ),
          ).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );
      expect(staleScopeAttempts).toEqual([]);
    } finally {
      releaseDiscovery();
      await Promise.all([
        firstController.stop(),
        secondController?.stop() ?? Promise.resolve(),
      ]);
    }
  });

  it('caps oversized startup delays at the maximum Node timer delay', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      { initialDelayMs: 2_147_483_648 },
    );
    try {
      const delays = timeoutSpy.mock.calls.map(([, delay]) => delay);
      expect(delays).toEqual([2_147_483_647]);
    } finally {
      await controller.stop();
    }
  });

  it('logs a fresh scopes signature when retention returns from 1 to 0 to 1', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    let enabled = true;
    const scopeLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      const text = String(chunk);
      if (text.includes('retention scopes=')) scopeLines.push(text);
      return true;
    });
    const controller = registerWorkspaceRetention(
      registry,
      {
        runtime: target.runtime,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => enabled,
        runSweep: async () => ({
          skipped: [],
          issues: [],
          prunedSnapshots: false,
        }),
      },
      {
        discoverScopes: async () => ({
          scopes: [],
          logSignature: 'same-root-signature',
        }),
        snapshotPruneIntervalMs: 60 * 60 * 1000,
      },
    );
    try {
      await vi.waitFor(() => {
        expect(scopeLines).toHaveLength(1);
      });
      enabled = false;
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.waitFor(() => {
        expect(controller.activeWork).toBe(false);
      });
      expect(scopeLines).toHaveLength(1);
      enabled = true;
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.waitFor(() => {
        expect(scopeLines).toHaveLength(2);
      });
    } finally {
      await controller.stop();
    }
  });

  it.each([
    { membersVanished: false, removedFiles: 2, catalogChanges: 1 },
    { membersVanished: true, removedFiles: 0, catalogChanges: 0 },
  ])(
    'records partial prune effects with removedFiles=$removedFiles',
    async ({ membersVanished, removedFiles, catalogChanges }) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 5);
      const session = await makeRetainedSession(target, {
        slug: 'partial-prune',
        dirty: false,
      });
      const captured = await snapshotService.captureWorktreeSnapshot({
        worktreePath: session.worktreePath,
        snapshotDir: path.dirname(session.sidecarPath),
        meta: await snapshotService.buildWorktreeSnapshotMeta(
          session.worktreePath,
          {
            sessionId: session.id,
            slug: session.sidecar.slug,
            baseCommit: target.head,
          },
        ),
      });
      const expiredSeconds = (Date.now() - 31 * 86_400_000) / 1000;
      fs.utimesSync(captured.snapshotPath, expiredSeconds, expiredSeconds);
      fs.utimesSync(captured.metaPath, expiredSeconds, expiredSeconds);
      const archivedDir = path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          session.id,
          'archived',
        ),
      );
      fs.mkdirSync(archivedDir, { recursive: true });
      const legacyTar = path.join(
        archivedDir,
        `${session.id}.older.worktree-snapshot.tar.gz`,
      );
      const legacyMeta = path.join(
        archivedDir,
        `${session.id}.older.worktree-snapshot.json`,
      );
      fs.copyFileSync(captured.snapshotPath, legacyTar);
      fs.copyFileSync(captured.metaPath, legacyMeta);
      if (membersVanished) {
        fs.unlinkSync(captured.snapshotPath);
        fs.unlinkSync(captured.metaPath);
      }
      const anchorRef = `refs/qwen-worktree-snapshots/${session.id}`;
      git(target.repo, target.home, 'update-ref', anchorRef, target.head);

      const markCatalogChanged = vi.fn();
      (
        target.runtime.bridge as unknown as {
          markSessionCatalogChanged?: () => void;
        }
      ).markSessionCatalogChanged = markCatalogChanged;
      const invalidateSpy = vi.spyOn(
        sessionListModule,
        'invalidateWorkspaceSessionListCache',
      );
      const stderr: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr.push(String(chunk));
        return true;
      });
      readdirObserver.targetDir = archivedDir;
      readdirObserver.failWhenMissing = captured.snapshotPath;
      readdirObserver.afterRefEnumeration = membersVanished;
      let restoreRefProbe: (() => void) | undefined;
      if (membersVanished) {
        const gitModule = await import(
          '@qwen-code/qwen-code-core/utils/git-branches.js'
        );
        const originalRunGit = gitModule.runGit;
        const probe = vi
          .spyOn(gitModule, 'runGit')
          .mockImplementation(async (repo, args) => {
            const result = await originalRunGit(repo, args);
            if (
              args.includes('for-each-ref') &&
              args.includes('--format=%(refname)')
            ) {
              readdirObserver.refsEnumerated = true;
            }
            return result;
          });
        restoreRefProbe = () => probe.mockRestore();
      }
      try {
        const registry = createWorkspaceRegistry([target.runtime]);
        await withWorkspaceSnapshotConsumerMutation(
          registry,
          target.runtime,
          undefined,
          () => undefined,
        );
        coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
          withWorkspaceSnapshotConsumers(registry, repoDir, operation),
        );
        const outcome = await sweepWorktreeRetentionOnce(
          target.runtime,
          registry,
          coordinator,
          () => true,
          undefined,
          { pruneSnapshots: true },
        );

        expect(outcome.removed).toEqual([]);
        expect(outcome.prunedSnapshots).not.toBe(true);
        expect(outcome.issues).toHaveLength(1);
        expect(outcome.issues[0]).toContain('snapshot prune failed:');
        expect(outcome.issues[0]).toContain(
          'archive is unreadable after pruning',
        );
        expect(fs.existsSync(captured.snapshotPath)).toBe(false);
        expect(fs.existsSync(captured.metaPath)).toBe(false);
        expect(fs.existsSync(legacyTar)).toBe(true);
        expect(fs.existsSync(legacyMeta)).toBe(true);
        expect(
          git(target.repo, target.home, 'rev-parse', '--verify', anchorRef),
        ).toBe(target.head);
        expect(markCatalogChanged).toHaveBeenCalledTimes(catalogChanges);
        expect(invalidateSpy).toHaveBeenCalledTimes(catalogChanges);
        if (catalogChanges > 0) {
          expect(invalidateSpy).toHaveBeenCalledWith({
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
            workspaceCwd: target.runtime.workspaceCwd,
            archiveStates: ['active', 'archived'],
          });
        }
        const partial = stderr.find((line) =>
          line.includes('worktree snapshot prune partial=true'),
        );
        expect(partial).toContain(
          membersVanished ? 'removedGroups=0' : 'removedGroups=1',
        );
        expect(partial).toContain(`removedFiles=${removedFiles}`);
        const freedBytes = Number(/freedBytes=(\d+)/.exec(partial ?? '')?.[1]);
        if (membersVanished) {
          expect(freedBytes).toBe(0);
        } else {
          expect(freedBytes).toBeGreaterThan(0);
        }
      } finally {
        readdirObserver.targetDir = undefined;
        readdirObserver.count = 0;
        readdirObserver.failWhenMissing = undefined;
        readdirObserver.afterRefEnumeration = false;
        readdirObserver.refsEnumerated = false;
        restoreRefProbe?.();
        invalidateSpy.mockRestore();
      }
    },
  );

  it('uses the O(S) sidecar index in collectEligible even when chats/archive/ does not exist yet', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 10);
    const sessions = [];
    for (let i = 0; i < 5; i++) {
      sessions.push(
        await makeRetainedSession(target, {
          slug: `indexed-${i}`,
          activity: `2026-01-0${i + 1}T00:00:00.000Z`,
        }),
      );
    }
    const chatsDir = path.resolve(path.dirname(sessions[0]!.sidecarPath));
    // Confirm chats/archive/ does not exist so the test pins the ENOENT sibling dir path.
    expect(fs.existsSync(path.join(chatsDir, 'archive'))).toBe(false);

    readdirObserver.targetDir = chatsDir;
    readdirObserver.count = 0;
    try {
      const registry = createWorkspaceRegistry([target.runtime]);
      const report = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
      );
      expect(report.removed).toEqual([]);
      // Once in collectEligible directory listing + once in buildWorktreeSidecarIndex
      // (NOT 2 + 5 = 7 from falling back to unindexed ownership scans per candidate).
      expect(readdirObserver.count).toBe(2);
    } finally {
      readdirObserver.targetDir = undefined;
      readdirObserver.count = 0;
    }
  });
  it('wires the scheduler backoff so a failing capture is not retried every tick', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    await makeRetainedSession(target, {
      slug: 'scheduler-failing',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'scheduler-failing-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([target.runtime]);
    const snapshotService = await import(
      '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js'
    );
    let captures = 0;
    const captureSpy = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async () => {
        captures += 1;
        throw new Error('injected capture failure');
      });

    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      25,
    );
    try {
      // The first tick captures once and records the backoff.
      await vi.waitFor(
        () => {
          expect(captures).toBe(1);
        },
        { interval: 10, timeout: 10_000 },
      );
      // Ticks are serialized by `inFlight`, so a second capture can only
      // happen after the first sweep finishes. Wait for the first sweep to
      // finish, then for a second sweep to start and finish, before asserting:
      // without the wired backoff map the second sweep re-captures the failing
      // checkout, so a slow first sweep cannot mask a missing wire. Real Git I/O
      // can exceed vi.waitFor's default one-second deadline under contention.
      await vi.waitFor(
        () => {
          expect(controller.activeWork).toBe(false);
        },
        { interval: 10, timeout: 10_000 },
      );
      await vi.waitFor(
        () => {
          expect(controller.activeWork).toBe(true);
        },
        { interval: 10, timeout: 10_000 },
      );
      await vi.waitFor(
        () => {
          expect(controller.activeWork).toBe(false);
        },
        { interval: 10, timeout: 10_000 },
      );
      expect(captures).toBe(1);
    } finally {
      await controller.stop();
      captureSpy.mockRestore();
    }
  });

  function makePlainWorkspace(
    template: WorkspaceRuntime,
    name: string,
    workspaceCwd: string,
    primary = false,
  ): WorkspaceRuntime {
    return {
      ...template,
      workspaceId: name,
      workspaceCwd,
      primary,
      removable: !primary,
      registrationIds: [],
    } as WorkspaceRuntime;
  }

  it('skips git rev-parse and avoids spurious preserved-state logs across periodic ticks for non-git workspaces', async () => {
    const template = makeRetentionRepo(root, 'template');
    const plainRoot = path.join(root, 'plain-root');
    fs.mkdirSync(plainRoot, { recursive: true });
    const plainWorkspaces = Array.from({ length: 5 }, (_, index) => {
      const dir = path.join(plainRoot, `ws-${index}`);
      fs.mkdirSync(dir, { recursive: true });
      return makePlainWorkspace(
        template.runtime,
        `plain-${index}`,
        dir,
        index === 0,
      );
    });

    const registry = createWorkspaceRegistry(plainWorkspaces);
    const listSpy = vi.spyOn(registry, 'list');
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );
    const scopeLines: string[] = [];
    const preservedLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('retention scopes=')) scopeLines.push(text);
        if (text.includes('management root cannot be uniquely attested')) {
          preservedLines.push(text);
        }
        return true;
      });

    const controllers = plainWorkspaces.map((runtime) =>
      startWorktreeRetention(runtime, registry, coordinator, 25),
    );
    try {
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(repoTopSpy).not.toHaveBeenCalled();
      expect(preservedLines).toEqual([]);
      expect(scopeLines).toEqual(['qwen serve: retention scopes=[]\n']);
    } finally {
      await Promise.all(controllers.map((controller) => controller.stop()));
      stderrSpy.mockRestore();
    }
  });

  it('caches repo-top discovery across periodic ticks and refreshes after TTL expires', async () => {
    const w1 = makeRetentionRepo(root, 'primary');
    const w2 = makeRetentionRepo(root, 'idle-git-2');
    const plainDir = path.join(root, 'idle-plain');
    fs.mkdirSync(plainDir, { recursive: true });
    const plain = makePlainWorkspace(w1.runtime, 'idle-plain', plainDir);

    const registry = createWorkspaceRegistry([w1.runtime, w2.runtime, plain]);
    const listSpy = vi.spyOn(registry, 'list');
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );
    const realNow = Date.now;
    let timeOffsetMs = 0;
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + timeOffsetMs);

    const c1 = startWorktreeRetention(w1.runtime, registry, coordinator, 25);
    const c2 = startWorktreeRetention(w2.runtime, registry, coordinator, 25);
    const cPlain = startWorktreeRetention(plain, registry, coordinator, 25);
    try {
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
        },
        { timeout: 10_000, interval: 20 },
      );
      // Only the 2 git workspaces probe git once; subsequent ticks within TTL
      // hit the cache and the plain workspace never spawns git.
      expect(repoTopSpy).toHaveBeenCalledTimes(2);

      // Advance past the 5-minute TTL and confirm the next cycle refreshes.
      const listsBeforeExpiry = listSpy.mock.calls.length;
      timeOffsetMs += 5 * 60 * 1000 + 1;
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsBeforeExpiry + 2,
          );
          expect(repoTopSpy).toHaveBeenCalledTimes(4);
        },
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      nowSpy.mockRestore();
      await Promise.all([c1.stop(), c2.stop(), cPlain.stop()]);
    }
  });

  it('refreshes cached repo-top discovery on triggerWorktreeRetentionSweep and workspace re-registration', async () => {
    const template = makeRetentionRepo(root, 'trigger-template');
    const wsDir = path.join(root, 'later-git-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const wsRuntime = makePlainWorkspace(
      template.runtime,
      'later-git',
      wsDir,
      true,
    );

    const registry = createWorkspaceRegistry([wsRuntime]);
    const listSpy = vi.spyOn(registry, 'list');
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );
    const scopeLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('retention scopes=')) scopeLines.push(text);
        return true;
      });

    let controller = startWorktreeRetention(
      wsRuntime,
      registry,
      coordinator,
      25,
    );
    try {
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(repoTopSpy).not.toHaveBeenCalled();

      // Initialize a git repository after the non-git result was cached.
      git(wsDir, template.home, 'init', '-q');
      const listsAfterInit = listSpy.mock.calls.length;
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsAfterInit + 2,
          );
        },
        { timeout: 10_000, interval: 20 },
      );
      // Periodic tick stays cached within TTL.
      expect(repoTopSpy).not.toHaveBeenCalled();

      // Explicit trigger forces fresh discovery and picks up the new repo.
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.waitFor(
        () => {
          expect(repoTopSpy).toHaveBeenCalledTimes(1);
          expect(
            scopeLines.some((line) => line.includes('"id":"later-git"')),
          ).toBe(true);
        },
        { timeout: 10_000, interval: 20 },
      );

      // Stopping and re-registering invalidates the workspace's cache entry.
      await controller.stop();
      controller = startWorktreeRetention(wsRuntime, registry, coordinator, 25);
      await vi.waitFor(
        () => {
          expect(repoTopSpy).toHaveBeenCalledTimes(2);
        },
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      await controller.stop();
      stderrSpy.mockRestore();
    }
  });

  it('fails closed without caching when corrupt .git metadata exists and recovers once cleared', async () => {
    const template = makeRetentionRepo(root, 'corrupt-template');
    const wsDir = path.join(root, 'corrupt-ws');
    fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
    const wsRuntime = makePlainWorkspace(
      template.runtime,
      'corrupt-ws',
      wsDir,
      true,
    );

    const registry = createWorkspaceRegistry([wsRuntime]);
    const listSpy = vi.spyOn(registry, 'list');
    const pausedLines: string[] = [];
    const scopeLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('worktree retention paused')) {
          pausedLines.push(text);
        }
        if (text.includes('retention scopes=')) {
          scopeLines.push(text);
        }
        return true;
      });
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );

    const controller = startWorktreeRetention(
      wsRuntime,
      registry,
      coordinator,
      25,
    );
    try {
      await vi.waitFor(
        () => {
          expect(
            pausedLines.some((line) =>
              line.includes(
                'Git metadata exists but the repository root is unavailable',
              ),
            ),
          ).toBe(true);
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(repoTopSpy).toHaveBeenCalled();

      // Remove the corrupt .git directory; because errors are never cached,
      // a subsequent periodic tick recovers immediately and stops spawning git.
      fs.rmSync(path.join(wsDir, '.git'), { recursive: true, force: true });
      await vi.waitFor(
        () => {
          expect(scopeLines).toEqual(['qwen serve: retention scopes=[]\n']);
        },
        { timeout: 10_000, interval: 20 },
      );
      const callsAfterRecovery = repoTopSpy.mock.calls.length;
      const listsAfterRecovery = listSpy.mock.calls.length;
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsAfterRecovery + 2,
          );
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(repoTopSpy.mock.calls.length).toBe(callsAfterRecovery);
    } finally {
      await controller.stop();
      stderrSpy.mockRestore();
    }
  });

  it('handles symlinks into/out of git repos and fails closed for missing subdirectories under a repo', async () => {
    const repo = makeRetentionRepo(root, 'primary');
    const plainDir = path.join(root, 'plain-outside');
    fs.mkdirSync(plainDir, { recursive: true });
    const linkOutOfRepo = path.join(repo.repo, 'link-to-plain');
    fs.symlinkSync(plainDir, linkOutOfRepo, 'junction');

    const linkOutRuntime = makePlainWorkspace(
      repo.runtime,
      'link-out',
      linkOutOfRepo,
      true,
    );
    const repoTopSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );

    // Symlink inside a git repo pointing outside resolves to the plain target
    // and skips git rev-parse completely.
    const outRegistry = createWorkspaceRegistry([linkOutRuntime]);
    const outReport = await sweepWorktreeRetentionOnce(
      linkOutRuntime,
      outRegistry,
      coordinator,
    );
    expect(outReport.removed).toEqual([]);
    expect(repoTopSpy).not.toHaveBeenCalled();

    // Symlink outside a git repo pointing into a repo subdirectory resolves
    // through realpath, finds `.git`, and discovers the repository.
    const repoSubdir = path.join(repo.repo, 'packages', 'sub');
    fs.mkdirSync(repoSubdir, { recursive: true });
    const linkIntoRepo = path.join(plainDir, 'link-into-repo');
    fs.symlinkSync(repoSubdir, linkIntoRepo, 'junction');
    const linkInRuntime = makePlainWorkspace(
      repo.runtime,
      'link-in',
      linkIntoRepo,
      true,
    );
    const inRegistry = createWorkspaceRegistry([linkInRuntime]);
    await sweepWorktreeRetentionOnce(linkInRuntime, inRegistry, coordinator);
    expect(repoTopSpy).toHaveBeenCalledTimes(1);

    // Missing subdirectory under a git repo still finds the ancestor `.git`
    // and fails closed because the repository root is unavailable for cwd.
    const missingSubdir = path.join(repo.repo, 'does-not-exist', 'nested');
    const missingRuntime = makePlainWorkspace(
      repo.runtime,
      'missing-sub',
      missingSubdir,
    );
    const missingRegistry = createWorkspaceRegistry([
      repo.runtime,
      missingRuntime,
    ]);
    await expect(
      sweepWorktreeRetentionOnce(repo.runtime, missingRegistry, coordinator),
    ).rejects.toThrow(
      'Git metadata exists but the repository root is unavailable',
    );
  });
});

describe('worktree retention startup initialDelayMs backoff', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeFakeRuntime(workspaceCwd: string, primary = false) {
    return {
      workspaceId: `ws-${workspaceCwd}`,
      workspaceCwd,
      sessionRuntimeBaseDir: workspaceCwd,
      primary,
      trusted: true,
    } as never;
  }

  function makeScope(runtime: ReturnType<typeof makeFakeRuntime>) {
    return { runtime, repoTop: undefined, root: undefined, limit: 0 };
  }

  it('unrefs the startup backoff timer so an idle daemon can still exit', () => {
    // Fake timers make unref a silent no-op, so stub the factory and observe
    // the call instead of reading ref-ness off the handle.
    const unref = vi.fn();
    const handle = { unref } as unknown as NodeJS.Timeout;
    const st = vi
      .spyOn(globalThis, 'setTimeout')
      .mockReturnValue(handle as unknown as ReturnType<typeof setTimeout>);
    const ct = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation(() => {});
    const runtime = makeFakeRuntime('/tmp/backoff-unref', true);
    const registry = createWorkspaceRegistry([runtime]);
    const controller = registerWorkspaceRetention(
      registry,
      {
        runtime,
        coordinator: new SessionArchiveCoordinator(),
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: vi.fn(async () => ({
          skipped: [],
          issues: [],
          prunedSnapshots: false,
        })),
      },
      {
        discoverScopes: vi.fn(async () => ({
          scopes: [],
          logSignature: 'empty',
        })),
        snapshotPruneIntervalMs: 60_000,
      },
      { initialDelayMs: 30_000 },
    );
    try {
      expect(st).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      void controller.stop();
      st.mockRestore();
      ct.mockRestore();
    }
  });

  it('defers both initial sweep and shorter recurring interval until initialDelayMs elapses', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff',
    }));
    const runSweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const runSweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));

    const regA = registerWorkspaceRetention(
      registry,
      {
        runtime: runtimeA,
        coordinator,
        intervalMs: 50,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: runSweepA,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    const regB = registerWorkspaceRetention(
      registry,
      {
        runtime: runtimeB,
        coordinator,
        intervalMs: 50,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: runSweepB,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );

    try {
      expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(1);
      // Stopping one of two backed-off registrations keeps the recurring
      // interval unarmed until the remaining registration's backoff elapses.
      await vi.advanceTimersByTimeAsync(200);
      await regB.stop();
      await vi.advanceTimersByTimeAsync(299);
      expect(discoverScopes).not.toHaveBeenCalled();
      expect(runSweepA).not.toHaveBeenCalled();
      expect(runSweepB).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(discoverScopes).toHaveBeenCalledTimes(1);
      expect(runSweepA).toHaveBeenCalledTimes(1);
      expect(runSweepB).not.toHaveBeenCalled();

      // Recurring interval starts after the startup backoff completes.
      await vi.advanceTimersByTimeAsync(50);
      expect(discoverScopes).toHaveBeenCalledTimes(2);
    } finally {
      await regA.stop();
      await regB.stop();
    }
    expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(0);
  });

  it('clears startup backoff without a duplicate firing on manual trigger and isolates per-registration backoff on dynamic delay-0 adds', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-trigger-a', true);
    const runtimeA2 = makeFakeRuntime('/tmp/backoff-trigger-a2', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeA2]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeA2)],
      logSignature: 'backoff',
    }));
    const runSweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));

    const regA = registerWorkspaceRetention(
      registry,
      {
        runtime: runtimeA,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: runSweepA,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    const runSweepA2 = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const regA2 = registerWorkspaceRetention(
      registry,
      {
        runtime: runtimeA2,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: runSweepA2,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );

    try {
      expect(discoverScopes).not.toHaveBeenCalled();
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(discoverScopes).toHaveBeenCalledTimes(1);
      expect(runSweepA).toHaveBeenCalledTimes(1);
      expect(runSweepA2).toHaveBeenCalledTimes(1);

      // Advancing beyond canceled startup delays must not duplicate sweeps.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(discoverScopes).toHaveBeenCalledTimes(1);
      expect(runSweepA).toHaveBeenCalledTimes(1);
      expect(runSweepA2).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regA2.stop();
    }

    // Dynamic registration with initialDelayMs: 0 runs immediately for itself
    // WITHOUT cutting short an existing startup workspace's backoff window.
    const runtimeB = makeFakeRuntime('/tmp/backoff-dyn-a', true);
    const runtimeC = makeFakeRuntime('/tmp/backoff-dyn-b', false);
    const registry2 = createWorkspaceRegistry([runtimeB, runtimeC]);
    const discover2 = vi.fn(async () => ({
      scopes: [makeScope(runtimeB), makeScope(runtimeC)],
      logSignature: 'backoff',
    }));
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepC = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));

    const regB = registerWorkspaceRetention(
      registry2,
      {
        runtime: runtimeB,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: sweepB,
      },
      { discoverScopes: discover2, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    const regC = registerWorkspaceRetention(
      registry2,
      {
        runtime: runtimeC,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep: sweepC,
      },
      { discoverScopes: discover2, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 0 },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(discover2).toHaveBeenCalledTimes(1);
      expect(sweepC).toHaveBeenCalledTimes(1);
      expect(sweepB).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(499);
      expect(sweepB).not.toHaveBeenCalled();

      // Once B's 500ms backoff elapses, B sweeps on schedule; the already
      // swept dynamic registration is not swept again by the startup cycle.
      await vi.advanceTimersByTimeAsync(1);
      expect(sweepB).toHaveBeenCalledTimes(1);
      expect(sweepC).toHaveBeenCalledTimes(1);
    } finally {
      await regB.stop();
      await regC.stop();
    }
  });

  it('cancels the startup backoff timer cleanly when all registrations stop before expiry', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-stop', true);
    const registry = createWorkspaceRegistry([runtimeA]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [],
      logSignature: 'empty',
    }));
    const runSweep = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));

    const reg = registerWorkspaceRetention(
      registry,
      {
        runtime: runtimeA,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 30_000 },
    );

    expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(1);
    await reg.stop();
    expect(getActiveRetentionSchedulerCountForTesting(registry)).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(discoverScopes).not.toHaveBeenCalled();
    expect(runSweep).not.toHaveBeenCalled();
  });

  it('drops a stopped registration backoff timer while a sibling keeps its own interval', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-stop-sibling-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-stop-sibling-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff',
    }));
    const sweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 60_000,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => true,
      runSweep,
    });

    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 30_000 },
    );
    const regB = registerWorkspaceRetention(
      registry,
      registration(runtimeB, sweepB),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 0 },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sweepB).toHaveBeenCalledTimes(1);
      expect(sweepA).not.toHaveBeenCalled();
      // B's recurring interval plus A's pending startup backoff.
      expect(vi.getTimerCount()).toBe(2);

      await regA.stop();
      // With a sibling still registered the size-zero teardown branch cannot
      // run, so only the backoff resync can drop A's 30s timer.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sweepA).not.toHaveBeenCalled();
      expect(sweepB).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regB.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('re-arms the backoff timer for a later registration after the earliest one fires', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-rearm-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-rearm-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff',
    }));
    const sweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 60_000,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => true,
      runSweep,
    });

    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 200 },
    );
    const regB = registerWorkspaceRetention(
      registry,
      registration(runtimeB, sweepB),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 600 },
    );
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).not.toHaveBeenCalled();
      // A is now eligible, so its recurring interval is armed alongside the
      // backoff timer the callback's trailing resync arms for B's later
      // deadline. Without that resync only the 60s interval remains and B
      // would not sweep until then.
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(400);
      expect(sweepB).toHaveBeenCalledTimes(1);
      // B's deadline fires a cycle for B only; A's startup sweep is consumed
      // and is not repeated until its recurring interval elapses.
      expect(sweepA).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regB.stop();
    }
  });

  it('re-arms an existing delayed timer for an earlier registration deadline', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-rearm-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-rearm-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff',
    }));
    const sweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 60_000,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => true,
      runSweep,
    });

    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 600 },
    );
    const regB = registerWorkspaceRetention(
      registry,
      registration(runtimeB, sweepB),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 200 },
    );
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(sweepB).toHaveBeenCalledTimes(1);
      expect(sweepA).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(400);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regB.stop();
    }
  });

  it('sweeps staggered startup deadlines once even when the next deadline coalesces into an in-flight cycle', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-stagger-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-stagger-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff',
    }));
    let releaseA: (() => void) | undefined;
    const sweepA = vi.fn(
      () =>
        new Promise<{
          skipped: string[];
          issues: string[];
          prunedSnapshots: boolean;
        }>((resolve) => {
          releaseA = () =>
            resolve({ skipped: [], issues: [], prunedSnapshots: false });
        }),
    );
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA | typeof sweepB,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 60_000,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => true,
      runSweep,
    });
    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 200 },
    );
    await vi.advanceTimersByTimeAsync(1);
    const regB = registerWorkspaceRetention(
      registry,
      registration(runtimeB, sweepB),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 200 },
    );
    try {
      await vi.advanceTimersByTimeAsync(199);
      expect(discoverScopes).toHaveBeenCalledTimes(1);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(sweepB).not.toHaveBeenCalled();

      releaseA?.();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regB.stop();
    }
  });

  it('lets a manual trigger sweep again after a completed startup backoff', async () => {
    vi.useFakeTimers();
    const runtime = makeFakeRuntime('/tmp/backoff-trigger-after-startup', true);
    const registry = createWorkspaceRegistry([runtime]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtime)],
      logSignature: 'backoff',
    }));
    const runSweep = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const reg = registerWorkspaceRetention(
      registry,
      {
        runtime,
        coordinator,
        intervalMs: 60_000,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep,
      },
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(runSweep).toHaveBeenCalledTimes(1);

      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(runSweep).toHaveBeenCalledTimes(2);
    } finally {
      await reg.stop();
    }
  });

  it('restarts the recurring interval when a startup deadline elapses after a dynamic delay-0 registration', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-align-a', true);
    const runtimeD = makeFakeRuntime('/tmp/backoff-align-d', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeD]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeD)],
      logSignature: 'backoff-align',
    }));
    const sweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepD = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 500,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled: () => true,
      runSweep,
    });
    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    await vi.advanceTimersByTimeAsync(10);
    const regD = registerWorkspaceRetention(
      registry,
      registration(runtimeD, sweepD),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 0 },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sweepD).toHaveBeenCalledTimes(1);
      expect(sweepA).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(490);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepD).toHaveBeenCalledTimes(1);

      // The dynamic registration's original interval tick would land 10ms
      // later; aligning the timer to the elapsed startup deadline keeps the
      // startup-swept workspace from being swept again immediately.
      await vi.advanceTimersByTimeAsync(10);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepD).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(490);
      expect(sweepA).toHaveBeenCalledTimes(2);
      expect(sweepD).toHaveBeenCalledTimes(2);
    } finally {
      await regA.stop();
      await regD.stop();
    }
  });

  it('re-arms a staggered deadline whose clock tick falls between cycle capture and timer resync', async () => {
    vi.useFakeTimers();
    const runtimeA = makeFakeRuntime('/tmp/backoff-gap-a', true);
    const runtimeB = makeFakeRuntime('/tmp/backoff-gap-b', false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const coordinator = new SessionArchiveCoordinator();
    const discoverScopes = vi.fn(async () => ({
      scopes: [makeScope(runtimeA), makeScope(runtimeB)],
      logSignature: 'backoff-gap',
    }));
    const sweepA = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const sweepB = vi.fn(async () => ({
      skipped: [],
      issues: [],
      prunedSnapshots: false,
    }));
    const registration = (
      runtime: ReturnType<typeof makeFakeRuntime>,
      runSweep: typeof sweepA,
      isEnabled: () => boolean,
    ) => ({
      runtime,
      coordinator,
      intervalMs: 60_000,
      failureBackoff: new Map(),
      stopped: false,
      activePromise: undefined,
      lastSnapshotPruneAt: 0,
      isEnabled,
      runSweep,
    });
    const regA = registerWorkspaceRetention(
      registry,
      registration(runtimeA, sweepA, () => {
        vi.setSystemTime(Date.now() + 10);
        return true;
      }),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 500 },
    );
    const regB = registerWorkspaceRetention(
      registry,
      registration(runtimeB, sweepB, () => true),
      { discoverScopes, snapshotPruneIntervalMs: 60_000 },
      { initialDelayMs: 505 },
    );
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(sweepA).toHaveBeenCalledTimes(1);
      expect(sweepB).toHaveBeenCalledTimes(1);
    } finally {
      await regA.stop();
      await regB.stop();
    }
  });
});
