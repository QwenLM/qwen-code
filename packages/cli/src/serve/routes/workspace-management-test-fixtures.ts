/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import express, { type Request, type Response } from 'express';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementRouteDeps,
  type WorkspaceRuntimeRemovalController,
} from './workspace-management.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// Use the canonical tmpdir so the test path matches what
// realpathSync.native resolves (e.g. /tmp → /private/tmp on macOS).
export const REAL_DIR = realpathSync.native(tmpdir());

export function createMockRegistry(
  runtimes: WorkspaceRuntime[] = [],
): WorkspaceRegistry {
  const byCwd = new Map(runtimes.map((r) => [r.workspaceCwd, r]));
  const byId = new Map(runtimes.map((r) => [r.workspaceId, r]));
  const draining = new Set<WorkspaceRuntime>();
  const add = vi.fn((runtime: WorkspaceRuntime) => {
    runtimes.push(runtime);
    byCwd.set(runtime.workspaceCwd, runtime);
    byId.set(runtime.workspaceId, runtime);
  });
  return {
    primary: runtimes[0]!,
    list: () =>
      Object.freeze(
        runtimes.filter((runtime) => !draining.has(runtime)),
      ) as readonly WorkspaceRuntime[],
    listAllEntries: () =>
      runtimes.map((runtime) => ({
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        displayName: runtime.displayName,
        primary: runtime.primary,
        removable: runtime.removable,
        internal: runtime.provenance === 'live-conversation',
        state: draining.has(runtime) ? 'draining' : 'active',
        current: { runtime },
      })),
    listManaged: () =>
      Object.freeze([...runtimes]) as readonly WorkspaceRuntime[],
    getByWorkspaceCwd: (cwd: string) => {
      const runtime = byCwd.get(cwd);
      return runtime && !draining.has(runtime) ? runtime : undefined;
    },
    getManagedByWorkspaceCwd: (cwd: string) => byCwd.get(cwd),
    getManagedEntryByWorkspaceCwd: (cwd: string) => {
      const runtime = byCwd.get(cwd);
      return runtime
        ? {
            state: draining.has(runtime) ? 'draining' : 'active',
            current: { runtime },
          }
        : undefined;
    },
    getByWorkspaceId: (id: string) => {
      const runtime = byId.get(id);
      return runtime && !draining.has(runtime) ? runtime : undefined;
    },
    getManagedByWorkspaceId: (id: string) => byId.get(id),
    syncRuntimeMetadata: vi.fn((runtime: WorkspaceRuntime) => {
      const current = byCwd.get(runtime.workspaceCwd);
      if (!current || current === runtime) return;
      if (runtime.displayName === undefined) {
        delete current.displayName;
      } else {
        current.displayName = runtime.displayName;
      }
      current.registrationIds = [...(runtime.registrationIds ?? [])];
    }),
    resolveWorkspaceCwd: () => undefined,
    resolveLiveSessionOwner: () => ({ kind: 'not_found' }),
    beginDrain: vi.fn((runtime: WorkspaceRuntime) => {
      if (draining.has(runtime)) return false;
      draining.add(runtime);
      return true;
    }),
    cancelDrain: vi.fn((runtime: WorkspaceRuntime) => draining.delete(runtime)),
    commitDrain: vi.fn(),
    completeDrain: vi.fn((runtime: WorkspaceRuntime) => {
      draining.delete(runtime);
      const index = runtimes.indexOf(runtime);
      if (index < 0) return false;
      runtimes.splice(index, 1);
      byCwd.delete(runtime.workspaceCwd);
      byId.delete(runtime.workspaceId);
      return true;
    }),
    add,
  } as unknown as WorkspaceRegistry;
}

export function makeRuntime(
  cwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id-${cwd}`,
    workspaceCwd: cwd,
    primary: false,
    trusted: true,
    removable: true,
    bridge: {
      sessionCount: 0,
      activePromptCount: 0,
      shutdown: vi.fn().mockResolvedValue(undefined),
      killAllSync: vi.fn(),
    },
    ...overrides,
  } as unknown as WorkspaceRuntime;
}

export function createApp(overrides?: Partial<WorkspaceManagementRouteDeps>) {
  const app = express();
  app.use(express.json());
  const deps: WorkspaceManagementRouteDeps = {
    workspaceRegistry: createMockRegistry([makeRuntime(REAL_DIR)]),
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
    createWorkspaceRuntime: vi
      .fn()
      .mockImplementation((cwd: string) => Promise.resolve(makeRuntime(cwd))),
    ...overrides,
  };
  const handle = registerWorkspaceManagementRoutes(app, deps);
  return { app, deps, handle };
}

export function createRemovalController(
  pendingSessionStarts = 0,
): WorkspaceRuntimeRemovalController {
  return {
    beginDrain: vi.fn(),
    cancelDrain: vi.fn(),
    completeDrain: vi.fn(),
    getActivity: vi.fn(() => ({
      pendingSessionStarts,
      channelWorkers: 0,
      voiceSessions: 0,
    })),
    disposeRuntime: vi.fn().mockResolvedValue(undefined),
  };
}
