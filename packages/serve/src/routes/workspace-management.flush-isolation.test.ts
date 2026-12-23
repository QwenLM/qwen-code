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
  WorktreeRetentionFlushError,
  WorktreeRetentionUncertainTeardownError,
} from '../server/workspace-shutdown.js';
import { registerWorkspaceManagementRoutes } from './workspace-management.js';

describe('pending-forget flush isolation', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-flush-isolation-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('continues to the next pending workspace after a failed first flush', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const first = makeRetentionRepo(root, 'first');
    const second = makeRetentionRepo(root, 'second');
    const runtimeFor = (
      target: typeof first,
      primaryFlag: boolean,
    ): WorkspaceRuntime => ({
      ...target.runtime,
      primary: primaryFlag,
      removable: true,
      registrationIds: [workspaceRegistrationId(target.repo)],
    });
    const firstRuntime = runtimeFor(first, false);
    const secondRuntime = runtimeFor(second, false);
    const registry = createWorkspaceRegistry([
      primary.runtime,
      firstRuntime,
      secondRuntime,
    ]);
    await makeRetainedSession(first, {
      slug: 'flush-a',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(second, {
      slug: 'flush-b',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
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
    const forget = (runtime: WorkspaceRuntime) =>
      request(app).delete(
        `/workspace-registrations/${workspaceRegistrationId(runtime.workspaceCwd)}`,
      );
    expect((await forget(firstRuntime)).status).toBe(200);
    expect((await forget(secondRuntime)).status).toBe(200);

    const original = claims.persistRemovedWorkspaceRetentionClaims;
    const calls: string[] = [];
    vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    ).mockImplementation(async (runtime) => {
      calls.push(runtime.workspaceCwd);
      if (runtime === firstRuntime) {
        throw new Error('first workspace capture refused');
      }
      return original(runtime);
    });
    const failure = await handle.flushPersistedForgetClaims?.().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(WorktreeRetentionFlushError);
    if (failure instanceof WorktreeRetentionFlushError) {
      expect(failure.errors).toHaveLength(1);
      expect((failure.errors[0] as Error).message).toBe(
        'first workspace capture refused',
      );
    }
    expect(calls).toContain(secondRuntime.workspaceCwd);
    expect(calls).toHaveLength(2);
  });

  it('marks pending-forget bridge uncertainty as a retention flush error', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const target = makeRetentionRepo(root, 'forgotten');
    const shutdownError = new Error('bridge shutdown is uncertain');
    const runtime = {
      ...target.runtime,
      primary: false,
      removable: true,
      bridge: {
        ...target.runtime.bridge,
        shutdown: vi.fn().mockRejectedValue(shutdownError),
      },
    } as WorkspaceRuntime;
    primary.runtime.bridge.shutdown = vi.fn().mockResolvedValue(undefined);
    const registry = createWorkspaceRegistry([primary.runtime, runtime]);
    await makeRetainedSession(target, { slug: 'post-forget-uncertain' });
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
    const forgotten = await request(app).delete(
      `/workspace-registrations/${workspaceRegistrationId(runtime.workspaceCwd)}`,
    );
    expect(forgotten.status).toBe(200);

    const errors = await handle.finishDrain?.();
    const retentionError = errors?.find(
      (error) => error instanceof WorktreeRetentionFlushError,
    );
    expect(retentionError).toBeInstanceOf(WorktreeRetentionFlushError);
    // The synthesized error must stay distinguishable from a genuine flush
    // failure: its rejected teardown input is cached, so the signal path
    // escalates instead of retrying a drain that can never succeed.
    expect(retentionError).toBeInstanceOf(
      WorktreeRetentionUncertainTeardownError,
    );
    if (retentionError instanceof WorktreeRetentionFlushError) {
      expect(retentionError.errors).toContain(shutdownError);
    }
  });

  it('isolates pending-forget state per workspace-management instance', async () => {
    const primaryA = makeRetentionRepo(root, 'primary-a');
    const ownedA = makeRetentionRepo(root, 'owned-a');
    const primaryB = makeRetentionRepo(root, 'primary-b');
    const primaryRuntimeA = {
      ...primaryA.runtime,
      primary: true,
    } as WorkspaceRuntime;
    const runtimeA = {
      ...ownedA.runtime,
      primary: false,
      removable: true,
    } as WorkspaceRuntime;
    const primaryRuntimeB = {
      ...primaryB.runtime,
      primary: true,
    } as WorkspaceRuntime;
    const registryA = createWorkspaceRegistry([primaryRuntimeA, runtimeA]);
    const registryB = createWorkspaceRegistry([primaryRuntimeB]);
    await makeRetainedSession(ownedA, { slug: 'isolated-app-a' });

    const appA = express();
    appA.use(express.json());
    const handleA = registerWorkspaceManagementRoutes(appA, {
      workspaceRegistry: registryA,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceRegistrationStore,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const appB = express();
    appB.use(express.json());
    const handleB = registerWorkspaceManagementRoutes(appB, {
      workspaceRegistry: registryB,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const forgotten = await request(appA).delete(
      `/workspace-registrations/${workspaceRegistrationId(runtimeA.workspaceCwd)}`,
    );
    expect(forgotten.status).toBe(200);
    expect(handleA.hasPendingForgetClaims?.()).toBe(true);
    expect(handleB.hasPendingForgetClaims?.()).toBe(false);

    const persisted = vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    );
    const errorsB = await handleB.finishDrain?.({ bridgeShutdownErrors: [] });
    expect(errorsB).toEqual([]);
    expect(persisted).not.toHaveBeenCalled();
  });
});
