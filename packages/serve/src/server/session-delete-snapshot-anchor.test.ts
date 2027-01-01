/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unanchorDetachedSnapshotCommitWithRestore as unanchorDetachedSnapshotCommit } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import {
  configureRetention,
  makeRetentionRepo,
  makeRetainedSession,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  deleteDaemonSessionIfOrphan,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import { releaseDetachedSnapshotAnchorIfUnused } from './worktree-snapshot-anchor-cleanup.js';
import { safeLogValue } from './request-helpers.js';

const cleanupControl = vi.hoisted(() => ({
  throwAfterCleanup: false,
  assumeOwnership: false,
  bareCleanup: false,
  inspectAfterCleanup: undefined as (() => void) | undefined,
  ownershipOk: undefined as boolean | undefined,
  observedOwnership: undefined as
    | { assumeOwnership: boolean; originalCwd: string }
    | undefined,
  observeAnchorLock: false,
  anchorLockReleases: 0,
  anchorLockReleaseCounts: [] as number[],
}));

async function useRealUnanchor(): Promise<void> {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js')
  >('@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js');
  vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
    actual.unanchorDetachedSnapshotCommitWithRestore,
  );
}

vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js')
      >();
    return {
      ...actual,
      unanchorDetachedSnapshotCommitWithRestore: vi.fn(),
      hasSnapshotFileForSessionInEntries: async (
        ...args: Parameters<typeof actual.hasSnapshotFileForSessionInEntries>
      ) => {
        if (cleanupControl.observeAnchorLock) {
          // A premature promise-return would release the checkout lock during
          // this yield, before the anchor inspection has finished.
          await new Promise<void>((resolve) => setImmediate(resolve));
          cleanupControl.anchorLockReleaseCounts.push(
            cleanupControl.anchorLockReleases,
          );
        }
        return actual.hasSnapshotFileForSessionInEntries(...args);
      },
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...actual,
      worktreeHasWork: (...args: Parameters<typeof actual.worktreeHasWork>) =>
        cleanupControl.bareCleanup
          ? Promise.resolve(false)
          : actual.worktreeHasWork(...args),
    };
  },
);

vi.mock('./worktree-orphan-cleanup.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./worktree-orphan-cleanup.js')>();
  return {
    ...actual,
    acquireWorktreeCleanupLock: async (
      plan: Parameters<typeof actual.acquireWorktreeCleanupLock>[0],
    ) => {
      const release = await actual.acquireWorktreeCleanupLock(plan);
      return () => {
        cleanupControl.anchorLockReleases += 1;
        release();
      };
    },
    executeWorktreeCleanup: async (
      plan: Parameters<typeof actual.executeWorktreeCleanup>[0],
    ) => {
      const foreignCwd = plan.sidecar.originalCwd;
      // The outer guard consumes the restored foreign cwd; real cleanup
      // still needs the checkout's own repo to pass its independent guard.
      if (cleanupControl.assumeOwnership) {
        plan.sidecar.originalCwd =
          plan.sidecar.workspaceCwd ?? plan.sidecar.originalCwd;
      }
      try {
        const outcome = await actual.executeWorktreeCleanup(plan);
        cleanupControl.inspectAfterCleanup?.();
        if (cleanupControl.throwAfterCleanup) {
          throw new Error('injected failure after snapshot and anchor');
        }
        return outcome;
      } finally {
        plan.sidecar.originalCwd = foreignCwd;
      }
    },
    verifyWorktreeCleanupOwnership: async (
      ...args: Parameters<typeof actual.verifyWorktreeCleanupOwnership>
    ) => {
      cleanupControl.observedOwnership = {
        assumeOwnership: cleanupControl.assumeOwnership,
        originalCwd: args[0].sidecar.originalCwd,
      };
      const verdict = cleanupControl.assumeOwnership
        ? { ok: true as const }
        : await actual.verifyWorktreeCleanupOwnership(...args);
      cleanupControl.ownershipOk = verdict.ok;
      return verdict;
    },
  };
});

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

