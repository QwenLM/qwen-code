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
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementRouteDeps,
} from './workspace-management.js';
import type { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import * as claims from '../server/worktree-retention-claims.js';

describe('workspace-removal partial drain rollback', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-partial-drain-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('cancels a coordinator drain when the controller rejects', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const coordinator = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      hasActiveWork: vi.fn(() => false),
    } as unknown as WorkspaceRuntime['runtimeCoordinator'];
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      bridge: {
        ...owned.runtime.bridge,
        getWorkspaceRuntimeLifecycleSnapshot: vi.fn(),
      },
      runtimeCoordinator: coordinator,
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const removal = {
      beginDrain: vi.fn(() => {
        throw new Error('controller refused');
      }),
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      disposeRuntime: vi.fn(),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
    };
    const app = express();
    app.use(express.json());
    const persisted = vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    );
    registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      runtimeRemoval: removal,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const response = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('workspace_runtime_removal_failed');
    expect(coordinator?.beginDrain).toHaveBeenCalledOnce();
    expect(coordinator?.cancelDrain).toHaveBeenCalledOnce();
    expect(removal.cancelDrain).not.toHaveBeenCalled();
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
    expect(persisted).not.toHaveBeenCalled();
  });

  it('cancels both earlier gates when ACP admission rejects', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const coordinator = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      hasActiveWork: vi.fn(() => false),
    } as unknown as WorkspaceRuntime['runtimeCoordinator'];
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      bridge: {
        ...owned.runtime.bridge,
        getWorkspaceRuntimeLifecycleSnapshot: vi.fn(),
      },
      runtimeCoordinator: coordinator,
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const removal = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      hasActiveWork: vi.fn(() => false),
      completeDrain: vi.fn(),
      disposeRuntime: vi.fn(),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
    };
    const cancelWorkspaceDrain = vi.fn();
    const getAcpHandle = () =>
      ({
        beginWorkspaceDrain: vi.fn(() => {
          throw new Error('admission refused');
        }),
        cancelWorkspaceDrain,
        getWorkspaceActivity: vi.fn(() => ({
          acpConnections: 0,
          memoryTasks: 0,
        })),
      }) as unknown as ReturnType<
        NonNullable<WorkspaceManagementRouteDeps['getAcpHandle']>
      >;
    const app = express();
    app.use(express.json());
    registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      runtimeRemoval: removal,
      getAcpHandle,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const response = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('workspace_runtime_removal_failed');
    expect(coordinator?.cancelDrain).toHaveBeenCalledOnce();
    expect(removal.cancelDrain).toHaveBeenCalledOnce();
    expect(cancelWorkspaceDrain).not.toHaveBeenCalled();
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
  });

  const claimFiles = (worktreePath: string): string[] => {
    const admin = execFileSync(
      'git',
      ['-C', worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const directory = path.join(admin, claims.REMOVED_WORKSPACE_CLAIM_DIR);
    try {
      return fs
        .readdirSync(directory)
        .filter((entry) => entry.endsWith('.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };

  it('writes removal claims on the primary DELETE route', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      runtimeCoordinator: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        hasActiveWork: vi.fn(() => false),
      } as unknown as WorkspaceRuntime['runtimeCoordinator'],
      bridge: {
        ...owned.runtime.bridge,
        getWorkspaceRuntimeLifecycleSnapshot: vi.fn(),
      },
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const retained = await makeRetainedSession(owned, {
      slug: 'delete-claim-write',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const persisted = vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    );
    const app = express();
    app.use(express.json());
    registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockResolvedValue(1),
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const response = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(response.status).toBe(200);
    expect(persisted).toHaveBeenCalledOnce();
    expect(claimFiles(retained.worktreePath)).toHaveLength(1);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });

  it('rolls back removal claims when the primary DELETE store write fails', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      runtimeCoordinator: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        hasActiveWork: vi.fn(() => false),
      } as unknown as WorkspaceRuntime['runtimeCoordinator'],
      bridge: {
        ...owned.runtime.bridge,
        getWorkspaceRuntimeLifecycleSnapshot: vi.fn(),
      },
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const retained = await makeRetainedSession(owned, {
      slug: 'delete-claim-rollback',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const persisted = vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    );
    const app = express();
    app.use(express.json());
    registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockRejectedValue(new Error('store refused')),
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const response = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('workspace_persist_failed');
    expect(persisted).toHaveBeenCalledOnce();
    expect(claimFiles(retained.worktreePath)).toEqual([]);
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
  });
});
