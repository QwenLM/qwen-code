/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  workspaceRegistrationId,
  type WorkspaceRegistrationStore,
} from '../workspace-registration-store.js';
import * as claims from '../server/worktree-retention-claims.js';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementRouteDeps,
} from './workspace-management.js';

describe('pending-forget delete retry', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pending-delete-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('retains membership across a failed first normal-delete capture and completes retry', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    const beginRegistryDrain = vi.spyOn(registry, 'beginDrain');
    await makeRetainedSession(owned, {
      slug: 'pending-retry-checkout',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const store = {
      removeById: vi.fn().mockResolvedValue(true),
      removeByIds: vi.fn().mockResolvedValue(1),
    } as unknown as WorkspaceRegistrationStore;
    const writeClaims = claims.persistRemovedWorkspaceRetentionClaims;
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    const runtimeRemoval = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      disposeRuntime: vi.fn().mockResolvedValue(undefined),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
    };
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      runtimeRemoval,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const forgotten = await request(app).delete(
      `/workspace-registrations/${id}`,
    );
    expect(forgotten.status).toBe(200);
    expect(handle.hasPendingForgetClaims?.()).toBe(true);

    const writeAfterForget = vi
      .spyOn(claims, 'persistRemovedWorkspaceRetentionClaims')
      .mockImplementationOnce(async () => {
        throw new Error('capture failed once');
      });
    const failed = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('workspace_runtime_removal_failed');
    expect(handle.hasPendingForgetClaims?.()).toBe(true);
    expect(
      registry.getManagedEntryByWorkspaceCwd(runtime.workspaceCwd)?.state,
    ).toBe('active');

    const retried = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: false });
    expect(retried.status).toBe(200);
    expect(retried.body.removed).toBe(true);
    expect(handle.hasPendingForgetClaims?.()).toBe(false);
    expect(beginRegistryDrain).toHaveBeenCalledTimes(2);
    expect(writeAfterForget).toHaveBeenCalledTimes(2);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    await writeClaims(runtime);
  });

  it('replays pending admission gates before a successful retry commits', async () => {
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
      registrationIds: [workspaceRegistrationId(owned.repo)],
      bridge: {
        ...owned.runtime.bridge,
        getWorkspaceRuntimeLifecycleSnapshot: vi.fn(),
      },
      runtimeCoordinator: coordinator,
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'pending-gate-retry',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const controllerBegin = vi.fn().mockImplementationOnce(() => {
      throw new Error('controller gate failed once');
    });
    const runtimeRemoval = {
      beginDrain: controllerBegin,
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      disposeRuntime: vi.fn().mockResolvedValue(undefined),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
    };
    const acpBegin = vi.fn();
    const acpHandle = {
      beginWorkspaceDrain: acpBegin,
      cancelWorkspaceDrain: vi.fn(),
      disposeWorkspace: vi.fn(),
      commitWorkspaceRemoval: vi.fn(),
      getWorkspaceActivity: vi.fn(() => ({
        acpConnections: 0,
        memoryTasks: 0,
      })),
    } as unknown as ReturnType<
      NonNullable<WorkspaceManagementRouteDeps['getAcpHandle']>
    >;
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
        removeByIds: vi.fn().mockResolvedValue(1),
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval,
      getAcpHandle: () => acpHandle,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    const commit = vi.spyOn(registry, 'commitDrain');
    const route = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    const failed = await request(app).delete(route).send({ force: true });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('workspace_runtime_removal_failed');
    expect(controllerBegin).toHaveBeenCalledOnce();
    expect(acpBegin).not.toHaveBeenCalled();

    const retried = await request(app).delete(route).send({ force: true });
    expect(retried.status).toBe(200);
    expect(retried.body.removed).toBe(true);
    expect(controllerBegin).toHaveBeenCalledTimes(2);
    expect(acpBegin).toHaveBeenCalledOnce();
    expect(acpBegin.mock.invocationCallOrder[0]!).toBeLessThan(
      commit.mock.invocationCallOrder[0]!,
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(coordinator?.beginDrain).toHaveBeenCalledTimes(2);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    await handle.flushPersistedForgetClaims?.();
  });

  it('keeps the pending-forget marker when beginDrain refuses the retry', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'pending-begin-refused',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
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
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    const beginDrain = vi
      .spyOn(registry, 'beginDrain')
      .mockReturnValueOnce(false);
    const route = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    const refused = await request(app).delete(route).send({ force: false });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('workspace_removal_in_progress');
    expect(handle.hasPendingForgetClaims?.()).toBe(true);

    const retried = await request(app).delete(route).send({ force: false });
    expect(retried.status).toBe(200);
    expect(beginDrain).toHaveBeenCalledTimes(2);
    expect(handle.hasPendingForgetClaims?.()).toBe(false);
    await handle.flushPersistedForgetClaims?.();
  });

  it('retries a pending forget after the registration store rejects once', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'pending-store-retry',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const removeByIds = vi
      .fn()
      .mockResolvedValue(1)
      .mockRejectedValueOnce(new Error('store refused'));
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
        removeByIds,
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
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    const route = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    const failed = await request(app).delete(route).send({ force: false });
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('workspace_persist_failed');
    expect(handle.hasPendingForgetClaims?.()).toBe(true);

    const retried = await request(app).delete(route).send({ force: false });
    expect(retried.status).toBe(200);
    expect(retried.body.removed).toBe(true);
    expect(handle.hasPendingForgetClaims?.()).toBe(false);
    expect(removeByIds).toHaveBeenCalledTimes(2);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    await handle.flushPersistedForgetClaims?.();
  });

  it('reports persistedRegistrationRemoved when a pending-forget retry finds zero remaining store rows and keeps marker across busy 409 (R4-10, R4-11)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'pending-zero-rows',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    let pendingStarts = 1;
    const removeByIds = vi.fn().mockResolvedValue(0);
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: pendingStarts,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    const route = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    const busy = await request(app).delete(route).send({ force: false });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('workspace_busy');
    expect(handle.hasPendingForgetClaims?.()).toBe(true);
    expect(
      registry.getManagedEntryByWorkspaceCwd(runtime.workspaceCwd)?.state,
    ).toBe('active');

    pendingStarts = 0;
    const retried = await request(app).delete(route).send({ force: false });
    expect(retried.status).toBe(200);
    expect(retried.body.removed).toBe(true);
    expect(retried.body.persistedRegistrationRemoved).toBe(true);
    expect(removeByIds).toHaveBeenCalledOnce();
    expect(handle.hasPendingForgetClaims?.()).toBe(false);
    await handle.flushPersistedForgetClaims?.();
  });

  it('keeps the pending-forget marker when the workspace turns busy after drains started (R6-2)', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const owned = makeRetentionRepo(root, 'dynamic');
    const runtime = {
      ...owned.runtime,
      primary: false,
      removable: true,
      registrationIds: [workspaceRegistrationId(owned.repo)],
    } as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(owned, {
      slug: 'pending-late-busy',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const idle = {
      pendingSessionStarts: 0,
      channelWorkers: 0,
      voiceSessions: 0,
    };
    const getActivity = vi.fn(() => idle);
    const beginDrain = vi.fn();
    const cancelDrain = vi.fn();
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
        removeByIds: vi.fn().mockResolvedValue(1),
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval: {
        beginDrain,
        cancelDrain,
        completeDrain: vi.fn(),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        getActivity,
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const id = workspaceRegistrationId(runtime.workspaceCwd);
    expect(
      (await request(app).delete(`/workspace-registrations/${id}`)).status,
    ).toBe(200);
    const route = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    // The admission check sees an idle workspace; activity appears only after
    // the registry/controller drains have started, so the refusal comes from
    // the post-drain gate rather than the pre-drain one.
    getActivity
      .mockImplementationOnce(() => idle)
      .mockImplementationOnce(() => ({ ...idle, pendingSessionStarts: 1 }));
    const busy = await request(app).delete(route).send({ force: false });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('workspace_busy');
    expect(beginDrain).toHaveBeenCalledOnce();
    expect(cancelDrain).toHaveBeenCalled();
    expect(handle.hasPendingForgetClaims?.()).toBe(true);
    expect(
      registry.getManagedEntryByWorkspaceCwd(runtime.workspaceCwd)?.state,
    ).toBe('active');

    const retried = await request(app).delete(route).send({ force: false });
    expect(retried.status).toBe(200);
    expect(retried.body.removed).toBe(true);
    expect(handle.hasPendingForgetClaims?.()).toBe(false);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    await handle.flushPersistedForgetClaims?.();
  });
});
