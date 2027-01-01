/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ChannelWorkerGroup,
  ChannelWorkerGroupSnapshot,
} from './channel-worker-group.js';
import { createChannelWorkerManager } from './channel-worker-manager.js';
import type { ChannelWorkspaceGroup } from './channel-workspace-grouping.js';
import type { ServeChannelSelection } from './types.js';

// Topic sibling of channel-worker-manager.test.ts for the deferred boot
// restore: in-lane lease release, rollback recoverability and shutdown that
// latches while an initial selection is still starting.

const PRIMARY = '/ws/primary';

function workspaceGroups(
  selection: ServeChannelSelection,
): ChannelWorkspaceGroup[] {
  return [{ workspaceCwd: PRIMARY, selection }];
}

function workerSnapshot(): ChannelWorkerGroupSnapshot {
  return {
    enabled: true,
    state: 'running',
    channels: ['telegram'],
    requestedChannels: ['telegram'],
    workspaceId: 'primary',
    workspaceCwd: PRIMARY,
    primary: true,
  };
}

function fakeGroup(
  overrides: Partial<ChannelWorkerGroup> = {},
): ChannelWorkerGroup {
  const snapshots = [workerSnapshot()];
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    reconcile: vi.fn(async () => ({ changed: true, workers: snapshots })),
    isHealthy: vi.fn(() =>
      snapshots.every((worker) => worker.state === 'running'),
    ),
    killAllSync: vi.fn(),
    snapshots: vi.fn(() => snapshots),
    primarySnapshot: vi.fn(() => snapshots[0]!),
    beginWorkspaceDrain: vi.fn(),
    cancelWorkspaceDrain: vi.fn(),
    workspaceActivity: vi.fn(() => 0),
    removeWorkspace: vi.fn(async () => {}),
    restoreWorkspace: vi.fn(async () => {}),
    deliverChannelMessage: vi.fn(async () => ({ delivered: true as const })),
    enqueueWebhookTask: vi.fn(async () => ({ accepted: true as const })),
    ...overrides,
  };
}

function setup(group = fakeGroup(), initialLeaseReserved = false) {
  const reserveLease = vi.fn();
  const releaseLease = vi.fn();
  const onCommittedSelection = vi.fn();
  const onStateChange = vi.fn();
  const resolveGroups = vi.fn(async (selection: ServeChannelSelection) =>
    workspaceGroups(selection),
  );
  const createGroup = vi.fn(() => group);
  const manager = createChannelWorkerManager({
    resolveGroups,
    createGroup,
    reserveLease,
    releaseLease,
    initialLeaseReserved,
    onCommittedSelection,
    onStateChange,
  });
  return {
    manager,
    group,
    reserveLease,
    releaseLease,
    resolveGroups,
    createGroup,
    onCommittedSelection,
    onStateChange,
  };
}

