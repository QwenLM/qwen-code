/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { isContainedRelative } from '@qwen-code/settings/utils/path-containment.js';
import { withWorktreeSnapshotAnchorOp } from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import {
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  SessionIdCaseConflictError,
  SessionMoveError,
} from '@qwen-code/qwen-code-core/services/session-errors.js';
import {
  SessionTranscriptChangedError,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { readArchiveMetadataMap } from '@qwen-code/qwen-code-core/services/session-archive-metadata.js';
import { CATALOG_HEAD_WINDOW_BUF_SIZE } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  SessionService,
  type SessionDeleteBatchContext,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import type {
  DurableCronTask,
  SessionLocation,
} from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  SessionArchivedError,
  SessionArchivingError,
  SessionBusyError,
  SessionConflictError,
  SessionNotArchivedError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  finalizeWorktreeSessionMoves,
  preflightWorktreeSessionMove,
  preflightWorktreeSessionMoves,
  rollbackWorktreeSessionMoves,
  stageWorktreeSessionMoves,
  type WorktreeMoveFinalResult,
} from './session-move-worktree.js';
import {
  LOG_LINE_UNSAFE_RE,
  writeStderrLine,
} from '../support/utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';
import { checkReportMove, withReportMove } from './report-draft.js';
import { normalizeSessionIdForLookup } from '../support/config/session-id.js';
import {
  disableTasksForSessions,
  enableTasksForSessions,
  removeTasksForSessions,
} from '../scheduled-task-session-lifecycle.js';
import {
  acquireWorktreeCleanupLock,
  areWorktreeSidecarsAbsent,
  buildWorktreeSidecarIndex,
  executeWorktreeCleanup,
  logWorktreeCleanupPreserve,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  withWorktreeArchiveMove,
  type WorktreeSidecarIndex,
} from './worktree-orphan-cleanup.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SnapshotConsumerOperation } from '../workspace-runtime-storage.js';
import {
  releaseDetachedSnapshotAnchorIfUnused,
  releaseDetachedSnapshotAnchorsIfUnused,
  WorktreeAnchorReleaseCoordinator,
} from './worktree-snapshot-anchor-cleanup.js';
import { moveWorktreeSnapshotsWithSession } from './worktree-snapshot-pairs.js';
import {
  triggerWorktreeRetentionSweep,
  triggerWorktreeRetentionSweepForCoordinator,
} from './worktree-retention-scheduler.js';
import { mapBounded, mapSettledBounded } from '../concurrency.js';

export interface DaemonArchiveSessionOutcome {
  applied: boolean;
  error?: unknown;
  maintenanceError?: unknown;
}

export interface DaemonArchiveSessionsResult {
  archived: string[];
  alreadyArchived: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: unknown }>;
}

export interface DaemonUnarchiveSessionsResult {
  unarchived: string[];
  alreadyActive: string[];
  resolvedConflicts: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: unknown }>;
}

export interface DaemonDeleteSessionsResult {
  removed: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

export type DaemonDeleteErrorPhase = 'close' | 'remove' | 'delete';

const LIVE_SESSION_MUTATION_BLOCKED_MESSAGE =
  'An active Live Voice session cannot be closed, deleted, or archived. Stop or replace the Live call first.';

export const DEFAULT_SESSION_BATCH_CONCURRENCY = 4;

export class DaemonDrainingError extends Error {
  override readonly name = 'DaemonDrainingError';
  readonly code = 'daemon_draining';

  constructor() {
    super('The daemon is draining and no longer accepts session maintenance.');
  }
}

export class SessionArchiveCoordinator {
  private readonly exclusive = new Set<string>();
  private readonly shared = new Map<string, number>();
  private readonly sharedDrains = new Map<
    string,
    { promise: Promise<void>; resolve: () => void }
  >();
  private maintenanceSealed = false;
  private activeMaintenance = 0;
  private maintenanceDrain:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;

  constructor(
    private readonly discoverSharedSnapshotConsumers?: <T>(
      repoDir: string,
      operation: SnapshotConsumerOperation<T>,
      resolvedRepoCommonDir?: string,
    ) => Promise<T>,
  ) {}

  readonly withSharedAnchorSnapshotConsumers = async <T>(
    repoDir: string,
    operation: SnapshotConsumerOperation<T>,
    resolvedRepoCommonDir?: string,
  ): Promise<T> =>
    this.discoverSharedSnapshotConsumers?.(
      repoDir,
      operation,
      resolvedRepoCommonDir,
    ) ?? operation(undefined, () => false);

  // Lock keys are canonicalized like every other session-id lookup: batch
  // delete/archive/unarchive lock raw caller spellings while restore locks
  // the request spelling, and on a case-insensitive filesystem both reach
  // the same transcript file — uncanonicalized keys would let a differently
  // cased caller id slip past a held guard and unlink it mid-restore.
  assertNotTransitioning(sessionId: string): void {
    if (this.exclusive.has(normalizeSessionIdForLookup(sessionId))) {
      throw new SessionArchivingError(sessionId);
    }
  }

  async runExclusiveMany<T>(
    sessionIds: string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const uniqueSessionIds = [
      ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
    ];
    for (const sessionId of uniqueSessionIds) {
      this.assertNotTransitioning(sessionId);
      if ((this.shared.get(sessionId) ?? 0) > 0) {
        throw new SessionArchivingError(sessionId, 'shared');
      }
    }
    for (const sessionId of uniqueSessionIds) {
      this.exclusive.add(sessionId);
    }
    this.activeMaintenance++;
    try {
      return await fn();
    } finally {
      for (const sessionId of uniqueSessionIds) {
        this.exclusive.delete(sessionId);
      }
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }

  async runExclusiveAfterShared<T>(
    rawSessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const sessionId = normalizeSessionIdForLookup(rawSessionId);
    this.assertNotTransitioning(sessionId);
    this.exclusive.add(sessionId);
    this.activeMaintenance++;
    try {
      const sharedCount = this.shared.get(sessionId) ?? 0;
      if (sharedCount > 0) {
        let drain = this.sharedDrains.get(sessionId);
        if (!drain) {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => {
            resolve = done;
          });
          drain = { promise, resolve };
          this.sharedDrains.set(sessionId, drain);
        }
        await drain.promise;
      }
      return await fn();
    } finally {
      this.sharedDrains.delete(sessionId);
      this.exclusive.delete(sessionId);
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }

  sealMaintenanceAndWait(): Promise<void> {
    this.maintenanceSealed = true;
    if (this.activeMaintenance === 0) {
      return Promise.resolve();
    }
    if (!this.maintenanceDrain) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      this.maintenanceDrain = { promise, resolve };
    }
    return this.maintenanceDrain.promise;
  }

  async runSharedMany<T>(
    sessionIds: string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.maintenanceSealed) {
      throw new DaemonDrainingError();
    }
    const uniqueSessionIds = [
      ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
    ];
    for (const sessionId of uniqueSessionIds) {
      this.assertNotTransitioning(sessionId);
    }
    for (const sessionId of uniqueSessionIds) {
      this.shared.set(sessionId, (this.shared.get(sessionId) ?? 0) + 1);
    }
    this.activeMaintenance++;
    try {
      return await fn();
    } finally {
      for (const sessionId of uniqueSessionIds) {
        const count = (this.shared.get(sessionId) ?? 1) - 1;
        if (count <= 0) {
          this.shared.delete(sessionId);
          this.sharedDrains.get(sessionId)?.resolve();
          this.sharedDrains.delete(sessionId);
        } else {
          this.shared.set(sessionId, count);
        }
      }
      this.activeMaintenance--;
      if (this.activeMaintenance === 0) {
        this.maintenanceDrain?.resolve();
        this.maintenanceDrain = undefined;
      }
    }
  }
}

