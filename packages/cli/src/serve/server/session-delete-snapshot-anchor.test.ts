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

const cleanupControl = vi.hoisted(() => ({
  throwAfterCleanup: false,
  assumeOwnership: false,
  bareCleanup: false,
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
      return cleanupControl.assumeOwnership
        ? { ok: true as const }
        : actual.verifyWorktreeCleanupOwnership(...args);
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

  it('refuses to remove an anchor from a different repository when runtime cwd is omitted', async () => {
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
  });

  it('allows unanchoring a clean session without a rescue snapshot in the owning repository when runtime cwd is omitted', async () => {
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
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledOnce();
    expect(unanchorDetachedSnapshotCommit).toHaveBeenCalledWith(
      target.repo,
      session.id,
    );
  });

  it('retains the anchor when both no-runtime repo probes return null (bare repositories)', async () => {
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
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(other.repo, owning.home, 'rev-parse', '--verify', ref)).toBe(
      other.head,
    );
  });

  it('preserves a pre-existing ref after a genuine ownership rejection', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-delete-anchor-'),
    );
    coordinator = new SessionArchiveCoordinator();
    const target = makeRetentionRepo(root, 'ownership-target');
    const session = await makeRetainedSession(target, {
      slug: 'genuine-ownership-rejection',
      dirty: true,
    });
    fs.rmSync(path.join(session.worktreePath, '.qwen-session'));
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
      }),
    );

    expect(result.removed).toEqual([session.id]);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(cleanupControl.observedOwnership).toEqual({
      assumeOwnership: false,
      originalCwd: target.repo,
    });
    expect(unanchorDetachedSnapshotCommit).not.toHaveBeenCalled();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      target.head,
    );
  });
});
