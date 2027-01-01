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
  createDaemonDiscoveryTracker,
  discoveryWorkspaceCwds,
  readDaemonDiscoveries,
  type DaemonDiscoveryRecord,
} from '../daemon-discovery.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  registerWorkspaceManagementRoutes,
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

beforeEach(() => {
  // The route registers the syscall-canonical cwd, so the fixture root must be
  // resolved too: on macOS os.tmpdir() lives under the /var -> /private/var
  // symlink and a raw mkdtemp path would never match.
  dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qws-drain-record-')),
  );
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('discovery record write failure past the removal commit point', () => {
  it('surfaces discoveryRecordWarning in the DELETE response when the real record write fails', async () => {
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
    const registry = createWorkspaceRegistry([primary, removed]);

    // A real tracker whose record path is occupied by a directory, so both the
    // initial write and the retry fail on the real filesystem.
    const blockedDir = path.join(dir, 'blocked');
    fs.mkdirSync(blockedDir, { recursive: true });
    const syncErrors: unknown[] = [];
    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir: blockedDir,
      // Production passes a logger here; without it the helper rethrows and the
      // route would treat it as a generic cleanup failure instead of a warning.
      onSyncError: (error) => syncErrors.push(error),
    });
    tracker.publish({
      v: 1,
      pid: process.pid,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      workspaces: [primaryCwd, removedCwd],
      startupWorkspaces: [primaryCwd, removedCwd],
      primaryWorkspace: primaryCwd,
      startedAt: new Date().toISOString(),
      auth: 'none',
      web: false,
      requireAuth: false,
    } as DaemonDiscoveryRecord);
    // Replace the published record with a directory: the tracker still holds a
    // published record, but every real write (and its retry) now fails.
    const recordPath = path.join(blockedDir, 'daemon-4170.json');
    fs.rmSync(recordPath, { force: true });
    fs.mkdirSync(recordPath);

    const app = express();
    app.use(express.json());
    registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
      safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        completeDrain(runtime: WorkspaceRuntime) {
          return {
            discoveryRecordUpdated: tracker.syncWorkspaces(
              discoveryWorkspaceCwds(registry, runtime.workspaceCwd),
              runtime.workspaceCwd,
            ),
          };
        },
      },
    } as unknown as WorkspaceManagementRouteDeps);

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(removed.workspaceId)}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      removed: true,
      discoveryRecordWarning: true,
    });
    expect(syncErrors).toHaveLength(1);
  });
});

describe('discovery record membership during a workspace drain', () => {
  it('keeps a still-registered workspace in the record when a concurrent registration syncs mid-drain and the removal then rolls back', async () => {
    const primaryCwd = path.join(dir, 'primary');
    const busyCwd = path.join(dir, 'busy');
    const addedCwd = path.join(dir, 'added');
    for (const cwd of [primaryCwd, busyCwd, addedCwd]) {
      fs.mkdirSync(cwd, { recursive: true });
    }

    const primary = makeRuntime(primaryCwd, {
      primary: true,
      removable: false,
    });
    const busy = makeRuntime(busyCwd);
    const registry = createWorkspaceRegistry([primary, busy]);

    const tracker = createDaemonDiscoveryTracker({
      getPort: () => 4170,
      dir,
    });
    const record: DaemonDiscoveryRecord = {
      v: 1,
      pid: process.pid,
      port: 4170,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4170',
      workspaces: [primaryCwd, busyCwd],
      startupWorkspaces: [primaryCwd, busyCwd],
      primaryWorkspace: primaryCwd,
      startedAt: new Date().toISOString(),
      auth: 'none',
      web: false,
      requireAuth: false,
    };
    tracker.publish(record);

    // Drive the same membership helper the daemon hooks call, so this fixture
    // witnesses the production predicate rather than a private copy of it.
    const syncFromRegistry = (removedWorkspace?: string): boolean =>
      tracker.syncWorkspaces(
        discoveryWorkspaceCwds(registry, removedWorkspace),
        removedWorkspace,
      );

    // Persistence is the route's commit point: hold it open so the registry
    // entry stays `draining`, then fail it so the route rolls the drain back.
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    let persistStarted!: () => void;
    const persistEntered = new Promise<void>((resolve) => {
      persistStarted = resolve;
    });
    const removeByIds = vi.fn(async () => {
      persistStarted();
      await persistGate;
      throw new Error('disk full');
    });

    const app = express();
    app.use(express.json());
    const deps: WorkspaceManagementRouteDeps = {
      workspaceRegistry: registry,
      mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
      safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
      createWorkspaceRuntime: vi.fn(async (cwd: string) => makeRuntime(cwd)),
      workspaceRegistrationStore: {
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
        async runtimeAdded(runtime: WorkspaceRuntime) {
          if (runtime.provenance === 'live-conversation') return;
          syncFromRegistry();
        },
        completeDrain(runtime: WorkspaceRuntime) {
          if (runtime.provenance === 'live-conversation') {
            return { discoveryRecordUpdated: true };
          }
          return {
            discoveryRecordUpdated: syncFromRegistry(runtime.workspaceCwd),
          };
        },
      },
    } as unknown as WorkspaceManagementRouteDeps;
    registerWorkspaceManagementRoutes(app, deps);

    const removal = request(app)
      .delete(`/workspaces/${encodeURIComponent(busy.workspaceId)}`)
      .send({ force: true })
      .then((res) => res);
    await persistEntered;

    expect(
      registry.listEntries().find((entry) => entry.workspaceCwd === busyCwd)
        ?.state,
    ).toBe('draining');

    // An unrelated registration syncs the discovery record mid-drain.
    const added = await request(app)
      .post('/workspaces')
      .send({ cwd: addedCwd, persist: false });
    expect(added.status).toBe(201);

    const midDrain = readDaemonDiscoveries(dir).entries[0]?.record;
    expect(midDrain?.workspaces).toContain(busyCwd);
    expect(midDrain?.workspaces).toContain(addedCwd);

    // Fail persistence before the commit point: the route rolls back the drain.
    releasePersist();
    const removalRes = await removal;
    expect(removalRes.status).toBe(500);
    expect(
      registry.listEntries().find((entry) => entry.workspaceCwd === busyCwd)
        ?.state,
    ).toBe('active');

    const afterRollback = readDaemonDiscoveries(dir).entries[0]?.record;
    expect(afterRollback?.workspaces).toContain(busyCwd);
    expect(afterRollback?.workspaces).toContain(addedCwd);
    expect(afterRollback?.startupWorkspaces).toContain(busyCwd);
  });
});
