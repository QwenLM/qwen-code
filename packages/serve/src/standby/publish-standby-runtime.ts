/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isWithinRoot } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import {
  isScratchRootCompatible,
  type ManagedScratchRoot,
} from '../managed-scratch-workspace.js';
import { withWorkspaceRegistrationContainment } from '../server/worktree-registration-containment.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  acquireWorkspaceSnapshotConsumerIntent,
  withWorkspaceSnapshotConsumerMutation,
  type WorkspaceSnapshotConsumerIntent,
} from '../workspace-runtime-storage.js';

export class WorkspaceRegistrationRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceRegistrationRejectedError';
  }
}

export interface StandbyRuntimePublisherDeps<TOperation extends string> {
  isSealed: () => boolean;
  isReservedWorkspacePath: (canonicalCwd: string) => boolean;
  managedScratchRoot?: ManagedScratchRoot;
  inFlight: Map<string, TOperation>;
  committedRemovalRuntimes: ReadonlyMap<string, WorkspaceRuntime>;
  canonicalizeIfPresent: (candidate: string) => string;
  workspaceRegistry: WorkspaceRegistry;
  conflictsWithRegisteredWorkspace: (canonicalCwd: string) => boolean;
  conflictsWithActiveClone: (canonicalCwd: string) => boolean;
  projectedWorkspaceCount: () => number;
  maxRegisteredWorkspaces: number;
  operationStarted: () => void;
  operationFinished: () => void;
  retireForgottenWorkspaceClaims: (runtime: WorkspaceRuntime) => Promise<void>;
  runtimeRemoval?: {
    runtimeAdded?: (runtime: WorkspaceRuntime) => Promise<void>;
  };
  runWorkspaceTrustOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
}

export function createStandbyRuntimePublisher<TOperation extends string>(
  deps: StandbyRuntimePublisherDeps<TOperation>,
): (
  canonicalCwd: string,
  prepare: () => Promise<WorkspaceRuntime>,
  disposeUnpublished: (runtime: WorkspaceRuntime) => Promise<void>,
  isClosing?: () => boolean,
) => Promise<WorkspaceRuntime> {
  return async (canonicalCwd, prepare, disposeUnpublished, isClosing) => {
    const closing = () => deps.isSealed() || isClosing?.() === true;
    if (closing()) {
      throw new WorkspaceRegistrationRejectedError(
        503,
        'daemon_shutting_down',
        'Daemon is shutting down.',
      );
    }
    if (deps.isReservedWorkspacePath(canonicalCwd)) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'conversation_workspace_reserved',
        'Workspace path is reserved for Conversations.',
      );
    }
    if (
      deps.managedScratchRoot &&
      !isScratchRootCompatible(
        canonicalCwd,
        deps.managedScratchRoot.canonicalRoot,
      )
    ) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'scratch_root_conflict',
        'Workspace path conflicts with the managed scratch root.',
      );
    }
    const activeOperation = deps.inFlight.get(canonicalCwd);
    if (
      activeOperation === 'removal' ||
      [...deps.committedRemovalRuntimes.values()].some(
        (candidate) =>
          deps.canonicalizeIfPresent(candidate.workspaceCwd) === canonicalCwd,
      )
    ) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'workspace_removal_in_progress',
        'Workspace removal is in progress.',
      );
    }
    if (activeOperation) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'workspace_registration_in_progress',
        'Workspace registration is in progress.',
      );
    }
    if (deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(canonicalCwd)) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'workspace_exists',
        'Workspace is already registered.',
      );
    }
    const nested =
      deps.conflictsWithRegisteredWorkspace(canonicalCwd) ||
      deps.conflictsWithActiveClone(canonicalCwd) ||
      [...deps.inFlight].some(
        ([cwd, operation]) =>
          cwd !== canonicalCwd &&
          (operation === 'addition' || operation === 'promotion') &&
          (isWithinRoot(canonicalCwd, cwd) || isWithinRoot(cwd, canonicalCwd)),
      );
    if (nested) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'workspace_nested',
        'Workspace path nests with an existing workspace.',
      );
    }
    if (deps.projectedWorkspaceCount() >= deps.maxRegisteredWorkspaces) {
      throw new WorkspaceRegistrationRejectedError(
        409,
        'workspace_limit_reached',
        'Workspace registration limit reached.',
      );
    }
    deps.inFlight.set(canonicalCwd, 'addition' as TOperation);
    deps.operationStarted();
    let releaseConsumerIntent: WorkspaceSnapshotConsumerIntent | undefined;
    let runtime: WorkspaceRuntime | undefined;
    let published = false;
    try {
      releaseConsumerIntent = await acquireWorkspaceSnapshotConsumerIntent(
        deps.workspaceRegistry,
        canonicalCwd,
      );
      if (closing()) {
        throw new WorkspaceRegistrationRejectedError(
          503,
          'daemon_shutting_down',
          'Daemon is shutting down.',
        );
      }
      runtime = await prepare();
      const publish = async () => {
        if (closing()) {
          throw new WorkspaceRegistrationRejectedError(
            503,
            'daemon_shutting_down',
            'Daemon is shutting down.',
          );
        }
        if (
          deps.workspaceRegistry.getManagedEntryByWorkspaceCwd(
            runtime!.workspaceCwd,
          )
        ) {
          throw new WorkspaceRegistrationRejectedError(
            409,
            'workspace_exists',
            'Workspace is already registered.',
          );
        }
        if (
          deps.conflictsWithRegisteredWorkspace(runtime!.workspaceCwd) ||
          deps.conflictsWithActiveClone(runtime!.workspaceCwd)
        ) {
          throw new WorkspaceRegistrationRejectedError(
            409,
            'workspace_nested',
            'Workspace path nests with an existing workspace.',
          );
        }
        if (deps.projectedWorkspaceCount() > deps.maxRegisteredWorkspaces) {
          throw new WorkspaceRegistrationRejectedError(
            409,
            'workspace_limit_reached',
            'Workspace registration limit reached.',
          );
        }
        await withWorkspaceRegistrationContainment(runtime!.workspaceCwd, () =>
          withWorkspaceSnapshotConsumerMutation(
            deps.workspaceRegistry,
            runtime!,
            undefined,
            () => deps.workspaceRegistry.add(runtime!),
            { registration: true },
          ),
        );
        published = true;
        await deps.retireForgottenWorkspaceClaims(runtime!);
        try {
          await deps.runtimeRemoval?.runtimeAdded?.(runtime!);
        } catch (err) {
          try {
            writeStderrLine(
              `qwen serve: workspace runtime adapter notification failed after registry add: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          } catch {
            // The runtime is registered; diagnostics are best-effort.
          }
        }
      };
      if (deps.runWorkspaceTrustOperation) {
        await deps.runWorkspaceTrustOperation(publish);
      } else {
        await publish();
      }
      return runtime;
    } finally {
      try {
        if (runtime && !published) {
          await disposeUnpublished(runtime);
        }
      } finally {
        deps.inFlight.delete(canonicalCwd);
        deps.operationFinished();
        releaseConsumerIntent?.();
      }
    }
  };
}
