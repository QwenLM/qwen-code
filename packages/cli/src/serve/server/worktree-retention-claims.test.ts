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
import * as worktreeSessions from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import type { RetentionTestRuntime } from '../../test-utils/worktree-session-retention-fixtures.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import {
  evaluateRemovedWorkspaceRetentionClaim,
  persistRemovedWorkspaceRetentionClaims,
  REMOVED_WORKSPACE_CLAIM_DIR,
} from './worktree-retention-claims.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';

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
});