type DaemonMaintenanceAction = 'delete' | 'archive' | 'unarchive' | 'move';

interface LeaseMutationResult<T> {
  value?: T;
  mutationApplied: boolean;
  error?: unknown;
  maintenanceError?: unknown;
}

async function runWithDaemonWriterLease<T>(params: {
  action: DaemonMaintenanceAction;
  sessionId: string;
  service: SessionService;
  mutate: (
    assertOwnedAndUnchanged: () => Promise<void>,
    assertCleanupOwned: () => void,
  ) => Promise<{ value: T; mutationApplied: boolean }>;
  mutationAppliedAfterError: () => Promise<boolean>;
  afterMutationApplied: () => Promise<void>;
  reconcileValues?: readonly T[];
}): Promise<LeaseMutationResult<T>> {
  const {
    action,
    sessionId,
    service,
    mutate,
    mutationAppliedAfterError,
    afterMutationApplied,
    reconcileValues = [],
  } = params;
  let lease;
  try {
    const leaseOptions = {
      processKind: 'daemon' as const,
      reclaimPolicy: 'never' as const,
      takeoverPolicy: 'certified' as const,
    };
    try {
      lease = await service.acquireSessionWriterLease(sessionId, leaseOptions);
    } catch (error) {
      if (
        !(error instanceof SessionWriterUnavailableError) &&
        !(error instanceof SessionTranscriptChangedError)
      ) {
        throw error;
      }
      lease =
        (await service.acquireSealedManagedMaintenanceLease(sessionId)) ??
        (await service.acquireSessionMaintenanceLease(sessionId, leaseOptions));
    }
  } catch (error) {
    return { mutationApplied: false, error };
  }

  let value: T | undefined;
  let mutationApplied = false;
  let mutationError: unknown;
  try {
    const mutation = await mutate(
      () => lease.assertOwnedAndUnchanged(),
      () => lease.assertCleanupOwned(),
    );
    value = mutation.value;
    mutationApplied = mutation.mutationApplied;
  } catch (error) {
    mutationError = error;
    try {
      mutationApplied = await mutationAppliedAfterError();
    } catch {
      mutationApplied = false;
    }
  }

  let maintenanceError: unknown;
  if (
    mutationApplied ||
    (value !== undefined && reconcileValues.includes(value))
  ) {
    try {
      await afterMutationApplied();
    } catch (error) {
      maintenanceError = error;
      logSessionArchiveWarning(
        `scheduled task lifecycle update failed action=${action} workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(error),
        )}`,
      );
    }
  }

  let releaseError: unknown;
  try {
    await lease.release();
  } catch (error) {
    releaseError = error;
  }

  if (releaseError !== undefined) {
    logMaintenanceLeaseReleaseFailure({
      action,
      workspace: service.getProjectRoot(),
      sessionId,
      error: releaseError,
      mutationApplied,
    });
    if (mutationError !== undefined) {
      logSessionArchiveWarning(
        `session maintenance mutation also failed action=${action} workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(mutationError),
        )}`,
      );
    }
    return { mutationApplied, error: releaseError, maintenanceError };
  }
  if (mutationError !== undefined) {
    return { mutationApplied, error: mutationError, maintenanceError };
  }
  return { value, mutationApplied, maintenanceError };
}

function logMaintenanceLeaseReleaseFailure(params: {
  action: DaemonMaintenanceAction;
  workspace: string;
  sessionId: string;
  error: unknown;
  mutationApplied: boolean;
}): void {
  const errorKind =
    typeof params.error === 'object' &&
    params.error !== null &&
    typeof (params.error as { errorKind?: unknown }).errorKind === 'string'
      ? (params.error as { errorKind: string }).errorKind
      : 'unknown';
  logSessionArchiveWarning(
    `session maintenance lease release failed action=${params.action} workspace=${safeLogValue(
      params.workspace,
    )} session=${safeLogValue(params.sessionId)} errorKind=${safeLogValue(
      errorKind,
    )} mutationApplied=${params.mutationApplied}`,
  );
}

async function classifySessionLocation(
  service: SessionService,
  sessionId: string,
): Promise<SessionLocation> {
  return service.getMaintainableSessionLocation(sessionId);
}

function sessionLocationError(sessionId: string): SessionConflictError {
  const error = new SessionConflictError(sessionId);
  error.message = `Session "${sessionId}" exists in both active and archived directories. Retry with resolveConflicts: true to keep one copy.`;
  return error;
}

function updateScheduledTaskForMaintenance(
  service: SessionService,
  sessionId: string,
  action: DaemonMaintenanceAction,
  assertCanMutate?: () => void,
): Promise<void> {
  if (action === 'archive') {
    return disableTasksForSessions(service.getProjectRoot(), [sessionId], {
      assertCanCommit: assertCanMutate,
    });
  }
  if (action === 'unarchive') {
    return enableTasksForSessions(
      service.getProjectRoot(),
      [sessionId],
      Date.now(),
      { assertCanCommit: assertCanMutate },
    );
  }
  return removeTasksForSessions(service.getProjectRoot(), [sessionId], {
    assertCanCommit: assertCanMutate,
  });
}

async function reconcileSessionArchiveState(params: {
  service: SessionService;
  sessionId: string;
  action: 'archive' | 'unarchive';
  assertCanMutate?: () => void;
  isSessionLive?: (sessionId: string) => boolean;
}): Promise<void> {
  const { service, sessionId, action, assertCanMutate, isSessionLive } = params;
  const errors: unknown[] = [];
  try {
    assertCanMutate?.();
    await withWorktreeSnapshotAnchorOp(service.getProjectRoot(), () =>
      moveWorktreeSnapshotsWithSession(
        service,
        sessionId,
        action === 'archive' ? 'archived' : 'active',
        isSessionLive,
        service.getWorktreeRoot?.(),
      ),
    );
  } catch (error) {
    errors.push(error);
  }
  try {
    assertCanMutate?.();
    await updateScheduledTaskForMaintenance(
      service,
      sessionId,
      action,
      assertCanMutate,
    );
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `Session ${action} follow-up maintenance failed: ${errors
        .map(errorMessage)
        .join('; ')}`,
    );
  }
}

type DeleteOneResult = (
  | {
      kind: 'removed';
      mutationApplied: boolean;
    }
  | {
      kind: 'notFound';
      mutationApplied: boolean;
    }
  | {
      kind: 'error';
      error: unknown;
      mutationApplied: boolean;
    }
) & { maintenanceError?: unknown };

function isPotentiallyStaleSidecarIndexRefusal(reason: string): boolean {
  return (
    reason.startsWith('checkout shared with ') ||
    reason.startsWith('unreadable sibling sidecar ') ||
    reason.startsWith('sidecar scan failed:') ||
    // A stale index can still hold a sibling tombstone deleted earlier in the
    // batch, making an older-tombstone liveness refusal depend on the index.
    reason.startsWith('superseded session ')
  );
}

