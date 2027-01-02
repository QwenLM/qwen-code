/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AcpSessionBridge,
  BranchWhilePromptActiveError,
  SessionConflictError,
  SessionNotFoundError,
  SystemOverloadedError,
} from '../../acp-session-bridge.js';
import {
  GitWorktreeService,
  WorktreeMarkerCommittedError,
  readWorktreeSessionMarkerStrict,
  transferWorktreeSessionMarkerOwner,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import type { Application, Request, RequestHandler, Response } from 'express';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../../workspace-registry.js';
import { createRestoreProgressRegistry } from './worktree-restore-progress.js';
import {
  WorktreeResetActiveError,
  WorktreeResetInvalidStateError,
  WorktreeResetUnsupportedError,
} from '../../server/worktree-reset-errors.js';
import type { WorktreeRestoreHandoff } from '../../server/session-restore.js';
import {
  WorktreeRestoreUnavailableError,
  assertNotRetirementFenced,
  restoreWorktreeFromSessionSnapshot,
} from '../../server/session-worktree-restore.js';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import { acquireWorktreeOwnershipOp } from '../../server/worktree-ownership-op.js';
import {
  assertAnyManagedRootContained,
  isWorktreePathInManagedRoots,
  readRuntimeWorktreeRootForRoute,
} from '../../server/worktree-root.js';
import {
  clearWorktreeSession,
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../../workspace-runtime-storage.js';
import {
  deleteDaemonSessionIfOrphan,
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from '../../server/session-archive.js';
import type { SendBridgeError } from '../../server/error-response.js';
import { setDaemonTelemetryWorkspace } from '../../server/telemetry.js';
import type { LoadAdmissionSnapshot } from '../../load-admission.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import type { ParsedSessionRestoreFields } from '../restore-request-fields.js';
import { invalidateSessionListsAndMarkCatalog } from '../session-catalog.js';
import { isClientDisconnected } from '../../server/client-disconnect.js';
import { isInternalWorkspaceRuntime } from '../../workspace-runtime-visibility.js';
import { normalizeSessionIdForLookup } from '../../support/config/session-id.js';
import {
  parseOptionalApprovalMode,
  parseRequestedSessionSource,
  parseSessionRestoreFields,
} from '../session-request-parsers.js';
import { parseVirtualSubagentSessionId } from '../../virtual-subagent-sessions.js';
import * as path from 'node:path';
import { realpathAsync } from '../../workspace-route-runtime.js';
import {
  parseClientIdHeader,
  requireSessionId,
  safeBody,
} from '../../server/request-helpers.js';
import * as wtInit from '../worktree-initial-cwd.js';
import {
  isSessionNotFoundError,
  isValidGitBranchName,
  sendConversationRuntimeError,
  type CaptureRuntimeGenerationAssertion,
  type ResolveRuntimeForSessionRestore,
  type RunOwnerRuntimeActivity,
} from './shared.js';

export interface SessionWorktreeOwnershipRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  getLoadAdmissionSnapshot?: () => LoadAdmissionSnapshot;
  daemonLog?: DaemonLogger;
  captureRuntimeGenerationAssertion: CaptureRuntimeGenerationAssertion;
  resolveRuntimeForSessionRestore: ResolveRuntimeForSessionRestore;
  runOwnerRuntimeActivity: RunOwnerRuntimeActivity;
  restoreSessionHandler: (
    action: 'load' | 'resume',
    parsedFields?: ParsedSessionRestoreFields,
    worktreeRestoreHandoff?: WorktreeRestoreHandoff,
  ) => (req: Request, res: Response) => Promise<void>;
}

function isSideRequestOnlyBusy(summary: {
  hasActivePrompt: boolean;
  hasActiveSideRequest?: boolean;
  pendingPromptCount?: number;
  pendingInteractionCount?: number;
}): boolean {
  return (
    summary.hasActiveSideRequest === true &&
    !summary.hasActivePrompt &&
    (summary.pendingPromptCount ?? 0) === 0 &&
    (summary.pendingInteractionCount ?? 0) === 0
  );
}

export function createWorktreeOwnershipTargetResolver(
  daemonLog?: DaemonLogger,
): (
  runtime: WorkspaceRuntime,
  workspaceCwd: string,
  sidecar: WorktreeSession,
  sessionId: string,
) => Promise<{ realTarget: string; candidateRoots: string[] }> {
  const resolveWorktreeOwnershipTarget = async (
    runtime: WorkspaceRuntime,
    workspaceCwd: string,
    sidecar: WorktreeSession,
    sessionId: string,
  ): Promise<{ realTarget: string; candidateRoots: string[] }> => {
    // Every refusal here is the typed invalid-state 409: the specific
    // reason goes to the daemon log, never to the wire. Returns the error
    // so call sites `throw invalidState(...)` explicitly (definite-
    // assignment analysis does not follow never-returning calls in catch).
    const invalidState = (reason: string): WorktreeResetInvalidStateError => {
      daemonLog?.warn('worktree reset rejected sidecar state', {
        sessionId,
        reason,
      });
      return new WorktreeResetInvalidStateError(sessionId);
    };
    if (sidecar.worktreeRemoved !== undefined) {
      throw new WorktreeRestoreUnavailableError(
        'This session has a retained worktree. Use /session/:id/worktree-restore before modifying it.',
      );
    }
    const realWorkspace = await realpathAsync(workspaceCwd);
    if (sidecar.workspaceCwd !== undefined) {
      let realSidecarWorkspace: string;
      try {
        realSidecarWorkspace = await realpathAsync(sidecar.workspaceCwd);
      } catch {
        throw invalidState('sidecar workspace is missing or inaccessible');
      }
      if (realSidecarWorkspace !== realWorkspace) {
        throw invalidState('sidecar belongs to another workspace');
      }
    }
    const workspaceRoots = [realWorkspace];
    let repoTop: string | null = null;
    try {
      repoTop = await new GitWorktreeService(realWorkspace).getRepoTopLevel();
    } catch {
      // A missing repository makes containment validation fail below.
    }
    if (repoTop && repoTop !== realWorkspace) {
      workspaceRoots.push(await realpathAsync(repoTop));
    }
    let realOriginalCwd: string;
    try {
      realOriginalCwd = await realpathAsync(sidecar.originalCwd);
    } catch {
      throw invalidState('sidecar original cwd is missing or inaccessible');
    }
    if (!workspaceRoots.includes(realOriginalCwd)) {
      throw invalidState('sidecar original cwd is outside the accepted roots');
    }
    // Let InvalidWorktreeRootError propagate so sendBridgeError maps it to
    // HTTP 400 `invalid_worktree_root` instead of misblaming the sidecar with
    // 409 `worktree_reset_invalid_state`.
    const parsedWorktreeRoot = readRuntimeWorktreeRootForRoute(runtime);
    assertAnyManagedRootContained(workspaceRoots, parsedWorktreeRoot);
    const candidateRoots = await Promise.all(
      workspaceRoots.map(async (root) => {
        const candidate = path.join(root, ...parsedWorktreeRoot.segments);
        try {
          return await realpathAsync(candidate);
        } catch {
          return path.resolve(candidate);
        }
      }),
    );
    // Also the ownership lock key, so it must keep the rule stated in
    // `server/worktree-ownership-op.ts`.
    let realTarget: string;
    try {
      realTarget = await realpathAsync(sidecar.worktreePath);
    } catch {
      throw invalidState('worktree checkout is missing or inaccessible');
    }
    const contained = isWorktreePathInManagedRoots(
      realTarget,
      workspaceRoots,
      parsedWorktreeRoot,
    );
    if (!contained) {
      throw invalidState('worktree path failed containment');
    }
    return { realTarget, candidateRoots };
  };
  return resolveWorktreeOwnershipTarget;
}

export function registerSessionWorktreeOwnershipRoutes(
  app: Application,
  deps: SessionWorktreeOwnershipRouteDeps,
): void {
  const {
    archiveCoordinator,
    mutate,
    sendBridgeError,
    getLoadAdmissionSnapshot,
    daemonLog,
    captureRuntimeGenerationAssertion,
    resolveRuntimeForSessionRestore,
    runOwnerRuntimeActivity,
    restoreSessionHandler,
  } = deps;
  const resolveWorktreeOwnershipTarget =
    createWorktreeOwnershipTargetResolver(daemonLog);

  // ── Worktree reset (ownership transfer) ──────────────────────────
  // POST /session/:id/worktree-reset moves a worktree session's checkout
  // ownership to a fresh replacement session: spawn in the root workspace,
  // relocate into the checkout, link the sidecar pair (supersedes /
  // supersededBy), flip the marker, then attest persisted-v1. The transfer
  // holds the worktree-keyed ownership lock for its whole duration, so a
  // restore can never pass its ownership validation mid-transfer, and two
  // resets for one checkout serialize. See
  // docs/design/channel-named-sessions-part4b.md for the full protocol.
  const worktreeResetHandler = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const route = 'POST /session/:id/worktree-reset';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (parseVirtualSubagentSessionId(sessionId)) {
      res.status(400).json({
        error: 'Virtual subagent sessions do not support worktree reset',
        code: 'unsupported_action',
        sessionId,
      });
      return;
    }
    const body = safeBody(req);
    let resolvedRuntime:
      | { runtime: WorkspaceRuntime; workspaceCwd: string }
      | undefined;
    try {
      resolvedRuntime = await resolveRuntimeForSessionRestore(
        body,
        res,
        route,
        sessionId,
      );
    } catch (err) {
      if (sendConversationRuntimeError(res, err)) return;
      sendBridgeError(res, err, { route, sessionId });
      return;
    }
    if (resolvedRuntime === undefined) return;
    const { runtime, workspaceCwd } = resolvedRuntime;
    const approvalMode = parseOptionalApprovalMode(body, res);
    if (approvalMode === null) return;
    const source = parseRequestedSessionSource(body, res);
    if (source === null) return;
    const clientId = parseClientIdHeader(req, res);
    if (clientId === null) return;
    const modelServiceId =
      typeof body['modelServiceId'] === 'string'
        ? (body['modelServiceId'] as string)
        : undefined;
    const assertRuntimeGenerationOpen =
      captureRuntimeGenerationAssertion(runtime);
    try {
      await runOwnerRuntimeActivity(runtime, () =>
        archiveCoordinator.runSharedMany([sessionId], async () => {
          // Validate worktree.root syntax and containment before session lookup
          // so a corrupt or symlinked setting fails closed with 400
          // `invalid_worktree_root` instead of hiding the session behind 404.
          assertAnyManagedRootContained(
            [runtime.workspaceCwd],
            readRuntimeWorktreeRootForRoute(runtime),
          );
          await runtime.waitForBranchWorktreeRecovery?.();
          runtime.generationGuard?.assertOpen();
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          // The session record must exist (this resolver also normalizes
          // legacy case-variant spellings to the stored id).
          const storageSessionId = await resolveSessionIdForRestore(
            sessionService,
            sessionId,
          );
          if (storageSessionId === undefined) {
            throw new SessionNotFoundError(sessionId);
          }
          const oldSidecarPath =
            sessionService.getWorktreeSessionPath(storageSessionId);
          if (
            runtime.bridge.setSessionResetPending === undefined ||
            runtime.bridge.clearSessionResetPending === undefined ||
            runtime.bridge.clearSessionWorktree === undefined ||
            runtime.bridge.severSessionClients === undefined
          ) {
            throw new Error('Bridge does not support worktree reset');
          }
          // Pre-read (unlocked) only to locate the worktree and classify the
          // entry; every value that drives a decision is re-read under the
          // ownership lock.
          const preRead = await readWorktreeSessionStrict(oldSidecarPath);
          if (
            preRead.state === 'missing' ||
            (preRead.state === 'valid' &&
              preRead.session.workspaceCwd === undefined)
          ) {
            throw new WorktreeResetUnsupportedError(sessionId);
          }
          if (preRead.state !== 'valid') {
            daemonLog?.warn('worktree reset rejected invalid sidecar', {
              sessionId,
              reason: preRead.reason,
            });
            throw new WorktreeResetInvalidStateError(sessionId);
          }
          const preTarget = await resolveWorktreeOwnershipTarget(
            runtime,
            workspaceCwd,
            preRead.session,
            sessionId,
          );
          const releaseOwnership = await acquireWorktreeOwnershipOp(
            preTarget.realTarget,
          );
          try {
            // Re-read and re-validate under the lock; a concurrent edit
            // between the pre-read and here must not drive the transfer.
            const lockedRead = await readWorktreeSessionStrict(oldSidecarPath);
            if (
              lockedRead.state === 'missing' ||
              (lockedRead.state === 'valid' &&
                lockedRead.session.workspaceCwd === undefined)
            ) {
              throw new WorktreeResetUnsupportedError(sessionId);
            }
            if (lockedRead.state !== 'valid') {
              daemonLog?.warn('worktree reset rejected invalid sidecar', {
                sessionId,
                reason: lockedRead.reason,
              });
              throw new WorktreeResetInvalidStateError(sessionId);
            }
            const oldSidecar = lockedRead.session;
            const { realTarget, candidateRoots } =
              await resolveWorktreeOwnershipTarget(
                runtime,
                workspaceCwd,
                oldSidecar,
                sessionId,
              );
            if (realTarget !== preTarget.realTarget) {
              daemonLog?.warn('worktree reset rejected: sidecar moved', {
                sessionId,
              });
              throw new WorktreeResetInvalidStateError(sessionId);
            }
            const readSummary = (
              id: string,
            ):
              | ReturnType<AcpSessionBridge['getSessionSummary']>
              | undefined => {
              try {
                return runtime.bridge.getSessionSummary(id);
              } catch (error) {
                // A session unknown to the live bridge is dormant, and a
                // dormant session is quiescent.
                if (error instanceof SessionNotFoundError) return undefined;
                throw error;
              }
            };
            runtime.bridge.setSessionResetPending(sessionId);
            let barrierArmed = true;
            try {
              let effectiveOldSidecar = oldSidecar;
              if (oldSidecar.supersededBy !== undefined) {
                // ── Resume path ──────────────────────────────────────
                // A previous transfer for this session crashed mid-flight.
                // Classify by the marker: naming the old session means the
                // flip never committed — roll the interrupted transfer back
                // and proceed with a fresh replacement in the same request;
                // naming the replacement means the flip committed — finish
                // the severance and return it. An absent marker only reads
                // as pre-commit while the replacement is dormant (below).
                const replacementId = oldSidecar.supersededBy;
                const newSidecarPath =
                  sessionService.getWorktreeSessionPath(replacementId);
                const newRead = await readWorktreeSessionStrict(newSidecarPath);
                const archivedNewSidecarPath =
                  sessionService.getWorktreeSessionPathForArchiveState(
                    replacementId,
                    'archived',
                  );
                const archivedNewRead =
                  archivedNewSidecarPath !== newSidecarPath
                    ? await readWorktreeSessionStrict(archivedNewSidecarPath)
                    : ({ state: 'missing' } as const);
                if (
                  newRead.state !== 'missing' &&
                  archivedNewRead.state !== 'missing'
                ) {
                  // Active/archived conflict on the replacement session; keep
                  // any existing resetPending fence armed.
                  barrierArmed = false;
                  throw new WorktreeResetInvalidStateError(sessionId);
                }
                const effectiveNewRead =
                  newRead.state === 'missing' ? archivedNewRead : newRead;
                if (
                  effectiveNewRead.state === 'valid' &&
                  effectiveNewRead.session.worktreeRemoved !== undefined
                ) {
                  // Ownership already moved to the replacement session; never
                  // disarm the superseded session's resetPending fence here.
                  barrierArmed = false;
                  throw new WorktreeRestoreUnavailableError(
                    'The replacement session has a retained worktree. Use /session/:id/worktree-restore before modifying it.',
                  );
                }
                if (
                  (effectiveNewRead.state === 'valid' &&
                    (effectiveNewRead.session.supersededBy !== undefined ||
                      newRead.state === 'missing')) ||
                  (newRead.state === 'missing' &&
                    archivedNewRead.state === 'invalid')
                ) {
                  // Ownership already moved past the direct replacement (or the
                  // replacement lives in archived state); never disarm the
                  // superseded session's resetPending fence.
                  barrierArmed = false;
                  throw new WorktreeResetInvalidStateError(sessionId);
                }
                // Sidecar-link agreement only. The marker is the authority on
                // what committed, so neither branch may consult the
                // replacement's transcript record: a crash can leave the
                // linked pair with no record yet, and a retry that refuses on
                // it never converges.
                const linksAgree =
                  newRead.state === 'valid' &&
                  newRead.session.supersedes === storageSessionId &&
                  newRead.session.supersededBy === undefined;
                const marker =
                  await readWorktreeSessionMarkerStrict(realTarget);
                if (marker.state === 'invalid') {
                  daemonLog?.warn('worktree reset resume rejected marker', {
                    sessionId,
                    reason: marker.reason,
                  });
                  throw new WorktreeResetInvalidStateError(sessionId);
                }
                if (
                  marker.state === 'missing' ||
                  (marker.state === 'valid' &&
                    marker.sessionId === storageSessionId)
                ) {
                  // Pre-commit: a marker naming the old session proves S_new
                  // non-authoritative, so the destructive rollback is correct
                  // and the fresh transfer below recreates the marker through
                  // the hatch.
                  if (!linksAgree) {
                    daemonLog?.warn(
                      'worktree reset resume found inconsistent links',
                      { sessionId, replacementSessionId: replacementId },
                    );
                    throw new WorktreeResetInvalidStateError(sessionId);
                  }
                  // An absent marker proves nothing on its own: a committed
                  // transfer whose git-excluded marker was later cleaned (a
                  // task-local `git clean -xdf`) reads exactly like the
                  // supervisor-cleaned pre-commit shape. A replacement still
                  // live on this daemon is that committed owner, so refuse
                  // before any destructive write instead of dismantling it
                  // and spawning a second writer. A dormant replacement is
                  // the genuine post-crash shape and still rolls back.
                  if (
                    marker.state === 'missing' &&
                    readSummary(replacementId) !== undefined
                  ) {
                    daemonLog?.warn(
                      'worktree reset resume found a live replacement with no marker',
                      { sessionId, replacementSessionId: replacementId },
                    );
                    throw new WorktreeResetInvalidStateError(sessionId);
                  }
                  const { supersededBy: _drop, ...restoredOld } = oldSidecar;
                  // Confirm the removal before the sidecar writes destroy the
                  // links a retry classifies by. `false` is a documented
                  // outcome, not an error — a client attached, so
                  // `requireZeroAttaches` bailed — and it leaves the
                  // interrupted replacement live inside the checkout, where
                  // the fresh transfer below would spawn a second writer
                  // beside it with nothing on disk naming the survivor.
                  const removed = await runWithWorkspaceRuntimeStorage(
                    runtime,
                    () =>
                      deleteDaemonSessionIfOrphan({
                        sessionId: replacementId,
                        service: sessionService,
                        bridge: runtime.bridge,
                        coordinator: archiveCoordinator,
                        runtimeWorkspaceCwd: runtime.workspaceCwd,
                      }),
                  ).catch(() => false);
                  if (!removed) {
                    daemonLog?.warn(
                      'worktree reset could not remove the interrupted replacement',
                      { sessionId, replacementSessionId: replacementId },
                    );
                    throw new WorktreeResetInvalidStateError(sessionId);
                  }
                  // Undo in the reverse of the transfer's write order so a
                  // crash mid-rollback leaves the backward link alone — the
                  // shape a retry refuses for repair — instead of a forward
                  // link nothing scans for.
                  await clearWorktreeSession(newSidecarPath);
                  await writeWorktreeSession(oldSidecarPath, restoredOld);
                  daemonLog?.warn(
                    'worktree reset rolled back an interrupted transfer',
                    { sessionId, replacementSessionId: replacementId },
                  );
                  effectiveOldSidecar = restoredOld;
                } else if (
                  marker.state === 'valid' &&
                  marker.sessionId === replacementId
                ) {
                  // Committed: the replacement is the authoritative owner and
                  // is never rolled back. Finish the transfer idempotently.
                  // The marker already moved ownership, so releasing the
                  // barrier stops being this request's to do: every refusal
                  // below leaves the superseded entry fenced for the retry
                  // that finishes the severance, exactly as the survivor
                  // branch does, instead of re-admitting a writer to a
                  // checkout the marker has handed to the replacement.
                  barrierArmed = false;
                  if (!linksAgree) {
                    daemonLog?.warn(
                      'worktree reset resume found inconsistent links',
                      { sessionId, replacementSessionId: replacementId },
                    );
                    throw new WorktreeResetInvalidStateError(sessionId);
                  }
                  const newSummary = readSummary(replacementId);
                  if (
                    newSummary &&
                    (newSummary.hasActivePrompt ||
                      newSummary.hasActiveSideRequest === true ||
                      (newSummary.pendingPromptCount ?? 0) > 0 ||
                      (newSummary.pendingInteractionCount ?? 0) > 0)
                  ) {
                    throw new WorktreeResetActiveError(
                      replacementId,
                      isSideRequestOnlyBusy(newSummary),
                    );
                  }
                  // Carry the superseded session's recorded start onto the
                  // resumed replacement too (R9-13): its worktree.baseCommit is
                  // the creation tip T, and T..HEAD would hide the session's own
                  // pre-handoff S..T commits.
                  const supersededSummary = readSummary(sessionId);
                  const priorStart =
                    supersededSummary?.baseCommit ??
                    supersededSummary?.branch?.baseCommit ??
                    supersededSummary?.worktree?.baseCommit;
                  if (priorStart) {
                    runtime.bridge.setSessionBaseCommit?.(
                      replacementId,
                      priorStart,
                    );
                  }
                  runtime.bridge.clearSessionWorktree(sessionId);
                  const severCompleted =
                    await runtime.bridge.severSessionClients(sessionId);
                  if (severCompleted) {
                    runtime.bridge.clearSessionResetPending(sessionId);
                  } else {
                    // The same hold the fresh transfer's sever step reports:
                    // keep the barrier armed on the surviving superseded
                    // entry instead of certifying a severance that did not
                    // happen.
                    daemonLog?.warn(
                      'worktree reset left the superseded session live',
                      { sessionId, replacementSessionId: replacementId },
                    );
                  }
                  assertRuntimeGenerationOpen?.();
                  daemonLog?.info(
                    'worktree session reset resumed after interruption',
                    { sessionId, replacementSessionId: replacementId },
                  );
                  res.status(200).json({
                    sessionId: replacementId,
                    workspaceCwd,
                    currentCwd: realTarget,
                    worktree: {
                      slug: oldSidecar.slug,
                      path: realTarget,
                      branch: oldSidecar.worktreeBranch,
                      baseCommit:
                        oldSidecar.worktreeBase ||
                        oldSidecar.originalHeadCommit ||
                        undefined,
                      baseBranch: oldSidecar.originalBranch || undefined,
                    },
                    worktreeState: 'persisted-v1',
                    attached: false,
                    ...(severCompleted ? {} : { supersededSessionLive: true }),
                  });
                  return;
                } else {
                  daemonLog?.warn(
                    'worktree reset resume found a marker naming another session',
                    { sessionId },
                  );
                  // Ownership already moved past this superseded session; keep
                  // any existing resetPending fence armed.
                  barrierArmed = false;
                  throw new WorktreeResetInvalidStateError(sessionId);
                }
              }

              // ── Fresh transfer (also the fall-through after a pre-commit
              // rollback) ─────────────────────────────────────────────
              const oldSummary = readSummary(sessionId);
              if (
                oldSummary &&
                (oldSummary.hasActivePrompt ||
                  oldSummary.hasActiveSideRequest === true ||
                  (oldSummary.pendingPromptCount ?? 0) > 0 ||
                  (oldSummary.pendingInteractionCount ?? 0) > 0)
              ) {
                throw new WorktreeResetActiveError(
                  sessionId,
                  isSideRequestOnlyBusy(oldSummary),
                );
              }
              let spawnedNew: { sessionId: string } | undefined;
              let newSidecarWritten = false;
              let oldSupersededWritten = false;
              let markerTransferred = false;
              try {
                assertRuntimeGenerationOpen?.();
                // 1. The replacement spawns in the root workspace with the
                // same thread-scope, source and worktree metadata conventions
                // as a fresh worktree creation, minus worktree creation. The
                // worktree metadata also keeps it on the Legacy engine.
                // Carry the superseded session's recorded start so the
                // replacement keeps its pre-handoff commits: worktree.baseCommit
                // below is the worktree's creation tip T, and T..HEAD would hide
                // the session's own S..T work (R9-13). T stays on the worktree
                // meta for the handoff rewind classification.
                const priorStart =
                  oldSummary?.baseCommit ??
                  oldSummary?.branch?.baseCommit ??
                  oldSummary?.worktree?.baseCommit;
                const spawned = await runtime.bridge.spawnOrAttach({
                  workspaceCwd,
                  modelServiceId,
                  sessionScope: 'thread',
                  ...(clientId !== undefined ? { clientId } : {}),
                  ...(priorStart ? { baseCommit: priorStart } : {}),
                  ...(approvalMode !== undefined ? { approvalMode } : {}),
                  ...(source.sourceType !== undefined
                    ? { sourceType: source.sourceType }
                    : {}),
                  ...(source.sourceId !== undefined
                    ? { sourceId: source.sourceId }
                    : {}),
                  worktree: {
                    slug: effectiveOldSidecar.slug,
                    path: realTarget,
                    branch: effectiveOldSidecar.worktreeBranch,
                    baseCommit:
                      effectiveOldSidecar.worktreeBase ||
                      effectiveOldSidecar.originalHeadCommit ||
                      undefined,
                    baseBranch: effectiveOldSidecar.originalBranch || undefined,
                  },
                  initialCwd: {
                    path: realTarget,
                    allowedRoots: candidateRoots,
                  },
                });
                spawnedNew = { sessionId: spawned.sessionId };
                // 2. Verify or relocate into the checkout.
                await wtInit.ensureSessionInWorktree({
                  bridge: runtime.bridge,
                  session: spawned,
                  workspaceCwd,
                  targetPath: realTarget,
                  expectedCanonicalPath: realTarget,
                  allowedRoots: candidateRoots,
                  mismatchMessage: 'Worktree relocation was rejected',
                });
                // 3. The old sidecar names its replacement first: that
                // backward link is the only door into the resume
                // classification above, so a crash between the two writes
                // stays observable to a retry — it refuses the disagreeing
                // pair for operator repair instead of spawning a second
                // replacement and stranding the first under a dangling
                // forward link nothing ever scans for.
                await writeWorktreeSession(oldSidecarPath, {
                  ...effectiveOldSidecar,
                  supersededBy: spawned.sessionId,
                });
                oldSupersededWritten = true;
                // 4. The replacement's sidecar carries the forward link.
                const newSidecarPath = sessionService.getWorktreeSessionPath(
                  spawned.sessionId,
                );
                const {
                  supersededBy: _dropOld,
                  supersedes: _dropOldLink,
                  ...oldSidecarCore
                } = effectiveOldSidecar;
                await writeWorktreeSession(newSidecarPath, {
                  ...oldSidecarCore,
                  supersedes: storageSessionId,
                });
                newSidecarWritten = true;
                // The caller is gone — an expired `fetchWithTimeout` budget
                // aborts the socket mid-transfer. Only the fresh-transfer 200
                // carries the bridge-minted owner registration, so a handover
                // nobody receives leaves one no client can detach, and past
                // the flip below it could not be undone anyway: refuse here
                // and let the pre-commit rollback reap the replacement. Do
                // not test `res.writable` — it is an own data property that
                // stays `true` after a disconnect, unlike the
                // `res.destroyed` / `res.socket.writable` pair that
                // `isClientDisconnected` reads.
                if (isClientDisconnected(res)) {
                  throw new Error(
                    'Client disconnected before the worktree ownership flip',
                  );
                }
                // 5. A prompt admitted in the check-to-arm window and still
                // winding down aborts the transfer; after the flip it would
                // write into a checkout whose ownership just moved.
                const windingDown = readSummary(sessionId);
                if (
                  windingDown &&
                  (windingDown.hasActivePrompt ||
                    windingDown.hasActiveSideRequest === true ||
                    (windingDown.pendingPromptCount ?? 0) > 0 ||
                    (windingDown.pendingInteractionCount ?? 0) > 0)
                ) {
                  throw new WorktreeResetActiveError(
                    sessionId,
                    isSideRequestOnlyBusy(windingDown),
                  );
                }
                const markerBeforeFlip =
                  await readWorktreeSessionMarkerStrict(realTarget);
                try {
                  await transferWorktreeSessionMarkerOwner(
                    realTarget,
                    markerBeforeFlip.state === 'missing'
                      ? null
                      : storageSessionId,
                    spawned.sessionId,
                  );
                } catch (markerError) {
                  // Bounded typed failure: the core primitive's message can
                  // carry I/O detail; the daemon log gets it, the wire does
                  // not. The rollback below runs before this propagates.
                  daemonLog?.warn('worktree marker transfer failed', {
                    sessionId,
                    replacementSessionId: spawned.sessionId,
                    error:
                      markerError instanceof Error
                        ? markerError.message
                        : String(markerError),
                  });
                  if (markerError instanceof WorktreeMarkerCommittedError) {
                    // The primitive's own post-commit tail failed with the
                    // marker already naming the replacement, so the flip did
                    // happen: never compensate backwards, and never report
                    // the invalid-state 409 whose contract is that this
                    // request changed nothing. A retry resumes the committed
                    // transfer idempotently.
                    markerTransferred = true;
                    barrierArmed = false;
                    throw new Error(
                      'Worktree ownership moved to the replacement, but the marker commit did not finish cleanly; retry the reset to complete the transfer',
                    );
                  }
                  throw new WorktreeResetInvalidStateError(sessionId);
                }
                markerTransferred = true;
                // Ownership moved, so this request stops owning the barrier
                // release: a completed severance clears it explicitly below,
                // while a survivor's fence — or a failure anywhere in this
                // post-flip tail — has to outlive the request that left it
                // armed rather than re-admit a writer to a checkout the
                // marker already handed to the replacement.
                barrierArmed = false;
                // 6. Attest the replacement, then bring the superseded
                // session's runtime view in line with the disk: no worktree
                // association, no attaches.
                const newWorktree = {
                  slug: effectiveOldSidecar.slug,
                  path: realTarget,
                  branch: effectiveOldSidecar.worktreeBranch,
                  baseCommit:
                    effectiveOldSidecar.worktreeBase ||
                    effectiveOldSidecar.originalHeadCommit ||
                    undefined,
                  baseBranch: effectiveOldSidecar.originalBranch || undefined,
                };
                runtime.bridge.setSessionWorktree(
                  spawned.sessionId,
                  newWorktree,
                );
                assertRuntimeGenerationOpen?.();
                runtime.bridge.clearSessionWorktree(sessionId);
                const severCompleted =
                  await runtime.bridge.severSessionClients(sessionId);
                if (severCompleted) {
                  runtime.bridge.clearSessionResetPending(sessionId);
                } else {
                  // The child holds background work, so the last detach's
                  // idle close was refused and the superseded session is
                  // still live inside the checkout whose ownership just
                  // moved. Keep the prompt barrier armed — it is the only
                  // fence left on that entry — and report the hold instead of
                  // certifying a severance that did not happen. Escalating to
                  // killSession is not an option: it turns a close error into
                  // a channel kill, and the replacement was spawned onto that
                  // same workspace-bound bridge.
                  daemonLog?.warn(
                    'worktree reset left the superseded session live',
                    {
                      sessionId,
                      replacementSessionId: spawned.sessionId,
                    },
                  );
                }
                daemonLog?.info('worktree session reset', {
                  sessionId,
                  replacementSessionId: spawned.sessionId,
                });
                res.status(200).json({
                  ...spawned,
                  currentCwd: realTarget,
                  worktree: newWorktree,
                  worktreeState: 'persisted-v1',
                  ...(severCompleted ? {} : { supersededSessionLive: true }),
                });
              } catch (transferError) {
                if (markerTransferred) {
                  // Past the point of no return: the checkout belongs to the
                  // replacement. The superseded redirect heals the caller's
                  // registry on its next selection; never compensate
                  // backwards here.
                  daemonLog?.warn(
                    'worktree reset failed after the ownership flip',
                    {
                      sessionId,
                      replacementSessionId: spawnedNew?.sessionId,
                      error:
                        transferError instanceof Error
                          ? transferError.message
                          : String(transferError),
                    },
                  );
                  throw transferError;
                }
                // Roll back to the pre-commit shape: the old session keeps
                // ownership and a retry starts a fresh transfer. The removal
                // goes first and has to be confirmed — `false` means a client
                // attached, so the replacement is still live inside the
                // checkout. Unwriting the links anyway would leave that
                // survivor with nothing on disk naming it and a retry would
                // spawn a second writer beside it; keeping the pair makes the
                // retry take the resume path above and refuse for repair.
                if (spawnedNew) {
                  const orphanSessionId = spawnedNew.sessionId;
                  const removed = await runWithWorkspaceRuntimeStorage(
                    runtime,
                    () =>
                      deleteDaemonSessionIfOrphan({
                        sessionId: orphanSessionId,
                        service: sessionService,
                        bridge: runtime.bridge,
                        coordinator: archiveCoordinator,
                        runtimeWorkspaceCwd: runtime.workspaceCwd,
                      }),
                  ).catch(() => false);
                  if (!removed) {
                    daemonLog?.warn(
                      'worktree reset could not remove the spawned replacement',
                      { sessionId, replacementSessionId: orphanSessionId },
                    );
                    throw transferError;
                  }
                }
                // Undo in the reverse of the write order above so a crash
                // mid-rollback leaves the backward link alone — the shape a
                // retry refuses for repair — instead of a forward link
                // nothing scans for.
                if (newSidecarWritten && spawnedNew) {
                  await clearWorktreeSession(
                    sessionService.getWorktreeSessionPath(spawnedNew.sessionId),
                  );
                }
                if (oldSupersededWritten) {
                  await writeWorktreeSession(
                    oldSidecarPath,
                    effectiveOldSidecar,
                  );
                }
                throw transferError;
              }
            } finally {
              if (barrierArmed) {
                runtime.bridge.clearSessionResetPending(sessionId);
              }
            }
          } finally {
            releaseOwnership();
          }
        }),
      );
    } catch (err) {
      if (!res.headersSent) {
        sendBridgeError(res, err, { route, sessionId });
      }
    }
  };
  app.post('/session/:id/worktree-reset', mutate(), worktreeResetHandler);

  const progress = createRestoreProgressRegistry(deps.workspaceRegistry);
  const worktreeRestoreHandler = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const route = 'POST /session/:id/worktree-restore';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (parseVirtualSubagentSessionId(sessionId)) {
      res.status(400).json({
        error: 'Virtual subagent sessions do not support worktree restore',
        code: 'unsupported_action',
        sessionId,
      });
      return;
    }
    const body = safeBody(req);
    let worktreeRestoreHandoff: WorktreeRestoreHandoff | undefined;
    let observation: ReturnType<typeof progress.start>;
    try {
      const resolved = await resolveRuntimeForSessionRestore(
        body,
        res,
        route,
        sessionId,
      );
      if (resolved === undefined) return;
      const { runtime } = resolved;
      if (isInternalWorkspaceRuntime(runtime)) {
        res.status(400).json({
          error:
            'Conversation sessions do not support snapshot worktree restore',
          code: 'unsupported_action',
          sessionId,
        });
        return;
      }
      if (runtime.routeFileSystemFactory.sshWorkspace) {
        res.status(501).json({
          error: 'Restore through the remote workspace client',
          code: 'ssh_workspace_operation_unsupported',
          sessionId,
        });
        return;
      }
      const assertRuntimeGenerationOpen =
        captureRuntimeGenerationAssertion(runtime);
      const fields = parseSessionRestoreFields(req, res, body, 'load');
      if (fields === null) return;
      // Re-read busy after recovery: this route admits prompts while it drains.
      await runtime.waitForBranchWorktreeRecovery?.();
      assertRuntimeGenerationOpen?.();
      const service = createWorkspaceRuntimeSessionService(runtime);
      const storedSessionId = await resolveSessionIdForRestore(
        service,
        sessionId,
      );
      if (storedSessionId === undefined) {
        throw new SessionNotFoundError(sessionId);
      }
      let busy = false;
      const busyCandidateIds = [
        ...new Set([
          sessionId,
          normalizeSessionIdForLookup(sessionId),
          storedSessionId,
        ]),
      ];
      let liveOnBridge = false;
      for (const candidateId of busyCandidateIds) {
        try {
          const summary = runtime.bridge.getSessionSummary(candidateId);
          liveOnBridge = true;
          busy =
            summary.hasActivePrompt ||
            summary.hasActiveSideRequest === true ||
            (summary.pendingPromptCount ?? 0) > 0 ||
            (summary.pendingInteractionCount ?? 0) > 0;
          break;
        } catch (error) {
          // An offline retained chat has no live summary to be busy in.
          if (
            !isSessionNotFoundError(error) ||
            (error as SessionNotFoundError).code === 'session_closing'
          ) {
            throw error;
          }
        }
      }
      if (busy) {
        res.status(409).json({
          error:
            'The session is busy; restore it after the active turn settles',
          code: 'worktree_restore_active',
          sessionId,
        });
        return;
      }
      assertNotRetirementFenced(runtime.bridge, [sessionId, storedSessionId]);
      if (
        (await service.getMaintainableSessionLocation(storedSessionId)) ===
        'conflict'
      ) {
        throw new SessionConflictError(storedSessionId);
      }
      if (!liveOnBridge) {
        // Cold worktree restore always allocates a fresh child in the
        // subsequent load. Refuse before mutating git/disk while overload
        // admission is closed; already-live sessions remain warm and proceed.
        const load = getLoadAdmissionSnapshot?.();
        if (load?.overloaded) {
          throw new SystemOverloadedError(
            load.reason ?? 'cpu_load',
            load.loadRatio,
            load.eventLoopLagP99Ms,
          );
        }
      }
      observation = progress.start(
        req,
        body,
        runtime,
        storedSessionId,
        assertRuntimeGenerationOpen,
      );
      await runOwnerRuntimeActivity(runtime, async () => {
        await restoreWorktreeFromSessionSnapshot({
          onProgress: observation?.update,
          runtime,
          sessionId: storedSessionId,
          archiveCoordinator,
          assertRuntimeGenerationOpen,
          handoffWorktreeOwnership: (handoff) => {
            worktreeRestoreHandoff = handoff;
          },
          explicitWorkspaceCwd: Object.hasOwn(body, 'cwd'),
        });
      });
      invalidateSessionListsAndMarkCatalog(runtime, ['active']);
      observation?.update({ stage: 'loading' });
      await restoreSessionHandler(
        'load',
        fields,
        worktreeRestoreHandoff,
      )(req, res);
    } catch (err) {
      if (res.headersSent) return;
      if (sendConversationRuntimeError(res, err)) return;
      if (err instanceof WorktreeRestoreUnavailableError) {
        res.status(409).json({
          error: err.message,
          code: err.code,
          sessionId,
        });
        return;
      }
      sendBridgeError(res, err, { route, sessionId });
    } finally {
      observation?.clear();
      worktreeRestoreHandoff?.release();
    }
  };
  app.post('/session/:id/worktree-restore', mutate(), worktreeRestoreHandler);
  app.get('/session/:id/worktree-restore/progress', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const observed = progress.read(req);
    if (observed) {
      setDaemonTelemetryWorkspace(res, observed.workspaceCwd);
      res.json(observed.sample);
    } else {
      res.status(204).end();
    }
  });

  // "Create branch here" (Codex parity): turn a detached managed worktree
  // into a named branch at its current HEAD, in place. No session transfer —
  // the checkout, marker owner, and session id all stay; only the branch
  // metadata changes. Serialized against reset/restore by the same
  // worktree-keyed ownership lock.
  const worktreeBranchHandler = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const route = 'POST /session/:id/worktree-branch';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (parseVirtualSubagentSessionId(sessionId)) {
      res.status(400).json({
        error:
          'Virtual subagent sessions do not support worktree branch creation',
        code: 'unsupported_action',
        sessionId,
      });
      return;
    }
    const body = safeBody(req);
    const name = body['name'];
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      !isValidGitBranchName(name)
    ) {
      res.status(400).json({
        error: '`name` must be a valid git branch name',
        code: 'branch_invalid_name',
      });
      return;
    }
    let resolvedRuntime:
      | { runtime: WorkspaceRuntime; workspaceCwd: string }
      | undefined;
    try {
      resolvedRuntime = await resolveRuntimeForSessionRestore(
        body,
        res,
        route,
        sessionId,
      );
    } catch (err) {
      if (sendConversationRuntimeError(res, err)) return;
      sendBridgeError(res, err, { route, sessionId });
      return;
    }
    if (resolvedRuntime === undefined) return;
    const { runtime, workspaceCwd } = resolvedRuntime;
    const assertRuntimeGenerationOpen =
      captureRuntimeGenerationAssertion(runtime);
    try {
      await runOwnerRuntimeActivity(runtime, () =>
        archiveCoordinator.runSharedMany([sessionId], async () => {
          assertAnyManagedRootContained(
            [runtime.workspaceCwd],
            readRuntimeWorktreeRootForRoute(runtime),
          );
          const sessionService = createWorkspaceRuntimeSessionService(runtime);
          let storageSessionId = await resolveSessionIdForRestore(
            sessionService,
            sessionId,
          );
          if (storageSessionId === undefined) {
            // A freshly created session may have no transcript yet (the
            // user branches before the first prompt); the live bridge
            // summary is authoritative for it. Throws when unknown.
            runtime.bridge.getSessionSummary(sessionId);
            storageSessionId = sessionId;
          }
          // Same busy gate as worktree-reset: branching reads HEAD and
          // writes a ref, which must not race an in-flight turn.
          const branchBusySummary =
            runtime.bridge.getSessionSummary(storageSessionId);
          if (
            branchBusySummary.hasActivePrompt ||
            branchBusySummary.hasActiveSideRequest === true ||
            (branchBusySummary.pendingPromptCount ?? 0) > 0
          ) {
            throw new BranchWhilePromptActiveError(
              storageSessionId,
              isSideRequestOnlyBusy(branchBusySummary),
            );
          }
          if (runtime.bridge.setSessionWorktree === undefined) {
            throw new Error('Bridge does not support worktree branch creation');
          }
          const sidecarPath =
            sessionService.getWorktreeSessionPath(storageSessionId);
          const preRead = await readWorktreeSessionStrict(sidecarPath);
          if (
            preRead.state === 'missing' ||
            (preRead.state === 'valid' &&
              preRead.session.workspaceCwd === undefined)
          ) {
            res.status(409).json({
              error: 'Session has no managed worktree',
              code: 'worktree_branch_unsupported',
              sessionId: storageSessionId,
            });
            return;
          }
          if (preRead.state !== 'valid') {
            throw new WorktreeResetInvalidStateError(storageSessionId);
          }
          const { realTarget } = await resolveWorktreeOwnershipTarget(
            runtime,
            workspaceCwd,
            preRead.session,
            storageSessionId,
          );
          const releaseOwnership = await acquireWorktreeOwnershipOp(realTarget);
          let releaseBranchBarrier: (() => void) | undefined;
          try {
            // Re-read under the lock: a concurrent reset may have moved
            // ownership or branched the checkout since the pre-read.
            const lockedRead = await readWorktreeSessionStrict(sidecarPath);
            if (lockedRead.state !== 'valid') {
              throw new WorktreeResetInvalidStateError(storageSessionId);
            }
            const sidecar = lockedRead.session;
            if (sidecar.worktreeRemoved !== undefined) {
              throw new WorktreeRestoreUnavailableError(
                'This session has a retained worktree. Use /session/:id/worktree-restore before modifying it.',
              );
            }
            if (sidecar.worktreeBranch !== '') {
              res.status(409).json({
                error: 'Worktree already has a branch',
                code: 'worktree_already_branched',
                sessionId: storageSessionId,
              });
              return;
            }
            // A superseded sidecar means a reset moved the checkout to a
            // replacement session; the marker must still name this session.
            if (sidecar.supersededBy !== undefined) {
              throw new WorktreeResetInvalidStateError(storageSessionId);
            }
            const branchMarker =
              await readWorktreeSessionMarkerStrict(realTarget);
            if (
              branchMarker.state !== 'valid' ||
              branchMarker.sessionId !== storageSessionId
            ) {
              throw new WorktreeResetInvalidStateError(storageSessionId);
            }
            const wtService = new GitWorktreeService(workspaceCwd);
            if (await wtService.localBranchExists(name)) {
              res.status(409).json({
                error: `Branch ${name} already exists`,
                code: 'branch_already_exists',
                sessionId: storageSessionId,
              });
              return;
            }
            assertRuntimeGenerationOpen?.();
            releaseBranchBarrier = wtInit.armBranchFence(
              runtime.bridge,
              storageSessionId,
            );
            await wtService.createWorktreeBranch(realTarget, name);
            await writeWorktreeSession(sidecarPath, {
              ...sidecar,
              worktreeBranch: name,
            });
            // Branching the checkout must not drop the session's start
            // commit/base branch: the change overview still scopes its window
            // to them, so carry them onto the live meta and the response.
            const branchedWorktree = {
              slug: sidecar.slug,
              path: realTarget,
              branch: name,
              baseCommit:
                sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
              baseBranch: sidecar.originalBranch || undefined,
            };
            runtime.bridge.setSessionWorktree(
              storageSessionId,
              branchedWorktree,
            );
            res.status(200).json({
              sessionId: storageSessionId,
              worktree: branchedWorktree,
            });
          } finally {
            releaseBranchBarrier?.();
            releaseOwnership();
          }
        }),
      );
    } catch (err) {
      if (!res.headersSent) {
        sendBridgeError(res, err, { route, sessionId });
      }
    }
  };
  app.post('/session/:id/worktree-branch', mutate(), worktreeBranchHandler);
}
