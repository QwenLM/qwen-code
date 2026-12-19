/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worktree registration containment guards checkout registrations against a
 * concurrent checkout removal. The daemon-owned Conversations root is not a
 * checkout, so it must not inherit that gate; every other owned provenance
 * keeps the full refusal.
 */

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceManagementRoutes } from './workspace-management.js';

vi.mock('../server/worktree-retention-claims.js', () => ({
  persistRemovedWorkspaceRetentionClaims: vi.fn(async () => ({
    rollback: vi.fn().mockResolvedValue(undefined),
  })),
  clearRemovedWorkspaceRetentionClaimsForWorkspace: vi.fn(async () => {}),
}));

function makeRuntime(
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

describe('owned runtime publication containment scope', () => {
  let root: string;
  let primaryCwd: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-owned-containment-')),
    );
    primaryCwd = path.join(root, 'primary');
    fs.mkdirSync(primaryCwd);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createHandle(runtime: WorkspaceRuntime) {
    const registry = createWorkspaceRegistry([
      makeRuntime(primaryCwd, { primary: true }),
    ]);
    const app = express();
    app.use(express.json());
    const handle = registerWorkspaceManagementRoutes(app, {
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval: {
        beginDrain: vi.fn(),
        cancelDrain: vi.fn(),
        completeDrain: vi.fn(),
        getActivity: vi.fn(() => ({
          pendingSessionStarts: 0,
          channelWorkers: 0,
          voiceSessions: 0,
        })),
        disposeRuntime: vi.fn().mockResolvedValue(undefined),
      },
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    return { handle, registry };
  }

  it('publishes the virtual Conversations root without a checkout on disk', async () => {
    const virtualRoot = path.join(root, 'conversations');
    const runtime = makeRuntime(virtualRoot, {
      provenance: 'live-conversation',
      removable: false,
    });
    const { handle, registry } = createHandle(runtime);
    expect(fs.existsSync(virtualRoot)).toBe(false);

    await expect(
      handle.publishOwnedRuntime(
        virtualRoot,
        'live-conversation',
        () => undefined,
      ),
    ).resolves.toBe(runtime);
    expect(registry.getManagedByWorkspaceCwd(virtualRoot)).toBe(runtime);
  });

  it('still refuses a vanished directory for a non-Live owned provenance', async () => {
    const vanished = path.join(root, 'scratch-vanished');
    const runtime = makeRuntime(vanished, { provenance: 'managed-scratch' });
    const { handle, registry } = createHandle(runtime);

    await expect(
      handle.publishOwnedRuntime(vanished, 'managed-scratch', () => undefined),
    ).rejects.toThrow('workspace directory vanished before registration');
    expect(registry.getManagedByWorkspaceCwd(vanished)).toBeUndefined();
  });

  it('publishes a present directory for a non-Live owned provenance', async () => {
    const present = path.join(root, 'scratch-present');
    fs.mkdirSync(present);
    const runtime = makeRuntime(present, { provenance: 'managed-scratch' });
    const { handle, registry } = createHandle(runtime);

    await expect(
      handle.publishOwnedRuntime(present, 'managed-scratch', () => undefined),
    ).resolves.toBe(runtime);
    expect(registry.getManagedByWorkspaceCwd(present)).toBe(runtime);
  });
});