async function deletePersistedSessionWithLease(
  service: SessionService,
  sessionId: string,
  assertCanMutate?: () => void,
  options?: {
    batchCleanup?: SessionDeleteBatchContext;
  },
): Promise<DeleteOneResult> {
  const initialLocation = await classifySessionLocation(service, sessionId);
  if (initialLocation === undefined) {
    let maintenanceError: unknown;
    try {
      assertCanMutate?.();
      await updateScheduledTaskForMaintenance(
        service,
        sessionId,
        'delete',
        assertCanMutate,
      );
    } catch (error) {
      maintenanceError = error;
      logSessionArchiveWarning(
        `scheduled task lifecycle update failed action=delete workspace=${safeLogValue(
          service.getProjectRoot(),
        )} session=${safeLogValue(sessionId)} error=${safeLogValue(
          errorMessage(error),
        )}`,
      );
    }
    return {
      kind: 'notFound',
      mutationApplied: false,
      maintenanceError,
    };
  }

  const mutation = await runWithDaemonWriterLease({
    action: 'delete',
    sessionId,
    service,
    mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
      const lockedLocation = await classifySessionLocation(service, sessionId);
      if (lockedLocation === undefined) {
        return {
          value: 'notFound' as const,
          mutationApplied: false,
        };
      }
      const removed = await service.removeSession(sessionId, {
        assertStorageUnchanged: assertOwnedAndUnchanged,
        assertCanMutate,
        assertCleanupOwned,
        ...(options?.batchCleanup
          ? { batchCleanup: options.batchCleanup }
          : {}),
      });
      return {
        value: removed ? ('removed' as const) : ('notFound' as const),
        mutationApplied: removed,
      };
    },
    mutationAppliedAfterError: async () =>
      (await classifySessionLocation(service, sessionId)) === undefined,
    afterMutationApplied: async () => {
      assertCanMutate?.();
      await updateScheduledTaskForMaintenance(
        service,
        sessionId,
        'delete',
        assertCanMutate,
      );
    },
  });
  if (mutation.error !== undefined) {
    return {
      kind: 'error',
      error: mutation.error,
      mutationApplied: mutation.mutationApplied,
      maintenanceError: mutation.maintenanceError,
    };
  }
  return {
    kind: mutation.value ?? 'notFound',
    mutationApplied: mutation.mutationApplied,
    maintenanceError: mutation.maintenanceError,
  };
}

