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
import {
  readWorkspaceSnapshotConsumerHistoryCompleteness,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  createApp,
  createRemovalController,
} from './workspace-management-test-fixtures.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';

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
  await withWorkspaceSnapshotConsumerMutation(
    registry,
    primary.runtime,
    undefined,
    () => undefined,
  );
  expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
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

  const retry = await request(app)
    .delete(
      `/workspaces/${encodeURIComponent(`${secondaryRuntime.workspaceCwd}/`)}`,
    )
    .send({ force: true });

  expect(retry.status).toBe(200);
  expect(retry.body.removed).toBe(true);
  expect(retry.body.completed).toBeUndefined();
  expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledTimes(2);
  expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
  expect(registryDrain).toHaveBeenCalledOnce();
  expect(onWorkspaceRemoved).toHaveBeenCalledOnce();
  expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  await withWorkspaceSnapshotConsumers(
    registry,
    primary.repo,
    async (directories, canUnanchor, repositoryState) => {
      expect(directories).toBeUndefined();
      expect(canUnanchor()).toBe(false);
      expect(repositoryState).toBe('unknown');
    },
  );
});

it('removes a re-registered runtime by path instead of replaying the old committed context', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-committed-removal-reregister-'),
  );
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const oldRuntime = makeRetentionRepo(root, 'reregistered-secondary').runtime;
  const replacement: WorkspaceRuntime = { ...oldRuntime };
  const registry = createWorkspaceRegistry([
    { ...primary.runtime, primary: true },
    oldRuntime,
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
    createWorkspaceRuntime: vi.fn(async () => replacement),
  });
  vi.spyOn(
    WorkspaceRegistrationStore.prototype,
    'recordSnapshotConsumerDirectories',
  ).mockRejectedValueOnce(new Error('injected committed history failure'));

  const first = await request(app)
    .delete(`/workspaces/${encodeURIComponent(oldRuntime.workspaceId)}`)
    .send({ force: true });
  expect(first.status).toBe(500);
  expect(registry.getManagedByWorkspaceId(oldRuntime.workspaceId)).toBe(
    undefined,
  );

  const readded = await request(app)
    .post('/workspaces')
    .send({ cwd: oldRuntime.workspaceCwd, persist: false });
  expect(readded.status).toBe(201);
  expect(registry.getManagedByWorkspaceId(replacement.workspaceId)).toBe(
    replacement,
  );

  const removed = await request(app)
    .delete(`/workspaces/${encodeURIComponent(`${oldRuntime.workspaceCwd}/`)}`)
    .send({ force: true });
  expect(removed.status).toBe(200);
  expect(removed.body.removed).toBe(true);
  expect(registry.getManagedByWorkspaceId(replacement.workspaceId)).toBe(
    undefined,
  );
  expect(registryDrain).toHaveBeenCalledTimes(2);
  expect(onWorkspaceRemoved).toHaveBeenCalledTimes(2);
});

it('rejects PATCH for a runtime whose removal already committed but has not drained', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-committed-removal-patch-'),
  );
  roots.push(root);
  const primary = makeRetentionRepo(root, 'primary');
  const runtime = makeRetentionRepo(root, 'draining-secondary').runtime;
  const registry = createWorkspaceRegistry([
    { ...primary.runtime, primary: true },
    runtime,
  ]);
  const runtimeRemoval = createRemovalController();
  vi.spyOn(runtimeRemoval, 'disposeRuntime').mockRejectedValueOnce(
    new Error('injected dispose failure'),
  );
  const { app } = createApp({
    workspaceRegistry: registry,
    runtimeRemoval,
  });

  const failedDelete = await request(app)
    .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
    .send({ force: true });
  expect(failedDelete.status).toBe(500);
  expect(registry.getManagedByWorkspaceId(runtime.workspaceId)).toBe(runtime);

  const patch = await request(app)
    .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
    .send({ displayName: 'must-not-update' });
  expect(patch.status).toBe(409);
  expect(patch.body.code).toBe('workspace_removal_in_progress');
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
