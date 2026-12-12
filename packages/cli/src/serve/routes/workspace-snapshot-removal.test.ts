/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  createApp,
  createMockRegistry,
  createRemovalController,
  makeRuntime,
} from './workspace-management-test-fixtures.js';

const historyFault = vi.hoisted(() => ({ fail: false }));

vi.mock('../workspace-runtime-storage.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workspace-runtime-storage.js')>();
  const withWorkspaceSnapshotConsumerMutation: typeof actual.withWorkspaceSnapshotConsumerMutation =
    async (...args) => {
      if (historyFault.fail) {
        historyFault.fail = false;
        throw new Error('injected consumer history write failure');
      }
      return actual.withWorkspaceSnapshotConsumerMutation(...args);
    };
  return { ...actual, withWorkspaceSnapshotConsumerMutation };
});

afterEach(() => {
  historyFault.fail = false;
  vi.restoreAllMocks();
});

describe('workspace removal after consumer history write failure', () => {
  it('retries quarantine only after a disposed runtime has recorded its consumers', async () => {
    const runtime = makeRuntime('/owned-live', {
      provenance: 'live-conversation',
      removable: false,
    });
    const registry = createMockRegistry([runtime]);
    const runtimeRemoval = createRemovalController();
    const onWorkspaceRemoved = vi.fn();
    const { handle } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      onWorkspaceRemoved,
    });
    historyFault.fail = true;

    await expect(handle.quarantineOwnedRuntime(runtime)).rejects.toThrow(
      'Failed to quarantine the Conversations runtime',
    );
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    expect(runtimeRemoval.completeDrain).not.toHaveBeenCalled();
    expect(registry.completeDrain).not.toHaveBeenCalled();
    expect(onWorkspaceRemoved).not.toHaveBeenCalled();
    expect(registry.getManagedByWorkspaceId(runtime.workspaceId)).toBe(runtime);

    await expect(
      handle.quarantineOwnedRuntime(runtime),
    ).resolves.toBeUndefined();

    expect(registry.beginDrain).toHaveBeenLastCalledWith(runtime);
    expect(registry.beginDrain).toHaveReturnedWith(false);
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
    expect(registry.completeDrain).toHaveBeenCalledOnce();
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(runtime.workspaceCwd);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });

  it('retries a committed workspace deletion without returning a false success', async () => {
    const runtime = makeRuntime('/owned-delete');
    const registry = createMockRegistry([runtime]);
    const runtimeRemoval = createRemovalController();
    const removeByIds = vi.fn().mockResolvedValue(1);
    const onWorkspaceRemoved = vi.fn();
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      onWorkspaceRemoved,
      workspaceRegistrationStore: {
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
    });
    historyFault.fail = true;
    const path = `/workspaces/${encodeURIComponent(runtime.workspaceId)}`;

    const first = await request(app).delete(path).send({ force: true });

    expect(first.status).toBe(500);
    expect(first.body.code).toBe('workspace_runtime_removal_failed');
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    expect(runtimeRemoval.completeDrain).not.toHaveBeenCalled();
    expect(registry.completeDrain).not.toHaveBeenCalled();
    expect(onWorkspaceRemoved).not.toHaveBeenCalled();
    expect(registry.getManagedByWorkspaceId(runtime.workspaceId)).toBe(runtime);

    const second = await request(app).delete(path).send({ force: true });

    expect(second.status).toBe(200);
    expect(second.body.removed).toBe(true);
    expect(removeByIds).toHaveBeenCalledOnce();
    expect(registry.beginDrain).toHaveBeenCalledOnce();
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledTimes(2);
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledOnce();
    expect(registry.completeDrain).toHaveBeenCalledOnce();
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(runtime.workspaceCwd);
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });
});