export function sessionLiveOnBridge(
  bridge: Partial<
    Pick<
      AcpSessionBridge,
      'getSessionSummary' | 'hasSessionOrPendingRegistration'
    >
  >,
  candidate: string,
): boolean {
  if (bridge.hasSessionOrPendingRegistration?.(candidate)) {
    return true;
  }
  if (!bridge.getSessionSummary) return true;
  const normalized = normalizeSessionIdForLookup(candidate);
  const ids = normalized === candidate ? [candidate] : [normalized, candidate];
  for (const id of ids) {
    try {
      bridge.getSessionSummary(id);
      return true;
    } catch (error) {
      if (
        !isSessionNotFoundError(error) ||
        (error as SessionNotFoundError).code === 'session_closing'
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function deleteDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  bridge: Pick<AcpSessionBridge, 'closeSession' | 'deleteSessionAttachments'> &
    Partial<
      Pick<AcpSessionBridge, 'getSessionSummary' | 'listWorkspaceSessions'>
    >;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  requireIdle?: boolean;
  includeChildren?: boolean;
  isProtectedLiveSession?: (sessionId: string) => boolean;
  assertCanMutate?: () => void;
  runtimeWorkspaceCwd?: string;
  isClaimWorkspaceActive?: (workspaceCwd: string) => boolean;
  workspaceRegistry?: WorkspaceRegistry;
  onError?: (entry: {
    phase: DaemonDeleteErrorPhase;
    sessionId: string;
    error: string;
  }) => void;
}): Promise<DaemonDeleteSessionsResult> {
  const {
    sessionIds,
    service,
    bridge,
    coordinator,
    coordinatorLockHeld = false,
    requireIdle = false,
    includeChildren = false,
    isProtectedLiveSession,
    assertCanMutate,
    runtimeWorkspaceCwd,
    isClaimWorkspaceActive = () => false,
    workspaceRegistry,
    onError,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  let sidecarIndexPromise:
    | Promise<WorktreeSidecarIndex | undefined>
    | undefined;
  const getSidecarIndex = (
    plan: NonNullable<Awaited<ReturnType<typeof preclassifyWorktreeCleanup>>>,
  ): Promise<WorktreeSidecarIndex | undefined> => {
    if (!sidecarIndexPromise) {
      const dirs = [
        path.dirname(plan.sidecarPath),
        ...(plan.otherStateSidecarDir ? [plan.otherStateSidecarDir] : []),
      ];
      sidecarIndexPromise = buildWorktreeSidecarIndex(dirs).catch(
        () => undefined,
      );
    }
    return sidecarIndexPromise;
  };
  const releaseErrors = new Map<string, unknown>();
  const anchorReleaseCoordinator = new WorktreeAnchorReleaseCoordinator({
    service,
    runtimeWorkspaceCwd,
    withSnapshotConsumers: coordinator.withSharedAnchorSnapshotConsumers,
    logPreserve: logWorktreeCleanupPreserve,
    acquireCleanupLock: acquireWorktreeCleanupLock,
    releaseSessionAnchor: releaseDetachedSnapshotAnchorIfUnused,
    releaseGroupAnchors: releaseDetachedSnapshotAnchorsIfUnused,
    isDrainingError: (error) => error instanceof DaemonDrainingError,
    onReleaseError: (sessionId, error) => releaseErrors.set(sessionId, error),
  });
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  if (includeChildren) assertCanMutate?.();
  const descendantIds = includeChildren
    ? await collectDescendantSessionIds({
        seedIds: uniqueSessionIds,
        service,
        bridge,
        includeArchived: true,
      })
    : [];
  const descendantIdSet = new Set(descendantIds);
  const targetSessionIds =
    descendantIds.length > 0
      ? [...uniqueSessionIds, ...descendantIds]
      : uniqueSessionIds;
  const batchCleanup =
    targetSessionIds.length > 1
      ? service.createDeleteBatchContext()
      : undefined;
  // Whether a superseded session that still names a checkout is running
  // on this runtime's bridge. Only a genuine not-found counts as gone; any
  // other answer, a `session_closing` refusal included, or a bridge
  // without the query counts as live, so the checkout is kept.
  const isSessionLive = (candidate: string): boolean =>
    sessionLiveOnBridge(bridge, candidate);
  // Ownership-verified worktree cleanup (#11024): classify before the
  // record deletion (the deletion destroys the sidecar), execute only
  // after a confirmed removal, all under the worktree ownership lock so
  // no restore or reset can interleave. Only the caller-locked path is
  // armed: with `coordinatorLockHeld` an outer batch lock is already
  // held, taking the worktree lock there would invert the
  // worktree→coordinator order restores and resets follow — and
  // internal-runtime sessions never own Part 4A worktrees.
  const runWithWorktreeCleanup = async (
    sessionId: string,
    mutateSession: () => Promise<DeleteOneResult>,
  ): Promise<DeleteOneResult> => {
    const releaseSnapshotAnchor = async (
      result: DeleteOneResult,
      repoDir?: string,
    ): Promise<DeleteOneResult> => {
      if (result.kind !== 'removed') return result;
      await anchorReleaseCoordinator.queueAnchorRelease(sessionId, repoDir);
      return result;
    };
    // Fast path for sessions with no worktree sidecar at either
    // location: nothing to classify, so go straight to the coordinator
    // without awaiting. Keeping the coordinator call on the task's
    // synchronous prefix preserves the pre-cleanup batch scheduling —
    // an awaited pre-read here reshuffles which sibling reaches
    // `runExclusiveMany` first and made the gate-race test
    // non-deterministic (#11024).
    if (areWorktreeSidecarsAbsent(service, sessionId)) {
      const result = await coordinator.runExclusiveMany(
        [sessionId],
        mutateSession,
      );
      return releaseSnapshotAnchor(result, runtimeWorkspaceCwd);
    }
    const cleanupPlan = await preclassifyWorktreeCleanup(
      service,
      sessionId,
      runtimeWorkspaceCwd,
      { worktreeRoot: service.getWorktreeRoot?.() },
    );
    if (!cleanupPlan) {
      const result = await coordinator.runExclusiveMany(
        [sessionId],
        mutateSession,
      );
      return releaseSnapshotAnchor(result, runtimeWorkspaceCwd);
    }
    const sidecarIndex =
      targetSessionIds.length > 1
        ? await getSidecarIndex(cleanupPlan)
        : undefined;
    const releaseCleanupLock =
      await anchorReleaseCoordinator.acquireCleanupLock(cleanupPlan);
    let deferCleanupLock = false;
    try {
      let ownership = await verifyWorktreeCleanupOwnership(
        cleanupPlan,
        isSessionLive,
        sidecarIndex,
        [],
        isClaimWorkspaceActive,
        false,
        workspaceRegistry,
      );
      if (
        !ownership.ok &&
        sidecarIndex !== undefined &&
        isPotentiallyStaleSidecarIndexRefusal(ownership.reason)
      ) {
        ownership = await verifyWorktreeCleanupOwnership(
          cleanupPlan,
          isSessionLive,
          undefined,
          [],
          isClaimWorkspaceActive,
          false,
          workspaceRegistry,
        );
      }
      if (!ownership.ok) {
        logWorktreeCleanupPreserve(sessionId, ownership.reason);
      }
      const result = await coordinator.runExclusiveMany(
        [sessionId],
        mutateSession,
      );
      if (result.kind === 'removed') {
        if (ownership.ok) {
          try {
            assertCanMutate?.();
            await executeWorktreeCleanup(cleanupPlan, {
              beforePhysicalRemoval: async () => {
                const finalOwnership = await verifyWorktreeCleanupOwnership(
                  cleanupPlan,
                  isSessionLive,
                  undefined,
                  [],
                  isClaimWorkspaceActive,
                  true,
                  workspaceRegistry,
                );
                if (!finalOwnership.ok) {
                  logWorktreeCleanupPreserve(sessionId, finalOwnership.reason);
                }
                return finalOwnership.ok;
              },
            });
          } catch (error) {
            // The capture and its anchor may already be committed: a cleanup
            // failure must never delete the only restorable copy of work.
            logWorktreeCleanupPreserve(
              sessionId,
              `cleanup execution failed: ${errorMessage(error)}`,
            );
          }
          // The explicit runtime has already constrained originalCwd during
          // preclassification. An omitted runtime cannot authorize deleting
          // refs from the repository reported by a persisted sidecar.
          const repoDir = runtimeWorkspaceCwd
            ? cleanupPlan.sidecar.originalCwd
            : undefined;
          deferCleanupLock =
            await anchorReleaseCoordinator.releaseOrDeferLockedSession(
              sessionId,
              cleanupPlan.lockKey,
              repoDir,
              releaseCleanupLock,
            );
          return result;
        }
        return releaseSnapshotAnchor(
          result,
          runtimeWorkspaceCwd ? cleanupPlan.sidecar.originalCwd : undefined,
        );
      }
      return result;
    } finally {
      if (!deferCleanupLock) releaseCleanupLock();
    }
  };
  const deleteOneSession = async (
    sessionId: string,
  ): Promise<DeleteOneResult> => {
    const isAutoDescendant = descendantIdSet.has(sessionId);
    const sessionRequireIdle = requireIdle || isAutoDescendant;
    try {
      const mutateSession = async () => {
        assertCanMutate?.();
        // A Live call can start during discovery or worktree preflight.
        if (isProtectedLiveSession?.(sessionId)) {
          return {
            kind: 'error' as const,
            error: new Error(LIVE_SESSION_MUTATION_BLOCKED_MESSAGE),
            mutationApplied: false,
          };
        }
        const removePersistedSession = async () => {
          const result = await deletePersistedSessionWithLease(
            service,
            sessionId,
            assertCanMutate,
            { batchCleanup },
          );
          if (result.kind === 'error') {
            onError?.({
              phase: 'remove',
              sessionId,
              error: errorMessage(result.error),
            });
            if (!result.mutationApplied) return result;
          }
          try {
            if (assertCanMutate) {
              await bridge.deleteSessionAttachments(sessionId, {
                assertCanCommit: assertCanMutate,
              });
            } else {
              await bridge.deleteSessionAttachments(sessionId);
            }
            return result;
          } catch (error) {
            onError?.({
              phase: 'delete',
              sessionId,
              error: errorMessage(error),
            });
            return {
              kind: 'error' as const,
              error,
              mutationApplied: result.mutationApplied,
              maintenanceError: result.maintenanceError,
            };
          }
        };
        try {
          await bridge.closeSession(sessionId, undefined, {
            forDeletion: true,
            ...(sessionRequireIdle ? { requireIdle: true } : {}),
          });
        } catch (error) {
          // A 'session_closing' refusal means a bridge-internal
          // auto-close (last-detach, idle reaper) is in flight — the
          // child may still hold the checkout as its cwd, so the
          // record must NOT fold into a removal that would arm the
          // destructive cleanup. Only a genuine not-found folds.
          if (
            isSessionNotFoundError(error) &&
            (error as SessionNotFoundError).code !== 'session_closing'
          ) {
            return await removePersistedSession();
          }
          onError?.({
            phase: 'close',
            sessionId,
            error: errorMessage(error),
          });
          return {
            kind: 'error' as const,
            error,
            mutationApplied: false,
          };
        }

        return await removePersistedSession();
      };
      if (coordinatorLockHeld) {
        return await (isAutoDescendant
          ? coordinator.runExclusiveMany([sessionId], mutateSession)
          : mutateSession());
      }
      return await runWithWorktreeCleanup(sessionId, mutateSession);
    } catch (error) {
      if (error instanceof DaemonDrainingError) {
        throw error;
      }
      onError?.({
        phase: 'delete',
        sessionId,
        error: errorMessage(error),
      });
      return {
        kind: 'error' as const,
        error,
        mutationApplied: false,
      };
    }
  };
  const results: DeleteOneResult[] = [];
  try {
    const sessionResults = await mapSettledBounded(
      targetSessionIds,
      DEFAULT_SESSION_BATCH_CONCURRENCY,
      deleteOneSession,
      (error) => error instanceof DaemonDrainingError,
    );
    anchorReleaseCoordinator.revokeSharedDeferredReleases();
    const singleReleaseResults =
      await anchorReleaseCoordinator.waitForStartedSingleReleases();
    const releaseGroups = anchorReleaseCoordinator.pendingReleaseGroups();
    const releaseResults = await Promise.allSettled(
      releaseGroups.map((group) =>
        anchorReleaseCoordinator.releaseGroupAnchors(group),
      ),
    );
    const drainingFailure = [
      ...sessionResults,
      ...singleReleaseResults,
      ...releaseResults,
    ].find(
      (result): result is PromiseRejectedResult =>
        result.status === 'rejected' &&
        result.reason instanceof DaemonDrainingError,
    );
    if (drainingFailure) throw drainingFailure.reason;
    const sessionFailures = sessionResults.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (sessionFailures.length === 1) throw sessionFailures[0]!.reason;
    if (sessionFailures.length > 1) {
      throw new AggregateError(
        sessionFailures.map((result) => result.reason),
        'Some snapshot-anchor lifecycle operations failed',
      );
    }
    for (let index = 0; index < releaseGroups.length; index++) {
      const result = releaseResults[index]!;
      if (result.status === 'rejected') {
        for (const sessionId of releaseGroups[index]!.sessions) {
          releaseErrors.set(sessionId, result.reason);
        }
      }
    }
    for (const result of sessionResults) {
      if (result.status === 'fulfilled') results.push(result.value);
    }
  } finally {
    anchorReleaseCoordinator.releasePendingLocks();
  }
  const removed: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: string }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = targetSessionIds[i]!;
    const result = results[i]!;
    if (result.kind === 'removed') {
      removed.push(sessionId);
    } else if (result.kind === 'notFound') {
      notFound.push(sessionId);
    } else {
      errors.push({ sessionId, error: errorMessage(result.error) });
    }
    if (result.maintenanceError !== undefined) {
      errors.push({
        sessionId,
        error: 'Scheduled task lifecycle update failed.',
      });
    }
    if (releaseErrors.has(sessionId)) {
      errors.push({
        sessionId,
        error: errorMessage(releaseErrors.get(sessionId)),
      });
    }
  }

  return { removed, notFound, errors };
}

export async function deleteDaemonSessionIfOrphan(params: {
  sessionId: string;
  service: SessionService;
  bridge: Pick<
    AcpSessionBridge,
    | 'deleteSessionAttachments'
    | 'getSessionSummary'
    | 'killSession'
    | 'markSessionCatalogChanged'
  >;
  coordinator: SessionArchiveCoordinator;
  runtimeWorkspaceCwd?: string;
}): Promise<boolean> {
  const { sessionId, service, bridge, coordinator, runtimeWorkspaceCwd } =
    params;
  coordinator.assertNotTransitioning(sessionId);
  const result = await coordinator.runExclusiveMany([sessionId], async () => {
    let killed = false;
    try {
      killed = await bridge.killSession(sessionId, {
        requireZeroAttaches: true,
      });
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error;
      killed = true;
    }
    if (!killed) {
      try {
        bridge.getSessionSummary(sessionId);
        return undefined;
      } catch (error) {
        if (!isSessionNotFoundError(error)) throw error;
      }
    }
    const removal = await deletePersistedSessionWithLease(service, sessionId);
    if (removal.kind !== 'error' || removal.mutationApplied) {
      // Mirror deleteDaemonSessions: a reaped orphan is never looked up
      // again, and close() on a persistent store deletes nothing — without
      // this the attachment bytes leak from both storage roots.
      await bridge.deleteSessionAttachments(sessionId);
    }
    return removal;
  });
  if (result === undefined) {
    return false;
  }
  if (result.kind === 'error') {
    throw result.error;
  }
  if (result.kind === 'removed') {
    await releaseDetachedSnapshotAnchorIfUnused({
      service,
      sessionId,
      runtimeWorkspaceCwd,
      withSnapshotConsumers: coordinator.withSharedAnchorSnapshotConsumers,
      logPreserve: logWorktreeCleanupPreserve,
    });
  }
  // The persisted removal succeeded. A live removal already advanced the
  // catalog revision through the lifecycle choke point; this conservative
  // extra mark covers the never-live orphan case and is protocol-permitted.
  bridge.markSessionCatalogChanged();
  return true;
}

export async function assertSessionLoadable(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir?: string,
  options: { allowActiveConflict?: boolean; worktreeRoot?: string } = {},
): Promise<SessionLocation> {
  const service = new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(options.worktreeRoot !== undefined
      ? { worktreeRoot: options.worktreeRoot }
      : {}),
  });
  const location = await service.getSessionLocation(sessionId);
  if (location === 'archived') {
    throw new SessionArchivedError(sessionId);
  }
  if (location === 'conflict') {
    if (options.allowActiveConflict) {
      try {
        await service.findSessionIdIgnoringCase(sessionId);
      } catch (error) {
        if (
          error instanceof SessionIdCaseConflictError &&
          error.reason === 'case_conflict' &&
          error.candidateSessionId === sessionId
        ) {
          return 'active';
        }
        if (!(error instanceof SessionIdCaseConflictError)) throw error;
      }
    }
    throw new SessionConflictError(sessionId);
  }
  return location;
}

