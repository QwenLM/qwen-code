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
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { readWorkspaceSnapshotConsumerHistoryCompleteness } from '../workspace-runtime-storage.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  createApp,
  createRemovalController,
} from './workspace-management-test-fixtures.js';
import { makeRetentionRepo } from '../../test-utils/worktree-session-retention-fixtures.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('finishes disposal while reporting a failed consumer-history write', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-disposal-history-'));
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const secondaryRuntime = {
    ...makeRetentionRepo(root, 'disposed-secondary').runtime,
    provenance: 'live-conversation' as const,
    removable: false,
  };
  const registry = createWorkspaceRegistry([
    { ...primary.runtime, primary: true },
    secondaryRuntime,
  ]);
  const registryDrain = vi.spyOn(registry, 'completeDrain');
  const runtimeRemoval = createRemovalController();
  const onWorkspaceRemoved = vi.fn();
  const { handle } = createApp({
    workspaceRegistry: registry,
    runtimeRemoval,
    onWorkspaceRemoved,
  });
  vi.spyOn(
    WorkspaceRegistrationStore.prototype,
    'recordSnapshotConsumerDirectories',
  ).mockRejectedValue(new Error('injected store write failure'));

  await expect(handle.quarantineOwnedRuntime(secondaryRuntime)).rejects.toThrow(
    'Failed to quarantine the Conversations runtime',
  );

  expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
  expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
  expect(registryDrain).toHaveBeenCalledOnce();
  expect(onWorkspaceRemoved).toHaveBeenCalledWith(
    secondaryRuntime.workspaceCwd,
  );
  expect(
    registry.getManagedByWorkspaceId(secondaryRuntime.workspaceId),
  ).toBeUndefined();

  const history = await new WorkspaceRegistrationStore(
    primary.repo,
    path.join(primary.home, '.qwen'),
  ).readSnapshotConsumerHistory();
  expect(history.complete).toBe(false);
});

it('finalizes a committed removal after a real consumer-history write failure', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-committed-removal-history-'),
  );
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const secondaryRuntime = makeRetentionRepo(root, 'removed-secondary').runtime;
  const registry = createWorkspaceRegistry([
    { ...primary.runtime, primary: true },
    secondaryRuntime,
  ]);
  const registryDrain = vi.spyOn(registry, 'completeDrain');
  const runtimeRemoval = createRemovalController();
  const onWorkspaceRemoved = vi.fn();
  const store = new WorkspaceRegistrationStore(
    primary.repo,
    path.join(primary.home, '.qwen'),
  );
  const { app } = createApp({
    workspaceRegistry: registry,
    runtimeRemoval,
    onWorkspaceRemoved,
    workspaceRegistrationStore: store,
  });
  vi.spyOn(
    WorkspaceRegistrationStore.prototype,
    'recordSnapshotConsumerDirectories',
  ).mockRejectedValueOnce(new Error('injected committed history failure'));

  const response = await request(app)
    .delete(`/workspaces/${encodeURIComponent(secondaryRuntime.workspaceId)}`)
    .send({ force: true });

  expect(response.status).toBe(500);
  expect(response.body.code).toBe('workspace_runtime_removal_failed');
  expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
  expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
  expect(registryDrain).toHaveBeenCalledOnce();
  expect(onWorkspaceRemoved).toHaveBeenCalledWith(
    secondaryRuntime.workspaceCwd,
  );
  expect(
    registry.getManagedByWorkspaceId(secondaryRuntime.workspaceId),
  ).toBeUndefined();
  expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
});

it('keeps a registered runtime alive when consumer-history persistence fails', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-registration-history-'),
  );
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const candidate = makeRetentionRepo(root, 'added-secondary');
  const registry = createWorkspaceRegistry([
    { ...primary.runtime, primary: true },
  ]);
  const runtimeRemoval = createRemovalController();
  const store = new WorkspaceRegistrationStore(
    primary.repo,
    path.join(primary.home, '.qwen'),
  );
  let admitted: WorkspaceRuntime | undefined;
  const { app } = createApp({
    workspaceRegistry: registry,
    runtimeRemoval,
    workspaceRegistrationStore: store,
    createWorkspaceRuntime: vi.fn(async () => {
      admitted = candidate.runtime;
      return candidate.runtime;
    }),
  });
  vi.spyOn(
    WorkspaceRegistrationStore.prototype,
    'recordSnapshotConsumerDirectories',
  ).mockRejectedValueOnce(new Error('injected registration history failure'));

  const response = await request(app)
    .post('/workspaces')
    .send({ cwd: candidate.repo, persist: false });

  expect(response.status).toBe(201);
  expect(admitted).toBe(candidate.runtime);
  expect(registry.getByWorkspaceId(candidate.runtime.workspaceId)).toBe(
    candidate.runtime,
  );
  expect(runtimeRemoval.disposeRuntime).not.toHaveBeenCalled();
  expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  expect(
    await readWorkspaceSnapshotConsumerHistoryCompleteness(
      registry,
      candidate.repo,
    ),
  ).toBe(false);
});
