/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  BranchWhilePromptActiveError,
  SessionResetPendingError,
} from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSpawnRequest,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { isLazyWorktreeSupportedPlatform } from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';
import { materializeLazyWorktree } from '@qwen-code/qwen-code-core/services/lazy-worktree.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { getServeHost } from '../host.js';
import {
  resolveBranchWorktreeBaseCheckout,
  type BranchWorktreeBaseCheckout,
} from '../branch-worktree-preparation.js';
import {
  acpMethodNotFoundPayload,
  errorMessage,
  isAcpMethodNotFoundError,
} from '../server/acp-method-not-found.js';
import { acquireWorktreeOwnershipOp } from '../server/worktree-ownership-op.js';
import { realpathAsync } from '../workspace-route-runtime.js';

const WORKTREE_INITIAL_CWD_REJECTION_KINDS = new Set([
  'directory_not_found',
  'directory_not_trusted',
  'directory_materialization_failed',
  'restrictive_sandbox',
  'containment_violation',
]);

export interface ColdWorktreePreheatHandle {
  promise: Promise<void>;
  abortController: AbortController;
  preExistingIdleChannelId?: string;
  /**
   * Defensive idempotency: set on the first retirement so retiring the same
   * handle twice registers only one reclaim callback. It does NOT tie reclaim
   * to request ownership — a single retirement can still reclaim a channel a
   * concurrent request preheated (tracked in #19590).
   */
  retired?: boolean;
}

/**
 * Failure contract of `GitWorktreeService.removeUserWorktree`: git-level
 * failures RESOLVE `{ success: false, error }` rather than rejecting. Derived
 * from the service so renaming EITHER field fails typecheck — a hand-written
 * `error?: string` would stay structurally assignable after a rename and
 * silently degrade every rollback warning to the generic fallback.
 */
export type WorktreeRemovalResult = Pick<
  Awaited<ReturnType<GitWorktreeService['removeUserWorktree']>>,
  'success' | 'error'
>;

export interface WorktreeLogTarget {
  slug: string;
  path: string;
  branch: string;
  sessionId?: string;
}

