/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import * as gitBranches from '@qwen-code/qwen-code-core/utils/git-branches.js';
import * as worktreeSessions from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import * as orphanCleanup from './worktree-orphan-cleanup.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import type { RetentionTestRuntime } from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import {
  startWorktreeRetention,
  sweepWorktreeRetentionOnce,
} from './worktree-retention.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import {
  clearRemovedWorkspaceRetentionClaimsForWorkspace,
  evaluateRemovedWorkspaceRetentionClaim,
  persistRemovedWorkspaceRetentionClaims,
  REMOVED_WORKSPACE_CLAIM_DIR,
} from './worktree-retention-claims.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import { arePermissionBitsEnforced } from '@qwen-code/serve/support/test-utils/permission-bits.js';

function snapshotFilesForSidecar(sidecarPath: string): string[] {
  const sessionId = path.basename(sidecarPath, '.worktree.json');
  const directory = path.dirname(sidecarPath);
  return fs
    .readdirSync(directory)
    .filter(
      (entry) =>
        entry.startsWith(`${sessionId}.`) &&
        (entry.endsWith('.worktree-snapshot.json') ||
          entry.endsWith('.worktree-snapshot.tar.gz')),
    )
    .sort();
}

function makeRuntime(
  base: RetentionTestRuntime,
  root: string,
  name: string,
  primary: boolean,
): RetentionTestRuntime {
  const repo = path.join(base.repo, 'packages', name);
  const home = path.join(root, `home-${name}`);
  const runtimeBaseDir = path.join(root, `storage-${name}`);
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  return {
    runtime: {
      workspaceId: `ws-${name}`,
      workspaceCwd: repo,
      primary,
      trusted: true,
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
      },
    } as unknown as WorkspaceRuntime,
    repo,
    head: base.head,
    service: new SessionService(repo, { runtimeBaseDir }),
    git: new GitWorktreeService(repo),
    home,
  };
}

function configureRetention(target: RetentionTestRuntime, root?: string): void {
  const directory = path.join(target.repo, '.qwen');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'settings.json'),
    JSON.stringify({
      $version: 4,
      worktree: { maxRetained: 1, ...(root ? { root } : {}) },
    }),
  );
}

async function makeClaimScenario(root: string): Promise<{
  appA: RetentionTestRuntime;
  appB: RetentionTestRuntime;
  old: Awaited<ReturnType<typeof makeRetainedSession>>;
  keep: Awaited<ReturnType<typeof makeRetainedSession>>;
  siblingSidecar: string;
}> {
  const base = makeRetentionRepo(root, 'repo');
  const appA = makeRuntime(base, root, 'app-a', true);
  const appB = makeRuntime(base, root, 'app-b', false);
  configureRetention(appA, '.wt-shared');
  configureRetention(appB);
  const targetA: RetentionTestRuntime = {
    ...appA,
    git: new GitWorktreeService(appA.repo, { worktreeRoot: '.wt-shared' }),
  };
  const old = await makeRetainedSession(targetA, {
    slug: 'claim-old',
    dirty: true,
    activity: '2026-01-01T00:00:00.000Z',
  });
  const keep = await makeRetainedSession(targetA, {
    slug: 'claim-new',
    activity: '2026-01-02T00:00:00.000Z',
  });
  const siblingSidecar = appB.service.getWorktreeSessionPathForArchiveState(
    'removed-workspace-claim',
    'active',
  );
  await worktreeSessions.writeWorktreeSession(siblingSidecar, {
    ...old.sidecar,
    workspaceCwd: appB.repo,
  });
  return { appA, appB, old, keep, siblingSidecar };
}

function claimDirectory(worktreePath: string): string {
  const gitDir = execFileSync(
    'git',
    ['-C', worktreePath, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8' },
  ).trim();
  return path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR);
}

