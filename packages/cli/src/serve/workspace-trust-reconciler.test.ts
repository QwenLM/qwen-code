/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { makeRetentionRepo } from '../test-utils/worktree-session-retention-fixtures.js';
import type { DaemonTrustPolicySnapshot } from '@qwen-code/serve/support/config/daemon-trust-policy.js';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import { withWorkspaceSnapshotConsumerMutation } from './workspace-runtime-storage.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  createWorkspaceTrustReconciler,
  type WorkspaceTrustReconcilerOptions,
} from './workspace-trust-reconciler.js';

// Repository probes now require real directories even for non-Git runtimes.
const fixtureRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), 'qwen-trust-reconciler-'),
);
const fixtureCwds = new Map([
  ['/primary', path.join(fixtureRoot, 'primary')],
  ['/secondary', path.join(fixtureRoot, 'secondary')],
]);
for (const directory of fixtureCwds.values()) {
  fs.mkdirSync(directory, { recursive: true });
}
afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function fixtureWorkspaceCwd(workspaceCwd: string): string {
  return fixtureCwds.get(workspaceCwd) ?? workspaceCwd;
}

function makeRuntime(
  workspaceCwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id:${workspaceCwd}`,
    workspaceCwd: fixtureWorkspaceCwd(workspaceCwd),
    primary: false,
    trusted: true,
    trustMaterialization: 'true',
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
    ...overrides,
  } as WorkspaceRuntime;
}

function policy(
  revision: string,
  rules: Record<string, TrustLevel>,
): DaemonTrustPolicySnapshot {
  return {
    revision,
    folderTrustEnabled: true,
    ideTrust: undefined,
    trustedFolders: Object.fromEntries(
      Object.entries(rules).map(([cwd, level]) => [
        fixtureWorkspaceCwd(cwd),
        level,
      ]),
    ),
  };
}

describe('workspace trust reconciler', () => {
  it.each(['managed-scratch', 'live-conversation'] as const)(
    'does not downgrade a %s runtime through folder trust policy',
    async (provenance) => {
      const primary = makeRuntime('/primary', {
        primary: true,
        trusted: false,
        trustMaterialization: 'false',
      });
      const scratch = makeRuntime('/scratch-root/scratch-project', {
        provenance,
      });
      const registry = createWorkspaceRegistry([primary, scratch]);
      const nextPolicy = policy('two', {
        '/primary': TrustLevel.DO_NOT_TRUST,
        '/scratch-root/scratch-project': TrustLevel.DO_NOT_TRUST,
      });
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const drainRuntime = vi.fn(async () => undefined);
      const disposeRuntime = vi.fn(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);

      expect(registry.getManagedByWorkspaceCwd(scratch.workspaceCwd)).toBe(
        scratch,
      );
      expect(scratch.trusted).toBe(true);
      expect(
        registry.getManagedEntryByWorkspaceCwd(scratch.workspaceCwd)
          ?.appliedRevision,
      ).toBe('two');
      expect(buildRuntime).not.toHaveBeenCalled();
      expect(drainRuntime).not.toHaveBeenCalled();
      expect(disposeRuntime).not.toHaveBeenCalled();
    },
  );

  it('closes and starts draining every trust decrease before disposing any runtime', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const drained: string[] = [];
    const drainRuntime = vi.fn(async (runtime: WorkspaceRuntime) => {
      expect(registry.list()).toEqual([]);
      expect(
        registry.listEntries().every((entry) => entry.current?.guard.closed),
      ).toBe(true);
      drained.push(runtime.workspaceCwd);
    });
    const disposeRuntime = vi.fn(async () => {
      expect(drained.sort()).toEqual([
        fixtureWorkspaceCwd('/primary'),
        fixtureWorkspaceCwd('/secondary'),
      ]);
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(drainRuntime).toHaveBeenCalledTimes(2);
    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.list().map((runtime) => runtime.trusted)).toEqual([
      false,
      false,
    ]);
  });

  it('disposes a stale candidate and activates only the latest revision', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const stalePolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const latestPolicy = policy('three', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => latestPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(stalePolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primary.trusted).toBe(true);
    expect(registry.primaryEntry.appliedRevision).toBe('three');
  });

  it('applies a newly observed revision to every workspace before returning', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const stalePolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.TRUST_FOLDER,
    });
    const latestPolicy = policy('three', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => latestPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(stalePolicy);

    expect(registry.list().map((runtime) => runtime.trusted)).toEqual([
      false,
      false,
    ]);
    expect(
      registry.listEntries().map((entry) => entry.appliedRevision),
    ).toEqual(['three', 'three']);
  });

  it('keeps an untrusted fallback active when a grant build fails', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) => {
        if (trusted) throw new Error('trusted build failed');
        return makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        });
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(nextPolicy);

    expect(registry.primary.trusted).toBe(false);
    expect(registry.primaryEntry.state).toBe('active');
    expect(registry.primaryEntry.appliedRevision).toBeNull();
    expect(registry.primaryEntry.applyError).toContain('trusted build failed');
  });

  it('keeps fallback but requires complete history for a later grant', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-grant-fallback-history-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: true,
        trustMaterialization: 'stale',
      };
      const registry = createWorkspaceRegistry([initial]);
      const nextPolicy = policy('grant', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
      });
      const realRecord =
        WorkspaceRegistrationStore.prototype.recordSnapshotConsumerDirectories.bind(
          new WorkspaceRegistrationStore(target.repo, target.home + '/.qwen'),
        );
      let historyWrites = 0;
      const record = vi
        .spyOn(
          WorkspaceRegistrationStore.prototype,
          'recordSnapshotConsumerDirectories',
        )
        .mockImplementation(async (repoCommonDir, directories) => {
          historyWrites++;
          if (historyWrites === 2) {
            throw new Error('fallback history write failed');
          }
          return realRecord(repoCommonDir, directories);
        });
      let latestPolicy = nextPolicy;
      let trustedBuilds = 0;
      const disposeRuntime = vi.fn<
        WorkspaceTrustReconcilerOptions['disposeRuntime']
      >(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => latestPolicy,
        buildRuntime: async ({ trusted, generationGuard }) => {
          if (trusted && ++trustedBuilds === 1) {
            throw new Error('trusted build failed');
          }
          return {
            ...initial,
            trusted,
            trustMaterialization: String(trusted),
            generationGuard,
          };
        },
        drainRuntime: async () => undefined,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);

      expect(historyWrites).toBeGreaterThanOrEqual(2);
      expect(registry.primaryEntry.state).toBe('active');
      expect(registry.primary.trusted).toBe(false);

      record.mockRestore();
      latestPolicy = { ...nextPolicy, revision: 'grant-after-fallback' };
      await reconciler.reconcile(latestPolicy);

      expect(historyWrites).toBe(2);
      expect(registry.primaryEntry.state).toBe('blocked');
      expect(registry.primaryEntry.current).toBeUndefined();
      expect(disposeRuntime).toHaveBeenCalledTimes(3);
      expect(disposeRuntime.mock.calls.at(-1)?.[0].trusted).toBe(true);
      expect(
        (
          await new WorkspaceRegistrationStore(
            target.repo,
            path.join(target.home, '.qwen'),
          ).readSnapshotConsumerHistory()
        ).complete,
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('closes both candidate guards when a grant and its fallback fail', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const candidateGuards: Array<{ readonly closed: boolean }> = [];
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ generationGuard }) => {
        candidateGuards.push(generationGuard);
        throw new Error('build failed');
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(nextPolicy);

    expect(candidateGuards).toHaveLength(2);
    expect(candidateGuards.every((guard) => guard.closed)).toBe(true);
    expect(registry.primaryEntry.state).toBe('blocked');
  });

  it('disposes a candidate when the latest policy cannot be read', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => {
        throw new Error('policy read failed');
      },
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primaryEntry).toMatchObject({
      state: 'blocked',
      applyError: 'policy read failed',
    });
  });

  it('disposes an untrusted fallback when the latest policy cannot be read', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => {
        throw new Error('policy read failed');
      },
      buildRuntime: async ({ entry, trusted, generationGuard }) => {
        if (trusted) throw new Error('trusted build failed');
        return makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        });
      },
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(registry.primaryEntry.applyError).toContain(
      'Trusted runtime and untrusted fallback both failed to build.',
    );
  });

  it('blocks only the affected entry when containment fails', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async () => {
        throw new Error('should not build');
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async (runtime) => {
        if (runtime.workspaceCwd === fixtureWorkspaceCwd('/secondary')) {
          throw new Error('stuck');
        }
      },
    });

    await reconciler.reconcile(nextPolicy);

    expect(registry.primary).toBe(primary);
    expect(
      registry.getEntryByWorkspaceCwd(fixtureWorkspaceCwd('/secondary')),
    ).toMatchObject({
      state: 'blocked',
      applyError: expect.stringContaining('containment failed'),
    });
  });

  it('retries containment before recovering a blocked entry', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    let disposeAttempts = 0;
    const buildRuntime = vi.fn(
      async ({
        entry,
        trusted,
        generationGuard,
      }: Parameters<WorkspaceTrustReconcilerOptions['buildRuntime']>[0]) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
    );
    const disposeRuntime = vi.fn(async () => {
      disposeAttempts += 1;
      if (disposeAttempts === 1) throw new Error('still active');
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime,
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(buildRuntime).not.toHaveBeenCalled();

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(buildRuntime).toHaveBeenCalledOnce();
    expect(registry.primary.trusted).toBe(false);
  });

  it('retries containment of a blocked trusted runtime despite history failure', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-blocked-trust-containment-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: true,
        trustMaterialization: 'true',
      };
      const registry = createWorkspaceRegistry([initial]);
      const nextPolicy = policy('decrease', {
        [target.repo]: TrustLevel.DO_NOT_TRUST,
      });
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockRejectedValue(new Error('history unavailable'));
      let disposalAttempts = 0;
      const disposeRuntime = vi.fn<
        WorkspaceTrustReconcilerOptions['disposeRuntime']
      >(async () => {
        disposalAttempts++;
        if (disposalAttempts === 1) throw new Error('disposal refused');
      });
      const buildRuntime = vi.fn(
        async ({
          trusted,
          generationGuard,
        }: Parameters<WorkspaceTrustReconcilerOptions['buildRuntime']>[0]) => ({
          ...initial,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      );
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);
      expect(registry.primaryEntry.state).toBe('blocked');
      expect(registry.primaryEntry.current?.runtime).toBe(initial);

      await reconciler.reconcile(nextPolicy);

      expect(
        disposeRuntime.mock.calls.filter(([runtime]) => runtime === initial),
      ).toHaveLength(2);
      expect(
        disposeRuntime.mock.calls.filter(([runtime]) => runtime !== initial),
      ).toHaveLength(1);
      expect(buildRuntime).toHaveBeenCalledOnce();
      expect(registry.primaryEntry.current).toBeUndefined();
      expect(
        (
          await new WorkspaceRegistrationStore(
            target.repo,
            path.join(target.home, '.qwen'),
          ).readSnapshotConsumerHistory()
        ).complete,
      ).toBe(false);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers a real Git primary when the first replacement build fails', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-git-trust-first-failure-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const registry = createWorkspaceRegistry([target.runtime]);
      const nextPolicy = policy('two', {
        [target.repo]: TrustLevel.DO_NOT_TRUST,
      });
      const buildRuntime = vi
        .fn<WorkspaceTrustReconcilerOptions['buildRuntime']>()
        .mockRejectedValueOnce(new Error('build failed'))
        .mockImplementation(async ({ entry, trusted, generationGuard }) => ({
          ...target.runtime,
          workspaceId: entry.workspaceId,
          workspaceCwd: entry.workspaceCwd,
          primary: entry.primary,
          trusted,
          generationGuard,
        }));
      const drainRuntime = vi.fn(async () => undefined);
      const disposeRuntime = vi.fn<
        WorkspaceTrustReconcilerOptions['disposeRuntime']
      >(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);
      expect(registry.primaryEntry.state).toBe('blocked');
      expect(registry.primaryEntry.current).toBeUndefined();

      await reconciler.reconcile(nextPolicy);

      expect(buildRuntime).toHaveBeenCalledTimes(2);
      expect(
        disposeRuntime.mock.calls.filter(
          ([runtime]) => runtime === target.runtime,
        ),
      ).toHaveLength(1);
      expect(registry.primaryEntry.state).toBe('active');
      expect(registry.primary.trusted).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('contains a trust decrease when snapshot history cannot be persisted', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-failure-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: true,
        trustMaterialization: 'true',
      };
      const registry = createWorkspaceRegistry([initial]);
      const nextPolicy = policy('decrease', {
        [target.repo]: TrustLevel.DO_NOT_TRUST,
      });
      const historyError = new Error('snapshot history write refused');
      const record = vi
        .spyOn(
          WorkspaceRegistrationStore.prototype,
          'recordSnapshotConsumerDirectories',
        )
        .mockRejectedValue(historyError);
      const buildRuntime = vi.fn(
        async ({
          trusted,
          generationGuard,
        }: Parameters<WorkspaceTrustReconcilerOptions['buildRuntime']>[0]) => ({
          ...initial,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      );
      const disposeRuntime = vi.fn<
        WorkspaceTrustReconcilerOptions['disposeRuntime']
      >(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);

      expect(record).toHaveBeenCalledTimes(2);
      expect(disposeRuntime).toHaveBeenNthCalledWith(
        1,
        initial,
        'trust_reconfigured',
      );
      expect(buildRuntime).toHaveBeenCalledOnce();
      expect(registry.primaryEntry.current).toBeUndefined();
      expect(registry.primaryEntry.state).toBe('blocked');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not turn a decrease into an increase after initial history fails', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-revision-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const secondaryTarget = makeRetentionRepo(root, 'secondary');
      const initial = {
        ...target.runtime,
        trusted: true,
        trustMaterialization: 'true',
      };
      const registry = createWorkspaceRegistry([
        initial,
        {
          ...secondaryTarget.runtime,
          trusted: true,
          trustMaterialization: 'true',
        },
      ]);
      const decrease = policy('decrease', {
        [target.repo]: TrustLevel.DO_NOT_TRUST,
        [secondaryTarget.repo]: TrustLevel.TRUST_FOLDER,
      });
      const increase = policy('increase', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
        [secondaryTarget.repo]: TrustLevel.TRUST_FOLDER,
      });
      const originalRecord =
        WorkspaceRegistrationStore.prototype.recordSnapshotConsumerDirectories;
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockImplementation(async function (
        this: WorkspaceRegistrationStore,
        repoCommonDir,
        directories,
      ) {
        if (directories[0].includes('storage-secondary')) {
          throw new Error('secondary snapshot history write refused');
        }
        return originalRecord.call(this, repoCommonDir, directories);
      });
      const trustedBuilds: boolean[] = [];
      const buildRuntime = vi.fn(
        async ({
          trusted,
          generationGuard,
        }: Parameters<WorkspaceTrustReconcilerOptions['buildRuntime']>[0]) => {
          trustedBuilds.push(trusted);
          return {
            ...initial,
            trusted,
            trustMaterialization: String(trusted),
            generationGuard,
          };
        },
      );
      const disposeRuntime = vi.fn<
        WorkspaceTrustReconcilerOptions['disposeRuntime']
      >(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => increase,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime,
      });

      await reconciler.reconcile(decrease);

      expect(trustedBuilds).toEqual([false]);
      expect(disposeRuntime).toHaveBeenCalledTimes(2);
      expect(registry.primaryEntry.current).toBeUndefined();
      expect(registry.primaryEntry.state).toBe('blocked');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retries a trust increase after transient initial history failure', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-retry-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: false,
        trustMaterialization: 'false',
      };
      const registry = createWorkspaceRegistry([initial]);
      const store = new WorkspaceRegistrationStore(
        target.repo,
        path.join(target.home, '.qwen'),
      );
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        initial,
        undefined,
        () => undefined,
      );
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
      const nextPolicy = policy('increase', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
      });
      const record = vi
        .spyOn(
          WorkspaceRegistrationStore.prototype,
          'recordSnapshotConsumerDirectories',
        )
        .mockRejectedValueOnce(new Error('transient history write failure'));
      const buildRuntime: WorkspaceTrustReconcilerOptions['buildRuntime'] =
        async ({ entry, trusted, generationGuard }) => ({
          ...initial,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
          workspaceId: entry.workspaceId,
          workspaceCwd: entry.workspaceCwd,
        });
      let latestPolicy = nextPolicy;
      const errors: unknown[] = [];
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => latestPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onError: (_entry, error) => {
          errors.push(error);
        },
      });

      await reconciler.reconcile(nextPolicy);
      expect(registry.primaryEntry.current?.runtime).toBe(initial);
      expect(errors).toHaveLength(1);
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);

      latestPolicy = { ...nextPolicy, revision: 'retry' };
      await reconciler.reconcile(latestPolicy);

      // Registration is retried before activation records both runtimes.
      expect(record).toHaveBeenCalledTimes(4);
      expect(registry.primaryEntry.state).toBe('active');
      expect(registry.primary.trusted).toBe(true);
      expect(registry.primary.trustMaterialization).toBe('true');
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers after an onError rejection during initial history registration', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-onerror-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: false,
        trustMaterialization: 'false',
      };
      const registry = createWorkspaceRegistry([initial]);
      const nextPolicy = policy('increase', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
      });
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockRejectedValueOnce(new Error('transient history write failure'));
      const buildRuntime: WorkspaceTrustReconcilerOptions['buildRuntime'] =
        async ({ entry, trusted, generationGuard }) => ({
          ...initial,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
          workspaceId: entry.workspaceId,
          workspaceCwd: entry.workspaceCwd,
        });
      let onErrorCalls = 0;
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onError: () => {
          onErrorCalls++;
          throw new Error('onError rejected');
        },
      });

      await reconciler.reconcile(nextPolicy);
      expect(onErrorCalls).toBe(1);
      expect(registry.primaryEntry.current?.runtime).toBe(initial);
      expect(registry.primary.trusted).toBe(false);

      await reconciler.reconcile(nextPolicy);

      expect(onErrorCalls).toBe(1);
      expect(registry.primaryEntry.state).toBe('active');
      expect(registry.primary.trusted).toBe(true);
      expect(registry.primary.trustMaterialization).toBe('true');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rebuilds a runtime-less blocked entry after an initial history failure', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-blocked-runtime-less-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: true,
        trustMaterialization: 'true',
      };
      const registry = createWorkspaceRegistry([initial]);
      const store = new WorkspaceRegistrationStore(
        target.repo,
        path.join(target.home, '.qwen'),
      );
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        initial,
        undefined,
        () => undefined,
      );
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
      const nextPolicy = policy('decrease', {
        [target.repo]: TrustLevel.DO_NOT_TRUST,
      });
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockRejectedValueOnce(new Error('transient history write failure'));
      const buildRuntime = vi
        .fn<WorkspaceTrustReconcilerOptions['buildRuntime']>()
        .mockRejectedValueOnce(new Error('first replacement build failed'))
        .mockImplementation(async ({ entry, trusted, generationGuard }) => ({
          ...initial,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
          workspaceId: entry.workspaceId,
          workspaceCwd: entry.workspaceCwd,
        }));
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
      });

      await reconciler.reconcile(nextPolicy);
      expect(registry.primaryEntry.state).toBe('blocked');
      expect(registry.primaryEntry.current).toBeUndefined();

      await reconciler.reconcile(nextPolicy);

      expect(buildRuntime).toHaveBeenCalledTimes(2);
      expect(registry.primaryEntry.state).toBe('active');
      expect(registry.primary.trusted).toBe(false);
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(true);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not allow a trust increase after initial history registration fails', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-increase-'),
    );
    try {
      const target = makeRetentionRepo(root, 'primary');
      const initial = {
        ...target.runtime,
        trusted: false,
        trustMaterialization: 'false',
      };
      const registry = createWorkspaceRegistry([initial]);
      const nextPolicy = policy('increase', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
      });
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockRejectedValue(new Error('snapshot history write refused'));
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const onHistoryIncomplete = vi.fn();
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onHistoryIncomplete,
      });

      await reconciler.reconcile(nextPolicy);

      expect(registry.primaryEntry.current?.runtime).toBe(initial);
      expect(registry.primaryEntry.state).toBe('active');
      expect(buildRuntime).not.toHaveBeenCalled();
      expect(onHistoryIncomplete).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not repeat containment after the previous runtime was disposed', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const buildRuntime = vi
      .fn<WorkspaceTrustReconcilerOptions['buildRuntime']>()
      .mockRejectedValueOnce(new Error('build failed'))
      .mockImplementation(async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      );
    const drainRuntime = vi.fn(async () => undefined);
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime,
      drainRuntime,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(registry.primaryEntry.current).toBeUndefined();

    await reconciler.reconcile(nextPolicy);

    expect(drainRuntime).toHaveBeenCalledOnce();
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(buildRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primary.trusted).toBe(false);
  });
});