export async function resolveSessionIdForRestore(
  service: SessionService,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return await service.findSessionIdIgnoringCase(sessionId);
  } catch (error) {
    if (error instanceof SessionIdCaseConflictError) {
      if (error.candidateSessionId === sessionId) return sessionId;
      throw new SessionConflictError(sessionId);
    }
    throw error;
  }
}

export async function readStoredParentForRestore(
  service: SessionService,
  sessionId: string,
) {
  const storedId = await resolveSessionIdForRestore(service, sessionId);
  if (storedId === undefined) return undefined;
  const metadata = await service.readCreationMetadataIfReadable(
    storedId,
    'active',
  );
  if (!metadata) return undefined;
  return {
    ...(metadata.parentSessionId !== undefined
      ? { parentSessionId: metadata.parentSessionId }
      : {}),
    ...(metadata.personInitiated
      ? { personInitiated: metadata.personInitiated }
      : {}),
  };
}

export async function assertSessionRestorable(
  workspaceCwd: string,
  sessionId: string,
  requestedSessionId: string,
  runtimeBaseDir?: string,
  worktreeRoot?: string,
): Promise<SessionLocation> {
  const location = await new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  }).getSessionLocation(sessionId);
  if (location === 'archived') {
    throw new SessionArchivedError(sessionId);
  }
  if (location === 'conflict') {
    if (sessionId !== requestedSessionId) {
      throw new SessionConflictError(requestedSessionId);
    }
    return 'active';
  }
  return location;
}

export async function assertSessionArchived(
  workspaceCwd: string,
  sessionId: string,
  runtimeBaseDir?: string,
  worktreeRoot?: string,
): Promise<void> {
  const location = await new SessionService(workspaceCwd, {
    runtimeBaseDir,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  }).getSessionLocation(sessionId);
  if (location === 'active') {
    throw new SessionNotArchivedError(sessionId);
  }
  if (location === 'conflict') {
    throw new SessionConflictError(sessionId);
  }
  if (location === undefined) {
    throw new SessionNotFoundError(sessionId);
  }
}

function isSessionNotFoundError(err: unknown): boolean {
  return (
    err instanceof SessionNotFoundError ||
    (err instanceof Error && err.name === 'SessionNotFoundError')
  );
}

function logSessionArchiveResult(
  action: 'archive' | 'unarchive',
  result: {
    requested: string[];
    changed: string[];
    already: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: unknown }>;
  },
): void {
  const changedLabel = action === 'archive' ? 'archived' : 'unarchived';
  const alreadyLabel =
    action === 'archive' ? 'alreadyArchived' : 'alreadyActive';
  const details = [
    `requested=${result.requested.length} requestedIds=${formatSessionIds(result.requested)}`,
    `${changedLabel}=${result.changed.length} ${changedLabel}Ids=${formatSessionIds(result.changed)}`,
    `${alreadyLabel}=${result.already.length} ${alreadyLabel}Ids=${formatSessionIds(result.already)}`,
    `notFound=${result.notFound.length} notFoundIds=${formatSessionIds(result.notFound)}`,
    `errors=${result.errors.length} errorIds=${formatSessionErrors(result.errors)}`,
  ].join(' ');
  writeStderrLine(`qwen serve: sessions ${action} result ${details}`);
}

function formatSessionIds(sessionIds: string[]): string {
  return `[${sessionIds.map((sessionId) => safeLogValue(sessionId)).join(',')}]`;
}