function claimFiles(worktreePath: string): string[] {
  try {
    return fs
      .readdirSync(claimDirectory(worktreePath))
      .filter((entry) => entry.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function claimNonces(worktreePath: string): string[] {
  const directory = claimDirectory(worktreePath);
  return claimFiles(worktreePath).map((entry) => {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(directory, entry), 'utf8'),
    ) as { nonce: string };
    return parsed.nonce;
  });
}

describe('removed workspace retention claims', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-removed-claims-')),
    );
    coordinator = new SessionArchiveCoordinator();
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not self-pin an active workspace with its pending claim', async () => {
    const base = makeRetentionRepo(root, 'active-self-claim');
    const appA = makeRuntime(base, root, 'app-a', true);
    configureRetention(appA);
    const old = await makeRetainedSession(appA, {
      slug: 'active-self-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const keep = await makeRetainedSession(appA, {
      slug: 'active-self-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime]);
    await persistRemovedWorkspaceRetentionClaims(appA.runtime);

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(report.removed).toContain(old.id);
    expect(report.issues).toEqual([]);
    expect(fs.existsSync(old.worktreePath)).toBe(false);
    expect(fs.existsSync(keep.worktreePath)).toBe(true);
    expect(snapshotService.captureWorktreeSnapshot).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('does not self-pin a coordinated active workspace with its pending claim', async () => {
    const base = makeRetentionRepo(root, 'coordinated-self-claim');
    const appA = makeRuntime(base, root, 'app-a', true);
    const appB = makeRuntime(base, root, 'app-b', false);
    configureRetention(appA, '.wt-shared');
    configureRetention(appB, '.wt-shared');
    const targetA: RetentionTestRuntime = {
      ...appA,
      git: new GitWorktreeService(appA.repo, { worktreeRoot: '.wt-shared' }),
    };
    const old = await makeRetainedSession(targetA, {
      slug: 'coordinated-self-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const keep = await makeRetainedSession(targetA, {
      slug: 'coordinated-self-new',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(claimFiles(old.worktreePath)).toHaveLength(1);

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
        () => expect(fs.existsSync(old.worktreePath)).toBe(false),
        {
          timeout: 15_000,
        },
      );
      expect(fs.existsSync(keep.worktreePath)).toBe(true);
      expect(snapshotService.captureWorktreeSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all([cA.stop(), cB.stop()]);
    }
  }, 60_000);

  it('preserves after removal and a fresh registry, then releases stale claims', async () => {
    const { appA, appB, old, keep, siblingSidecar } =
      await makeClaimScenario(root);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    expect(claimFiles(old.worktreePath)).toHaveLength(1);
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    expect(registry.beginDrain(appB.runtime)).toBe(true);
    registry.completeDrain(appB.runtime);

    const reportBeforeRestart = await runWithWorkspaceRuntimeStorage(
      appA.runtime,
      () => sweepWorktreeRetentionOnce(appA.runtime, registry, coordinator),
    );
    expect(reportBeforeRestart.issues).toEqual([]);
    expect(reportBeforeRestart.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(fs.existsSync(siblingSidecar)).toBe(true);

    const restartedRegistry = createWorkspaceRegistry([appA.runtime]);
    const reportAfterRestart = await runWithWorkspaceRuntimeStorage(
      appA.runtime,
      () =>
        sweepWorktreeRetentionOnce(
          appA.runtime,
          restartedRegistry,
          new SessionArchiveCoordinator(),
        ),
    );
    expect(reportAfterRestart.issues).toEqual([]);
    expect(reportAfterRestart.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(snapshotService.captureWorktreeSnapshot).not.toHaveBeenCalled();

    const marker = claimFiles(old.worktreePath)[0]!;
    fs.unlinkSync(siblingSidecar);
    const staleReason = await evaluateRemovedWorkspaceRetentionClaim(
      old.worktreePath,
    );
    expect(staleReason).toBeUndefined();
    expect(
      fs.existsSync(path.join(claimDirectory(old.worktreePath), marker)),
    ).toBe(false);

    const released = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, restartedRegistry, coordinator),
    );
    expect(released.removed).toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(false);
    expect(fs.existsSync(keep.worktreePath)).toBe(true);
    expect(snapshotService.captureWorktreeSnapshot).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('keeps a foreign supersession tombstone after workspace removal and restart', async () => {
    const { appA, appB, old, siblingSidecar } = await makeClaimScenario(root);
    await worktreeSessions.writeWorktreeSession(siblingSidecar, {
      ...old.sidecar,
      workspaceCwd: appB.repo,
      supersededBy: old.id,
    });
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    expect(registry.beginDrain(appB.runtime)).toBe(true);
    registry.completeDrain(appB.runtime);
    const restartedRegistry = createWorkspaceRegistry([appA.runtime]);

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, restartedRegistry, coordinator),
    );
    expect(report.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(fs.existsSync(siblingSidecar)).toBe(true);
    expect(claimFiles(old.worktreePath)).toHaveLength(1);
    expect(snapshotService.captureWorktreeSnapshot).not.toHaveBeenCalled();
  }, 60_000);

  it.each(['active', 'removed'] as const)(
    'threads the live-source probe through session deletion (%s source)',
    async (state) => {
      const { appA, appB, old, siblingSidecar } = await makeClaimScenario(root);
      fs.unlinkSync(siblingSidecar);
      const runtime = { ...appA.runtime, primary: false };
      await persistRemovedWorkspaceRetentionClaims(runtime);
      const registry = createWorkspaceRegistry([
        { ...appB.runtime, primary: true },
        runtime,
      ]);
      if (state === 'removed') {
        expect(registry.beginDrain(runtime)).toBe(true);
      }
      const result = await deleteDaemonSessions({
        sessionIds: [old.id],
        service: createWorkspaceRuntimeSessionService(runtime),
        bridge: {
          ...runtime.bridge,
          closeSession: vi.fn().mockResolvedValue(undefined),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
        runtimeWorkspaceCwd: appA.repo,
        isClaimWorkspaceActive: (cwd) =>
          registry.getByWorkspaceCwd(cwd) !== undefined,
      });
      expect(result.removed).toEqual([old.id]);
      expect(fs.existsSync(old.worktreePath)).toBe(false);
      const deleted = await worktreeSessions.readWorktreeSessionStrict(
        old.sidecarPath,
      );
      expect(deleted.state).toBe('missing');
    },
  );

  it('rechecks a foreign claim published after the initial ownership check', async () => {
    const { appA, appB, old, siblingSidecar } = await makeClaimScenario(root);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const published = claimDirectory(old.worktreePath);
    const staged = `${published}-ready`;
    fs.renameSync(published, staged);
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    const capture = vi
      .spyOn(snapshotService, 'captureWorktreeSnapshot')
      .mockImplementation(async (...args) => {
        fs.renameSync(staged, published);
        const result = await realCapture(...args);
        expect(
          await evaluateRemovedWorkspaceRetentionClaim(
            old.worktreePath,
            (cwd) => registry.getByWorkspaceCwd(cwd) !== undefined,
            appA.repo,
          ),
        ).toContain('checkout retained by removed workspace');
        return result;
      });
    const realVerify = orphanCleanup.verifyWorktreeCleanupOwnership;
    const postResults: Array<
      Awaited<ReturnType<typeof orphanCleanup.verifyWorktreeCleanupOwnership>>
    > = [];
    vi.spyOn(
      orphanCleanup,
      'verifyWorktreeCleanupOwnership',
    ).mockImplementation(async (...args) => {
      const result = await realVerify(...args);
      if (args[5] === true) postResults.push(result);
      return result;
    });
    const result = await deleteDaemonSessions({
      sessionIds: [old.id],
      service: createWorkspaceRuntimeSessionService(appA.runtime),
      bridge: {
        ...appA.runtime.bridge,
        closeSession: vi.fn().mockResolvedValue(undefined),
        deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
      },
      coordinator,
      runtimeWorkspaceCwd: appA.repo,
      isClaimWorkspaceActive: (cwd) =>
        registry.getByWorkspaceCwd(cwd) !== undefined,
    });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(result.removed).toEqual([old.id]);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(fs.existsSync(siblingSidecar)).toBe(true);
    expect(postResults).toEqual([
      {
        ok: false,
        reason: `checkout retained by removed workspace ${appB.repo}`,
      },
    ]);
  }, 60_000);

  it('revalidates an archived sidecar moved to active between directory reads', async () => {
    const { appB, old, keep, siblingSidecar } = await makeClaimScenario(root);
    const archived = appB.service.getWorktreeSessionPathForArchiveState(
      'removed-workspace-claim',
      'archived',
    );
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.renameSync(siblingSidecar, archived);
    const probe = appB.service.getWorktreeSessionPathForArchiveState(
      'a-probe',
      'archived',
    );
    await worktreeSessions.writeWorktreeSession(probe, {
      ...keep.sidecar,
      workspaceCwd: appB.repo,
    });
    const readStrict = worktreeSessions.readWorktreeSessionStrict;
    let moved = false;
    vi.spyOn(worktreeSessions, 'readWorktreeSessionStrict').mockImplementation(
      async (...args) => {
        const [candidate] = args;
        if (candidate === probe && !moved) {
          moved = true;
          // The first filesystem move that can hide the target from a naive
          // active-then-archived enumeration, not just a signature change.
          fs.renameSync(archived, siblingSidecar);
        }
        return readStrict(...args);
      },
    );

    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    expect(moved).toBe(true);
    expect(claimFiles(old.worktreePath)).toHaveLength(1);
    expect(claimFiles(keep.worktreePath)).toHaveLength(1);
    expect(fs.existsSync(siblingSidecar)).toBe(true);
  }, 60_000);

  it('fails closed on a corrupt persisted claim after restart', async () => {
    const { appA, appB, old } = await makeClaimScenario(root);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const [marker] = claimFiles(old.worktreePath);
    fs.writeFileSync(
      path.join(claimDirectory(old.worktreePath), marker!),
      '{not-json',
    );
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    expect(registry.beginDrain(appB.runtime)).toBe(true);
    registry.completeDrain(appB.runtime);
    const restartedRegistry = createWorkspaceRegistry([appA.runtime]);

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, restartedRegistry, coordinator),
    );
    expect(report.issues).toEqual([]);
    expect(report.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(snapshotService.captureWorktreeSnapshot).not.toHaveBeenCalled();
  }, 60_000);

  it('fails closed when a claim directory is a symlink with valid contents', async () => {
    const { appA, appB, old } = await makeClaimScenario(root);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const directory = claimDirectory(old.worktreePath);
    const valid = `${directory}-valid`;
    fs.renameSync(directory, valid);
    fs.symlinkSync(valid, directory, 'junction');
    expect(
      await evaluateRemovedWorkspaceRetentionClaim(old.worktreePath),
    ).toContain('unsafe');
    const registry = createWorkspaceRegistry([appA.runtime, appB.runtime]);
    expect(registry.beginDrain(appB.runtime)).toBe(true);
    registry.completeDrain(appB.runtime);
    const restartedRegistry = createWorkspaceRegistry([appA.runtime]);

    const report = await runWithWorkspaceRuntimeStorage(appA.runtime, () =>
      sweepWorktreeRetentionOnce(appA.runtime, restartedRegistry, coordinator),
    );
    expect(report.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(snapshotService.captureWorktreeSnapshot).not.toHaveBeenCalled();
  }, 60_000);

  it('removes only the rollback writer claims', async () => {
    const { appB, old } = await makeClaimScenario(root);
    const first = await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const firstNonce = claimNonces(old.worktreePath)[0]!;
    const second = await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    expect(claimFiles(old.worktreePath)).toHaveLength(2);
    const secondNonces = claimNonces(old.worktreePath);
    expect(secondNonces).toHaveLength(2);
    expect(secondNonces).toContain(firstNonce);
    expect(new Set(secondNonces).size).toBe(2);
    const secondNonce = secondNonces.find((nonce) => nonce !== firstNonce);
    await first.rollback();
    expect(claimNonces(old.worktreePath)).toEqual([secondNonce]);
    await second.rollback();
    expect(claimFiles(old.worktreePath)).toEqual([]);
  }, 60_000);

  it('fails the drain before writing through an unsafe claims directory', async () => {
    const { appB, old, siblingSidecar } = await makeClaimScenario(root);
    const blocked = claimDirectory(old.worktreePath);
    fs.mkdirSync(path.dirname(blocked), { recursive: true });
    fs.writeFileSync(blocked, 'not a directory');

    await expect(
      persistRemovedWorkspaceRetentionClaims(appB.runtime),
    ).rejects.toThrow();
    expect(fs.statSync(blocked).isFile()).toBe(true);
    expect(fs.existsSync(siblingSidecar)).toBe(true);
  }, 60_000);

  it('preserves a checkout containing a registered workspace during explicit delete', async () => {
    const base = makeRetentionRepo(root, 'nested-containment');
    const first = await makeRetainedSession(base, {
      slug: 'nested-first',
      dirty: true,
    });
    const second = await makeRetainedSession(base, {
      slug: 'nested-second',
      dirty: true,
    });
    const nestedCwd = path.join(first.worktreePath, 'packages', 'inner');
    fs.mkdirSync(nestedCwd, { recursive: true });
    const nested = {
      ...base.runtime,
      workspaceId: 'nested-inner',
      workspaceCwd: nestedCwd,
      primary: false,
      removable: true,
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([
      { ...base.runtime, primary: true },
      nested,
    ]);
    const bridge = {
      ...base.runtime.bridge,
      closeSession: vi.fn().mockResolvedValue(undefined),
      deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
    };
    const service = createWorkspaceRuntimeSessionService(base.runtime);
    const params = {
      service,
      bridge,
      coordinator,
      runtimeWorkspaceCwd: base.repo,
      workspaceRegistry: registry,
      isClaimWorkspaceActive: (cwd: string) =>
        registry.getByWorkspaceCwd(cwd) !== undefined,
    };

    const firstResult = await deleteDaemonSessions({
      ...params,
      sessionIds: [first.id],
    });
    expect(firstResult.removed).toEqual([first.id]);
    expect(fs.existsSync(first.worktreePath)).toBe(true);
    expect(fs.existsSync(nestedCwd)).toBe(true);

    expect(registry.beginDrain(nested)).toBe(true);
    registry.completeDrain(nested);
    const secondResult = await deleteDaemonSessions({
      ...params,
      sessionIds: [second.id],
    });
    expect(secondResult.removed).toEqual([second.id]);
    expect(fs.existsSync(second.worktreePath)).toBe(false);
  }, 60_000);

  it('preserves a claim when a record moves between the reader scans', async () => {
    const { appA, appB, old, keep, siblingSidecar } =
      await makeClaimScenario(root);
    const archived = appB.service.getWorktreeSessionPathForArchiveState(
      'removed-workspace-claim',
      'archived',
    );
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.renameSync(siblingSidecar, archived);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);
    const probe = appB.service.getWorktreeSessionPathForArchiveState(
      'a-reader-probe',
      'active',
    );
    await worktreeSessions.writeWorktreeSession(probe, {
      ...keep.sidecar,
      workspaceCwd: appB.repo,
    });
    const readStrict = worktreeSessions.readWorktreeSessionStrict;
    let moved = false;
    vi.spyOn(worktreeSessions, 'readWorktreeSessionStrict').mockImplementation(
      async (...args) => {
        const [candidate] = args;
        if (candidate === probe && !moved) {
          moved = true;
          fs.renameSync(archived, siblingSidecar);
        }
        return readStrict(...args);
      },
    );

    const reason = await evaluateRemovedWorkspaceRetentionClaim(
      old.worktreePath,
      () => false,
      appA.repo,
    );
    expect(moved).toBe(true);
    expect(reason).toContain('changed during verification');
    expect(claimFiles(old.worktreePath)).toHaveLength(1);
    expect(fs.existsSync(siblingSidecar)).toBe(true);
  }, 60_000);

  it('clears the attempt binding when retention is disabled after capture', async () => {
    const base = makeRetentionRepo(root, 'disabled-binding');
    configureRetention(base);
    const old = await makeRetainedSession(base, {
      slug: 'disabled-binding-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(base, {
      slug: 'disabled-binding-keep',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const capture = vi.spyOn(snapshotService, 'captureWorktreeSnapshot');
    const writeSession = worktreeSessions.writeWorktreeSession;
    let disabled = false;
    vi.spyOn(worktreeSessions, 'writeWorktreeSession').mockImplementation(
      async (filePath, session) => {
        await writeSession(filePath, session);
        if (
          !disabled &&
          filePath === old.sidecarPath &&
          session.worktreeRemoved
        ) {
          disabled = true;
          fs.writeFileSync(
            path.join(base.repo, '.qwen', 'settings.json'),
            JSON.stringify({ $version: 4, worktree: { maxRetained: 0 } }),
          );
        }
      },
    );
    const runtime = { ...base.runtime, primary: true } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);

    const first = await runWithWorkspaceRuntimeStorage(runtime, () =>
      sweepWorktreeRetentionOnce(runtime, registry, coordinator),
    );
    expect(disabled).toBe(true);
    expect(capture).toHaveBeenCalledOnce();
    expect(first.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    const bound = await worktreeSessions.readWorktreeSessionStrict(
      old.sidecarPath,
    );
    expect(bound.state).toBe('valid');
    if (bound.state === 'valid') {
      expect(bound.session.worktreeRemoved).toBeUndefined();
    }
    // Retention is off, so no sweep will ever prune this pair: the disabled
    // branch reclaims it through the same ownership-re-proving discard gate the
    // generic path uses, instead of leaving a full compressed copy on disk for
    // as long as the setting stays 0.
    expect(snapshotFilesForSidecar(old.sidecarPath)).toHaveLength(0);

    configureRetention(base);
    const second = await runWithWorkspaceRuntimeStorage(runtime, () =>
      sweepWorktreeRetentionOnce(runtime, registry, coordinator),
    );
    expect(second.removed).toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(false);
  }, 60_000);

  it('preserves contested binding when a workspace joins between scope admission and cleanup lock', async () => {
    const base = makeRetentionRepo(root, 'admission-window');
    configureRetention(base);
    const old = await makeRetainedSession(base, {
      slug: 'admission-window-old',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(base, {
      slug: 'admission-window-keep',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const lateWorkspace = makeRetentionRepo(root, 'admission-window-late');
    const lateRuntime = {
      ...lateWorkspace.runtime,
      primary: false,
    } as WorkspaceRuntime;
    const runtime = { ...base.runtime, primary: true } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);
    const realAcquire = orphanCleanup.acquireWorktreeCleanupLock;
    let joined = false;
    vi.spyOn(orphanCleanup, 'acquireWorktreeCleanupLock').mockImplementation(
      async (plan) => {
        if (!joined && plan.sessionId === old.id) {
          joined = true;
          registry.add(lateRuntime);
        }
        return realAcquire(plan);
      },
    );
    const writeSession = worktreeSessions.writeWorktreeSession;
    let disabled = false;
    vi.spyOn(worktreeSessions, 'writeWorktreeSession').mockImplementation(
      async (filePath, session) => {
        await writeSession(filePath, session);
        if (
          !disabled &&
          filePath === old.sidecarPath &&
          session.worktreeRemoved
        ) {
          disabled = true;
          fs.writeFileSync(
            path.join(base.repo, '.qwen', 'settings.json'),
            JSON.stringify({ $version: 4, worktree: { maxRetained: 0 } }),
          );
        }
      },
    );

    const first = await runWithWorkspaceRuntimeStorage(runtime, () =>
      sweepWorktreeRetentionOnce(runtime, registry, coordinator),
    );
    expect(joined).toBe(true);
    expect(disabled).toBe(true);
    expect(first.removed).not.toContain(old.id);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    const after = await worktreeSessions.readWorktreeSessionStrict(
      old.sidecarPath,
    );
    expect(after.state).toBe('valid');
    if (after.state === 'valid') {
      expect(after.session.worktreeRemoved).toBeDefined();
    }
    expect(snapshotFilesForSidecar(old.sidecarPath)).toHaveLength(2);
  }, 60_000);

  it('defers a live self-claim even when a non-exempt source sidecar remains on disk (R4-7)', async () => {
    const base = makeRetentionRepo(root, 'live-self-exemption');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'live-self-exemption',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);

    // No exemptSidecarPaths passed: only the active-self-claim exemption can
    // allow the live owner workspace through while keeping the claim on disk.
    const activeReason = await evaluateRemovedWorkspaceRetentionClaim(
      retained.worktreePath,
      (cwd) => cwd === appA.repo,
      appA.repo,
      [],
    );
    expect(activeReason).toBeUndefined();
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);

    const inactiveReason = await evaluateRemovedWorkspaceRetentionClaim(
      retained.worktreePath,
      () => false,
      appA.repo,
      [],
    );
    expect(inactiveReason).toContain('checkout retained by removed workspace');
  }, 60_000);

  it('retries transient strict-read states during claim capture and includes sidecarPath on permanent corruption (R4-12)', async () => {
    const base = makeRetentionRepo(root, 'transient-capture');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'transient-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const realRead = worktreeSessions.readWorktreeSessionStrict;
    let injected = false;
    vi.spyOn(worktreeSessions, 'readWorktreeSessionStrict').mockImplementation(
      async (filePath) => {
        if (filePath === retained.sidecarPath && !injected) {
          injected = true;
          return {
            state: 'invalid',
            reason: 'sidecar disappeared during read',
          };
        }
        return realRead(filePath);
      },
    );

    const drain = await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(injected).toBe(true);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);
    await drain.rollback();

    vi.restoreAllMocks();
    fs.writeFileSync(retained.sidecarPath, '{corrupt-json');
    await expect(
      persistRemovedWorkspaceRetentionClaims(appA.runtime),
    ).rejects.toThrow(retained.sidecarPath);
  }, 60_000);

  it('catches an alternating archive/unarchive migration via reverse-order confirming scan (Verify F5)', async () => {
    const { appA, appB, old, keep, siblingSidecar } =
      await makeClaimScenario(root);
    const archived = appB.service.getWorktreeSessionPathForArchiveState(
      'removed-workspace-claim',
      'archived',
    );
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.renameSync(siblingSidecar, archived);
    await persistRemovedWorkspaceRetentionClaims(appB.runtime);

    const activeProbe = appB.service.getWorktreeSessionPathForArchiveState(
      'a-active-probe',
      'active',
    );
    const archivedProbe = appB.service.getWorktreeSessionPathForArchiveState(
      'a-archived-probe',
      'archived',
    );
    await worktreeSessions.writeWorktreeSession(activeProbe, {
      ...keep.sidecar,
      workspaceCwd: appB.repo,
    });
    await worktreeSessions.writeWorktreeSession(archivedProbe, {
      ...keep.sidecar,
      workspaceCwd: appB.repo,
    });

    const readStrict = worktreeSessions.readWorktreeSessionStrict;
    vi.spyOn(worktreeSessions, 'readWorktreeSessionStrict').mockImplementation(
      async (...args) => {
        const [candidate] = args;
        if (candidate === activeProbe && fs.existsSync(archived)) {
          fs.renameSync(archived, siblingSidecar);
        } else if (
          candidate === archivedProbe &&
          fs.existsSync(siblingSidecar)
        ) {
          fs.renameSync(siblingSidecar, archived);
        }
        return readStrict(...args);
      },
    );

    const reason = await evaluateRemovedWorkspaceRetentionClaim(
      old.worktreePath,
      () => false,
      appA.repo,
    );
    expect(reason).toContain('changed during verification');
    expect(claimFiles(old.worktreePath)).toHaveLength(1);
  }, 60_000);

  it('serializes claim retirement with checkout ownership ops (Verify F6)', async () => {
    const base = makeRetentionRepo(root, 'clear-lock');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'clear-lock',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);

    const release = await acquireWorktreeOwnershipOp(retained.worktreePath);
    let finished = false;
    const clearing = clearRemovedWorkspaceRetentionClaimsForWorkspace(
      appA.runtime,
    ).then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(finished).toBe(false);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);
    release();
    await clearing;
    expect(finished).toBe(true);
    expect(claimFiles(retained.worktreePath)).toEqual([]);
  }, 60_000);

  it('captures claims through a benign crash residue and still refuses a symlink (Verify R6-1)', async () => {
    const base = makeRetentionRepo(root, 'residue-capture');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'residue-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // createWorktreeSession links the staged sibling onto the sidecar path
    // and only then unlinks it; a crash in between leaves nlink === 2 with
    // complete content, and nothing repairs it.
    fs.linkSync(retained.sidecarPath, `${retained.sidecarPath}.deadbeef.tmp`);
    expect(fs.statSync(retained.sidecarPath).nlink).toBe(2);

    const drain = await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);
    await drain.rollback();
    expect(claimFiles(retained.worktreePath)).toEqual([]);

    fs.rmSync(retained.sidecarPath);
    fs.symlinkSync(path.join(root, 'missing-target'), retained.sidecarPath);
    await expect(
      persistRemovedWorkspaceRetentionClaims(appA.runtime),
    ).rejects.toThrow(retained.sidecarPath);
    expect(claimFiles(retained.worktreePath)).toEqual([]);
  }, 60_000);

  it('aborts capture when git cannot be spawned even though the checkout exists (R7-C3)', async () => {
    const base = makeRetentionRepo(root, 'git-unspawnable');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'git-unspawnable',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // Point a second record at a directory that exists but has no `.git`, so
    // the filesystem-only gitdir fast path falls through to git and the spawn
    // failure is the one under test.
    const plain = path.join(root, 'plain-checkout');
    fs.mkdirSync(plain);
    const plainSidecar = appA.service.getWorktreeSessionPath('plain-checkout');
    await worktreeSessions.writeWorktreeSession(plainSidecar, {
      ...retained.sidecar,
      worktreePath: plain,
    });
    const spawnFailure = Object.assign(new Error('spawn git ENOENT'), {
      code: 'ENOENT',
      syscall: 'spawn git',
    });
    const spy = vi.spyOn(gitBranches, 'runGit').mockRejectedValue(spawnFailure);
    try {
      expect(fs.existsSync(plain)).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow('spawn git ENOENT');
      expect(claimFiles(retained.worktreePath)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('resolves a linked worktree gitdir without spawning git (R7-S5)', async () => {
    const base = makeRetentionRepo(root, 'no-spawn-gitdir');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'no-spawn-gitdir',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const spy = vi.spyOn(gitBranches, 'runGit');
    try {
      await persistRemovedWorkspaceRetentionClaims(appA.runtime);
      expect(claimFiles(retained.worktreePath)).toHaveLength(1);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('refuses a gitdir pointer git itself rejects instead of inventing a claim directory (R9-1)', async () => {
    const base = makeRetentionRepo(root, 'bogus-gitdir');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'bogus-gitdir',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // A stale or crafted pointer whose target exists but is not a repository.
    // git refuses it, so the filesystem-only fast path must not resolve a
    // gitdir there and publish claims into an unrelated directory.
    const bogus = path.join(root, 'not-a-repository');
    fs.mkdirSync(bogus);
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.writeFileSync(dotGit, `gitdir: ${bogus}\n`);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(bogus, REMOVED_WORKSPACE_CLAIM_DIR))).toBe(
        false,
      );
    } finally {
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a .git directory that is not a repository (R9-2)', async () => {
    const base = makeRetentionRepo(root, 'bogus-gitdir-dir');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'bogus-gitdir-dir',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // The directory arm of the same fast path: an empty `.git` directory is
    // not a repository, so git never accepts it as this checkout's gitdir and
    // no claim may be published there.
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.rmSync(dotGit);
    fs.mkdirSync(dotGit);
    try {
      // git either refuses outright or walks up to a parent repository; it
      // never names this empty directory as the checkout's gitdir.
      let gitAnswer: string | undefined;
      try {
        gitAnswer = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      } catch {
        gitAnswer = undefined;
      }
      expect(
        gitAnswer === undefined ||
          fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
      ).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(dotGit, { recursive: true, force: true });
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a gitdir whose HEAD is a symlink to an outside file (R9-4)', async () => {
    const base = makeRetentionRepo(root, 'head-symlink');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'head-symlink',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // git accepts a HEAD symlink only when its target is a relative `refs/...`
    // path; one pointing at an outside regular file is refused, so a stat that
    // follows symlinks would accept a gitdir git rejects.
    const gitDir = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const headPath = path.join(gitDir, 'HEAD');
    const original = fs.readFileSync(headPath);
    const outside = path.join(root, 'outside-head');
    fs.writeFileSync(outside, original);
    fs.rmSync(headPath);
    fs.symlinkSync(outside, headPath);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(headPath);
      fs.writeFileSync(headPath, original);
    }
  }, 60_000);

  it('retires and evaluates claims without spawning git (R9-5)', async () => {
    const base = makeRetentionRepo(root, 'no-spawn-retire');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'no-spawn-retire',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await persistRemovedWorkspaceRetentionClaims(appA.runtime);
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);
    const spy = vi.spyOn(gitBranches, 'runGit');
    try {
      // Retirement runs on every re-registration and evaluation on every
      // ownership check, so both share the filesystem-only gitdir resolution.
      await clearRemovedWorkspaceRetentionClaimsForWorkspace(appA.runtime);
      expect(claimFiles(retained.worktreePath)).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
      await evaluateRemovedWorkspaceRetentionClaim(retained.worktreePath);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('refuses a pointer to a directory holding only a regular HEAD (R9-6)', async () => {
    const base = makeRetentionRepo(root, 'head-only-file-arm');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'head-only-file-arm',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // A regular HEAD alone is not a repository: git also requires objects/ and
    // refs/, so a HEAD-only directory must stay on the git fallback.
    const bogus = path.join(root, 'head-only');
    fs.mkdirSync(bogus);
    fs.writeFileSync(path.join(bogus, 'HEAD'), 'ref: refs/heads/main\n');
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.writeFileSync(dotGit, `gitdir: ${bogus}\n`);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(bogus, REMOVED_WORKSPACE_CLAIM_DIR))).toBe(
        false,
      );
    } finally {
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a .git directory holding only a regular HEAD (R9-7)', async () => {
    const base = makeRetentionRepo(root, 'head-only-dir-arm');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'head-only-dir-arm',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.rmSync(dotGit);
    fs.mkdirSync(dotGit);
    fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    try {
      let gitAnswer: string | undefined;
      try {
        gitAnswer = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      } catch {
        gitAnswer = undefined;
      }
      expect(
        gitAnswer === undefined ||
          fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
      ).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(dotGit, { recursive: true, force: true });
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a gitdir whose HEAD payload is not a ref or object id (R9-8)', async () => {
    const base = makeRetentionRepo(root, 'invalid-head-payload');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'invalid-head-payload',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // objects/ and refs/ are present, so only the HEAD payload validation
    // separates this shape from a real repository.
    const bogus = path.join(root, 'invalid-head');
    fs.mkdirSync(path.join(bogus, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(bogus, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(bogus, 'HEAD'), 'not-a-ref-or-object-id\n');
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.writeFileSync(dotGit, `gitdir: ${bogus}\n`);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(fs.existsSync(path.join(bogus, REMOVED_WORKSPACE_CLAIM_DIR))).toBe(
        false,
      );
    } finally {
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a HEAD payload with leading whitespace (R9-9)', async () => {
    const base = makeRetentionRepo(root, 'head-leading-space');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'head-leading-space',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // The repository structure is intact, so only the payload's leading
    // whitespace separates this from a real checkout. git reads HEAD from
    // offset zero and refuses it; trimming before matching would accept it.
    const gitDir = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const headPath = path.join(gitDir, 'HEAD');
    const original = fs.readFileSync(headPath);
    fs.writeFileSync(headPath, `  ${original.toString()}`);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.writeFileSync(headPath, original);
    }
  }, 60_000);

  it('refuses a commondir with leading whitespace (R9-10)', async () => {
    const base = makeRetentionRepo(root, 'commondir-leading-space');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'commondir-leading-space',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // commondir is read as a path from offset zero too; trimming it would
    // resolve a different common gitdir than the one git uses.
    const gitDir = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const commondirPath = path.join(gitDir, 'commondir');
    const original = fs.readFileSync(commondirPath);
    fs.writeFileSync(commondirPath, ` ${original.toString()}`);
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.writeFileSync(commondirPath, original);
    }
  }, 60_000);

  it('refuses an empty commondir file instead of guessing the gitdir (R9-11)', async () => {
    const base = makeRetentionRepo(root, 'commondir-empty');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'commondir-empty',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // A complete-looking .git directory whose commondir is empty: git fails to
    // read it and refuses, so an empty value must not mean "main gitdir".
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.rmSync(dotGit);
    fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dotGit, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dotGit, 'commondir'), '');
    try {
      let gitAnswer: string | undefined;
      try {
        gitAnswer = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      } catch {
        gitAnswer = undefined;
      }
      expect(
        gitAnswer === undefined ||
          fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
      ).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(dotGit, { recursive: true, force: true });
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a commondir that is a directory (R9-12)', async () => {
    const base = makeRetentionRepo(root, 'commondir-is-dir');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'commondir-is-dir',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.rmSync(dotGit);
    fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dotGit, 'refs'), { recursive: true });
    fs.mkdirSync(path.join(dotGit, 'commondir'), { recursive: true });
    fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    try {
      let gitAnswer: string | undefined;
      try {
        gitAnswer = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      } catch {
        gitAnswer = undefined;
      }
      expect(
        gitAnswer === undefined ||
          fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
      ).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(dotGit, { recursive: true, force: true });
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);

  it('refuses a whitespace-only commondir (R9-13)', async () => {
    const base = makeRetentionRepo(root, 'commondir-whitespace');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'commondir-whitespace',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const gitDir = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const commondirPath = path.join(gitDir, 'commondir');
    const original = fs.readFileSync(commondirPath);
    fs.writeFileSync(commondirPath, '  \n');
    try {
      expect(() =>
        execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ).toThrow();
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(gitDir, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.writeFileSync(commondirPath, original);
    }
  }, 60_000);

  it.skipIf(!arePermissionBitsEnforced())(
    'refuses an unreadable commondir rather than guessing the gitdir (R9-14)',
    async () => {
      const base = makeRetentionRepo(root, 'commondir-unreadable');
      const appA = makeRuntime(base, root, 'app-a', true);
      const retained = await makeRetainedSession(appA, {
        slug: 'commondir-unreadable',
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      // A complete-looking .git directory whose commondir cannot be read:
      // lstat succeeds and the file is regular, so only the read error
      // distinguishes it. Swallowing that error would guess `common = gitDir`,
      // where the structure check passes, and accept a gitdir git refuses.
      const dotGit = path.join(retained.worktreePath, '.git');
      const original = fs.readFileSync(dotGit, 'utf8');
      fs.rmSync(dotGit);
      fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
      fs.mkdirSync(path.join(dotGit, 'refs'), { recursive: true });
      fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
      const commondirPath = path.join(dotGit, 'commondir');
      fs.writeFileSync(commondirPath, '../..\n');
      fs.chmodSync(commondirPath, 0o000);
      try {
        let gitAnswer: string | undefined;
        try {
          gitAnswer = execFileSync(
            'git',
            ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim();
        } catch {
          gitAnswer = undefined;
        }
        expect(
          gitAnswer === undefined ||
            fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
        ).toBe(true);
        await expect(
          persistRemovedWorkspaceRetentionClaims(appA.runtime),
        ).rejects.toThrow();
        expect(
          fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
        ).toBe(false);
      } finally {
        fs.chmodSync(commondirPath, 0o600);
        fs.rmSync(dotGit, { recursive: true, force: true });
        fs.writeFileSync(dotGit, original);
      }
    },
    60_000,
  );

  it('refuses a padded commondir that resolves back to the gitdir (R9-15)', async () => {
    const base = makeRetentionRepo(root, 'commondir-padded');
    const appA = makeRuntime(base, root, 'app-a', true);
    const retained = await makeRetainedSession(appA, {
      slug: 'commondir-padded',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    // The structure is complete and the padded target normalizes back to this
    // same gitdir, so neither the structure check nor a git walk-up refuses it:
    // only the no-leading/trailing-whitespace clause does. On a real linked
    // worktree gitdir the structure check would fall back first and hide this.
    const dotGit = path.join(retained.worktreePath, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    fs.rmSync(dotGit);
    fs.mkdirSync(path.join(dotGit, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(dotGit, 'refs'), { recursive: true });
    fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dotGit, 'commondir'), ' ../..\n');
    try {
      let gitAnswer: string | undefined;
      try {
        gitAnswer = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim();
      } catch {
        gitAnswer = undefined;
      }
      expect(
        gitAnswer === undefined ||
          fs.realpathSync(gitAnswer) !== fs.realpathSync(dotGit),
      ).toBe(true);
      await expect(
        persistRemovedWorkspaceRetentionClaims(appA.runtime),
      ).rejects.toThrow();
      expect(
        fs.existsSync(path.join(dotGit, REMOVED_WORKSPACE_CLAIM_DIR)),
      ).toBe(false);
    } finally {
      fs.rmSync(dotGit, { recursive: true, force: true });
      fs.writeFileSync(dotGit, original);
    }
  }, 60_000);
});
