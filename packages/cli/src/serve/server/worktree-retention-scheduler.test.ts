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
} from '../../test-utils/worktree-session-retention-fixtures.js';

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