function makeBareRetentionRepo(
  target: RetentionTestRuntime,
  parentDir: string,
  name: string,
): RetentionTestRuntime {
  const repo = path.join(parentDir, name);
  git(parentDir, target.home, 'clone', '--bare', '-q', target.repo, repo);
  const runtime = { ...target.runtime, workspaceCwd: repo };
  return {
    ...target,
    repo,
    runtime,
    head: git(repo, target.home, 'rev-parse', 'HEAD'),
    service: createWorkspaceRuntimeSessionService(runtime),
    git: new GitWorktreeService(repo),
  };
}

async function makeBareRetainedSession(
  target: RetentionTestRuntime,
  slug: string,
): Promise<{ id: string; worktreePath: string; sidecarPath: string }> {
  // Establish an existing persisted session through real Git; direct session
  // creation is a separate creation-path guard, not the anchor boundary.
  const worktreePath = target.git.getUserWorktreePath(slug);
  git(
    target.repo,
    target.home,
    'worktree',
    'add',
    '--detach',
    worktreePath,
    target.head,
  );
  const id = randomUUID();
  await createWorktreeSessionMarkerExclusive(worktreePath, id);
  const sidecarPath = target.service.getWorktreeSessionPathForArchiveState(
    id,
    'active',
  );
  await writeWorktreeSession(sidecarPath, {
    slug,
    worktreePath,
    worktreeBranch: '',
    originalCwd: target.repo,
    workspaceCwd: target.repo,
    originalBranch: 'main',
    originalHeadCommit: target.head,
    worktreeBase: target.head,
  });
  const transcriptPath = path.join(path.dirname(sidecarPath), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const activity = new Date().toISOString();
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      version: 1,
      sessionId: id,
      cwd: worktreePath,
      type: 'user',
      role: 'user',
      timestamp: activity,
      content: 'existing bare session',
    })}\n`,
  );
  await target.service.setLastUserPromptAt(id, activity);
  return { id, worktreePath, sidecarPath };
}

describe('deleteDaemonSessions detached snapshot anchor lifecycle', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  afterEach(() => {
    cleanupControl.throwAfterCleanup = false;
    cleanupControl.assumeOwnership = false;
    cleanupControl.bareCleanup = false;
    cleanupControl.inspectAfterCleanup = undefined;
    cleanupControl.ownershipOk = undefined;
    cleanupControl.observedOwnership = undefined;
    cleanupControl.observeAnchorLock = false;
    cleanupControl.anchorLockReleases = 0;
    cleanupControl.anchorLockReleaseCounts = [];
    vi.restoreAllMocks();
    vi.mocked(unanchorDetachedSnapshotCommit).mockReset();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('preserves the anchor and rescue snapshot when cleanup throws after capture', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    fs.writeFileSync(
      path.join(target.repo, 'orphaned-base.txt'),
      'orphaned base commit\n',
    );
    git(target.repo, target.home, 'add', '.');
    git(
      target.repo,
      target.home,
      'commit',
      '-qm',
      'orphan base',
      '--no-verify',
    );
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const session = await makeRetainedSession(target, {
      slug: 'throw-after-anchor',
      dirty: true,
    });
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
    cleanupControl.throwAfterCleanup = true;

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    const snapshots = fs
      .readdirSync(path.dirname(session.sidecarPath))
      .filter(
        (entry) =>
          entry.startsWith(`${session.id}.`) &&
          entry.endsWith('.worktree-snapshot.tar.gz'),
      );
    expect(snapshots).toHaveLength(1);
  });

  it('preserves an archived rescue pair and its real ref when cleanup throws after capture', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
    git(target.repo, target.home, 'add', '.');
    git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const session = await makeRetainedSession(target, {
      slug: 'archived-capture',
      dirty: true,
      archiveState: 'archived',
    });
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
    cleanupControl.throwAfterCleanup = true;

    await useRealUnanchor();

    const archiveDir = path.dirname(session.sidecarPath);
    expect(path.basename(archiveDir)).toBe('archive');
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(
      fs
        .readdirSync(archiveDir)
        .filter(
          (entry) =>
            entry.startsWith(`${session.id}.`) &&
            entry.includes('.worktree-snapshot.'),
        ),
    ).toHaveLength(2);
    expect(cleanupControl.ownershipOk).toBe(true);
  });

  it.each([
    { label: 'after deleting the session', omitWorkspaceCwd: false },
    { label: 'without a cleanup plan', omitWorkspaceCwd: true },
  ])(
    'keeps a valid nonnumeric-stem pair restorable $label',
    async ({ omitWorkspaceCwd }) => {
      root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
      );
      coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
        operation([], () => true),
      );
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
      git(target.repo, target.home, 'add', '.');
      git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
      target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
      const slug = 'legacy-stem';
      const session = await makeRetainedSession(target, {
        slug,
        dirty: true,
        archiveState: 'archived',
      });
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
      await useRealUnanchor();
      const snapshotDir = path.dirname(session.sidecarPath);
      const captured = await actual.captureWorktreeSnapshot({
        worktreePath: session.worktreePath,
        snapshotDir,
        meta: await actual.buildWorktreeSnapshotMeta(session.worktreePath, {
          sessionId: session.id,
          slug,
          baseCommit: target.head,
        }),
      });
      for (const property of ['snapshotPath', 'metaPath'] as const) {
        const renamed = captured[property].replace(
          /\.\d+\.\d+\.worktree-snapshot\./,
          '.older.worktree-snapshot.',
        );
        expect(renamed).not.toBe(captured[property]);
        fs.renameSync(captured[property], renamed);
        captured[property] = renamed;
      }
      const recoverable = await actual.selectWorktreeSnapshot({
        directory: snapshotDir,
        sessionId: session.id,
        slug,
      });
      expect(recoverable).toBeDefined();
      expect(path.basename(recoverable!.snapshotPath)).toBe(
        `${session.id}.older.worktree-snapshot.tar.gz`,
      );
      expect(recoverable!.metaPath).toBe(captured.metaPath);
      git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
      const ref = `refs/qwen-worktree-snapshots/${session.id}`;
      git(target.repo, target.home, 'update-ref', ref, target.head);
      cleanupControl.bareCleanup = true;
      if (omitWorkspaceCwd) {
        const legacySidecar = JSON.parse(
          fs.readFileSync(session.sidecarPath, 'utf8'),
        ) as { workspaceCwd?: string };
        delete legacySidecar.workspaceCwd;
        fs.writeFileSync(session.sidecarPath, JSON.stringify(legacySidecar));
      }
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        deleteDaemonSessions({
          sessionIds: [session.id],
          service: createWorkspaceRuntimeSessionService(target.runtime),
          bridge: {
            closeSession: async () => {},
            deleteSessionAttachments: async () => {},
          },
          coordinator,
          runtimeWorkspaceCwd: target.repo,
        }),
      );
      expect(result.errors).toEqual([]);
      expect(result.removed).toEqual([session.id]);
      expect(fs.existsSync(recoverable!.snapshotPath)).toBe(true);
      expect(fs.existsSync(recoverable!.metaPath)).toBe(true);
      expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
        target.head,
      );
      expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
      expect(cleanupControl.ownershipOk).toBe(
        omitWorkspaceCwd ? undefined : true,
      );

      git(
        target.repo,
        target.home,
        'reflog',
        'expire',
        '--expire=now',
        '--all',
      );
      git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
      const restored = path.join(root, 'restored-legacy-stem');
      git(
        target.repo,
        target.home,
        'worktree',
        'add',
        '--detach',
        restored,
        recoverable!.meta.headCommit,
      );
      await actual.restoreWorktreeSnapshot(
        recoverable!.snapshotPath,
        restored,
        recoverable!.meta,
      );
      expect(fs.readFileSync(path.join(restored, 'tracked.txt'), 'utf8')).toBe(
        `dirty-${slug}\n`,
      );
      expect(fs.existsSync(path.join(restored, 'delete-me.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(restored, 'untracked.bin'))).toEqual(
        Buffer.from([0, 1, 2, 255]),
      );
      expect(
        await actual.verifyRestoredWorktreeSnapshot({
          worktreePath: restored,
          snapshotPath: recoverable!.snapshotPath,
          meta: recoverable!.meta,
        }),
      ).toBe(true);
    },
  );

  it("preserves another workspace's recoverable snapshot on consumer deletion", async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    const target = makeRetentionRepo(root, 'primary');
    fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
    git(target.repo, target.home, 'add', '.');
    git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const slug = 'shared-runtime-legacy';
    const session = await makeRetainedSession(target, { slug, dirty: true });
    const otherWorkspace = path.join(root, 'other-linked-workspace');
    git(
      target.repo,
      target.home,
      'worktree',
      'add',
      '--detach',
      otherWorkspace,
      'HEAD~1',
    );
    const otherRuntime = {
      ...target.runtime,
      workspaceId: 'other-snapshot-runtime',
      workspaceCwd: otherWorkspace,
      primary: false,
      sessionRuntimeBaseDir: path.join(root, 'other-runtime-storage'),
    };
    const otherService = createWorkspaceRuntimeSessionService(otherRuntime);
    const snapshotDir = path.dirname(
      otherService.getWorktreeSessionPathForArchiveState(session.id, 'active'),
    );
    fs.mkdirSync(snapshotDir, { recursive: true });

    await useRealUnanchor();
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    const captured = await actual.captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir,
      meta: await actual.buildWorktreeSnapshotMeta(session.worktreePath, {
        sessionId: session.id,
        slug,
        baseCommit: target.head,
      }),
    });
    for (const property of ['snapshotPath', 'metaPath'] as const) {
      fs.copyFileSync(
        captured[property],
        path.join(
          path.dirname(session.sidecarPath),
          path.basename(captured[property]),
        ),
      );
      const renamed = captured[property].replace(
        /\.\d+\.\d+\.worktree-snapshot\./,
        '.older.worktree-snapshot.',
      );
      expect(renamed).not.toBe(captured[property]);
      fs.renameSync(captured[property], renamed);
      captured[property] = renamed;
    }
    const ownPair = () =>
      fs
        .readdirSync(path.dirname(session.sidecarPath))
        .filter(
          (entry) =>
            entry.startsWith(`${session.id}.`) &&
            entry.includes('.worktree-snapshot.'),
        );
    expect(ownPair()).toHaveLength(2);
    const registry = createWorkspaceRegistry([target.runtime, otherRuntime]);
    coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
      withWorkspaceSnapshotConsumers(registry, repoDir, operation),
    );
    fs.rmSync(session.sidecarPath);
    git(
      target.repo,
      target.home,
      'worktree',
      'remove',
      '--force',
      session.worktreePath,
    );
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
    expect(
      await actual.anchorDetachedSnapshotCommit(
        target.repo,
        session.id,
        target.head,
      ),
    ).toBe(true);
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service: target.service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );
    expect(result.errors).toEqual([]);
    expect(result.removed).toEqual([session.id]);
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
    expect(ownPair()).toEqual([]);
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
    const recoverable = await actual.selectWorktreeSnapshot({
      directory: snapshotDir,
      sessionId: session.id,
      slug,
    });
    expect(recoverable).toBeDefined();
    const restored = path.join(root, 'restored-shared-runtime-legacy');
    git(
      target.repo,
      target.home,
      'worktree',
      'add',
      '--detach',
      restored,
      recoverable!.meta.headCommit,
    );
    await actual.restoreWorktreeSnapshot(
      recoverable!.snapshotPath,
      restored,
      recoverable!.meta,
    );
    expect(fs.readFileSync(path.join(restored, 'tracked.txt'), 'utf8')).toBe(
      `dirty-${slug}\n`,
    );
    expect(fs.existsSync(path.join(restored, 'delete-me.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(restored, 'untracked.bin'))).toEqual(
      Buffer.from([0, 1, 2, 255]),
    );
    expect(
      await actual.verifyRestoredWorktreeSnapshot({
        worktreePath: restored,
        snapshotPath: recoverable!.snapshotPath,
        meta: recoverable!.meta,
      }),
    ).toBe(true);
  });

  it('withholds unanchoring for a foreign sidecar when runtime cwd is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    const other = makeRetentionRepo(root, 'other');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'cross-repo-anchor',
      dirty: false,
    });
    const sidecar = JSON.parse(
      fs.readFileSync(session.sidecarPath, 'utf8'),
    ) as { originalCwd: string };
    sidecar.originalCwd = other.repo;
    fs.writeFileSync(
      session.sidecarPath,
      `${JSON.stringify(sidecar, null, 2)}\n`,
    );
    // Isolate the unanchor boundary from earlier ownership validation of
    // the foreign sidecar; physical cleanup and both repo probes stay real.
    cleanupControl.assumeOwnership = true;
    const stderrParts: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrParts.push(String(chunk));
      return true;
    });

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(fs.existsSync(session.worktreePath)).toBe(false);
    expect(cleanupControl.observedOwnership).toEqual({
      assumeOwnership: true,
      originalCwd: other.repo,
    });
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    const diagnostics = stderrParts.join('');
    expect(diagnostics).toContain('worktree cleanup preserved snapshot anchor');
    expect(diagnostics).toContain('runtime workspace cwd is unavailable');
  });

  it('withholds unanchoring for a clean session when runtime cwd is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'same-repo-bare-cleanup',
      dirty: false,
    });
    cleanupControl.bareCleanup = true;

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
  });

  it('withholds unanchoring for a linked worktree when runtime cwd is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    const linked = path.join(root, 'linked-original');
    git(
      target.repo,
      target.home,
      'worktree',
      'add',
      '--detach',
      linked,
      target.head,
    );
    const session = await makeRetainedSession(target, {
      slug: 'same-repository-linked',
      dirty: false,
    });
    const sidecar = JSON.parse(
      fs.readFileSync(session.sidecarPath, 'utf8'),
    ) as { originalCwd: string };
    sidecar.originalCwd = linked;
    fs.writeFileSync(
      session.sidecarPath,
      `${JSON.stringify(sidecar, null, 2)}\n`,
    );
    cleanupControl.assumeOwnership = true;
    cleanupControl.bareCleanup = true;
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(linked, target.home, 'update-ref', ref, target.head);

    await useRealUnanchor();

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(linked, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });

  it('unanchors through the explicit runtime cwd production path without another root probe', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'explicit-runtime-unanchor',
      dirty: false,
    });
    cleanupControl.bareCleanup = true;
    cleanupControl.observeAnchorLock = true;
    let repoTopSpy!: ReturnType<typeof vi.spyOn>;
    let mainWorktreeSpy!: ReturnType<typeof vi.spyOn>;
    cleanupControl.inspectAfterCleanup = () => {
      repoTopSpy = vi.spyOn(GitWorktreeService.prototype, 'getRepoTopLevel');
      mainWorktreeSpy = vi.spyOn(
        GitWorktreeService.prototype,
        'getMainWorktreePath',
      );
    };

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
      expect.any(Function),
    );
    expect(cleanupControl.anchorLockReleases).toBe(1);
    expect(cleanupControl.anchorLockReleaseCounts.length).toBeGreaterThan(0);
    expect(
      cleanupControl.anchorLockReleaseCounts.every((count) => count === 0),
    ).toBe(true);
    // Installed after cleanup to avoid counting preclassification probes and
    // the core sidecar deletion's own two synchronous directory enumerations.
    expect(repoTopSpy).not.toHaveBeenCalled();
    expect(mainWorktreeSpy).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'file', description: 'a non-stem metadata filename' },
    { kind: 'directory', description: 'a snapshot-shaped directory' },
  ])(
    'ignores $description when releasing a consumerless ref',
    async ({ kind }) => {
      root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
      );
      coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
        operation([], () => true),
      );
      const target = makeRetentionRepo(root, 'primary');
      const session = await makeRetainedSession(target, {
        slug: `snapshot-membership-${kind}`,
        dirty: false,
      });
      cleanupControl.bareCleanup = true;
      const archiveDir = path.dirname(session.sidecarPath);
      const artifact = path.join(
        archiveDir,
        kind === 'file'
          ? `${session.id}.notes.worktree-snapshot.json`
          : `${session.id}.1.1.worktree-snapshot.tar.gz`,
      );
      if (kind === 'file') {
        fs.writeFileSync(artifact, '{}\n');
      } else {
        fs.mkdirSync(artifact);
      }
      const ref = `refs/qwen-worktree-snapshots/${session.id}`;
      git(target.repo, target.home, 'update-ref', ref, target.head);
      await useRealUnanchor();

      const service = createWorkspaceRuntimeSessionService(target.runtime);
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        deleteDaemonSessions({
          sessionIds: [session.id],
          service,
          bridge: {
            closeSession: async () => {},
            deleteSessionAttachments: async () => {},
          },
          coordinator,
          runtimeWorkspaceCwd: target.repo,
        }),
      );

      expect(result.removed).toEqual([session.id]);
      expect(cleanupControl.ownershipOk).toBe(true);
      expect(fs.existsSync(artifact)).toBe(true);
      expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
        target.repo,
        session.id,
        expect.any(Function),
      );
      expect(
        git(
          target.repo,
          target.home,
          'for-each-ref',
          '--format=%(refname)',
          ref,
        ),
      ).toBe('');
    },
  );

  it('withholds foreign anchors in bare repositories when runtime cwd is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const seed = makeRetentionRepo(root, 'bare-seed');
    const owning = makeBareRetentionRepo(seed, root, 'bare-workspace');
    const other = makeBareRetentionRepo(seed, root, 'bare-other');
    expect(
      git(other.repo, owning.home, 'rev-parse', '--is-bare-repository'),
    ).toBe('true');
    const session = await makeBareRetainedSession(owning, 'bare-repo-anchor');
    cleanupControl.bareCleanup = true;
    const sidecar = JSON.parse(
      fs.readFileSync(session.sidecarPath, 'utf8'),
    ) as { originalCwd: string };
    sidecar.originalCwd = other.repo;
    fs.writeFileSync(
      session.sidecarPath,
      `${JSON.stringify(sidecar, null, 2)}\n`,
    );
    expect(
      await Promise.all([
        owning.git.getRepoTopLevel(),
        other.git.getRepoTopLevel(),
      ]),
    ).toEqual([null, null]);
    expect(
      await Promise.all([
        owning.git.getMainWorktreePath(),
        other.git.getMainWorktreePath(),
      ]),
    ).toEqual([owning.repo, other.repo]);
    const mainWorktreeSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'getMainWorktreePath',
    );
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(other.repo, owning.home, 'update-ref', ref, other.head);
    cleanupControl.assumeOwnership = true;

    await useRealUnanchor();

    const result = await runWithWorkspaceRuntimeStorage(owning.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service: owning.service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(fs.existsSync(session.worktreePath)).toBe(false);
    expect(cleanupControl.observedOwnership).toEqual({
      assumeOwnership: true,
      originalCwd: other.repo,
    });
    expect(mainWorktreeSpy).not.toHaveBeenCalled();
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(other.repo, owning.home, 'rev-parse', '--verify', ref)).toBe(
      other.head,
    );
  });

  it('retains an anchor when post-delete snapshot directories are unreadable', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'unreadable-snapshots');
    const session = await makeRetainedSession(target, {
      slug: 'unreadable-snapshot-directory',
      dirty: false,
    });
    cleanupControl.bareCleanup = true;
    let expectedReadError = '';
    let diagnostics = '';
    cleanupControl.inspectAfterCleanup = () => {
      // The scan now lives in core, so use a real non-directory read failure
      // instead of spying on a different fs import binding.
      const directory = path.dirname(session.sidecarPath);
      fs.renameSync(directory, `${directory}-before-scan`);
      fs.writeFileSync(directory, 'this is not a directory\n');
      let readError: NodeJS.ErrnoException | undefined;
      try {
        fs.readdirSync(directory);
      } catch (error) {
        readError = error as NodeJS.ErrnoException;
      }
      if (!readError?.code || readError.code === 'ENOENT') {
        throw new Error('The fixture requires a non-ENOENT directory error');
      }
      expectedReadError = `${readError.code}: ${readError.message}`;
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        diagnostics += String(chunk);
        return true;
      });
    };
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);

    await useRealUnanchor();

    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(expectedReadError).not.toBe('');
    expect(diagnostics).toContain('worktree cleanup preserved snapshot anchor');
    expect(diagnostics).toContain('snapshot state is unknown');
    expect(diagnostics).toContain(
      `directory=${safeLogValue(path.dirname(session.sidecarPath))} error=${safeLogValue(
        expectedReadError,
      )}`,
    );
    expect(diagnostics).toContain(session.id);
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });

  it('keeps a surviving numeric archive when its deletion fails without a cleanup plan', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'unplanned-delete');
    const session = await makeRetainedSession(target, {
      slug: 'undeletable-numeric-archive',
      dirty: true,
      archiveState: 'archived',
    });

    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    const captured = await actual.captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir: path.dirname(session.sidecarPath),
      meta: await actual.buildWorktreeSnapshotMeta(session.worktreePath, {
        sessionId: session.id,
        slug: 'undeletable-numeric-archive',
        baseCommit: target.head,
      }),
    });
    const legacySidecar = JSON.parse(
      fs.readFileSync(session.sidecarPath, 'utf8'),
    ) as { workspaceCwd?: string };
    delete legacySidecar.workspaceCwd;
    fs.writeFileSync(session.sidecarPath, JSON.stringify(legacySidecar));
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (path.resolve(String(file)) === captured.snapshotPath) {
        throw Object.assign(new Error('archive removal denied'), {
          code: 'EACCES',
        });
      }
      return unlink(file);
    });
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);
    await useRealUnanchor();

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(fs.statSync(captured.snapshotPath).isFile()).toBe(true);
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });

  it('withholds a consumerless anchor in a no-plan deletion when runtime is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'runtime-not-authorized');
    const session = await makeRetainedSession(target, {
      slug: 'runtime-not-authorized',
      dirty: false,
    });
    const legacySidecar = JSON.parse(
      fs.readFileSync(session.sidecarPath, 'utf8'),
    ) as { workspaceCwd?: string };
    delete legacySidecar.workspaceCwd;
    fs.writeFileSync(session.sidecarPath, JSON.stringify(legacySidecar));
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);
    const service = createWorkspaceRuntimeSessionService(target.runtime);

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(cleanupControl.ownershipOk).toBeUndefined();
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });

  it('releases a consumerless anchor without a worktree sidecar', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'sidecar-absent');
    const session = await makeRetainedSession(target, {
      slug: 'sidecar-absent',
      dirty: false,
    });

    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    await actual.captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir: path.dirname(session.sidecarPath),
      meta: await actual.buildWorktreeSnapshotMeta(session.worktreePath, {
        sessionId: session.id,
        slug: 'sidecar-absent',
        baseCommit: target.head,
      }),
    });
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);
    fs.rmSync(session.sidecarPath);
    await useRealUnanchor();

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
      expect.any(Function),
    );
    expect(() =>
      git(target.repo, target.home, 'rev-parse', '--verify', ref),
    ).toThrow();
  });

  it('releases a consumerless orphan ref and its detached objects', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'orphan-reap');
    fs.writeFileSync(path.join(target.repo, 'orphan-reap.txt'), 'orphan\n');
    git(target.repo, target.home, 'add', '.');
    git(
      target.repo,
      target.home,
      'commit',
      '-qm',
      'orphan reap',
      '--no-verify',
    );
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const session = await makeRetainedSession(target, {
      slug: 'orphan-reap',
      dirty: true,
    });

    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    const captured = await actual.captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir: path.dirname(session.sidecarPath),
      meta: await actual.buildWorktreeSnapshotMeta(session.worktreePath, {
        sessionId: session.id,
        slug: session.sidecar.slug,
        baseCommit: target.head,
      }),
    });
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);
    await useRealUnanchor();
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
    git(
      target.repo,
      target.home,
      'worktree',
      'remove',
      '--force',
      session.worktreePath,
    );

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessionIfOrphan({
        sessionId: session.id,
        service: createWorkspaceRuntimeSessionService(target.runtime),
        bridge: {
          killSession: async () => true,
          getSessionSummary: vi.fn(),
          deleteSessionAttachments: async () => {},
          markSessionCatalogChanged: vi.fn(),
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result).toBe(true);
    expect(fs.existsSync(captured.snapshotPath)).toBe(false);
    expect(fs.existsSync(captured.metaPath)).toBe(false);
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
      expect.any(Function),
    );
    expect(() =>
      git(target.repo, target.home, 'rev-parse', '--verify', ref),
    ).toThrow();
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(() =>
      git(target.repo, target.home, 'cat-file', '-e', target.head),
    ).toThrow();
  });

  it('releases an ownership-rejected anchor after its rescue files are deleted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator(async (_repoDir, operation) =>
      operation([], () => true),
    );
    const target = makeRetentionRepo(root, 'ownership-target');
    fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
    git(target.repo, target.home, 'add', '.');
    git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
    target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
    const session = await makeRetainedSession(target, {
      slug: 'genuine-ownership-rejection',
      dirty: true,
      archiveState: 'archived',
    });
    git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');

    await useRealUnanchor();
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const cleanup = await vi.importActual<
      typeof import('./worktree-orphan-cleanup.js')
    >('./worktree-orphan-cleanup.js');
    const plan = await cleanup.preclassifyWorktreeCleanup(
      service,
      session.id,
      undefined,
      { worktreeRoot: service.getWorktreeRoot?.() },
    );
    if (!plan) throw new Error('The real retention fixture must be cleanable');
    await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      cleanup.executeWorktreeCleanup(plan, { requireSnapshot: true }),
    );
    expect(fs.existsSync(session.worktreePath)).toBe(false);
    const archiveDir = path.dirname(session.sidecarPath);
    expect(
      fs
        .readdirSync(archiveDir)
        .filter(
          (entry) =>
            entry.startsWith(`${session.id}.`) &&
            entry.includes('.worktree-snapshot.'),
        ),
    ).toHaveLength(2);
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );

    const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      deleteDaemonSessions({
        sessionIds: [session.id],
        service,
        bridge: {
          closeSession: async () => {},
          deleteSessionAttachments: async () => {},
        },
        coordinator,
        runtimeWorkspaceCwd: target.repo,
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(cleanupControl.observedOwnership).toEqual({
      assumeOwnership: false,
      originalCwd: target.repo,
    });
    expect(cleanupControl.ownershipOk).toBe(false);
    expect(
      fs
        .readdirSync(archiveDir)
        .filter(
          (entry) =>
            entry.startsWith(`${session.id}.`) &&
            entry.includes('.worktree-snapshot.'),
        ),
    ).toEqual([]);
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledOnce();
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
      expect.any(Function),
    );
    expect(() =>
      git(target.repo, target.home, 'rev-parse', '--verify', ref),
    ).toThrow();
  });

  it('keeps ordinary non-Git anchor cleanup silent', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    const target = makeRetentionRepo(root, 'non-git-anchor-cleanup');
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    const plainWorkspace = path.join(root, 'plain-workspace');
    fs.mkdirSync(plainWorkspace);
    const logPreserve = vi.fn();

    await releaseDetachedSnapshotAnchorIfUnused({
      service: target.service,
      sessionId: 'a-non-git-session',
      runtimeWorkspaceCwd: plainWorkspace,
      withSnapshotConsumers: (repoDir, operation) =>
        withWorkspaceSnapshotConsumers(registry, repoDir, operation),
      logPreserve,
    });

    expect(logPreserve).not.toHaveBeenCalled();
  });
});
