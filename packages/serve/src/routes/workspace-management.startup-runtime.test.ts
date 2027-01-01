/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from '../workspace-registration-store.js';
import { withWorkspaceSnapshotConsumerMutation } from '../workspace-runtime-storage.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  createApp,
  createRemovalController,
} from './workspace-management-test-fixtures.js';
import * as claims from '../server/worktree-retention-claims.js';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementHandle,
  type WorkspaceManagementRouteDeps,
} from './workspace-management.js';

let dir: string;

function makeRuntime(
  cwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id-${path.basename(cwd)}`,
    workspaceCwd: cwd,
    primary: false,
    trusted: true,
    removable: true,
    startup: true,
    bridge: {
      sessionCount: 0,
      activePromptCount: 0,
      shutdown: vi.fn().mockResolvedValue(undefined),
      killAllSync: vi.fn(),
    },
    ...overrides,
  } as unknown as WorkspaceRuntime;
}

function makeApp(deps: Record<string, unknown>): {
  app: express.Express;
  handle: WorkspaceManagementHandle;
} {
  const app = express();
  app.use(express.json());
  const handle = registerWorkspaceManagementRoutes(app, {
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
    ...deps,
  } as unknown as WorkspaceManagementRouteDeps);
  return { app, handle };
}

function makeRemovalController(discoveryRecordUpdated: boolean) {
  return {
    beginDrain: vi.fn(),
    cancelDrain: vi.fn(),
    getActivity: vi.fn(() => ({
      pendingSessionStarts: 0,
      channelWorkers: 0,
      voiceSessions: 0,
    })),
    disposeRuntime: vi.fn().mockResolvedValue(undefined),
    completeDrain: vi.fn(() => ({ discoveryRecordUpdated })),
  };
}

beforeEach(() => {
  // The routes register the syscall-canonical cwd, so the fixture root must be
  // resolved too: on macOS os.tmpdir() lives under the /var -> /private/var
  // symlink and a raw mkdtemp path would never match.
  dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qws-startup-runtime-')),
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('startup runtime removal response', () => {
  it.each([false, true] as const)(
    'reports discoveryRecordWarning only when completeDrain says the record write failed (updated=%s)',
    async (discoveryRecordUpdated) => {
      const primaryCwd = path.join(dir, 'primary');
      const removedCwd = path.join(dir, 'removed');
      for (const cwd of [primaryCwd, removedCwd]) {
        fs.mkdirSync(cwd, { recursive: true });
      }
      const primary = makeRuntime(primaryCwd, {
        primary: true,
        removable: false,
      });
      const removed = makeRuntime(removedCwd);
      const { app } = makeApp({
        workspaceRegistry: createWorkspaceRegistry([primary, removed]),
        runtimeRemoval: makeRemovalController(discoveryRecordUpdated),
      });

      const res = await request(app).delete(
        `/workspaces/${encodeURIComponent(removed.workspaceId)}`,
      );

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ removed: true, startup: true });
      if (discoveryRecordUpdated) {
        expect(res.body).not.toHaveProperty('discoveryRecordWarning');
      } else {
        expect(res.body.discoveryRecordWarning).toBe(true);
      }
    },
  );

  it('keeps discoveryRecordWarning on a retry after a snapshot-history write failure', async () => {
    const primary = makeRetentionRepo(dir, 'primary');
    const secondary = makeRetentionRepo(dir, 'removed-workspace');
    const registry = createWorkspaceRegistry([
      { ...primary.runtime, primary: true },
      secondary.runtime,
    ]);
    const store = new WorkspaceRegistrationStore(
      primary.repo,
      path.join(primary.home, '.qwen'),
    );
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      { ...primary.runtime, primary: true },
      undefined,
      () => undefined,
    );
    await store.add(secondary.repo);
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.completeDrain).mockReturnValue({
      discoveryRecordUpdated: false,
    });
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      workspaceRegistrationStore: store,
    });
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'recordSnapshotConsumerDirectories',
    ).mockRejectedValueOnce(new Error('injected store write failure'));
    const removalPath = `/workspaces/${encodeURIComponent(secondary.runtime.workspaceId)}`;

    const first = await request(app).delete(removalPath).send({ force: true });
    expect(first.status).toBe(500);
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();

    const retry = await request(app).delete(removalPath).send({ force: true });

    expect(retry.status).toBe(200);
    expect(retry.body.removed).toBe(true);
    expect(retry.body.discoveryRecordWarning).toBe(true);
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
  });
});

describe('forgetting an alias of a startup runtime', () => {
  it.each([
    { startup: true, restartRequired: false },
    { startup: undefined, restartRequired: true },
  ] as const)(
    'requires a restart only for a non-startup removable runtime (startup=$startup)',
    async ({ startup, restartRequired }) => {
      const aliasId = workspaceRegistrationId(path.join(dir, 'alias'));
      const primaryCwd = path.join(dir, 'primary');
      const activeCwd = path.join(dir, 'active');
      for (const cwd of [primaryCwd, activeCwd]) {
        fs.mkdirSync(cwd, { recursive: true });
      }
      const primary = makeRuntime(primaryCwd, {
        primary: true,
        removable: false,
      });
      const active = makeRuntime(activeCwd, {
        startup,
        registrationIds: [aliasId],
      });
      const persistClaims = vi.spyOn(
        claims,
        'persistRemovedWorkspaceRetentionClaims',
      );
      const { app, handle } = makeApp({
        workspaceRegistry: createWorkspaceRegistry([primary, active]),
        workspaceRegistrationStore: {
          removeById: vi.fn().mockResolvedValue(true),
        } as unknown as WorkspaceRegistrationStore,
      });

      const res = await request(app).delete(
        `/workspace-registrations/${aliasId}`,
      );

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        removed: true,
        active: true,
        restartRequired,
      });
      expect(active.registrationIds).toEqual([]);
      // A startup runtime survives the restart, so no retention bookkeeping
      // may be scheduled for it: nothing would ever retire those claims.
      expect(handle.hasPendingForgetClaims?.()).toBe(restartRequired);
      expect(persistClaims).toHaveBeenCalledTimes(restartRequired ? 1 : 0);
    },
  );
});

describe('startup projection on the removal response', () => {
  it('omits startup for a dynamically registered removable runtime', async () => {
    const primaryCwd = path.join(dir, 'primary');
    const removedCwd = path.join(dir, 'dynamic');
    for (const cwd of [primaryCwd, removedCwd]) {
      fs.mkdirSync(cwd, { recursive: true });
    }
    const primary = makeRuntime(primaryCwd, {
      primary: true,
      removable: false,
    });
    const removed = makeRuntime(removedCwd, { startup: undefined });
    const { app } = makeApp({
      workspaceRegistry: createWorkspaceRegistry([primary, removed]),
      runtimeRemoval: makeRemovalController(true),
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(removed.workspaceId)}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.removed).toBe(true);
    expect(res.body).not.toHaveProperty('startup');
  });
});
