/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCronFilePath,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import * as worktreeSessions from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import * as cleanupLockModule from './worktree-orphan-cleanup.js';
import {
  startWorktreeRetention,
  sweepWorktreeRetentionOnce,
} from './worktree-retention.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

function makeMonorepoSubdirWorkspace(
  base: RetentionTestRuntime,
  root: string,
  subdirName: string,
  options: {
    primary?: boolean;
    trusted?: boolean;
    limit?: unknown;
    runtimeBaseDir?: string;
  } = {},
): RetentionTestRuntime {
  const subdir = path.join(base.repo, 'packages', subdirName);
  fs.mkdirSync(subdir, { recursive: true });
  const home = path.join(root, `home-${subdirName}`);
  const runtimeBaseDir =
    options.runtimeBaseDir ?? path.join(root, `storage-${subdirName}`);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const runtime = {
    workspaceId: `ws-${subdirName}`,
    workspaceCwd: subdir,
    primary: options.primary ?? false,
    trusted: options.trusted ?? true,
    removable: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    generationGuard: createWorkspaceGenerationGuard(),
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        PATH: process.env['PATH'],
        HOME: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_RUNTIME_DIR: runtimeBaseDir,
        LC_ALL: 'C.UTF-8',
      },
    },
    bridge: {
      getSessionSummary: () => {
        const error = new Error('Offline retained session');
        Object.assign(error, {
          name: 'SessionNotFoundError',
          code: 'session_not_found',
        });
        throw error;
      },
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;

  const target: RetentionTestRuntime = {
    runtime,
    repo: subdir,
    head: base.head,
    service: new SessionService(subdir, { runtimeBaseDir }),
    git: new GitWorktreeService(subdir),
    home,
  };
  if (options.limit !== undefined) {
    configureRetention(target, options.limit);
  }
  return target;
}

function writeWorkspaceWorktreeSettings(
  target: RetentionTestRuntime,
  worktree: Record<string, unknown>,
): void {
  const dir = path.join(target.repo, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ $version: 4, worktree }),
  );
}

function worktreeSnapshotFiles(sidecarPath: string): string[] {
  return fs
    .readdirSync(path.dirname(sidecarPath))
    .filter((name) => name.includes('.worktree-snapshot.'));
}

/**
 * Replaces a runtime the way the daemon does: `WorkspaceRuntime.trusted` is
 * readonly and the only production writer is runtime replacement via the trust
 * reconciler, so a fence that reads an admission-time descriptor never sees an
 * in-place mutation. Tests must replace the runtime, not mutate it.
 */
function replaceRuntimeWithTrust(
  registry: WorkspaceRegistry,
  target: RetentionTestRuntime,
  trusted: boolean,
): WorkspaceRuntime {
  const entry = registry.getManagedEntryByWorkspaceId(
    target.runtime.workspaceId,
  )!;
  const revision = `rev-${trusted ? 'trusted' : 'untrusted'}-${target.runtime.workspaceId}`;
  expect(registry.beginReplacement(entry, revision)).toBe(true);
  const replacement = {
    ...target.runtime,
    trusted,
    generationGuard: createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;
  registry.activateReplacement(entry, replacement, revision);
  return replacement;
}

function revokeTrustViaReplacement(
  registry: WorkspaceRegistry,
  target: RetentionTestRuntime,
): void {
  replaceRuntimeWithTrust(registry, target, false);
}

async function sweepCoordinatedRootOnce(
  base: RetentionTestRuntime,
  target: RetentionTestRuntime,
  registry: WorkspaceRegistry,
  coordinator: SessionArchiveCoordinator,
) {
  // Retention scopes use the repo-top default root, which differs from the
  // child-directory GitWorktreeService fixture's root.
  const root = base.git.getUserWorktreesDir();
  // Inject the admitted root so these post-admission cases can assert the
  // sweep report directly; scheduler registration and admission are covered
  // by the coordinated scheduler cases above.
  return runWithWorkspaceRuntimeStorage(target.runtime, () =>
    sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      {
        coordination: {
          coordinatedRoots: new Set([root]),
          isCoordinatedHoldersRegistered: (_root, holders) =>
            holders.length > 1,
        },
      },
    ),
  );
}

// Applies the transition only. Callers run this inside the capture mock, whose
// rejection production swallows into `failed` → `report.skipped`, so any
// assertion here would be satisfied by the claim guard alone. The caller must
// assert the returned entry's state after the sweep instead.
function makeSiblingNonActive(
  registry: WorkspaceRegistry,
  runtime: WorkspaceRuntime,
  state: 'draining' | 'blocked' | 'transitioning',
) {
  const entry = registry.getManagedEntryByWorkspaceId(runtime.workspaceId)!;
  if (state === 'draining') {
    registry.beginDrain(runtime);
  } else if (state === 'blocked') {
    registry.blockReplacement(entry, 'late sibling is blocked');
  } else {
    registry.beginReplacement(
      entry,
      `late-sibling-${runtime.workspaceId}-${state}`,
    );
  }
  return entry;
}

async function writeScheduledTaskFile(
  target: RetentionTestRuntime,
  tasks: readonly DurableCronTask[],
): Promise<void> {
  await runWithWorkspaceRuntimeStorage(target.runtime, () => {
    const filePath = getCronFilePath(target.repo);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(tasks));
  });
}

function persistentTask(sessionId: string): DurableCronTask {
  return {
    id: `shared-root-cron-${sessionId}`,
    cron: '0 0 * * *',
    prompt: 'shared-root fixture; do not execute',
    recurring: true,
    createdAt: 0,
    lastFiredAt: null,
    enabled: true,
    sessionMode: 'persistent',
    sessionId,
  };
}

