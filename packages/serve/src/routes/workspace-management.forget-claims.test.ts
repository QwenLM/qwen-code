/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import { workspaceRegistrationId } from '../workspace-registration-store.js';
import type { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import * as claims from '../server/worktree-retention-claims.js';
import { registerWorkspaceManagementRoutes } from './workspace-management.js';

function markerFiles(worktreePath: string): string[] {
  const admin = execFileSync(
    'git',
    ['-C', worktreePath, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8' },
  ).trim();
  const directory = path.join(admin, claims.REMOVED_WORKSPACE_CLAIM_DIR);
  try {
    return fs.readdirSync(directory).filter((entry) => entry.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

describe('registration forget claim rollback', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-forget-rollback-')),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([false, true] as const)(
    'keeps runtime active, clears pending forget, and removes nonce claims when store forget fails (throw=%s)',
    async (throws) => {
      const primary = makeRetentionRepo(root, 'primary');
      const owned = makeRetentionRepo(root, 'dynamic');
      const runtime = {
        ...owned.runtime,
        primary: false,
        removable: true,
      } as WorkspaceRuntime;
      const registry = createWorkspaceRegistry([primary.runtime, runtime]);
      const retained = await makeRetainedSession(owned, {
        slug: 'forget-rollback',
        activity: '2026-01-01T00:00:00.000Z',
      });
      const writeClaims = claims.persistRemovedWorkspaceRetentionClaims;
      let claimPersisted = false;
      vi.spyOn(
        claims,
        'persistRemovedWorkspaceRetentionClaims',
      ).mockImplementation(async (candidate) => {
        const handle = await writeClaims(candidate);
        claimPersisted = true;
        expect(markerFiles(retained.worktreePath)).toHaveLength(1);
        return handle;
      });
      const registrationId = workspaceRegistrationId(runtime.workspaceCwd);
      const removeById = throws
        ? vi.fn().mockRejectedValue(new Error('store write refused'))
        : vi.fn().mockResolvedValue(false);
      const app = express();
      app.use(express.json());
      const handle = registerWorkspaceManagementRoutes(app, {
        workspaceRegistry: registry,
        workspaceRegistrationStore: {
          removeById,
        } as unknown as WorkspaceRegistrationStore,
        mutate: () => (_req, _res, next) => next(),
        safeBody: (req) => req.body as Record<string, unknown>,
      });

      const response = await request(app).delete(
        `/workspace-registrations/${registrationId}`,
      );
      expect(response.status).toBe(throws ? 500 : 404);
      if (throws) {
        expect(response.body.code).toBe('workspace_registration_store_error');
      } else {
        expect(response.body.code).toBe('workspace_registration_not_found');
      }
      expect(claimPersisted).toBe(true);
      expect(markerFiles(retained.worktreePath)).toEqual([]);
      expect(handle.hasPendingForgetClaims?.()).toBe(false);
      expect(
        registry.getManagedEntryByWorkspaceCwd(runtime.workspaceCwd)?.state,
      ).toBe('active');
      expect(fs.existsSync(retained.worktreePath)).toBe(true);
    },
  );

  it.each([false, true] as const)(
    'preserves a committed nonce through a failed repeated forget (throw=%s)',
    async (throws) => {
      const primary = makeRetentionRepo(root, 'primary');
      const owned = makeRetentionRepo(root, 'dynamic');
      const runtime = {
        ...owned.runtime,
        primary: false,
        removable: true,
      } as WorkspaceRuntime;
      const registry = createWorkspaceRegistry([primary.runtime, runtime]);
      const retained = await makeRetainedSession(owned, {
        slug: 'repeat-forget',
        activity: '2026-01-01T00:00:00.000Z',
      });
      const registrationId = workspaceRegistrationId(runtime.workspaceCwd);
      let calls = 0;
      const removeById = vi.fn().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) return true;
        if (throws) throw new Error('second forget store write refused');
        return false;
      });
      const app = express();
      app.use(express.json());
      const handle = registerWorkspaceManagementRoutes(app, {
        workspaceRegistry: registry,
        workspaceRegistrationStore: {
          removeById,
        } as unknown as WorkspaceRegistrationStore,
        mutate: () => (_req, _res, next) => next(),
        safeBody: (req) => req.body as Record<string, unknown>,
      });
      const committedNonces = (): string[] => {
        const directory = execFileSync(
          'git',
          ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
          { encoding: 'utf8' },
        ).trim();
        const markerDir = path.join(
          directory,
          claims.REMOVED_WORKSPACE_CLAIM_DIR,
        );
        const files = fs
          .readdirSync(markerDir)
          .filter((entry) => entry.endsWith('.json'));
        return files.map(
          (entry) =>
            (
              JSON.parse(
                fs.readFileSync(path.join(markerDir, entry), 'utf8'),
              ) as { nonce: string }
            ).nonce,
        );
      };

      const first = await request(app).delete(
        `/workspace-registrations/${registrationId}`,
      );
      expect(first.status).toBe(200);
      expect(first.body.restartRequired).toBe(true);
      expect(committedNonces()).toHaveLength(1);
      const nonce = committedNonces()[0]!;

      const realPersist = claims.persistRemovedWorkspaceRetentionClaims;
      let observedPreRollbackNonces: string[] = [];
      const persistSpy = vi
        .spyOn(claims, 'persistRemovedWorkspaceRetentionClaims')
        .mockImplementationOnce(async (candidate) => {
          const drain = await realPersist(candidate);
          observedPreRollbackNonces = committedNonces();
          return drain;
        });

      const repeated = await request(app).delete(
        `/workspace-registrations/${registrationId}`,
      );
      expect(repeated.status).toBe(throws ? 500 : 404);
      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(observedPreRollbackNonces).toHaveLength(2);
      expect(observedPreRollbackNonces).toContain(nonce);
      expect(new Set(observedPreRollbackNonces).size).toBe(2);
      expect(committedNonces()).toEqual([nonce]);
      expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);

      await handle.flushPersistedForgetClaims?.();
      const flushed = committedNonces();
      expect(flushed).toHaveLength(2);
      expect(flushed).toContain(nonce);
      expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
    },
  );

  it('does not claim a workspace when another active registration remains', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
    } as WorkspaceRuntime;
    const canonicalId = workspaceRegistrationId(runtime.workspaceCwd);
    const aliasId = workspaceRegistrationId(
      path.join(runtime.workspaceCwd, 'aliases', 'second'),
    );
    runtime.registrationIds = [canonicalId, aliasId];
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'alias-worktree',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const persisted = vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    );
    const claimsForRuntime = () =>
      persisted.mock.calls.filter(([candidate]) => candidate === runtime);
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceRegistrationStore,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const response = await request(app).delete(
      `/workspace-registrations/${aliasId}`,
    );
    expect(response.status).toBe(200);
    expect(response.body.active).toBe(true);
    expect(claimsForRuntime()).toEqual([]);
    expect(runtime.registrationIds).toEqual([canonicalId]);
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
    await handle.flushPersistedForgetClaims?.();
    expect(claimsForRuntime()).toEqual([]);
  });

  it('retires forget claims when the workspace is registered again before restart', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const retained = await makeRetainedSession(owned, {
      slug: 'reregister-forget',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
        read: vi.fn().mockResolvedValue({
          workspaces: [runtime.workspaceCwd],
          displayNames: {},
        }),
        add: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceRegistrationStore,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    expect(markerFiles(retained.worktreePath)).toHaveLength(1);

    const reregistered = await request(app)
      .post('/workspaces')
      .send({ cwd: runtime.workspaceCwd, persist: true });
    expect(reregistered.status).toBe(200);
    expect(markerFiles(retained.worktreePath)).toEqual([]);

    await handle.flushPersistedForgetClaims?.();
    expect(markerFiles(retained.worktreePath)).toEqual([]);
  });

  it('completes publication and runs runtimeAdded even when stderr throws EPIPE after claim retirement fails (R4-2)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'owned-epipe');
    const runtime = {
      ...owned.runtime,
      primary: false,
      provenance: 'live-conversation',
      removable: false,
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime]);
    const runtimeAdded = vi.fn().mockResolvedValue(undefined);
    const disposeRuntime = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(
      claims,
      'clearRemovedWorkspaceRetentionClaimsForWorkspace',
    ).mockRejectedValueOnce(new Error('gitdir unreadable'));
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('EPIPE: broken pipe, write'), {
          code: 'EPIPE',
        });
      });

    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime,
        runtimeAdded,
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => undefined,
      ),
    ).resolves.toBe(runtime);
    expect(stderrSpy).toHaveBeenCalledOnce();
    expect(registry.getManagedByWorkspaceCwd(runtime.workspaceCwd)).toBe(
      runtime,
    );
    expect(runtimeAdded).toHaveBeenCalledWith(runtime);
    expect(disposeRuntime).not.toHaveBeenCalled();
  });
});
