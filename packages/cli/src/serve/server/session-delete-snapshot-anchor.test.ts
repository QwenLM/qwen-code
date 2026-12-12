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
import { unanchorDetachedSnapshotCommit } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  configureRetention,
  makeRetentionRepo,
  makeRetainedSession,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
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
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    return {
      ...actual,
      unanchorDetachedSnapshotCommit: vi.fn(),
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
    vi.restoreAllMocks();
    vi.mocked(unanchorDetachedSnapshotCommit).mockReset();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('preserves the anchor and rescue snapshot when cleanup throws after capture', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator();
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
    coordinator = new SessionArchiveCoordinator();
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
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );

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

  it('keeps a valid nonnumeric-stem pair restorable after deleting the session', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator();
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
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );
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
    expect(cleanupControl.ownershipOk).toBe(true);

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
  });

  it('withholds unanchoring for a foreign sidecar when runtime cwd is omitted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator();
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
    coordinator = new SessionArchiveCoordinator();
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
    coordinator = new SessionArchiveCoordinator();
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
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );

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
    coordinator = new SessionArchiveCoordinator();
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'explicit-runtime-unanchor',
      dirty: false,
    });
    cleanupControl.bareCleanup = true;
    const postCleanupReads = vi.spyOn(fs, 'readdirSync');
    let repoTopSpy!: ReturnType<typeof vi.spyOn>;
    let mainWorktreeSpy!: ReturnType<typeof vi.spyOn>;
    cleanupControl.inspectAfterCleanup = () => {
      postCleanupReads.mockClear();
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
    expect(postCleanupReads).not.toHaveBeenCalled();
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
    );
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
      coordinator = new SessionArchiveCoordinator();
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
      const actual = await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
      vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
        actual.unanchorDetachedSnapshotCommit,
      );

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
    coordinator = new SessionArchiveCoordinator();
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
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );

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
    coordinator = new SessionArchiveCoordinator();
    const target = makeRetentionRepo(root, 'unreadable-snapshots');
    const session = await makeRetainedSession(target, {
      slug: 'unreadable-snapshot-directory',
      dirty: false,
    });
    cleanupControl.bareCleanup = true;
    let snapshotReadAttempts = 0;
    let diagnostics = '';
    cleanupControl.inspectAfterCleanup = () => {
      vi.spyOn(fs.promises, 'readdir').mockImplementation(async () => {
        snapshotReadAttempts += 1;
        throw Object.assign(new Error('snapshot directory unreadable'), {
          code: 'EACCES',
        });
      });
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        diagnostics += String(chunk);
        return true;
      });
    };
    const ref = `refs/qwen-worktree-snapshots/${session.id}`;
    git(target.repo, target.home, 'update-ref', ref, target.head);
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );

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
    expect(snapshotReadAttempts).toBeGreaterThan(0);
    expect(diagnostics).toContain('worktree cleanup preserved snapshot anchor');
    expect(diagnostics).toContain('snapshot state is unknown');
    expect(diagnostics).toContain(
      `directory=${safeLogValue(path.dirname(session.sidecarPath))} error=${safeLogValue(
        'EACCES: snapshot directory unreadable',
      )}`,
    );
    expect(diagnostics).toContain(session.id);
    expect(diagnostics).toContain('EACCES');
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });

  it('releases an ownership-rejected anchor after its rescue files are deleted', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator();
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
    const actual = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
    >('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js');
    vi.mocked(unanchorDetachedSnapshotCommit).mockImplementation(
      actual.unanchorDetachedSnapshotCommit,
    );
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
    );
    expect(() =>
      git(target.repo, target.home, 'rev-parse', '--verify', ref),
    ).toThrow();
  });
});