describe('worktree retention coordinated multi-workspace shared repository', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-shared-root-')),
    );
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('coordinates serial sweeping across two active trusted monorepo subdirectory workspaces sharing one default worktree root', async () => {
    const base = makeRetentionRepo(root, 'monorepo');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'app-a-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newA = await makeRetainedSession(appA, {
      slug: 'app-a-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const oldB = await makeRetainedSession(appB, {
      slug: 'app-b-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newB = await makeRetainedSession(appB, {
      slug: 'app-b-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);

    // Uncoordinated direct single-runtime call stays conservative.
    const uncoordinated = await runWithWorkspaceRuntimeStorage(
      appA.runtime,
      () => sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(uncoordinated.removed).toEqual([]);
    expect(uncoordinated.skipped).toContain('management root is shared');

    // Once both workspaces register with the shared scheduler, both sweep
    // cleanly in serial order without stalling the repository.
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(oldA.worktreePath)).toBe(false);
          expect(fs.existsSync(oldB.worktreePath)).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(newA.worktreePath)).toBe(true);
      expect(fs.existsSync(newB.worktreePath)).toBe(true);

      for (const evicted of [oldA, oldB]) {
        const read = await readWorktreeSessionStrict(evicted.sidecarPath);
        expect(read.state).toBe('valid');
        if (read.state === 'valid') {
          expect(read.session.worktreeRemoved?.archiveKey).toBeDefined();
        }
      }
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('keeps refusing when only one of two shared-root workspaces is registered with the scheduler', async () => {
    const base = makeRetentionRepo(root, 'monorepo-partial');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'app-a-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'app-a-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(() => expect(cA.activeWork).toBe(false), {
        timeout: 15_000,
      });
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
    } finally {
      await cA.stop();
    }
  });

  it('refuses coordinated sweeping when any sibling sharing the root has maxRetained=0, is untrusted, or has malformed settings', async () => {
    for (const mode of ['limit-zero', 'untrusted', 'malformed'] as const) {
      const subRoot = path.join(root, mode);
      fs.mkdirSync(subRoot, { recursive: true });
      const base = makeRetentionRepo(subRoot, `repo-${mode}`);
      const appA = makeMonorepoSubdirWorkspace(base, subRoot, 'app-a', {
        primary: true,
        limit: 1,
      });
      const appB = makeMonorepoSubdirWorkspace(base, subRoot, 'app-b', {
        primary: false,
        trusted: mode !== 'untrusted',
        limit: mode === 'limit-zero' ? 0 : mode === 'malformed' ? 'raw' : 1,
      });

      const oldA = await makeRetainedSession(appA, {
        slug: `old-${mode}`,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(appA, {
        slug: `new-${mode}`,
        activity: '2026-01-02T00:00:00.000Z',
      });

      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const cA = startWorktreeRetention(
        appA.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      );
      const cB =
        mode === 'untrusted'
          ? undefined
          : startWorktreeRetention(
              appB.runtime,
              registry,
              coordinator,
              60 * 60 * 1000,
            );
      try {
        await vi.waitFor(
          () => {
            expect(cA.activeWork).toBe(false);
            if (cB) expect(cB.activeWork).toBe(false);
          },
          { timeout: 15_000 },
        );
        expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      } finally {
        await Promise.all([cA.stop(), cB?.stop()]);
      }
    }
  });

  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'refuses coordinated sweeping while a sibling workspace is %s',
    async (siblingState) => {
      const base = makeRetentionRepo(root, `state-${siblingState}`);
      const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
        primary: true,
        limit: 1,
      });
      const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
        primary: false,
        limit: 1,
      });

      const oldA = await makeRetainedSession(appA, {
        slug: `old-${siblingState}`,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(appA, {
        slug: `new-${siblingState}`,
        activity: '2026-01-02T00:00:00.000Z',
      });

      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const entryB = registry.getManagedEntryByWorkspaceId(
        appB.runtime.workspaceId,
      )!;
      if (siblingState === 'draining') {
        expect(registry.beginDrain(appB.runtime)).toBe(true);
      } else if (siblingState === 'transitioning') {
        expect(registry.beginReplacement(entryB, 'rev-2')).toBe(true);
      } else {
        expect(registry.beginReplacement(entryB, 'rev-2')).toBe(true);
        registry.blockReplacement(entryB, 'injected blocked state');
      }

      const cA = startWorktreeRetention(
        appA.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      );
      const cB = startWorktreeRetention(
        appB.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      );
      try {
        await vi.waitFor(
          () => {
            expect(cA.activeWork).toBe(false);
            expect(cB.activeWork).toBe(false);
          },
          { timeout: 15_000 },
        );
        expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      } finally {
        await Promise.all([cA.stop(), cB.stop()]);
      }
    },
  );

  it('refuses coordinated sweeping when two workspaces in the same repo share a chats storage directory via symlink', async () => {
    const base = makeRetentionRepo(root, 'shared-chats');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'old-shared-chats',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'new-shared-chats',
      activity: '2026-01-02T00:00:00.000Z',
    });

    // Symlink appB's chats directory to appA's chats directory.
    const chatsA = path.dirname(oldA.sidecarPath);
    const chatsB = path.dirname(
      appB.service.getWorktreeSessionPathForArchiveState('', 'active'),
    );
    fs.mkdirSync(path.dirname(chatsB), { recursive: true });
    fs.symlinkSync(chatsA, chatsB);

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(cA.activeWork).toBe(false);
          expect(cB.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('preserves a checkout when a sibling workspace has a competing sidecar, cross-workspace tombstone, or corrupt sidecar', async () => {
    const base = makeRetentionRepo(root, 'cross-sidecar');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const contested = await makeRetainedSession(appA, {
      slug: 'contested-checkout',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const tombstoneContested = await makeRetainedSession(appA, {
      slug: 'tombstone-contested',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const cleanEvictable = await makeRetainedSession(appA, {
      slug: 'uncontested-evict',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const newestKept = await makeRetainedSession(appA, {
      slug: 'newest-kept',
      activity: '2026-01-04T00:00:00.000Z',
    });

    // Sibling appB claims contested checkout in active dir and writes a
    // cross-workspace tombstone naming tombstoneContested in archived dir.
    const siblingActivePath =
      appB.service.getWorktreeSessionPathForArchiveState(
        'sibling-claim-1',
        'active',
      );
    await writeWorktreeSession(siblingActivePath, {
      ...contested.sidecar,
      workspaceCwd: appB.repo,
    });
    const siblingTombstonePath =
      appB.service.getWorktreeSessionPathForArchiveState(
        'sibling-tombstone-1',
        'archived',
      );
    await writeWorktreeSession(siblingTombstonePath, {
      ...tombstoneContested.sidecar,
      workspaceCwd: appB.repo,
      supersededBy: tombstoneContested.id,
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(cleanEvictable.worktreePath)).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(contested.worktreePath)).toBe(true);
      expect(fs.existsSync(tombstoneContested.worktreePath)).toBe(true);
      expect(fs.existsSync(newestKept.worktreePath)).toBe(true);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }

    // Corrupt sibling sidecar fails closed for all remaining candidates.
    const corruptControl = await makeRetainedSession(appA, {
      slug: 'corrupt-sibling-control',
      activity: '2026-01-05T00:00:00.000Z',
    });
    const corruptPath = appB.service.getWorktreeSessionPathForArchiveState(
      'corrupt-sibling',
      'active',
    );
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, '{bad-json');

    const cA2 = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB2 = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(cA2.activeWork).toBe(false);
          expect(cB2.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(newestKept.worktreePath)).toBe(true);
      expect(fs.existsSync(corruptControl.worktreePath)).toBe(true);
    } finally {
      await Promise.all([cA2.stop(), cB2.stop()]);
    }
  });

  it('protects sessions that are live, pinned, or cron-bound in a sibling workspace', async () => {
    const base = makeRetentionRepo(root, 'cross-protection');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const liveInB = await makeRetainedSession(appA, {
      slug: 'live-in-b',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const pinnedInB = await makeRetainedSession(appA, {
      slug: 'pinned-in-b',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const cronInB = await makeRetainedSession(appA, {
      slug: 'cron-in-b',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const evictable = await makeRetainedSession(appA, {
      slug: 'evictable-control',
      activity: '2026-01-04T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(appA, {
      slug: 'newest-control',
      activity: '2026-01-05T00:00:00.000Z',
    });

    Object.assign(appB.runtime.bridge, {
      getSessionSummary: (id: string) => {
        if (id === liveInB.id) return { hasActivePrompt: true };
        const error = new Error('Offline retained session');
        Object.assign(error, {
          name: 'SessionNotFoundError',
          code: 'session_not_found',
        });
        throw error;
      },
    });
    await runWithWorkspaceRuntimeStorage(appB.runtime, async () => {
      await new SessionOrganizationService(appB.repo).updateSessionOrganization(
        pinnedInB.id,
        { isPinned: true },
      );
    });
    await writeScheduledTaskFile(appB, [persistentTask(cronInB.id)]);

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(evictable.worktreePath)).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(liveInB.worktreePath)).toBe(true);
      expect(fs.existsSync(pinnedInB.worktreePath)).toBe(true);
      expect(fs.existsSync(cronInB.worktreePath)).toBe(true);
      expect(fs.existsSync(newest.worktreePath)).toBe(true);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('aborts physical removal and discards attempt snapshot when a sibling controller stops during capture', async () => {
    const base = makeRetentionRepo(root, 'mid-capture-stop');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'old-mid-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'new-mid-capture',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    const siblingStop: { run?: () => Promise<void> } = {};
    let injected = false;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const result = await realCapture(...args);
        if (!injected && siblingStop.run) {
          injected = true;
          await siblingStop.run();
        }
        return result;
      },
    );

    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    siblingStop.run = () => cB.stop();
    try {
      await vi.waitFor(
        () => {
          expect(injected).toBe(true);
          expect(cA.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      const after = await readWorktreeSessionStrict(oldA.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
      const leftoverSnapshots = worktreeSnapshotFiles(oldA.sidecarPath);
      expect(leftoverSnapshots).toEqual([]);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('aborts physical removal when a sibling writes a competing sidecar or a new sibling joins the repo during capture', async () => {
    for (const mode of [
      'late-competing-sidecar',
      'late-new-sibling',
    ] as const) {
      const subRoot = path.join(root, mode);
      fs.mkdirSync(subRoot, { recursive: true });
      const base = makeRetentionRepo(subRoot, `repo-${mode}`);
      const appA = makeMonorepoSubdirWorkspace(base, subRoot, 'app-a', {
        primary: true,
        limit: 1,
      });
      const appB = makeMonorepoSubdirWorkspace(base, subRoot, 'app-b', {
        primary: false,
        limit: 1,
      });
      const appC =
        mode === 'late-new-sibling'
          ? makeMonorepoSubdirWorkspace(base, subRoot, 'app-c', {
              primary: false,
              limit: 1,
            })
          : undefined;

      const oldA = await makeRetainedSession(appA, {
        slug: `old-${mode}`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(appA, {
        slug: `new-${mode}`,
        activity: '2026-01-02T00:00:00.000Z',
      });

      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const realCapture = snapshotService.captureWorktreeSnapshot;
      let injected = false;
      const captureSpy = vi
        .spyOn(snapshotService, 'captureWorktreeSnapshot')
        .mockImplementation(async (...args) => {
          const result = await realCapture(...args);
          if (!injected) {
            injected = true;
            if (mode === 'late-competing-sidecar') {
              const competingPath =
                appB.service.getWorktreeSessionPathForArchiveState(
                  'late-sibling-claim',
                  'active',
                );
              await writeWorktreeSession(competingPath, {
                ...oldA.sidecar,
                workspaceCwd: appB.repo,
              });
            } else if (appC) {
              registry.add(appC.runtime);
            }
          }
          return result;
        });

      const cA = startWorktreeRetention(
        appA.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      );
      const cB = startWorktreeRetention(
        appB.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      );
      try {
        await vi.waitFor(
          () => {
            expect(injected).toBe(true);
            expect(cA.activeWork).toBe(false);
            expect(cB.activeWork).toBe(false);
          },
          { timeout: 15_000 },
        );
        expect(fs.existsSync(oldA.worktreePath)).toBe(true);
        const after = await readWorktreeSessionStrict(oldA.sidecarPath);
        expect(after.state).toBe('valid');
        if (after.state === 'valid') {
          expect(after.session.worktreeRemoved).toBeUndefined();
        }
        const leftoverSnapshots = fs
          .readdirSync(path.dirname(oldA.sidecarPath))
          .filter((name) => name.includes('.worktree-snapshot.'));
        if (mode === 'late-competing-sidecar') {
          // Contested cross-workspace ownership keeps the attempt snapshot
          // fail-closed rather than unlinking under disputed ownership.
          expect(leftoverSnapshots).toHaveLength(2);
        } else {
          // Uncontested checkout ownership discards the redundant attempt pair.
          expect(leftoverSnapshots).toEqual([]);
        }
      } finally {
        captureSpy.mockRestore();
        await Promise.all([cA.stop(), cB.stop()]);
      }
    }
  });

  it('enforces independent positive per-workspace limits and protects checkouts containing a registered workspace', async () => {
    const base = makeRetentionRepo(root, 'monorepo-diff-limits');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 2,
    });

    const nestedHost = await makeRetainedSession(appA, {
      slug: 'nested-ws-host',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const oldA = await makeRetainedSession(appA, {
      slug: 'app-a-evict',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const keepA = await makeRetainedSession(appA, {
      slug: 'app-a-keep',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const oldB = await makeRetainedSession(appB, {
      slug: 'app-b-evict',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const keepB1 = await makeRetainedSession(appB, {
      slug: 'app-b-keep-1',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const keepB2 = await makeRetainedSession(appB, {
      slug: 'app-b-keep-2',
      activity: '2026-01-03T00:00:00.000Z',
    });

    // Register a workspace nested inside nestedHost's checkout (distinct git
    // repoTop is the linked worktree itself, while still nested inside the
    // checkout path).
    const nestedWorkspaceDir = path.join(nestedHost.worktreePath, 'nested-pkg');
    fs.mkdirSync(nestedWorkspaceDir, { recursive: true });
    const nestedHome = path.join(root, 'home-nested-pkg');
    const nestedStorage = path.join(root, 'storage-nested-pkg');
    fs.mkdirSync(nestedHome, { recursive: true });
    fs.mkdirSync(nestedStorage, { recursive: true });
    const nestedRuntime = {
      ...appB.runtime,
      workspaceId: 'ws-nested-pkg',
      workspaceCwd: nestedWorkspaceDir,
      primary: false,
      trusted: true,
      sessionRuntimeBaseDir: nestedStorage,
      generationGuard: createWorkspaceGenerationGuard(),
      env: {
        mode: 'parent-process' as const,
        overlayKeys: [],
        effectiveEnv: {
          PATH: process.env['PATH'],
          HOME: nestedHome,
          QWEN_HOME: path.join(nestedHome, '.qwen'),
          QWEN_RUNTIME_DIR: nestedStorage,
          LC_ALL: 'C.UTF-8',
        },
      },
    } as unknown as WorkspaceRuntime;

    const registry = createWorkspaceRegistry([
      appA.runtime,
      appB.runtime,
      nestedRuntime,
    ]);
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(oldA.worktreePath)).toBe(false);
          expect(fs.existsSync(oldB.worktreePath)).toBe(false);
          expect(cA.activeWork).toBe(false);
          expect(cB.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(nestedHost.worktreePath)).toBe(true);
      expect(fs.existsSync(keepA.worktreePath)).toBe(true);
      expect(fs.existsSync(keepB1.worktreePath)).toBe(true);
      expect(fs.existsSync(keepB2.worktreePath)).toBe(true);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('refuses a unique custom root once a same-repo sibling loses trust and falls back to the default root', async () => {
    const base = makeRetentionRepo(root, 'trust-fallback');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
    });
    writeWorkspaceWorktreeSettings(appA, {
      root: customRoot,
      maxRetained: 1,
    });
    writeWorkspaceWorktreeSettings(appB, {
      root: customRoot,
      maxRetained: 1,
    });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };

    const old = await makeRetainedSession(targetA, {
      slug: 'custom-root-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'custom-root-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    // Losing trust drops appB's workspace settings layer, so its effective root
    // falls back to the default and appA becomes the sole holder of the custom
    // root. appB's sidecars can still name checkouts under that custom root.
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    revokeTrustViaReplacement(registry, appB);

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(report.removed).toEqual([]);
    // Trust-specific reason: the root has a single holder, so reporting a root
    // collision would send the operator to the wrong workspace.
    expect(report.skipped).toContain(
      'a sibling workspace in this repository is not trusted',
    );
    expect(fs.existsSync(old.worktreePath)).toBe(true);
  });

  it('vetoes a coordinated removal before capture when a sibling loses trust after scope admission', async () => {
    const base = makeRetentionRepo(root, 'pre-capture-trust');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'pre-capture-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'pre-capture-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    // Flip trust exactly when the removal path takes the cleanup lock for this
    // candidate: `collectEligible` acquires it once, `removeRetainedCheckout`
    // acquires it a second time, so admission has already happened.
    const realAcquire = cleanupLockModule.acquireWorktreeCleanupLock;
    let oldAcquires = 0;
    vi.spyOn(
      cleanupLockModule,
      'acquireWorktreeCleanupLock',
    ).mockImplementation(async (plan) => {
      if (plan.sessionId === oldA.id) {
        oldAcquires += 1;
        if (oldAcquires === 2) {
          revokeTrustViaReplacement(registry, appB);
        }
      }
      return realAcquire(plan);
    });
    const capture = vi.spyOn(snapshotService, 'captureWorktreeSnapshot');

    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    const cB = startWorktreeRetention(
      appB.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(oldAcquires).toBeGreaterThanOrEqual(2);
          expect(cA.activeWork).toBe(false);
          expect(cB.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      // The shared fence must veto before spending a capture, not merely at the
      // post-binding physical-removal gate.
      expect(capture).not.toHaveBeenCalled();
      const after = await readWorktreeSessionStrict(oldA.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  });

  it('vetoes a coordinated removal before capture when sibling settings become unreadable after admission', async () => {
    const base = makeRetentionRepo(root, 'pre-capture-settings');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(appA, {
      slug: 'pre-capture-settings-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'pre-capture-settings-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realAcquire = cleanupLockModule.acquireWorktreeCleanupLock;
    let oldAcquires = 0;
    vi.spyOn(
      cleanupLockModule,
      'acquireWorktreeCleanupLock',
    ).mockImplementation(async (plan) => {
      if (plan.sessionId === oldA.id) {
        oldAcquires += 1;
        if (oldAcquires === 2) {
          // The raw settings SyntaxError must become a clean skip, not an
          // operator-visible issue with failure backoff.
          fs.writeFileSync(
            path.join(appB.repo, '.qwen', 'settings.json'),
            '{not-json',
          );
        }
      }
      return realAcquire(plan);
    });
    const capture = vi.spyOn(snapshotService, 'captureWorktreeSnapshot');

    const report = await sweepCoordinatedRootOnce(
      base,
      appA,
      registry,
      coordinator,
    );
    expect(report.issues).toEqual([]);
    expect(report.skipped).toContain(oldA.id);
    expect(oldAcquires).toBeGreaterThanOrEqual(2);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(oldA.worktreePath)).toBe(true);
    expect(capture).not.toHaveBeenCalled();
  });

  it.each(['inactive', 'limit-zero', 'replacement-limit-zero'] as const)(
    'revalidates holder state %s after scope admission',
    async (change) => {
      const base = makeRetentionRepo(root, `pre-capture-${change}`);
      const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
        primary: true,
        limit: 1,
      });
      const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
        primary: false,
        limit: 1,
      });

      const oldA = await makeRetainedSession(appA, {
        slug: `pre-capture-${change}-old`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(appA, {
        slug: `pre-capture-${change}-new`,
        activity: '2026-01-02T00:00:00.000Z',
      });

      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const realAcquire = cleanupLockModule.acquireWorktreeCleanupLock;
      let oldAcquires = 0;
      vi.spyOn(
        cleanupLockModule,
        'acquireWorktreeCleanupLock',
      ).mockImplementation(async (plan) => {
        if (plan.sessionId === oldA.id) {
          oldAcquires += 1;
          if (oldAcquires === 2) {
            if (change === 'inactive') {
              expect(registry.beginDrain(appB.runtime)).toBe(true);
            } else if (change === 'limit-zero') {
              writeWorkspaceWorktreeSettings(appB, { maxRetained: 0 });
            } else {
              replaceRuntimeWithTrust(registry, appB, true);
              // Workspace-id matching must keep the replacement visible so
              // its fresh opt-out vetoes capture; identity matching drops it
              // and sees only appA's positive limit.
              writeWorkspaceWorktreeSettings(appB, { maxRetained: 0 });
            }
          }
        }
        return realAcquire(plan);
      });
      const capture = vi.spyOn(snapshotService, 'captureWorktreeSnapshot');

      const report = await sweepCoordinatedRootOnce(
        base,
        appA,
        registry,
        coordinator,
      );
      expect(report.issues).toEqual([]);
      expect(report.skipped).toContain(oldA.id);
      expect(oldAcquires).toBeGreaterThanOrEqual(2);
      expect(report.removed).toEqual([]);
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      expect(capture).not.toHaveBeenCalled();
      const after = await readWorktreeSessionStrict(oldA.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
    },
  );

  it('vetoes a coordinated removal when a same-repo sibling that does not hold the root loses trust', async () => {
    const base = makeRetentionRepo(root, 'pre-capture-third-sibling');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    writeWorkspaceWorktreeSettings(appB, { root: customRoot, maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };
    // Third sibling stays on the default root, so it is a repo sibling but NOT a
    // holder of the shared root being swept — narrowing the fence to holders
    // would stop seeing it.
    const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
      primary: false,
      limit: 1,
    });

    const oldA = await makeRetainedSession(targetA, {
      slug: 'third-sibling-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'third-sibling-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([
      appA.runtime,
      appB.runtime,
      appC.runtime,
    ]);
    const realAcquire = cleanupLockModule.acquireWorktreeCleanupLock;
    let oldAcquires = 0;
    vi.spyOn(
      cleanupLockModule,
      'acquireWorktreeCleanupLock',
    ).mockImplementation(async (plan) => {
      if (plan.sessionId === oldA.id) {
        oldAcquires += 1;
        if (oldAcquires === 2) {
          revokeTrustViaReplacement(registry, appC);
        }
      }
      return realAcquire(plan);
    });
    const capture = vi.spyOn(snapshotService, 'captureWorktreeSnapshot');

    const controllers = [appA, appB, appC].map((app) =>
      startWorktreeRetention(
        app.runtime,
        registry,
        coordinator,
        60 * 60 * 1000,
      ),
    );
    try {
      await vi.waitFor(
        () => {
          expect(oldAcquires).toBeGreaterThanOrEqual(2);
          for (const controller of controllers) {
            expect(controller.activeWork).toBe(false);
          }
        },
        { timeout: 20_000 },
      );
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      expect(capture).not.toHaveBeenCalled();
    } finally {
      await Promise.all(controllers.map((controller) => controller.stop()));
    }
  });

  it.each(['removed-record', 'removed-no-record', 'draining-record'] as const)(
    'preserves a unique-root checkout when sibling change is %s before capture',
    async (siblingChange) => {
      const base = makeRetentionRepo(
        root,
        `unique-non-active-sibling-${siblingChange}`,
      );
      const customRoot = '.wt-shared';
      const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
        primary: true,
      });
      const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
        primary: false,
      });
      writeWorkspaceWorktreeSettings(appA, {
        root: customRoot,
        maxRetained: 1,
      });
      writeWorkspaceWorktreeSettings(appB, { maxRetained: 1 });
      const targetA: RetentionTestRuntime = {
        ...appA,
        git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
      };
      const hasRecord = siblingChange !== 'removed-no-record';
      const completesRemoval = siblingChange.startsWith('removed');

      const old = await makeRetainedSession(targetA, {
        slug: `unique-non-active-${siblingChange}-old`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(targetA, {
        slug: `unique-non-active-${siblingChange}-new`,
        activity: '2026-01-02T00:00:00.000Z',
      });
      const siblingSidecar = hasRecord
        ? appB.service.getWorktreeSessionPathForArchiveState(
            'non-active-sibling-claim',
            'active',
          )
        : undefined;

      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const changeSibling = async (): Promise<void> => {
        if (siblingSidecar !== undefined) {
          await writeWorktreeSession(siblingSidecar, {
            ...old.sidecar,
            workspaceCwd: appB.repo,
          });
        }
        expect(registry.beginDrain(appB.runtime)).toBe(true);
        if (completesRemoval) {
          registry.completeDrain(appB.runtime);
          expect(
            registry.getManagedEntryByWorkspaceId(appB.runtime.workspaceId),
          ).toBeUndefined();
        } else {
          expect(
            registry.getManagedEntryByWorkspaceId(appB.runtime.workspaceId)
              ?.state,
          ).toBe('draining');
        }
      };
      const realAcquire = cleanupLockModule.acquireWorktreeCleanupLock;
      let oldAcquires = 0;
      vi.spyOn(
        cleanupLockModule,
        'acquireWorktreeCleanupLock',
      ).mockImplementation(async (plan) => {
        if (plan.sessionId === old.id) {
          oldAcquires += 1;
          if (oldAcquires === 2 && !hasRecord) {
            await changeSibling();
          }
        }
        return realAcquire(plan);
      });
      const realCapture = snapshotService.captureWorktreeSnapshot;
      let changed = false;
      const capture = vi
        .spyOn(snapshotService, 'captureWorktreeSnapshot')
        .mockImplementation(async (...args) => {
          const captured = await realCapture(...args);
          if (hasRecord && !changed) {
            changed = true;
            await changeSibling();
          }
          return captured;
        });

      const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
        sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
      );
      expect(oldAcquires).toBeGreaterThanOrEqual(2);
      expect(capture).toHaveBeenCalledTimes(1);
      if (hasRecord) {
        expect(changed).toBe(true);
      }
      expect(report.issues).toEqual([]);
      expect(report.skipped).toContain(old.id);
      expect(report.removed).toEqual([]);
      expect(fs.existsSync(old.worktreePath)).toBe(true);
      if (siblingSidecar !== undefined) {
        // Keep the misleading artifact visible after the source becomes
        // non-active: the attempt pair must remain protected as well.
        expect(fs.existsSync(siblingSidecar)).toBe(true);
      }
      expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(
        hasRecord ? 2 : 0,
      );
      const after = await readWorktreeSessionStrict(old.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
    },
  );

  it('retains a contested snapshot when fresh scope discovery becomes unavailable after a sibling joins', async () => {
    const base = makeRetentionRepo(root, 'unique-unknown-fresh-discovery');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };
    const old = await makeRetainedSession(targetA, {
      slug: 'unknown-fresh-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'unknown-fresh-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let destabilized = false;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const captured = await realCapture(...args);
        if (!destabilized) {
          destabilized = true;
          const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
            primary: false,
            limit: 1,
          });
          const claim = appC.service.getWorktreeSessionPathForArchiveState(
            'late-discovery-claim',
            'active',
          );
          await writeWorktreeSession(claim, {
            ...old.sidecar,
            workspaceCwd: appC.repo,
          });
          registry.add(appC.runtime);
          // Fresh discovery is now unavailable, so the attempt pair must not
          // be discarded merely because the new rival is absent from old dirs.
          writeWorkspaceWorktreeSettings(appA, {
            root: customRoot,
            maxRetained: 0,
          });
        }
        return captured;
      },
    );

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(destabilized).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
    const after = await readWorktreeSessionStrict(old.sidecarPath);
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved).toBeUndefined();
    }
  });

  it('keeps a bound attempt pair when the second scope discovery fails', async () => {
    const base = makeRetentionRepo(root, 'unique-second-discovery-fails');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };
    const old = await makeRetainedSession(targetA, {
      slug: 'second-discovery-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'second-discovery-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime]);
    const writeSession = worktreeSessions.writeWorktreeSession;
    let appended = false;
    vi.spyOn(worktreeSessions, 'writeWorktreeSession').mockImplementation(
      async (filePath, session) => {
        await writeSession(filePath, session);
        if (
          !appended &&
          path.basename(filePath, '.worktree.json') === old.id &&
          session.worktreeRemoved
        ) {
          appended = true;
          const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
            primary: false,
            limit: 1,
          });
          const claim = appC.service.getWorktreeSessionPathForArchiveState(
            'second-discovery-claim',
            'active',
          );
          await writeSession(claim, {
            ...old.sidecar,
            workspaceCwd: appC.repo,
          });
          registry.add(appC.runtime);
          writeWorkspaceWorktreeSettings(appA, {
            root: customRoot,
            maxRetained: 0,
          });
        }
      },
    );

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(appended).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
    const after = await readWorktreeSessionStrict(old.sidecarPath);
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved?.archiveKey).toBeDefined();
    }
  });

  it('preserves a coordinated contested pair when fresh scope discovery is unavailable', async () => {
    const base = makeRetentionRepo(root, 'coordinated-unknown-fresh-scope');
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
      limit: 1,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
      limit: 1,
    });
    const oldA = await makeRetainedSession(appA, {
      slug: 'coordinated-unknown-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(appA, {
      slug: 'coordinated-unknown-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let destabilized = false;
    const capture = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async (...args) => {
        const captured = await realCapture(...args);
        if (!destabilized) {
          destabilized = true;
          const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
            primary: false,
            limit: 1,
          });
          const claim = appC.service.getWorktreeSessionPathForArchiveState(
            'coordinated-unknown-claim',
            'active',
          );
          await writeWorktreeSession(claim, {
            ...oldA.sidecar,
            workspaceCwd: appC.repo,
          });
          registry.add(appC.runtime);
          writeWorkspaceWorktreeSettings(appA, { maxRetained: 0 });
        }
        return captured;
      });

    const report = await sweepCoordinatedRootOnce(
      base,
      appA,
      registry,
      coordinator,
    );
    expect(destabilized).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(oldA.worktreePath)).toBe(true);
    expect(worktreeSnapshotFiles(oldA.sidecarPath)).toHaveLength(2);
  });

  it('fails and backs off an errored scope discovery while preserving its attempt pair', async () => {
    const base = makeRetentionRepo(root, 'scope-discovery-throws');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };
    const old = await makeRetainedSession(targetA, {
      slug: 'scope-discovery-error-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'scope-discovery-error-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime]);
    const list = registry.list.bind(registry);
    let failDiscovery = false;
    vi.spyOn(registry, 'list').mockImplementation(() => {
      if (failDiscovery) throw new Error('injected scope discovery error');
      return list();
    });
    const realCapture = snapshotService.captureWorktreeSnapshot;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const captured = await realCapture(...args);
        failDiscovery = true;
        return captured;
      },
    );
    const backoff: Parameters<typeof sweepWorktreeRetentionOnce>[4] = new Map();

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(
        appA.runtime,
        registry,
        coordinator,
        undefined,
        backoff,
      ),
    );
    expect(report.removed).toEqual([]);
    // The sweep still lists the session under `skipped`; a real discovery
    // throw is distinguished from a clean refusal by its failure-backoff.
    expect(report.skipped).toContain(old.id);
    expect(report.issues).toEqual([]);
    expect(backoff?.get(old.id)?.failures).toBe(1);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
  });

  it('preserves a unique-root checkout when trust is lost during capture without a sibling record naming it', async () => {
    const base = makeRetentionRepo(root, 'unique-mid-capture-trust-no-record');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    writeWorkspaceWorktreeSettings(appB, { maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };

    const old = await makeRetainedSession(targetA, {
      slug: 'unique-no-record-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'unique-no-record-new',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let revoked = false;
    const capture = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async (...args) => {
        const captured = await realCapture(...args);
        if (!revoked) {
          revoked = true;
          revokeTrustViaReplacement(registry, appB);
        }
        return captured;
      });

    // No appB sidecar names old.worktreePath, so the fresh ownership scan cannot
    // substitute for the trust veto on this independent path.
    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(revoked).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(report.issues).toEqual([]);
    expect(report.skipped).toContain(old.id);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(worktreeSnapshotFiles(old.sidecarPath)).toEqual([]);
    const after = await readWorktreeSessionStrict(old.sidecarPath);
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved).toBeUndefined();
    }
  });

  it('preserves a unique-root checkout when a same-repo sibling loses trust during capture', async () => {
    const base = makeRetentionRepo(root, 'unique-mid-capture-trust');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    // appB stays on the default root, so appA is the sole holder of the custom
    // root and this really is the independent path. appB's record below still
    // names a checkout under that custom root.
    writeWorkspaceWorktreeSettings(appB, { maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };

    const old = await makeRetainedSession(targetA, {
      slug: 'unique-mid-capture-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'unique-mid-capture-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    // appB's sidecar names appA's checkout, so once appB falls back to the
    // default root the fresh sibling scan is the only thing that still sees it.
    const siblingSidecar = appB.service.getWorktreeSessionPathForArchiveState(
      'sibling-claims-custom-root',
      'active',
    );

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let revoked = false;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const captured = await realCapture(...args);
        if (!revoked) {
          await writeWorktreeSession(siblingSidecar, {
            ...old.sidecar,
            workspaceCwd: appB.repo,
          });
          revoked = true;
          revokeTrustViaReplacement(registry, appB);
        }
        return captured;
      },
    );

    // Only appA registers, so this is the independent (unique-root) path whose
    // last gate must re-apply the trust arm and re-derive sibling sidecar dirs.
    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(revoked).toBe(true);
          expect(cA.activeWork).toBe(false);
        },
        { timeout: 20_000 },
      );
      expect(fs.existsSync(old.worktreePath)).toBe(true);
      expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
      const after = await readWorktreeSessionStrict(old.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
    } finally {
      await cA.stop();
    }
  });

  it.each(['draining', 'blocked', 'transitioning'] as const)(
    'preserves the snapshot pair for a late %s sibling after successful discovery',
    async (state) => {
      const base = makeRetentionRepo(root, `late-non-active-${state}`);
      const customRoot = '.wt-shared';
      const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
        primary: true,
      });
      writeWorkspaceWorktreeSettings(appA, {
        root: customRoot,
        maxRetained: 1,
      });
      const targetA: RetentionTestRuntime = {
        ...appA,
        git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
      };
      const old = await makeRetainedSession(targetA, {
        slug: `late-${state}-old`,
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(targetA, {
        slug: `late-${state}-new`,
        activity: '2026-01-02T00:00:00.000Z',
      });
      const registry = createWorkspaceRegistry([appA.runtime]);
      const realCapture = snapshotService.captureWorktreeSnapshot;
      let lateSibling: ReturnType<typeof makeSiblingNonActive> | undefined;
      const capture = vi
        .spyOn(snapshotService, 'captureWorktreeSnapshot')
        .mockImplementation(async (...args) => {
          const captured = await realCapture(...args);
          const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
            primary: false,
            limit: 1,
          });
          const claim = appC.service.getWorktreeSessionPathForArchiveState(
            `late-${state}-claim`,
            'active',
          );
          await writeWorktreeSession(claim, {
            ...old.sidecar,
            workspaceCwd: appC.repo,
          });
          registry.add(appC.runtime);
          lateSibling = makeSiblingNonActive(registry, appC.runtime, state);
          return captured;
        });

      const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
        sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
      );
      expect(lateSibling?.state).toBe(state);
      expect(report.issues).toEqual([]);
      expect(report.removed).toEqual([]);
      expect(report.skipped).toContain(old.id);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(old.worktreePath)).toBe(true);
      expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
    },
  );

  it.each(['draining', 'active'] as const)(
    'preserves a coordinated attempt pair for a %s sibling added during capture',
    async (state) => {
      const base = makeRetentionRepo(root, 'coordinated-late-draining');
      const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
        primary: true,
        limit: 1,
      });
      const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
        primary: false,
        limit: 1,
      });
      const oldA = await makeRetainedSession(appA, {
        slug: 'coordinated-late-old',
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(appA, {
        slug: 'coordinated-late-new',
        activity: '2026-01-02T00:00:00.000Z',
      });
      const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
      const realCapture = snapshotService.captureWorktreeSnapshot;
      let lateSibling: ReturnType<typeof makeSiblingNonActive> | undefined;
      const capture = vi
        .spyOn(snapshotService, 'captureWorktreeSnapshot')
        .mockImplementation(async (...args) => {
          const captured = await realCapture(...args);
          const appC = makeMonorepoSubdirWorkspace(base, root, 'app-c', {
            primary: false,
            limit: 1,
          });
          const claim = appC.service.getWorktreeSessionPathForArchiveState(
            'coordinated-draining-claim',
            'active',
          );
          await writeWorktreeSession(claim, {
            ...oldA.sidecar,
            workspaceCwd: appC.repo,
          });
          registry.add(appC.runtime);
          if (state === 'draining') {
            lateSibling = makeSiblingNonActive(
              registry,
              appC.runtime,
              'draining',
            );
          }
          return captured;
        });

      const report = await sweepCoordinatedRootOnce(
        base,
        appA,
        registry,
        coordinator,
      );
      if (state === 'draining') expect(lateSibling?.state).toBe('draining');
      expect(report.issues).toEqual([]);
      expect(report.removed).toEqual([]);
      expect(report.skipped).toContain(oldA.id);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(oldA.worktreePath)).toBe(true);
      expect(worktreeSnapshotFiles(oldA.sidecarPath)).toHaveLength(2);
    },
  );

  it('preserves a unique-root checkout when a trusted sibling retargets away during capture but its sidecar still names it', async () => {
    const base = makeRetentionRepo(root, 'unique-mid-capture-retarget');
    const customRoot = '.wt-shared';
    const appA = makeMonorepoSubdirWorkspace(base, root, 'app-a', {
      primary: true,
    });
    const appB = makeMonorepoSubdirWorkspace(base, root, 'app-b', {
      primary: false,
    });
    writeWorkspaceWorktreeSettings(appA, { root: customRoot, maxRetained: 1 });
    // appB holds a different root, so appA is the sole holder of `.wt-shared`
    // and stays trusted throughout: only the fresh sibling sidecar scan can
    // still see that appB's record names this checkout.
    writeWorkspaceWorktreeSettings(appB, { root: '.wt-other', maxRetained: 1 });
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: customRoot }),
    };

    const old = await makeRetainedSession(targetA, {
      slug: 'unique-retarget-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(targetA, {
      slug: 'unique-retarget-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const siblingSidecar = appB.service.getWorktreeSessionPathForArchiveState(
      'sibling-still-names-custom-root',
      'active',
    );

    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let retargeted = false;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const captured = await realCapture(...args);
        if (!retargeted) {
          retargeted = true;
          await writeWorktreeSession(siblingSidecar, {
            ...old.sidecar,
            workspaceCwd: appB.repo,
          });
          // Stays trusted, so the trust arm passes: only the fresh sibling
          // sidecar scan can still see that appB's record names this checkout.
          writeWorkspaceWorktreeSettings(appB, {
            root: '.wt-moved',
            maxRetained: 1,
          });
        }
        return captured;
      },
    );

    const cA = startWorktreeRetention(
      appA.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(retargeted).toBe(true);
          expect(cA.activeWork).toBe(false);
        },
        { timeout: 20_000 },
      );
      expect(fs.existsSync(old.worktreePath)).toBe(true);
      expect(worktreeSnapshotFiles(old.sidecarPath)).toHaveLength(2);
      const after = await readWorktreeSessionStrict(old.sidecarPath);
      expect(after.state).toBe('valid');
      if (after.state === 'valid') {
        expect(after.session.worktreeRemoved).toBeUndefined();
      }
    } finally {
      await cA.stop();
    }
  });
});