function formatSessionErrors(
  errors: Array<{ sessionId: string; error: unknown }>,
): string {
  return `[${errors
    .map(
      ({ sessionId, error }) =>
        `${safeLogValue(sessionId)}:${safeLogValue(errorMessage(error))}`,
    )
    .join(',')}]`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function logSessionArchiveWarning(message: string): void {
  writeStderrLine(`qwen serve: ${sanitizeLogLine(message)}`);
}

function sanitizeLogLine(message: string): string {
  return message.replace(LOG_LINE_UNSAFE_RE, ' ').slice(0, 4096);
}

export async function archiveDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  bridge: Pick<AcpSessionBridge, 'closeSession'> &
    Partial<Pick<AcpSessionBridge, 'getSessionSummary'>>;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  resolveConflicts?: boolean;
  requireIdle?: boolean;
  isProtectedLiveSession?: (sessionId: string) => boolean;
  assertCanMutate?: () => void;
  assertCanMutateAfterClose?: () => void;
  verifyAfterClose?: () => Promise<void>;
  onSessionOutcome?: (
    sessionId: string,
    outcome: DaemonArchiveSessionOutcome,
  ) => void;
  workspaceRegistry?: WorkspaceRegistry;
}): Promise<DaemonArchiveSessionsResult> {
  const {
    sessionIds,
    service,
    bridge,
    coordinator,
    coordinatorLockHeld = false,
    resolveConflicts = false,
    requireIdle = false,
    isProtectedLiveSession,
    assertCanMutate,
    assertCanMutateAfterClose,
    verifyAfterClose,
    onSessionOutcome,
    workspaceRegistry,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  const results = await mapBounded(
    uniqueSessionIds,
    DEFAULT_SESSION_BATCH_CONCURRENCY,
    async (sessionId) => {
      try {
        const mutateSession = async () => {
          assertCanMutate?.();
          // A Live call can start while a queued batch item is waiting.
          if (isProtectedLiveSession?.(sessionId)) {
            return {
              kind: 'error' as const,
              error: new Error(LIVE_SESSION_MUTATION_BLOCKED_MESSAGE),
              mutationApplied: false,
            };
          }
          try {
            await bridge.closeSession(sessionId, undefined, {
              requireAgentClose: true,
              requireIdle,
            });
          } catch (error) {
            if (
              !isSessionNotFoundError(error) ||
              (error as SessionNotFoundError).code === 'session_closing'
            ) {
              return {
                kind: 'error' as const,
                error,
                mutationApplied: false,
              };
            }
          }
          const assertPostClose = assertCanMutateAfterClose ?? assertCanMutate;

          const initialLocation = await classifySessionLocation(
            service,
            sessionId,
          );
          if (initialLocation === undefined) {
            return { kind: 'notFound' as const, mutationApplied: false };
          }
          if (initialLocation === 'conflict' && !resolveConflicts) {
            return {
              kind: 'error' as const,
              error: sessionLocationError(sessionId),
              mutationApplied: false,
            };
          }

          const mutation = await runWithDaemonWriterLease({
            action: 'archive',
            sessionId,
            service,
            mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
              const lockedLocation = await classifySessionLocation(
                service,
                sessionId,
              );
              if (lockedLocation === undefined) {
                return {
                  value: 'notFound' as const,
                  mutationApplied: false,
                };
              }
              if (lockedLocation === 'conflict' && !resolveConflicts) {
                throw sessionLocationError(sessionId);
              }
              await verifyAfterClose?.();
              const result = await service.archiveSessions([sessionId], {
                resolveConflicts,
                assertStorageUnchanged: assertOwnedAndUnchanged,
                assertCanMutate: assertPostClose,
                assertCleanupOwned,
              });
              if (result.errors[0]) throw result.errors[0].error;
              if (result.archived.length > 0) {
                return {
                  value: result.resolvedConflicts.length
                    ? ('resolvedConflict' as const)
                    : ('archived' as const),
                  mutationApplied: true,
                };
              }
              return {
                value:
                  result.alreadyArchived.length > 0
                    ? ('alreadyArchived' as const)
                    : ('notFound' as const),
                mutationApplied: false,
              };
            },
            mutationAppliedAfterError: async () =>
              (await classifySessionLocation(service, sessionId)) ===
              'archived',
            afterMutationApplied: () =>
              reconcileSessionArchiveState({
                service,
                sessionId,
                action: 'archive',
                assertCanMutate: assertPostClose,
                isSessionLive:
                  bridge.getSessionSummary !== undefined
                    ? (id) => sessionLiveOnBridge(bridge, id)
                    : undefined,
              }),
            reconcileValues: ['alreadyArchived'],
          });
          if (mutation.error !== undefined) {
            return {
              kind: 'error' as const,
              error: mutation.error,
              mutationApplied: mutation.mutationApplied,
              maintenanceError: mutation.maintenanceError,
            };
          }
          return {
            kind: mutation.value ?? 'notFound',
            mutationApplied: mutation.mutationApplied,
            maintenanceError: mutation.maintenanceError,
          };
        };
        return await (coordinatorLockHeld
          ? mutateSession()
          : withWorktreeArchiveMove(service, sessionId, 'active', () =>
              coordinator.runExclusiveMany([sessionId], mutateSession),
            ));
      } catch (error) {
        if (error instanceof DaemonDrainingError) {
          throw error;
        }
        return {
          kind: 'error' as const,
          error,
          mutationApplied: false,
          maintenanceError: undefined,
        };
      }
    },
  );

  const archived: string[] = [];
  const alreadyArchived: string[] = [];
  const resolvedConflicts: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: unknown }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = uniqueSessionIds[i]!;
    const result = results[i]!;
    const error = result.kind === 'error' ? result.error : undefined;
    const maintenanceError =
      'maintenanceError' in result ? result.maintenanceError : undefined;
    onSessionOutcome?.(sessionId, {
      applied:
        result.kind === 'archived' ||
        result.kind === 'resolvedConflict' ||
        (result.kind === 'error' && result.mutationApplied === true),
      ...(error !== undefined ? { error } : {}),
      ...(maintenanceError !== undefined ? { maintenanceError } : {}),
    });
    if (result.kind === 'archived') archived.push(sessionId);
    else if (result.kind === 'resolvedConflict') {
      archived.push(sessionId);
      resolvedConflicts.push(sessionId);
    } else if (result.kind === 'alreadyArchived') {
      alreadyArchived.push(sessionId);
    } else if (result.kind === 'notFound') notFound.push(sessionId);
    else errors.push({ sessionId, error: result.error });
    if ('maintenanceError' in result && result.maintenanceError !== undefined) {
      errors.push({ sessionId, error: result.maintenanceError });
    }
  }

  logSessionArchiveResult('archive', {
    requested: uniqueSessionIds,
    changed: archived,
    already: alreadyArchived,
    notFound,
    errors,
  });

  if (
    archived.some((sessionId) => !areWorktreeSidecarsAbsent(service, sessionId))
  ) {
    const trigger = () => {
      if (workspaceRegistry !== undefined) {
        triggerWorktreeRetentionSweep(workspaceRegistry);
      } else {
        triggerWorktreeRetentionSweepForCoordinator(coordinator);
      }
    };
    if (coordinatorLockHeld) {
      setImmediate(trigger).unref();
    } else {
      trigger();
    }
  }

  return {
    archived,
    alreadyArchived,
    resolvedConflicts,
    notFound,
    errors,
  };
}

