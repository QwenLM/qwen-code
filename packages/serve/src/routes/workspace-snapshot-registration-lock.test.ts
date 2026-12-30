/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from '../workspace-registry.js';
import { withWorkspaceSnapshotConsumers } from '../workspace-runtime-storage.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import { acquireWorktreeOwnershipOp } from '../server/worktree-ownership-op.js';
import { createApp } from './workspace-management-test-fixtures.js';

const ownershipWitness = vi.hoisted(() => ({
  key: undefined as string | undefined,
  notify: undefined as (() => void) | undefined,
}));

vi.mock('../server/worktree-ownership-op.js', async (original) => {
  const actual =
    await original<typeof import('../server/worktree-ownership-op.js')>();
  return {
    ...actual,
    acquireWorktreeOwnershipOp: (key: string) => {
      const pending = actual.acquireWorktreeOwnershipOp(key);
      if (key === ownershipWitness.key) ownershipWitness.notify?.();
      return pending;
    },
  };
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('lets cleanup complete membership while nested registration waits for ownership', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-nested-registration-lock-'),
  );
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const retained = await makeRetainedSession(primary, {
    slug: 'containing-checkout',
    dirty: true,
  });
  let nested = path.join(retained.worktreePath, 'packages', 'inner');
  fs.mkdirSync(nested, { recursive: true });
  nested = fs.realpathSync(nested);
  const runtime = {
    ...primary.runtime,
    workspaceId: 'nested-runtime',
    workspaceCwd: nested,
    primary: false,
    sessionRuntimeBaseDir: path.join(root, 'nested-runtime-storage'),
    generationGuard: createWorkspaceGenerationGuard(),
  };
  const managing = makeRetentionRepo(root, 'registry-primary');
  const registry = createWorkspaceRegistry([
    { ...managing.runtime, primary: true },
  ]);
  const { app } = createApp({
    workspaceRegistry: registry,
    workspaceRegistrationStore: new WorkspaceRegistrationStore(
      managing.repo,
      path.join(managing.home, '.qwen'),
    ),
    createWorkspaceRuntime: async () => runtime,
  });
  const ownershipKey = fs.realpathSync(retained.worktreePath);
  const releaseOwnership = await acquireWorktreeOwnershipOp(ownershipKey);
  let pending: Promise<{ status: number; body: unknown }> | undefined;
  let cleanup: Promise<unknown> | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const ownershipQueued = new Promise<void>((resolve) => {
      ownershipWitness.notify = resolve;
    });
    ownershipWitness.key = ownershipKey;
    pending = (async () =>
      request(app).post('/workspaces').send({
        cwd: nested,
        persist: false,
      }))();
    await ownershipQueued;
    cleanup = withWorkspaceSnapshotConsumers(
      registry,
      primary.repo,
      async () => undefined,
    );
    const membershipCompleted = await Promise.race([
      cleanup.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), 5000);
      }),
    ]);
    expect(membershipCompleted).toBe(true);

    releaseOwnership();
    const response = await pending;
    expect(response.status).toBe(201);
    expect(registry.getByWorkspaceCwd(nested)).toBe(runtime);
  } finally {
    ownershipWitness.notify = undefined;
    ownershipWitness.key = undefined;
    if (timeout) clearTimeout(timeout);
    releaseOwnership();
    await cleanup?.catch(() => undefined);
    await pending?.catch(() => undefined);
  }
});
