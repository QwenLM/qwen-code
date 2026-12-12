/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildBootChannelRestoreFailures,
  buildLateChannelRestoreFailures,
  buildPendingChannelWorkerControl,
  buildPendingChannelWorkerSnapshot,
  buildPendingChannelWorkerSnapshots,
  createBackgroundChannelStarter,
  handleBackgroundChannelStartupFailure,
  projectPendingChannelWorkerSnapshots,
} from './channel-startup.js';
import type { ChannelWorkerManager } from './channel-worker-manager.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

describe('channel-startup helpers', () => {
  it('builds starting snapshots for single and multi-workspace pending selections', () => {
    const primary = '/work/primary';
    const secondary = '/work/secondary';

    expect(
      buildPendingChannelWorkerSnapshot(
        { mode: 'names', names: ['telegram'] },
        undefined,
        primary,
      ),
    ).toEqual({
      enabled: true,
      state: 'starting',
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });

    // When only a secondary workspace owns channels, primarySnapshot stays undefined.
    expect(
      buildPendingChannelWorkerSnapshot(
        { mode: 'names', names: ['feishu'] },
        [
          {
            workspaceCwd: secondary,
            selection: { mode: 'names', names: ['feishu'] },
          },
        ],
        primary,
      ),
    ).toBeUndefined();

    const workers = buildPendingChannelWorkerSnapshots(
      { mode: 'names', names: ['feishu'] },
      [
        {
          workspaceCwd: secondary,
          selection: { mode: 'names', names: ['feishu'] },
        },
      ],
      primary,
      undefined,
    );
    expect(workers).toEqual([
      {
        enabled: true,
        state: 'starting',
        channels: ['feishu'],
        requestedChannels: ['feishu'],
        workspaceId: secondary,
        workspaceCwd: secondary,
        primary: false,
      },
    ]);

    expect(
      buildPendingChannelWorkerControl(
        { mode: 'names', names: ['feishu'] },
        workers,
      ),
    ).toEqual({
      enabled: true,
      selection: null,
      pendingSelection: { mode: 'names', names: ['feishu'] },
      transition: 'starting',
      workers,
    });
  });

  it('attributes boot and late restore failures using reported adapter messages', () => {
    const err = Object.assign(new Error('worker failed'), {
      startupFailures: [
        { channel: 'telegram', phase: 'connect', message: 'bad token' },
      ],
    });
    const claimants = new Map([
      ['telegram', ['/work/a', '/work/b']],
      ['feishu', ['/work/b']],
    ]);

    expect(
      buildBootChannelRestoreFailures(
        { mode: 'names', names: ['telegram', 'feishu'] },
        err,
        claimants,
        '/work/a',
      ),
    ).toEqual([
      { workspaceCwd: '/work/a', channel: 'telegram', message: 'bad token' },
      { workspaceCwd: '/work/b', channel: 'telegram', message: 'bad token' },
      { workspaceCwd: '/work/b', channel: 'feishu', message: 'worker failed' },
    ]);

    expect(
      buildBootChannelRestoreFailures(
        { mode: 'all' },
        err,
        claimants,
        '/work/a',
      ),
    ).toEqual([]);

    expect(
      buildLateChannelRestoreFailures(
        '/work/b',
        ['telegram', 'feishu'],
        ['telegram'],
        err,
      ),
    ).toEqual([
      { workspaceCwd: '/work/b', channel: 'feishu', message: 'worker failed' },
    ]);
  });

  it('skips restore failure recording during shutdown but reports a live failure with its rollback error', () => {
    const recordRestoreFailures = vi.fn();
    const clearChannelSelection = vi.fn();
    const reportFailure = vi.fn();
    const releaseUnownedLease = vi.fn();

    handleBackgroundChannelStartupFailure({
      selection: { mode: 'names', names: ['telegram'] },
      error: new Error('stopped during shutdown'),
      isDraining: true,
      managerCreated: false,
      bootChannelClaimants: new Map(),
      boundWorkspace: '/work/a',
      recordRestoreFailures,
      clearChannelSelection,
      reportFailure,
      releaseUnownedLease,
    });
    expect(recordRestoreFailures).not.toHaveBeenCalled();
    expect(clearChannelSelection).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
    expect(releaseUnownedLease).toHaveBeenCalledTimes(1);

    handleBackgroundChannelStartupFailure({
      selection: { mode: 'names', names: ['telegram'] },
      error: Object.assign(new Error('boot failed'), {
        rollbackError: 'lease release failed',
      }),
      isDraining: false,
      managerCreated: true,
      bootChannelClaimants: new Map(),
      boundWorkspace: '/work/a',
      recordRestoreFailures,
      clearChannelSelection,
      reportFailure,
      releaseUnownedLease,
    });
    expect(recordRestoreFailures).toHaveBeenCalledTimes(1);
    expect(clearChannelSelection).toHaveBeenCalledTimes(1);
    // The startup error and its rollback error are both surfaced.
    expect(reportFailure).toHaveBeenCalledTimes(2);
    // The manager owns the lease once created, so no second release here.
    expect(releaseUnownedLease).toHaveBeenCalledTimes(1);
  });

  it('attaches startInitial synchronously when the manager finishes initializing', async () => {
    let resolveManager!: (manager: ChannelWorkerManager) => void;
    let resolveInitial!: () => void;
    const events: string[] = [];
    const manager = {
      startInitial: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('startInitial');
            resolveInitial = resolve;
          }),
      ),
    } as unknown as ChannelWorkerManager;
    const onReady = vi.fn();
    const starter = createBackgroundChannelStarter({
      ensureManager: () =>
        new Promise<ChannelWorkerManager>((resolve) => {
          resolveManager = resolve;
        }),
      isDraining: () => false,
      bootChannelClaimants: new Map(),
      boundWorkspace: '/work/a',
      recordRestoreFailures: vi.fn(),
      clearChannelSelection: vi.fn(),
      reportFailure: vi.fn(),
      releaseUnownedLease: vi.fn(),
      onReady,
    });

    starter.launch({ mode: 'names', names: ['telegram'] });
    expect(starter.activeSelection()).toEqual({
      mode: 'names',
      names: ['telegram'],
    });

    // Simulate ensureChannelWorkerManager attaching pending startup before resolving.
    starter.attachPending(manager);
    expect(events).toEqual(['startInitial']);
    expect(manager.startInitial).toHaveBeenCalledWith(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    resolveManager(manager);
    await Promise.resolve();
    expect(starter.activeSelection()).toEqual({
      mode: 'names',
      names: ['telegram'],
    });

    resolveInitial();
    await starter.waitForSettlement();
    expect(starter.activeSelection()).toBeUndefined();
    expect(onReady).toHaveBeenCalledTimes(1);
    // Attaching twice must not start a second boot restore.
    starter.attachPending(manager);
    expect(manager.startInitial).toHaveBeenCalledTimes(1);
  });

  it('attaches startInitial once when the manager was already constructed before launch', async () => {
    const manager = {
      startInitial: vi.fn().mockResolvedValue(undefined),
    } as unknown as ChannelWorkerManager;
    const onReady = vi.fn();
    const starter = createBackgroundChannelStarter({
      ensureManager: async () => manager,
      isDraining: () => false,
      bootChannelClaimants: new Map(),
      boundWorkspace: '/work/a',
      recordRestoreFailures: vi.fn(),
      clearChannelSelection: vi.fn(),
      reportFailure: vi.fn(),
      releaseUnownedLease: vi.fn(),
      onReady,
    });

    // No attachPending seam ran, so the success arm inside launch() must attach.
    starter.launch({ mode: 'names', names: ['telegram'] });
    await starter.waitForSettlement();

    expect(manager.startInitial).toHaveBeenCalledTimes(1);
    expect(manager.startInitial).toHaveBeenCalledWith(
      { mode: 'names', names: ['telegram'] },
      { releaseLeaseOnFailure: true },
    );
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(starter.activeSelection()).toBeUndefined();
  });

  it('projects the primary workspace pending snapshot and resolves registry identity', () => {
    const primary = '/work/primary';
    const secondary = '/work/secondary';
    const groups = [
      {
        workspaceCwd: primary,
        selection: { mode: 'names' as const, names: ['telegram'] },
      },
      {
        workspaceCwd: secondary,
        selection: { mode: 'names' as const, names: ['feishu'] },
      },
    ];

    expect(
      buildPendingChannelWorkerSnapshot(
        { mode: 'names', names: ['telegram', 'feishu'] },
        groups,
        primary,
      ),
    ).toEqual({
      enabled: true,
      state: 'starting',
      channels: ['telegram'],
      requestedChannels: ['telegram'],
    });

    const registry = {
      getByWorkspaceCwd: (cwd: string) =>
        cwd === secondary
          ? { workspaceId: 'ws-secondary', primary: false }
          : { workspaceId: 'ws-primary', primary: true },
    } as unknown as WorkspaceRegistry;
    expect(
      buildPendingChannelWorkerSnapshots(
        { mode: 'names', names: ['telegram', 'feishu'] },
        groups,
        primary,
        registry,
      ),
    ).toEqual([
      {
        enabled: true,
        state: 'starting',
        channels: ['telegram'],
        requestedChannels: ['telegram'],
        workspaceId: 'ws-primary',
        workspaceCwd: primary,
        primary: true,
      },
      {
        enabled: true,
        state: 'starting',
        channels: ['feishu'],
        requestedChannels: ['feishu'],
        workspaceId: 'ws-secondary',
        workspaceCwd: secondary,
        primary: false,
      },
    ]);
  });

  it('records no per-channel restore failure for an all-mode boot restore', () => {
    const recordRestoreFailures = vi.fn();
    const clearChannelSelection = vi.fn();
    const reportFailure = vi.fn();
    handleBackgroundChannelStartupFailure({
      selection: { mode: 'all' },
      error: new Error('worker failed'),
      isDraining: false,
      managerCreated: true,
      bootChannelClaimants: new Map([['telegram', ['/work/a']]]),
      boundWorkspace: '/work/a',
      recordRestoreFailures,
      clearChannelSelection,
      reportFailure,
      releaseUnownedLease: vi.fn(),
    });

    // `all` carries no names to attribute, so the failure stays log-only.
    expect(recordRestoreFailures).not.toHaveBeenCalled();
    expect(clearChannelSelection).toHaveBeenCalledTimes(1);
    expect(reportFailure).toHaveBeenCalledTimes(1);
  });

  it('projects queued multi-workspace disabled snapshots as starting without altering active entries', () => {
    const projected = projectPendingChannelWorkerSnapshots([
      {
        enabled: true,
        state: 'running',
        pid: 1001,
        channels: ['telegram'],
        workspaceId: 'ws-1',
        workspaceCwd: '/work/a',
        primary: true,
      },
      {
        enabled: true,
        state: 'disabled',
        channels: ['feishu'],
        workspaceId: 'ws-2',
        workspaceCwd: '/work/b',
        primary: false,
      },
    ]);
    expect(projected).toEqual([
      {
        enabled: true,
        state: 'running',
        pid: 1001,
        channels: ['telegram'],
        workspaceId: 'ws-1',
        workspaceCwd: '/work/a',
        primary: true,
      },
      {
        enabled: true,
        state: 'starting',
        channels: ['feishu'],
        workspaceId: 'ws-2',
        workspaceCwd: '/work/b',
        primary: false,
      },
    ]);
  });
});