async function collectDescendantSessionIds(params: {
  seedIds: readonly string[];
  service: SessionService;
  bridge: Partial<Pick<AcpSessionBridge, 'listWorkspaceSessions'>>;
  includeArchived: boolean;
  failOnUnreadableForRoot?: string;
}): Promise<string[]> {
  const { seedIds, service, bridge, includeArchived, failOnUnreadableForRoot } =
    params;
  const seedSet = new Set(seedIds.map(normalizeSessionIdForLookup));
  if (seedSet.size === 0) return [];
  const children = new Map<string, Set<string>>();
  const add = (item: { sessionId: string; parentSessionId?: string }) => {
    if (!item.parentSessionId) return;
    const parent = normalizeSessionIdForLookup(item.parentSessionId);
    const child = normalizeSessionIdForLookup(item.sessionId);
    if (!parent || !child || parent === child) return;
    const ids = children.get(parent) ?? new Set<string>();
    ids.add(child);
    children.set(parent, ids);
  };
  const states: Array<'active' | 'archived'> = includeArchived
    ? ['active', 'archived']
    : ['active'];
  const projectDir = path.dirname(service.getChatsDirForArchiveState('active'));
  for (const state of states) {
    const chatsDir = service.getChatsDirForArchiveState(state);
    let ids: string[];
    try {
      const project = await realpath(projectDir);
      const dir = await realpath(chatsDir);
      const relative = path.relative(project, dir);
      if (
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        throw new Error('chats directory outside project root');
      }
      const entries = await readdir(dir, { withFileTypes: true });
      ids = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map((entry) => entry.name.slice(0, -'.jsonl'.length));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (failOnUnreadableForRoot !== undefined) {
        throw new SessionMoveError(
          failOnUnreadableForRoot,
          'unreadable_session',
        );
      }
      // Removing an id touches both states, even for a live-only match.
      logSessionArchiveWarning(
        `delete descendant scan skipped: unsafe ${state} directory (${errorMessage(error)})`,
      );
      return [];
    }
    if (!ids.length) continue;
    const archiveMetadata =
      state === 'archived' ? await readArchiveMetadataMap(chatsDir) : undefined;
    const parents: Array<string | undefined> = [];
    let next = 0;
    const workers = Math.min(includeArchived ? 8 : 1, ids.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        const scratchBuffer = Buffer.alloc(CATALOG_HEAD_WINDOW_BUF_SIZE);
        while (next < ids.length) {
          const index = next++;
          const id = ids[index]!;
          const item = await service.readCatalogSessionItem(id, state, {
            scratchBuffer,
            archiveMetadata,
          });
          if (item === undefined) {
            if (failOnUnreadableForRoot !== undefined) {
              throw new SessionMoveError(
                failOnUnreadableForRoot,
                'unreadable_session',
              );
            }
            const meta = await service.readCreationMetadataIfReadable(
              id,
              state,
            );
            if (!meta) {
              logSessionArchiveWarning(
                `delete descendant scan skipped unreadable ${state} transcript "${id}"`,
              );
            }
            parents[index] = meta?.parentSessionId;
          } else if (
            item &&
            normalizeSessionIdForLookup(item.sessionId) ===
              normalizeSessionIdForLookup(id)
          ) {
            parents[index] = item.parentSessionId;
          }
        }
      }),
    );
    parents.forEach((parentSessionId, index) =>
      add({ sessionId: ids[index]!, parentSessionId }),
    );
  }
  if (typeof bridge.listWorkspaceSessions === 'function') {
    for (const item of bridge.listWorkspaceSessions(service.getProjectRoot()))
      add(item);
  }
  const seen = new Set(seedSet);
  const queue = [...seedSet];
  const descendants: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i]!) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
      descendants.push(child);
    }
  }
  return descendants;
}

/** Discover the whole source-workspace subtree, including collapsed and off-page rows. */
export async function sessionMoveIds(
  sessionId: string,
  source: SessionService,
  bridge: Pick<AcpSessionBridge, 'listWorkspaceSessions'>,
): Promise<string[]> {
  const root = normalizeSessionIdForLookup(sessionId);
  return [
    root,
    ...(await collectDescendantSessionIds({
      seedIds: [root],
      service: source,
      bridge,
      includeArchived: false,
      failOnUnreadableForRoot: sessionId,
    })),
  ];
}

