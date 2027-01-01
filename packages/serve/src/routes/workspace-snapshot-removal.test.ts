/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { withWorkspaceSnapshotConsumerMutation } from '../workspace-runtime-storage.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  createApp,
  createRemovalController,
} from './workspace-management-test-fixtures.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

async function setupStoreWithCompleteHistory(
  registry: ReturnType<typeof createWorkspaceRegistry>,
  primary: ReturnType<typeof makeRetentionRepo>,
): Promise<WorkspaceRegistrationStore> {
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
  expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
  return store;
}

describe('workspace removal after consumer history write failure', () => {
  it('finishes quarantine removal while reporting a consumer-history write failure', async () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-removal-quarantine-')),
    );
    tempDirs.push(root);
    const primary = makeRetentionRepo(root, 'primary');
    const secondary = makeRetentionRepo(root, 'owned-conversations');
    const runtime = {
      ...secondary.runtime,
      provenance: 'live-conversation' as const,
      removable: false,
    };
    const registry = createWorkspaceRegistry([
      { ...primary.runtime, primary: true },
      runtime,
    ]);
    const store = await setupStoreWithCompleteHistory(registry, primary);
    const runtimeRemoval = createRemovalController();
    const onWorkspaceRemoved = vi.fn();
    const registryDrain = vi.spyOn(registry, 'completeDrain');
    const { handle } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      onWorkspaceRemoved,
      workspaceRegistrationStore: store,
    });
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'recordSnapshotConsumerDirectories',
    ).mockRejectedValueOnce(new Error('injected store write failure'));

    await expect(handle.quarantineOwnedRuntime(runtime)).rejects.toThrow(
      'Failed to quarantine the Conversations runtime',
    );

    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
    expect(registryDrain).toHaveBeenCalledOnce();
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(runtime.workspaceCwd);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  });

  it('finishes a committed deletion and reports the store failure on retry', async () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-removal-delete-')),
    );
    tempDirs.push(root);
    const primary = makeRetentionRepo(root, 'primary');
    const secondary = makeRetentionRepo(root, 'removed-workspace');
    const registry = createWorkspaceRegistry([
      { ...primary.runtime, primary: true },
      secondary.runtime,
    ]);
    const store = await setupStoreWithCompleteHistory(registry, primary);
    await store.add(secondary.repo);
    const runtimeRemoval = createRemovalController();
    const onWorkspaceRemoved = vi.fn();
    const registryDrain = vi.spyOn(registry, 'completeDrain');
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      onWorkspaceRemoved,
      workspaceRegistrationStore: store,
    });
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'recordSnapshotConsumerDirectories',
    ).mockRejectedValueOnce(new Error('injected store write failure'));
    const removalPath = `/workspaces/${encodeURIComponent(secondary.runtime.workspaceId)}`;

    const first = await request(app).delete(removalPath).send({ force: true });

    expect(first.status).toBe(500);
    expect(first.body.code).toBe('workspace_runtime_removal_failed');
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
    expect(registryDrain).toHaveBeenCalledOnce();
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(
      secondary.runtime.workspaceCwd,
    );
    expect(
      registry.getManagedByWorkspaceId(secondary.runtime.workspaceId),
    ).toBeUndefined();
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);

    const second = await request(app).delete(removalPath).send({ force: true });

    expect(second.status).toBe(200);
    expect(second.body.removed).toBe(true);
    expect(second.body.completed).toBeUndefined();
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledTimes(2);
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
    expect(registryDrain).toHaveBeenCalledOnce();
    expect(onWorkspaceRemoved).toHaveBeenCalledOnce();
    expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);
  });

  it('does not promote a runtime whose committed removal still needs finalization', async () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-removal-promotion-')),
    );
    tempDirs.push(root);
    const primary = makeRetentionRepo(root, 'primary');
    const secondary = makeRetentionRepo(root, 'committed-removal');
    const runtime = secondary.runtime;
    const registry = createWorkspaceRegistry([
      { ...primary.runtime, primary: true },
      runtime,
    ]);
    const store = await setupStoreWithCompleteHistory(registry, primary);
    await store.add(runtime.workspaceCwd);
    const runtimeRemoval = createRemovalController();
    const createWorkspaceRuntime = vi.fn(async () => runtime);
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      workspaceRegistrationStore: store,
      createWorkspaceRuntime,
    });
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'recordSnapshotConsumerDirectories',
    ).mockRejectedValueOnce(new Error('injected store write failure'));
    const removalPath = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;
    const remove = () => request(app).delete(removalPath).send({ force: true });
    const promote = () =>
      request(app)
        .post('/workspaces')
        .send({ cwd: runtime.workspaceCwd, persist: true });

    expect((await remove()).status).toBe(500);
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();

    const promotion = await promote();
    expect(promotion.status).toBe(409);
    expect(promotion.body.code).toBe('workspace_removal_in_progress');
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();

    const retry = await remove();
    expect(retry.status).toBe(200);
    expect(retry.body.persistedRegistrationRemoved).toBe(true);
    expect(retry.body.completed).toBeUndefined();
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });
});
