/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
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
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import * as claims from '../server/worktree-retention-claims.js';
import { registerWorkspaceManagementRoutes } from './workspace-management.js';

describe('managed quarantine retention-claim rollback', () => {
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

  it('finishes operation lifecycle cleanup when both dispose and rollback fail', async () => {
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
    await makeRetainedSession(owned.target, {
      slug: 'retained-claim',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([primary.runtime, owned.runtime]);

    // Write a real claim before forcing only the rollback operation to fail.
    const writeClaims = claims.persistRemovedWorkspaceRetentionClaims;
    const rollback = vi.fn().mockRejectedValue(new Error('rollback refused'));
    let persisted = false;
    vi.spyOn(
      claims,
      'persistRemovedWorkspaceRetentionClaims',
    ).mockImplementation(async (runtime) => {
      await writeClaims(runtime);
      persisted = true;
      return { rollback };
    });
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
    expect(persisted).toBe(true);
    expect(rollback).toHaveBeenCalledOnce();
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
      expect(failure.errors.map((error) => (error as Error).message)).toEqual(
        expect.arrayContaining(['dispose refused', 'rollback refused']),
      );
      expect(failure.errors).toHaveLength(2);
    }
  }, 20_000);
});