/** The archive coordinator holds every member until the move finishes. */
export async function moveDaemonSession(params: {
  sessionIds: string[];
  source: SessionService;
  target: SessionService;
  sourceRuntime?: WorkspaceRuntime;
  targetRuntime?: WorkspaceRuntime;
  bridge: Pick<
    AcpSessionBridge,
    | 'closeSession'
    | 'getSessionSummary'
    | 'hasSessionAttachments'
    | 'listWorkspaceSessions'
  >;
  assertCanMutate: () => void;
  protectedWorkspaceCwds?: readonly string[];
  onWarning?: (message: string) => void;
}): Promise<WorktreeMoveFinalResult> {
  const {
    sessionIds,
    source,
    target,
    sourceRuntime,
    targetRuntime,
    bridge,
    assertCanMutate,
    protectedWorkspaceCwds,
    onWarning,
  } = params;
  const projectRoot = source.getProjectRoot();
  const selected = new Set(sessionIds);
  const assertNoScheduledTasks = (tasks: readonly DurableCronTask[]) => {
    for (const task of tasks) {
      if (!task.sessionId) continue;
      const id = normalizeSessionIdForLookup(task.sessionId);
      if (selected.has(id)) throw new SessionMoveError(id, 'scheduled_task');
    }
  };
  const assertNoAttachments = async (id: string, stored: string) => {
    await checkReportMove(source, target, id);
    if (
      (await bridge.hasSessionAttachments(id)) ||
      (stored !== id && (await bridge.hasSessionAttachments(stored)))
    ) {
      throw new SessionMoveError(id, 'attachments');
    }
  };
  assertNoScheduledTasks(await readCronTasks(projectRoot));

  const storedIds = new Map<string, string>();
  const storedToOriginal = new Map<string, string>();
  for (const id of sessionIds) {
    const persistedId = await resolveSessionIdForRestore(source, id);
    const stored = persistedId ?? id;
    storedIds.set(id, stored);
    storedToOriginal.set(stored, id);
    source.assertSessionMoveStorageCompatible(stored, target);
    try {
      const summary = bridge.getSessionSummary(id);
      if (summary.sourceType === 'channel')
        throw new SessionMoveError(id, 'channel');
      if (
        summary.hasActivePrompt ||
        summary.pendingPromptCount ||
        summary.hasRunningBackgroundTasks ||
        (summary.activeWorkState !== undefined &&
          summary.activeWorkState !== 'idle')
      ) {
        throw new SessionBusyError(id);
      }
    } catch (error) {
      if (!isSessionNotFoundError(error)) throw error;
      if ((error as SessionNotFoundError).code === 'session_closing')
        throw error;
      if (!persistedId) throw new SessionMoveError(id, 'not_found');
    }
    const worktreePlan = await preflightWorktreeSessionMove({
      sessionId: id,
      persistedSessionId: stored,
      source,
      target,
      sourceRuntime,
      targetRuntime,
      onWarning,
    });
    await source.assertSessionMoveSupported(stored, target, {
      allowWorktree: worktreePlan.kind !== 'none',
    });
    await assertNoAttachments(id, stored);
  }
  const movedSessions = [...new Set(storedIds.values())]
    .sort()
    .map((persistedSessionId) => ({
      sessionId: storedToOriginal.get(persistedSessionId) ?? persistedSessionId,
      persistedSessionId,
    }));
  const preflightWorktreeEntries = () =>
    preflightWorktreeSessionMoves({
      sessions: movedSessions,
      source,
      target,
      sourceRuntime,
      targetRuntime,
      onWarning,
    });

  for (const id of sessionIds) {
    assertCanMutate();
    try {
      await bridge.closeSession(id, undefined, {
        requireAgentClose: true,
        requireIdle: true,
      });
    } catch (error) {
      if (
        !isSessionNotFoundError(error) ||
        (error as SessionNotFoundError).code === 'session_closing'
      )
        throw error;
    }
  }

  const persisted = [...storedIds.values()].sort();
  const writers: Array<{ check: () => Promise<void>; cleanup: () => void }> =
    [];
  let finalResult: WorktreeMoveFinalResult = {};
  const commit = async () => {
    // A live session can spawn a child or publish a task binding during preflight.
    const current = await sessionMoveIds(sessionIds[0]!, source, bridge);
    if (
      current.length !== selected.size ||
      current.some((id) => !selected.has(id))
    ) {
      throw new SessionBusyError(sessionIds[0]!);
    }
    await updateCronTasks(projectRoot, (tasks) => {
      assertNoScheduledTasks(tasks);
      return tasks;
    });
    for (const [id, stored] of storedIds) await assertNoAttachments(id, stored);

    const worktreeEntries = await preflightWorktreeEntries();
    const { staged, relocations } = await stageWorktreeSessionMoves({
      entries: worktreeEntries,
      target,
      source,
      onWarning,
    });
    let publishedSessionIds: readonly string[] = [];
    try {
      await withReportMove(
        source,
        target,
        persisted,
        assertCanMutate,
        (assertReady) =>
          source.moveSessionsToProject(persisted, target, {
            assertStorageUnchanged: async () => {
              for (const writer of writers) await writer.check();
            },
            assertCanMutate: assertReady,
            assertCleanupOwned: () => {
              for (const writer of writers) writer.cleanup();
            },
            ...(relocations.size > 0 ? { relocations } : {}),
            onPublished: (ids) => {
              publishedSessionIds = [...ids];
            },
          }),
        (id) => publishedSessionIds.includes(id),
      );
    } catch (error) {
      // Once target transcripts are published, moved sessions point at the
      // staged worktrees; deleting those checkouts would be worse than
      // leaving the partial move for cleanup.
      const keep = new Set(publishedSessionIds);
      for (const id of publishedSessionIds) {
        const relocation = relocations.get(id);
        if (!relocation) continue;
        const cwd = path.resolve(relocation.cwd);
        for (const entry of staged) {
          const targetWorktreePath = entry.staged.targetWorktreePath;
          if (!targetWorktreePath) continue;
          const relative = path.relative(path.resolve(targetWorktreePath), cwd);
          if (isContainedRelative(relative)) {
            keep.add(entry.persistedSessionId);
            keep.add(entry.sessionId);
          }
        }
      }
      const toRollback = staged.filter(
        (entry) =>
          !keep.has(entry.persistedSessionId) && !keep.has(entry.sessionId),
      );
      if (toRollback.length > 0) {
        await rollbackWorktreeSessionMoves(toRollback);
      }
      if (keep.size > 0 && staged.length > 0) {
        onWarning?.(
          'moveSession: target sessions were published before an error; keeping their staged target worktrees',
        );
      }
      throw error;
    }
    finalResult = await finalizeWorktreeSessionMoves({
      staged,
      rootSessionId: sessionIds[0]!,
      target,
      protectedWorkspaceCwds,
      onWarning,
    });
  };
  const withWriter = async (index: number): Promise<void> => {
    const mutation = await runWithDaemonWriterLease({
      action: 'move',
      sessionId: persisted[index]!,
      service: source,
      mutate: async (check, cleanup) => {
        writers.push({ check, cleanup });
        if (writers.length === persisted.length) await commit();
        else await withWriter(index + 1);
        return { value: undefined, mutationApplied: true };
      },
      mutationAppliedAfterError: async () => false,
      afterMutationApplied: async () => {},
    });
    if (mutation.error !== undefined) throw mutation.error;
  };
  await withWriter(0);
  return finalResult;
}
export async function unarchiveDaemonSessions(params: {
  sessionIds: string[];
  service: SessionService;
  coordinator: SessionArchiveCoordinator;
  coordinatorLockHeld?: boolean;
  resolveConflicts?: boolean;
  assertCanMutate?: () => void;
}): Promise<DaemonUnarchiveSessionsResult> {
  const {
    sessionIds,
    service,
    coordinator,
    coordinatorLockHeld = false,
    resolveConflicts = false,
    assertCanMutate,
  } = params;
  const uniqueSessionIds = [
    ...new Set(sessionIds.map(normalizeSessionIdForLookup)),
  ];
  if (!coordinatorLockHeld) {
    for (const sessionId of uniqueSessionIds) {
      coordinator.assertNotTransitioning(sessionId);
    }
  }
  const results = await mapBounded(
    uniqueSessionIds,
    DEFAULT_SESSION_BATCH_CONCURRENCY,
    async (sessionId) => {
      try {
        const mutateSession = async () => {
          assertCanMutate?.();
          const initialLocation = await classifySessionLocation(
            service,
            sessionId,
          );
          if (initialLocation === undefined) {
            return { kind: 'notFound' as const, mutationApplied: false };
          }
          if (initialLocation === 'conflict' && !resolveConflicts) {
            return {
              kind: 'error' as const,
              error: sessionLocationError(sessionId),
              mutationApplied: false,
            };
          }

          const mutation = await runWithDaemonWriterLease({
            action: 'unarchive',
            sessionId,
            service,
            mutate: async (assertOwnedAndUnchanged, assertCleanupOwned) => {
              const lockedLocation = await classifySessionLocation(
                service,
                sessionId,
              );
              if (lockedLocation === undefined) {
                return {
                  value: 'notFound' as const,
                  mutationApplied: false,
                };
              }
              if (lockedLocation === 'conflict' && !resolveConflicts) {
                throw sessionLocationError(sessionId);
              }
              const result = await service.unarchiveSessions([sessionId], {
                resolveConflicts,
                assertStorageUnchanged: assertOwnedAndUnchanged,
                assertCanMutate,
                assertCleanupOwned,
              });
              if (result.errors[0]) throw result.errors[0].error;
              if (result.unarchived.length > 0) {
                return {
                  value: result.resolvedConflicts.length
                    ? ('resolvedConflict' as const)
                    : ('unarchived' as const),
                  mutationApplied: true,
                };
              }
              return {
                value:
                  result.alreadyActive.length > 0
                    ? ('alreadyActive' as const)
                    : ('notFound' as const),
                mutationApplied: false,
              };
            },
            mutationAppliedAfterError: async () =>
              (await classifySessionLocation(service, sessionId)) === 'active',
            afterMutationApplied: () =>
              reconcileSessionArchiveState({
                service,
                sessionId,
                action: 'unarchive',
                assertCanMutate,
              }),
            reconcileValues: ['alreadyActive'],
          });
          if (mutation.error !== undefined) {
            return {
              kind: 'error' as const,
              error: mutation.error,
              mutationApplied: mutation.mutationApplied,
              maintenanceError: mutation.maintenanceError,
            };
          }
          return {
            kind: mutation.value ?? 'notFound',
            mutationApplied: mutation.mutationApplied,
            maintenanceError: mutation.maintenanceError,
          };
        };
        return await (coordinatorLockHeld
          ? mutateSession()
          : withWorktreeArchiveMove(service, sessionId, 'archived', () =>
              coordinator.runExclusiveMany([sessionId], mutateSession),
            ));
      } catch (error) {
        if (error instanceof DaemonDrainingError) {
          throw error;
        }
        return {
          kind: 'error' as const,
          error,
          mutationApplied: false,
          maintenanceError: undefined,
        };
      }
    },
  );

  const unarchived: string[] = [];
  const alreadyActive: string[] = [];
  const resolvedConflicts: string[] = [];
  const notFound: string[] = [];
  const errors: Array<{ sessionId: string; error: unknown }> = [];
  for (let i = 0; i < results.length; i++) {
    const sessionId = uniqueSessionIds[i]!;
    const result = results[i]!;
    if (result.kind === 'unarchived') unarchived.push(sessionId);
    else if (result.kind === 'resolvedConflict') {
      unarchived.push(sessionId);
      resolvedConflicts.push(sessionId);
    } else if (result.kind === 'alreadyActive') alreadyActive.push(sessionId);
    else if (result.kind === 'notFound') notFound.push(sessionId);
    else errors.push({ sessionId, error: result.error });
    if (result.maintenanceError !== undefined) {
      errors.push({ sessionId, error: result.maintenanceError });
    }
  }

  logSessionArchiveResult('unarchive', {
    requested: uniqueSessionIds,
    changed: unarchived,
    already: alreadyActive,
    notFound,
    errors,
  });

  return {
    unarchived,
    alreadyActive,
    resolvedConflicts,
    notFound,
    errors,
  };
}