async function canonicalizeAllowedRoot(candidate: string): Promise<string> {
  try {
    return await realpathAsync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

export async function resolveWorktreeCreateAllowedRoots(
  workspaceCwd: string,
  worktreeRootSegments: readonly string[],
  getRepoTopLevel: () => Promise<string | null>,
): Promise<string[]> {
  const allowedRoots = [
    await canonicalizeAllowedRoot(
      path.join(workspaceCwd, ...worktreeRootSegments),
    ),
  ];
  let repoTop: string | null = null;
  try {
    repoTop = await getRepoTopLevel();
  } catch {
    // Not a git repo or getRepoTopLevel unavailable.
  }
  if (repoTop && repoTop !== workspaceCwd) {
    allowedRoots.push(
      await canonicalizeAllowedRoot(
        path.join(repoTop, ...worktreeRootSegments),
      ),
    );
  }
  return allowedRoots;
}

export function resolveLazyRequest(
  wtReq: Record<string, unknown>,
  runtime: {
    trusted: boolean;
    routeFileSystemFactory: { sshWorkspace?: unknown };
  },
  rootIsDefault: boolean,
  source: { sourceType?: string; sourceId?: string },
): { lazy: boolean; refusal?: string } {
  if (wtReq['lazy'] !== true) return { lazy: false };
  const refusal =
    Object.keys(wtReq).length !== 1
      ? 'skipped:sole-property'
      : !runtime.trusted
        ? 'skipped:untrusted'
        : !rootIsDefault
          ? 'skipped:root'
          : source.sourceType !== 'default' || source.sourceId !== undefined
            ? 'skipped:source'
            : runtime.routeFileSystemFactory.sshWorkspace
              ? 'skipped:ssh'
              : !isLazyWorktreeSupportedPlatform()
                ? 'skipped:platform'
                : !getServeHost().supportsLazyWorktree
                  ? 'skipped:acp'
                  : undefined;
  return {
    lazy: refusal === undefined,
    ...(refusal === undefined ? {} : { refusal }),
  };
}

export function readWorktreeCheckoutDecision(
  requestedLazy: boolean,
  result: { checkoutDecision?: string },
  refusal?: string,
): string | undefined {
  if (!requestedLazy) return undefined;
  return result.checkoutDecision ?? refusal ?? 'unknown';
}

export function logLazyCheckout(
  daemonLog: DaemonLogger,
  decision: string | undefined,
  sessionId: string,
): void {
  if (decision) {
    daemonLog.info(`lazy-worktree: git=${decision}`, { sessionId });
  }
}

interface ResetBarrierBridge {
  acquireSessionResetPending?(sessionId: string): () => void;
  setSessionResetPending?(sessionId: string): boolean;
  clearSessionResetPending?(sessionId: string): void;
}

interface BranchFenceBridge extends ResetBarrierBridge {
  getSessionSummary(sessionId: string): {
    hasActivePrompt: boolean;
    hasActiveSideRequest?: boolean;
    pendingPromptCount?: number;
  };
  isSessionResetPending?(sessionId: string): boolean;
}

export function armResetPendingBarrier(
  bridge: ResetBarrierBridge,
  sessionId: string,
  unsupportedMessage: string,
): () => void {
  if (typeof bridge.acquireSessionResetPending === 'function') {
    return bridge.acquireSessionResetPending(sessionId);
  }
  const setResetPending = bridge.setSessionResetPending;
  const clearResetPending = bridge.clearSessionResetPending;
  if (setResetPending === undefined || clearResetPending === undefined) {
    throw new Error(unsupportedMessage);
  }
  setResetPending.call(bridge, sessionId);
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    clearResetPending.call(bridge, sessionId);
  };
}

function assertBranchSummaryIdle(
  sessionId: string,
  summary: {
    hasActivePrompt: boolean;
    hasActiveSideRequest?: boolean;
    pendingPromptCount?: number;
  },
): void {
  if (
    summary.hasActivePrompt ||
    summary.hasActiveSideRequest === true ||
    (summary.pendingPromptCount ?? 0) > 0
  ) {
    throw new BranchWhilePromptActiveError(
      sessionId,
      summary.hasActiveSideRequest === true &&
        !summary.hasActivePrompt &&
        (summary.pendingPromptCount ?? 0) === 0,
    );
  }
}

export function assertSessionBranchIdle(
  bridge: BranchFenceBridge,
  sessionId: string,
): void {
  if (bridge.isSessionResetPending?.(sessionId)) {
    throw new SessionResetPendingError(sessionId);
  }
  assertBranchSummaryIdle(sessionId, bridge.getSessionSummary(sessionId));
}

export function armBranchFence(
  bridge: BranchFenceBridge,
  sessionId: string,
): () => void {
  if (bridge.isSessionResetPending?.(sessionId)) {
    throw new SessionResetPendingError(sessionId);
  }
  const release = armResetPendingBarrier(
    bridge,
    sessionId,
    'Bridge does not support branch serialization',
  );
  try {
    assertBranchSummaryIdle(sessionId, bridge.getSessionSummary(sessionId));
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

export interface BranchRouteFence {
  releaseBarrier(): void;
  release(): void;
}

export async function armBranchRouteFence(
  bridge: BranchFenceBridge,
  sessionId: string,
  checkoutCwd: string,
): Promise<BranchRouteFence> {
  const releaseOwnership = await acquireWorktreeOwnershipOp(checkoutCwd);
  let releaseBarrier: (() => void) | undefined;
  try {
    releaseBarrier = armBranchFence(bridge, sessionId);
  } catch (error) {
    releaseOwnership();
    throw error;
  }
  let released = false;
  return {
    releaseBarrier() {
      releaseBarrier?.();
      releaseBarrier = undefined;
    },
    release() {
      if (released) return;
      released = true;
      releaseBarrier?.();
      releaseBarrier = undefined;
      releaseOwnership();
    },
  };
}

export async function armBranchWorktreeBaseFence({
  runtime,
  sessionId,
  sessionService,
  base,
  worktreeRoot,
  res,
}: {
  runtime: {
    workspaceCwd: string;
    bridge: BranchFenceBridge & {
      getSessionExecutionSnapshot(
        sessionId: string,
      ): Parameters<typeof resolveBranchWorktreeBaseCheckout>[0]['snapshot'];
    };
  };
  sessionId: string;
  sessionService: { getWorktreeSessionPath(sessionId: string): string };
  base: BranchWorktreeBaseCheckout;
  worktreeRoot?: string;
  res: {
    writable: boolean;
    status: (code: number) => { json: (body: unknown) => void };
  };
}): Promise<BranchRouteFence | undefined> {
  const fence = await armBranchRouteFence(
    runtime.bridge,
    sessionId,
    base.checkoutCwd,
  );
  try {
    const currentBase = await resolveBranchWorktreeBaseCheckout({
      workspaceCwd: runtime.workspaceCwd,
      sessionId,
      snapshot: runtime.bridge.getSessionExecutionSnapshot(sessionId),
      sidecarPath: sessionService.getWorktreeSessionPath(sessionId),
      worktreeRoot,
    });
    if (
      !currentBase ||
      currentBase.repoTop !== base.repoTop ||
      currentBase.checkoutCwd !== base.checkoutCwd ||
      currentBase.headCommit !== base.headCommit ||
      currentBase.branch !== base.branch
    ) {
      fence.release();
      if (res.writable) {
        res.status(409).json({
          error: 'The current session cwd cannot be used as a worktree base',
          code: 'worktree_base_checkout_unsupported',
        });
      }
      return undefined;
    }
    await materializeLazyWorktree(base.checkoutCwd);
    return fence;
  } catch (error) {
    fence.release();
    throw error;
  }
}

export function getWorktreeInitialCwdRejectionKind(
  err: unknown,
): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const errorKind = (err as { data?: { errorKind?: unknown } }).data?.errorKind;
  return typeof errorKind === 'string' &&
    WORKTREE_INITIAL_CWD_REJECTION_KINDS.has(errorKind)
    ? errorKind
    : undefined;
}

export function sendWorktreeInitialCwdRejectionResponse(
  res: { status: (code: number) => { json: (body: unknown) => void } },
  worktreeMeta: Pick<WorktreeLogTarget, 'slug'>,
  err: unknown,
  daemonLog: DaemonLogger | undefined,
): boolean {
  const errorKind = getWorktreeInitialCwdRejectionKind(err);
  if (!errorKind) return false;
  const rawMessage =
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : undefined;
  const message =
    err instanceof Error ? err.message : (rawMessage ?? String(err));
  const offendingPath =
    typeof err === 'object' && err !== null
      ? (err as { data?: { path?: string } }).data?.path
      : undefined;
  daemonLog?.warn('worktree initial cwd rejected during spawn', {
    slug: worktreeMeta.slug,
    errorKind,
    error: message,
  });
  if (errorKind === 'restrictive_sandbox') {
    res.status(403).json({
      error: message,
      code: 'restrictive_sandbox',
    });
    return true;
  }
  if (errorKind === 'directory_not_found') {
    res.status(400).json({
      error: message,
      code: 'directory_not_found',
      path: offendingPath,
    });
    return true;
  }
  if (errorKind === 'directory_not_trusted') {
    res.status(403).json({
      error: message,
      code: 'directory_not_trusted',
      path: offendingPath,
    });
    return true;
  }
  res.status(500).json({
    error: 'Failed to relocate session into worktree',
    code: 'worktree_relocate_failed',
  });
  return true;
}

/**
 * Starts a best-effort background preheat of the workspace-control (Legacy)
 * ACP channel so cold child startup overlaps with git worktree creation.
 */
export function startColdWorktreePreheat(
  bridge: Pick<
    AcpSessionBridge,
    | 'isWorkspaceControlLive'
    | 'isChannelLive'
    | 'preheat'
    | 'getIdleChannelCandidate'
  >,
): ColdWorktreePreheatHandle | undefined {
  const controlLive =
    bridge.isWorkspaceControlLive?.() ?? bridge.isChannelLive?.();
  if (controlLive !== false || typeof bridge.preheat !== 'function') {
    return undefined;
  }
  const preExistingIdleChannelId =
    bridge.getIdleChannelCandidate?.()?.channelId;
  const abortController = new AbortController();
  return {
    promise: bridge.preheat({ signal: abortController.signal }).catch(() => {}),
    abortController,
    preExistingIdleChannelId,
  };
}

/**
 * Retires a channel booted solely by `startColdWorktreePreheat` when a request
 * fails without consuming it, preventing a session-less child from staying
 * resident when `channelIdleTimeoutMs` is 0. Idempotent per handle.
 */
export function retireUnusedWorktreePreheat(
  bridge: Pick<
    AcpSessionBridge,
    'getIdleChannelCandidate' | 'reclaimIdleChannel'
  >,
  handle: ColdWorktreePreheatHandle | undefined,
): void {
  if (!handle || handle.retired) {
    return;
  }
  handle.retired = true;
  handle.abortController.abort();
  if (
    typeof bridge.getIdleChannelCandidate !== 'function' ||
    typeof bridge.reclaimIdleChannel !== 'function'
  ) {
    return;
  }
  void handle.promise.then(async () => {
    const candidate = bridge.getIdleChannelCandidate?.();
    if (candidate && candidate.channelId !== handle.preExistingIdleChannelId) {
      await bridge.reclaimIdleChannel?.(candidate).catch(() => {});
    }
  });
}

export function buildWorktreeSpawnFields(
  worktreeMeta: BridgeSpawnRequest['worktree'],
  allowedRoots: string[] | undefined,
  failedSpawnTeardowns: Array<Promise<boolean>>,
): Pick<
  BridgeSpawnRequest,
  'worktree' | 'initialCwd' | 'onFailedSpawnTeardown'
> {
  if (!worktreeMeta) return {};
  return {
    worktree: worktreeMeta,
    initialCwd: {
      path: worktreeMeta.path,
      allowedRoots,
    },
    onFailedSpawnTeardown: (settlement) => {
      failedSpawnTeardowns.push(settlement);
    },
  };
}

export function didEnterWorktreeDuringSpawn(
  session: { currentCwd?: string; workspaceCwd?: string },
  workspaceCwd: string,
): boolean {
  return (
    session.currentCwd !== undefined &&
    session.currentCwd !== workspaceCwd &&
    session.currentCwd !== session.workspaceCwd
  );
}

/**
 * Verifies a freshly spawned session landed at `expectedCanonicalPath`, falling
 * back to post-spawn `changeSessionCwd` for older ACP children or test stubs
 * that do not honor `initialCwd` during `session/new`.
 */
export async function ensureSessionInWorktree(options: {
  bridge: Pick<AcpSessionBridge, 'changeSessionCwd'>;
  session: { sessionId: string; currentCwd?: string; workspaceCwd?: string };
  workspaceCwd: string;
  targetPath: string;
  expectedCanonicalPath: string;
  allowedRoots: string[] | undefined;
  mismatchMessage: string;
}): Promise<string> {
  const {
    bridge,
    session,
    workspaceCwd,
    targetPath,
    expectedCanonicalPath,
    allowedRoots,
    mismatchMessage,
  } = options;
  let landedCwd = session.currentCwd;
  if (!didEnterWorktreeDuringSpawn(session, workspaceCwd)) {
    const changed = await bridge.changeSessionCwd(session.sessionId, {
      path: targetPath,
      allowedRoots,
    });
    landedCwd = changed.newCwd;
  }
  if (landedCwd !== expectedCanonicalPath) {
    throw new Error(mismatchMessage);
  }
  return landedCwd;
}

async function relocateAndAttachWorktree<
  TWorktree extends WorktreeLogTarget,
>(options: {
  bridge: Pick<AcpSessionBridge, 'changeSessionCwd' | 'setSessionWorktree'>;
  session: {
    sessionId: string;
    currentCwd?: string;
    workspaceCwd?: string;
    worktree?: TWorktree;
  };
  workspaceCwd: string;
  worktreeMeta: TWorktree;
  allowedRoots: string[] | undefined;
}): Promise<TWorktree> {
  const { bridge, session, workspaceCwd, worktreeMeta, allowedRoots } = options;
  const expectedWorktreePath = await realpathAsync(worktreeMeta.path);
  const landedCwd = await ensureSessionInWorktree({
    bridge,
    session,
    workspaceCwd,
    targetPath: worktreeMeta.path,
    expectedCanonicalPath: expectedWorktreePath,
    allowedRoots,
    mismatchMessage: 'Worktree relocation returned an unexpected path',
  });
  const canonicalMeta: TWorktree = {
    ...worktreeMeta,
    path: expectedWorktreePath,
  };
  bridge.setSessionWorktree(session.sessionId, canonicalMeta);
  session.worktree = canonicalMeta;
  session.currentCwd = landedCwd;
  return canonicalMeta;
}

/**
 * A disconnect whose kill was refused keeps the session, so its checkout must
 * carry the same ownership evidence the answered path writes — the marker and
 * the sidecar are what the orphan reaper classifies by and a restart rebinds
 * from. Unlike the answered path, a relocation or persistence failure here
 * must never delete the surviving session or its checkout, and must not write
 * to the closed response.
 */
export async function registerKeptWorktreeAfterDisconnect<
  TWorktree extends WorktreeLogTarget,
>(options: {
  bridge: Pick<AcpSessionBridge, 'changeSessionCwd' | 'setSessionWorktree'>;
  session: {
    sessionId: string;
    currentCwd?: string;
    workspaceCwd?: string;
    worktree?: TWorktree;
  };
  workspaceCwd: string;
  worktreeMeta: TWorktree;
  allowedRoots: string[] | undefined;
  persist: (meta: TWorktree) => Promise<void>;
  daemonLog: DaemonLogger | undefined;
}): Promise<TWorktree> {
  const { worktreeMeta, session, persist, daemonLog } = options;
  let canonical = worktreeMeta;
  try {
    canonical = await relocateAndAttachWorktree(options);
    await persist(canonical);
  } catch (registerError) {
    daemonLog?.warn('kept worktree registration failed after disconnect', {
      sessionId: session.sessionId,
      slug: canonical.slug,
      error:
        registerError instanceof Error
          ? registerError.message
          : String(registerError),
    });
  }
  logPreservedWorktreeWarning(
    daemonLog,
    'preserving worktree because the disconnected session is still in use',
    { ...canonical, sessionId: session.sessionId },
  );
  return canonical;
}

/**
 * Verifies/relocates a freshly created worktree session after spawn, updating
 * bridge and response metadata on success or rolling back with 500 on failure.
 */
export async function finalizeWorktreeEntryAfterSpawn<
  TWorktree extends WorktreeLogTarget,
>(options: {
  bridge: Pick<AcpSessionBridge, 'changeSessionCwd' | 'setSessionWorktree'>;
  session: {
    sessionId: string;
    currentCwd?: string;
    workspaceCwd?: string;
    worktree?: TWorktree;
  };
  workspaceCwd: string;
  worktreeMeta: TWorktree;
  allowedRoots: string[] | undefined;
  deleteOrphanSession: () => Promise<boolean>;
  removeWorktree: () => Promise<WorktreeRemovalResult | void>;
  res: { status: (code: number) => { json: (body: unknown) => void } };
  daemonLog: DaemonLogger | undefined;
}): Promise<TWorktree | undefined> {
  const {
    session,
    worktreeMeta,
    deleteOrphanSession,
    removeWorktree,
    res,
    daemonLog,
  } = options;
  try {
    return await relocateAndAttachWorktree(options);
  } catch (cdErr) {
    daemonLog?.warn('worktree cd failed, rolling back', {
      sessionId: session.sessionId,
      error: errorMessage(cdErr),
    });
    const removedSession = await deleteOrphanSession().catch(() => false);
    if (removedSession) {
      await removeWorktreeOrLog({
        worktreeMeta: { ...worktreeMeta, sessionId: session.sessionId },
        removeWorktree,
        removalFailureMessage:
          'worktree removal failed during relocation rollback',
        daemonLog,
      });
    } else {
      logPreservedWorktreeWarning(
        daemonLog,
        'preserving worktree after relocation failure because session cleanup was inconclusive',
        { ...worktreeMeta, sessionId: session.sessionId },
      );
    }
    if (isAcpMethodNotFoundError(cdErr)) {
      res.status(501).json(acpMethodNotFoundPayload(cdErr));
      return undefined;
    }
    res.status(500).json({
      error: 'Failed to relocate session into worktree',
      code: 'worktree_relocate_failed',
    });
    return undefined;
  }
}

export function logPreservedWorktreeWarning(
  daemonLog: DaemonLogger | undefined,
  message: string,
  target: WorktreeLogTarget,
): void {
  daemonLog?.warn(message, {
    ...(target.sessionId !== undefined ? { sessionId: target.sessionId } : {}),
    slug: target.slug,
    path: target.path,
    branch: target.branch,
  });
}

/**
 * Removes a rolled-back checkout, naming it in the daemon log when removal
 * fails so an orphaned worktree and branch stay diagnosable.
 */
export async function removeWorktreeOrLog(options: {
  worktreeMeta: WorktreeLogTarget;
  removeWorktree: () => Promise<WorktreeRemovalResult | void>;
  removalFailureMessage: string;
  daemonLog: DaemonLogger | undefined;
}): Promise<void> {
  const { worktreeMeta, removeWorktree, removalFailureMessage, daemonLog } =
    options;
  try {
    const result = await removeWorktree();
    // A void result (test doubles, callers with nothing to report) means
    // success; only an explicit `success: false` is a reported failure.
    if (result?.success === false) {
      throw new Error(result.error ?? 'worktree removal reported failure');
    }
  } catch (removalError: unknown) {
    daemonLog?.warn(removalFailureMessage, {
      ...(worktreeMeta.sessionId !== undefined
        ? { sessionId: worktreeMeta.sessionId }
        : {}),
      slug: worktreeMeta.slug,
      path: worktreeMeta.path,
      branch: worktreeMeta.branch,
      error:
        removalError instanceof Error
          ? removalError.message
          : String(removalError),
    });
  }
}

export async function cleanupOrPreservePostSpawnWorktree(options: {
  worktreeMeta: WorktreeLogTarget | undefined;
  enteredWorktreeDuringSpawn: boolean;
  removedSession: boolean;
  removeWorktree: () => Promise<WorktreeRemovalResult | void>;
  preserveMessage: string;
  removalFailureMessage: string;
  daemonLog: DaemonLogger | undefined;
}): Promise<void> {
  const {
    worktreeMeta,
    enteredWorktreeDuringSpawn,
    removedSession,
    removeWorktree,
    preserveMessage,
    removalFailureMessage,
    daemonLog,
  } = options;
  if (!worktreeMeta) return;
  if (!enteredWorktreeDuringSpawn || removedSession) {
    await removeWorktreeOrLog({
      worktreeMeta,
      removeWorktree,
      removalFailureMessage,
      daemonLog,
    });
    return;
  }
  logPreservedWorktreeWarning(daemonLog, preserveMessage, worktreeMeta);
}

/**
 * Applies the unified definitive-delete ownership rule when `POST /session`
 * fails before `spawnCompleted`. When `spawnOrAttach` carried `initialCwd` and
 * left asynchronous teardown in flight (timed-out `newSession`, unregistered
 * session cleanup, empty-channel kill), defers checkout removal until teardown
 * definitively finishes so a running child never loses its working tree.
 */
export async function cleanupWorktreeAfterFailedSpawn(options: {
  err: unknown;
  worktreeMeta: WorktreeLogTarget;
  removeWorktree: () => Promise<WorktreeRemovalResult | void>;
  failedSpawnTeardowns: ReadonlyArray<Promise<boolean>>;
  startupConfigRemoved: boolean | undefined;
  removalFailureMessage: string;
  daemonLog: DaemonLogger | undefined;
}): Promise<void> {
  const {
    err,
    worktreeMeta,
    removeWorktree,
    failedSpawnTeardowns,
    startupConfigRemoved,
    removalFailureMessage,
    daemonLog,
  } = options;
  const remove = () =>
    removeWorktreeOrLog({
      worktreeMeta,
      removeWorktree,
      removalFailureMessage,
      daemonLog,
    });

  // Agent rejected `initialCwd` before creating or entering any session.
  if (getWorktreeInitialCwdRejectionKind(err)) {
    await remove();
    return;
  }

  if (startupConfigRemoved === false) {
    logPreservedWorktreeWarning(
      daemonLog,
      'preserving worktree after startup_config_rejected because session cleanup was inconclusive',
      worktreeMeta,
    );
    return;
  }
  if (startupConfigRemoved === true) {
    await remove();
    return;
  }

  if (failedSpawnTeardowns.length > 0) {
    // Settlements resolve to a boolean by contract; treat a rejection as an
    // inconclusive teardown so the checkout is preserved and named.
    void Promise.all(
      failedSpawnTeardowns.map((settlement) => settlement.catch(() => false)),
    ).then(async (results) => {
      if (results.every(Boolean)) {
        await remove();
      } else {
        logPreservedWorktreeWarning(
          daemonLog,
          'preserving worktree after failed spawn because abandoned session teardown was inconclusive',
          worktreeMeta,
        );
      }
    });
    return;
  }

  await remove();
}
