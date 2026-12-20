/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as gitBranches from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { makeRetentionRepo } from '../test-utils/worktree-session-retention-fixtures.js';
import type { DaemonTrustPolicySnapshot } from '@qwen-code/serve/support/config/daemon-trust-policy.js';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { WorkspaceRegistrationStore } from './workspace-registration-store.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  createWorkspaceTrustReconciler,
  type WorkspaceTrustReconcilerOptions,
} from './workspace-trust-reconciler.js';

function policy(
  revision: string,
  rules: Record<string, TrustLevel>,
): DaemonTrustPolicySnapshot {
  return {
    revision,
    folderTrustEnabled: true,
    ideTrust: undefined,
    trustedFolders: { ...rules },
  };
}

describe('workspace trust reconciler initial history report', () => {
  it('reports persisted legacy consumer history as degraded, not as a reconciliation error', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-legacy-history-'),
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
      fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
      fs.writeFileSync(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: target.repo,
          workspaces: [],
        }),
      );
      const nextPolicy = policy('increase', {
        [target.repo]: TrustLevel.TRUST_FOLDER,
      });
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const onError = vi.fn();
      const onHistoryIncomplete = vi.fn();
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onHistoryIncomplete,
        onError,
      });

      await reconciler.reconcile(nextPolicy);

      expect(onHistoryIncomplete).toHaveBeenCalledOnce();
      expect(onHistoryIncomplete.mock.calls[0]?.[0].workspaceCwd).toBe(
        target.repo,
      );
      expect(onError).not.toHaveBeenCalled();
      expect(registry.primaryEntry.current?.runtime).toBe(initial);
      expect(registry.primaryEntry.state).toBe('active');
      expect(buildRuntime).not.toHaveBeenCalled();
      expect((await store.readSnapshotConsumerHistory()).complete).toBe(false);

      // The probe stays retryable, but the degraded-state report is not
      // repeated on every later reconcile.
      await reconciler.reconcile(nextPolicy);
      expect(onHistoryIncomplete).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('dedupes the incomplete-history report per workspace after drain and re-register', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-readd-'),
    );
    try {
      const primaryTarget = makeRetentionRepo(root, 'primary');
      const secondaryTarget = makeRetentionRepo(root, 'secondary');
      const primary: WorkspaceRuntime = {
        ...primaryTarget.runtime,
        provenance: 'live-conversation',
        trusted: false,
        trustMaterialization: 'false',
      };
      const secondary: WorkspaceRuntime = {
        ...secondaryTarget.runtime,
        trusted: false,
        trustMaterialization: 'false',
      };
      const registry = createWorkspaceRegistry([secondary, primary]);
      const store = new WorkspaceRegistrationStore(
        primaryTarget.repo,
        path.join(primaryTarget.home, '.qwen'),
      );
      fs.mkdirSync(path.dirname(store.filePath), { recursive: true });
      fs.writeFileSync(
        store.filePath,
        JSON.stringify({
          schemaVersion: 1,
          primaryWorkspace: primaryTarget.repo,
          workspaces: [],
        }),
      );
      const nextPolicy = policy('increase', {
        [secondaryTarget.repo]: TrustLevel.TRUST_FOLDER,
      });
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

      expect(onHistoryIncomplete).toHaveBeenCalledOnce();
      expect(onHistoryIncomplete.mock.calls[0]?.[0].workspaceCwd).toBe(
        secondaryTarget.repo,
      );
      expect(buildRuntime).not.toHaveBeenCalled();

      expect(registry.beginDrain(secondary)).toBe(true);
      registry.completeDrain(secondary);
      const readded: WorkspaceRuntime = {
        ...secondary,
        workspaceId: 'secondary-readded',
        generationGuard: createWorkspaceGenerationGuard(),
      };
      registry.add(readded);

      await reconciler.reconcile({ ...nextPolicy, revision: 'after-readd' });

      expect(onHistoryIncomplete).toHaveBeenCalledOnce();
      expect(onHistoryIncomplete.mock.calls[0]?.[0].workspaceCwd).toBe(
        secondaryTarget.repo,
      );
      expect(buildRuntime).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a missing git backend on the error channel during the initial probe', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-no-git-'),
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
      const spawnFailure = Object.assign(new Error('spawn git ENOENT'), {
        code: 'ENOENT',
        syscall: 'spawn git',
      });
      vi.spyOn(gitBranches, 'runGit').mockRejectedValue(spawnFailure);
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const onError = vi.fn();
      const onHistoryIncomplete = vi.fn();
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onHistoryIncomplete,
        onError,
      });

      await reconciler.reconcile(nextPolicy);

      expect(onError).toHaveBeenCalledOnce();
      expect(onHistoryIncomplete).not.toHaveBeenCalled();
      expect(buildRuntime).not.toHaveBeenCalled();
      expect(registry.primaryEntry.current?.runtime).toBe(initial);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports the original consumer-history write error from the initial probe', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-trust-history-write-error-'),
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
      const writeFailure = new Error('snapshot history write refused: EACCES');
      vi.spyOn(
        WorkspaceRegistrationStore.prototype,
        'recordSnapshotConsumerDirectories',
      ).mockRejectedValue(writeFailure);
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const onError = vi.fn();
      const onHistoryIncomplete = vi.fn();
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime: async () => undefined,
        disposeRuntime: async () => undefined,
        onHistoryIncomplete,
        onError,
      });

      await reconciler.reconcile(nextPolicy);

      expect(onError).toHaveBeenCalledOnce();
      expect(onError.mock.calls[0]?.[1]).toBe(writeFailure);
      expect(onHistoryIncomplete).not.toHaveBeenCalled();
      expect(buildRuntime).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