describe('createChannelWorkerManager deferred boot restore', () => {
  it('releases the pre-reserved lease atomically inside the lane when startInitial fails with releaseLeaseOnFailure', async () => {
    let failInitial!: (err: Error) => void;
    const initialGroup = fakeGroup({
      start: vi.fn(
        () =>
          new Promise<void>((_, reject) => {
            failInitial = reject;
          }),
      ),
    });
    const replacementGroup = fakeGroup();
    const events: string[] = [];
    const test = setup(initialGroup, true);
    test.createGroup
      .mockReset()
      .mockImplementationOnce(() => {
        events.push('create-initial');
        return initialGroup;
      })
      .mockImplementationOnce(() => {
        events.push('create-replacement');
        return replacementGroup;
      });
    test.releaseLease.mockImplementation(() => {
      events.push('release-lease');
    });
    test.reserveLease.mockImplementation(() => {
      events.push('reserve-lease');
    });

    const initial = test.manager.startInitial(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    await vi.waitFor(() => expect(initialGroup.start).toHaveBeenCalledTimes(1));
    const replacement = test.manager.setSelection({
      mode: 'names',
      names: ['feishu'],
    });
    failInitial(new Error('telegram gateway down'));

    await expect(initial).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
    });
    await expect(replacement).resolves.toMatchObject({
      changed: true,
      created: true,
    });

    expect(events).toEqual([
      'create-initial',
      'release-lease',
      'reserve-lease',
      'create-replacement',
    ]);
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: { mode: 'names', names: ['feishu'] },
      transition: 'idle',
    });
  });

  it('stays recoverable when the rollback lease release throws after a stopped candidate', async () => {
    // `stop()` succeeded, so the candidate is definitively stopped and
    // `reconcile()` would hard-reject it forever. Retaining it because the
    // lease release threw would wedge every later control mutation.
    const stoppedGroup = fakeGroup({
      start: vi.fn().mockRejectedValue(new Error('telegram gateway down')),
    });
    const replacementGroup = fakeGroup();
    const test = setup(stoppedGroup, true);
    test.releaseLease.mockImplementationOnce(() => {
      throw new Error('Failed to release the channel service lease.');
    });
    test.createGroup
      .mockReset()
      .mockImplementationOnce(() => stoppedGroup)
      .mockImplementationOnce(() => replacementGroup);

    await expect(
      test.manager.startInitial(
        { mode: 'names', names: ['telegram'] },
        { releaseLeaseOnFailure: true },
      ),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: false,
      rollbackError: 'Failed to release the channel service lease.',
    });
    expect(stoppedGroup.stop).toHaveBeenCalledTimes(1);

    // The next operator mutation must succeed rather than reconcile a group
    // that already ran stop().
    await expect(
      test.manager.setSelection({ mode: 'names', names: ['feishu'] }),
    ).resolves.toMatchObject({ changed: true });
    expect(replacementGroup.start).toHaveBeenCalledTimes(1);
    expect(stoppedGroup.reconcile).not.toHaveBeenCalled();
    expect(test.manager.state()).toMatchObject({
      enabled: true,
      selection: { mode: 'names', names: ['feishu'] },
      transition: 'idle',
    });
  });

  it('releases the pre-reserved lease when resolveGroups fails during startInitial with releaseLeaseOnFailure', async () => {
    const test = setup(undefined, true);
    test.resolveGroups.mockRejectedValueOnce(new Error('resolve boom'));

    await expect(
      test.manager.startInitial(
        { mode: 'names', names: ['telegram'] },
        { releaseLeaseOnFailure: true },
      ),
    ).rejects.toThrow('resolve boom');

    expect(test.releaseLease).toHaveBeenCalledTimes(1);
    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      transition: 'idle',
    });
  });

  it('releases the pre-reserved lease when group construction fails during startInitial', async () => {
    const test = setup(undefined, true);
    test.createGroup.mockImplementationOnce(() => {
      throw new Error('group construction boom');
    });

    await expect(
      test.manager.startInitial(
        { mode: 'names', names: ['telegram'] },
        { releaseLeaseOnFailure: true },
      ),
    ).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
      rolledBack: true,
    });

    expect(test.releaseLease).toHaveBeenCalledTimes(1);
    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      transition: 'idle',
    });
  });

  it('interrupts an in-flight startInitial immediately on shutdown without committing', async () => {
    let rejectStart!: (err: Error) => void;
    const group = fakeGroup({
      start: vi.fn(
        () =>
          new Promise<void>((_, reject) => {
            rejectStart = reject;
          }),
      ),
      stop: vi.fn(async () => {
        rejectStart(new Error('Channel worker group stopped during startup.'));
      }),
    });
    const test = setup(group);

    const initial = test.manager.startInitial(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    await vi.waitFor(() => expect(group.start).toHaveBeenCalledTimes(1));

    const shutdown = test.manager.shutdown();
    await expect(initial).rejects.toMatchObject({
      code: 'channel_worker_start_failed',
    });
    await shutdown;

    expect(group.stop).toHaveBeenCalled();
    expect(test.releaseLease).toHaveBeenCalledTimes(1);
    expect(test.onCommittedSelection).not.toHaveBeenCalledWith(
      { mode: 'names', names: ['telegram'] },
      expect.anything(),
    );
    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      transition: 'idle',
    });
  });

  it('aborts a startInitial whose start() resolves after shutdown latched', async () => {
    let finishStart!: () => void;
    const group = fakeGroup({
      start: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishStart = resolve;
          }),
      ),
    });
    const test = setup(group, true);

    const initial = test.manager.startInitial(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    await vi.waitFor(() => expect(group.start).toHaveBeenCalledTimes(1));

    // Shutdown latches while start() is still pending, then start() succeeds:
    // the post-start draining guard must still refuse to commit.
    const shutdown = test.manager.shutdown();
    finishStart();

    // Cleanup succeeded, so the draining code is preserved rather than wrapped.
    await expect(initial).rejects.toMatchObject({ code: 'daemon_draining' });
    await shutdown;
    expect(test.onCommittedSelection).not.toHaveBeenCalledWith(
      { mode: 'names', names: ['telegram'] },
      expect.anything(),
    );
    expect(test.manager.state()).toMatchObject({
      enabled: false,
      selection: null,
      transition: 'idle',
    });
  });

  it('keeps the draining code when the in-lane lease release throws', async () => {
    let rejectOccupying!: (err: Error) => void;
    const test = setup(undefined, true);
    test.releaseLease.mockImplementation(() => {
      throw new Error('Failed to release the channel service lease.');
    });
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOccupying = reject;
        }),
    );

    // Occupy the lane so `startInitial` passes its synchronous pre-check but
    // runs its queued body only after shutdown has latched `draining`.
    const occupying = test.manager.setSelection({
      mode: 'names',
      names: ['telegram'],
    });
    await vi.waitFor(() => expect(test.resolveGroups).toHaveBeenCalledTimes(1));
    const initial = test.manager.startInitial(
      { mode: 'names', names: ['feishu'] },
      { releaseLeaseOnFailure: true },
    );
    const shutdown = test.manager.shutdown();
    rejectOccupying(new Error('occupying selection failed'));

    await expect(occupying).rejects.toThrow();
    // The route maps `daemon_draining` to 503; a bare throwing release() would
    // replace it with a codeless lease error and answer 500 for a shutdown.
    await expect(initial).rejects.toMatchObject({ code: 'daemon_draining' });
    await expect(shutdown).rejects.toThrow(
      'Failed to release the channel service lease.',
    );
    expect(test.createGroup).not.toHaveBeenCalled();
  });

  it('aborts startInitial during resolveGroups once shutdown latches', async () => {
    let releaseGroups!: () => void;
    const test = setup(undefined, true);
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGroups = () =>
            resolve(workspaceGroups({ mode: 'names', names: ['telegram'] }));
        }),
    );

    const initial = test.manager.startInitial(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    await vi.waitFor(() => expect(test.resolveGroups).toHaveBeenCalledTimes(1));
    const shutdown = test.manager.shutdown();
    releaseGroups();

    await expect(initial).rejects.toMatchObject({ code: 'daemon_draining' });
    await shutdown;
    expect(test.createGroup).not.toHaveBeenCalled();
    expect(test.releaseLease).toHaveBeenCalledTimes(1);
  });

  it('keeps daemon_draining when resolveGroups aborts on shutdown and lease release throws', async () => {
    let releaseGroups!: () => void;
    const test = setup(undefined, true);
    test.releaseLease.mockImplementation(() => {
      throw new Error('Failed to release the channel service lease.');
    });
    test.resolveGroups.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseGroups = () =>
            resolve(workspaceGroups({ mode: 'names', names: ['telegram'] }));
        }),
    );

    const initial = test.manager.startInitial(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    await vi.waitFor(() => expect(test.resolveGroups).toHaveBeenCalledTimes(1));
    const shutdown = test.manager.shutdown();
    releaseGroups();

    await expect(initial).rejects.toMatchObject({ code: 'daemon_draining' });
    await expect(shutdown).rejects.toThrow(
      'Failed to release the channel service lease.',
    );
    expect(test.createGroup).not.toHaveBeenCalled();
  });
});
