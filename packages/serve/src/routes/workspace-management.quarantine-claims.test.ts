/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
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
import * as claims from '../server/worktree-retention-claims.js';
import { registerWorkspaceManagementRoutes } from './workspace-management.js';

describe('managed quarantine retention-claim commit', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-quarantine-claims-')),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps committed claims when dispose fails after generation closure', async () => {
    const makeRuntime = (name: string, primary: boolean) => {
      const target = makeRetentionRepo(root, name);
      const runtime = {
        ...target.runtime,
        primary,
        provenance: primary ? 'existing' : 'live-conversation',
        removable: !primary,
      } as WorkspaceRuntime;
      return { target, runtime };
    };
    const primary = makeRuntime('primary', true);
    const owned = makeRuntime('owned-conversations', false);
    owned.runtime = {
      ...owned.runtime,
      removable: false,
    } as WorkspaceRuntime;
    const retained = await makeRetainedSession(owned.target, {
      slug: 'retained-claim',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([primary.runtime, owned.runtime]);
    const removal = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
      disposeRuntime: vi.fn().mockRejectedValue(new Error('dispose refused')),
    };
    const handle = registerWorkspaceManagementRoutes(express(), {
      workspaceRegistry: registry,
      runtimeRemoval: removal,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });

    const failure = await handle.quarantineOwnedRuntime(owned.runtime).then(
      () => undefined,
      (error: unknown) => error,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      handle.sealAndWait().then(() => 'sealed'),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 1000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    expect(outcome).toBe('sealed');
    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) {
      expect(failure.message).toContain('Failed to quarantine');
      expect(failure.errors.map((error) => (error as Error).message)).toEqual([
        'dispose refused',
      ]);
    }
    expect(
      registry.getManagedEntryByWorkspaceCwd(owned.runtime.workspaceCwd)?.state,
    ).toBe('draining');
    const admin = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    const markers = fs.readdirSync(
      path.join(admin, claims.REMOVED_WORKSPACE_CLAIM_DIR),
    );
    expect(markers).toHaveLength(1);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(admin, claims.REMOVED_WORKSPACE_CLAIM_DIR, markers[0]!),
          'utf8',
        ),
      ),
    ).toMatchObject({ workspaceCwd: owned.runtime.workspaceCwd });
  }, 20_000);

  it('cancels the registry drain when claim capture fails before commit', async () => {
    const makeRuntime = (name: string, primary: boolean) => {
      const target = makeRetentionRepo(root, name);
      const runtime = {
        ...target.runtime,
        primary,
        provenance: primary ? 'existing' : 'live-conversation',
        removable: !primary,
      } as WorkspaceRuntime;
      return { target, runtime };
    };
    const primary = makeRuntime('primary', true);
    const owned = makeRuntime('owned-conversations', false);
    owned.runtime = {
      ...owned.runtime,
      removable: false,
    } as WorkspaceRuntime;
    const retained = await makeRetainedSession(owned.target, {
      slug: 'capture-failure',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([primary.runtime, owned.runtime]);
    const cancelDrain = vi.spyOn(registry, 'cancelDrain');
    const removal = {
      beginDrain: vi.fn(),
      cancelDrain: vi.fn(),
      completeDrain: vi.fn(),
      getActivity: vi.fn(() => ({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })),
      disposeRuntime: vi.fn().mockResolvedValue(undefined),
    };
    const handle = registerWorkspaceManagementRoutes(express(), {
      workspaceRegistry: registry,
      runtimeRemoval: removal,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
    });
    const capture = vi
      .spyOn(claims, 'persistRemovedWorkspaceRetentionClaims')
      .mockImplementationOnce(async () => {
        throw new Error('capture refused');
      });

    const failure = await handle.quarantineOwnedRuntime(owned.runtime).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toBe('capture refused');
    expect(cancelDrain).toHaveBeenCalledOnce();
    expect(
      registry.getManagedEntryByWorkspaceCwd(owned.runtime.workspaceCwd)?.state,
    ).toBe('active');

    const retried = await handle.quarantineOwnedRuntime(owned.runtime).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(retried).toBeUndefined();
    expect(capture).toHaveBeenCalledTimes(2);
    const admin = execFileSync(
      'git',
      ['-C', retained.worktreePath, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8' },
    ).trim();
    expect(
      fs.readdirSync(path.join(admin, claims.REMOVED_WORKSPACE_CLAIM_DIR)),
    ).toHaveLength(1);
  }, 20_000);
});
