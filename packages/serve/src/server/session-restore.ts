/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  getGlobalQwenDirLite,
  readEnvironmentVariable,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  LoadedTrustedFolders,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '@qwen-code/settings/config/trustedFolders.js';
import { parseJsoncObject } from '@qwen-code/settings/utils/jsonc-editor.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { readWorktreeSessionMarkerStrict } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  readSessionCwdSidecar,
  sessionCwdSidecarPath,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { readSessionBranchSidecar } from '@qwen-code/qwen-code-core/services/session-branch-sidecar.js';
import { DEFAULT_WORKTREE_ROOT_SEGMENTS } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  isReservedStandaloneSessionSource,
  readLoadableLiveConversationMetadata,
} from '../support/runtime/live-session-source.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../support/runtime/agent-session-source.js';
import { getCachedRepoTopLevel } from './repo-top-level-cache.js';
import {
  SessionNotFoundError,
  type BridgeRestoredSession,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  type DisconnectReleaseOutcome,
  logDisconnectRelease,
} from './disconnect-release.js';
import {
  assertSessionRestorable,
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from './session-archive.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import {
  isWorktreePathInManagedRoots,
  readRuntimeWorktreeRoot,
  resolveRuntimeWorktreeRootSetting,
} from './worktree-root.js';
import {
  formatSafeWorktreePath,
  WorktreeCheckoutMissingError,
  WorktreeMarkerInvalidError,
  WorktreeRestoreUnavailableError,
  WorktreeSidecarForeignWorkspaceError,
  WorktreeSidecarInvalidError,
  WorktreeSidecarMissingError,
  WorktreeSidecarPathInvalidError,
} from './worktree-restore-errors.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetInterruptedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import {
  readDanglingPromptReconciliationTarget,
  readRecentPromptTerminals,
  reconcileDanglingPromptTerminals,
  withPromptTerminals,
} from '../prompt-terminal-ledger.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { hydrateSessionDisplayName } from './session-display-name.js';
import {
  readRestoredFollowupSuggestion,
  withFollowupSuggestion,
} from './session-followup-restore.js';
import type {
  RequestedSessionIdAdmission,
  RequestedSessionIdReservation,
} from '../session-id-admission.js';

/**
 * Key for the worktree ownership lock (`acquireWorktreeOwnershipOp`) of a
 * sidecar's recorded checkout, by the rule stated in
 * `server/worktree-ownership-op.ts`: for a checkout that resolves, it gives
 * the same key as the reset route's `realTarget` and the orphan cleanup's
 * `canonicalPath`, and the restore compares it with its own `realTarget`. A
 * path that does not resolve falls back to the raw sidecar path, and the
 * restore never attests it.
 */
function ownershipLockKeyForWorktree(recordedPath: string): string {
  try {
    return fs.realpathSync(recordedPath);
  } catch {
    return recordedPath;
  }
}

export const ownershipLockKeyForWorktreeForTesting =
  ownershipLockKeyForWorktree;

/**
 * `isCancelled` is a general predicate — the scheduled-task drain passes
 * "the runtime is stopping", not a disconnected caller — so these lines
 * name the cancellation, not its cause, and a refused kill is never
 * reported as a reap.
 */
const RESTORE_CLEANUP_MESSAGES: Record<DisconnectReleaseOutcome, string> = {
  removed: 'restored session reaped (restore cancelled)',
  kept: 'restored session kept (restore cancelled)',
  detached: 'restored session detached (restore cancelled)',
  failed: 'restored session cleanup failed',
};

/**
 * Refuses a restore whose worktree checks would act on a checkout this
 * request does not hold the ownership lock for: a reset of that checkout
 * could move its ownership, or roll back its supersede link, while the
 * restore reads it. A plain error, so the restore fails closed (500) like
 * the untyped integrity failures there; a later restore re-reads the sidecar
 * and takes the right lock.
 */
function assertWorktreeOwnershipLockHeld(
  heldKey: string | undefined,
  checkoutKey: string,
): void {
  if (heldKey !== checkoutKey) {
    throw new Error(
      'Worktree ownership lock does not cover the restored checkout',
    );
  }
}

interface ReconcileRestoredSessionWorktreeInput {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  /** Canonical id the bridge registered the restored entry under. */
  sessionId: string;
  /**
   * Persisted spelling of the id: the sidecar is keyed by it and any
   * worktree marker present must name it.
   */
  restoredStorageSessionId: string;
  /**
   * The bridge's restore result; `currentCwd`, `worktree` and
   * `worktreeState` are updated in place.
   */
  session: BridgeRestoredSession;
  /** Must match whether the bridge restore was asked to defer its question. */
  deferRestoreAskUserQuestionPrompt: boolean;
  /**
   * Key of the ownership lock the caller holds, or `undefined` when it took
   * none. The non-legacy checks refuse a checkout this key does not cover.
   */
  heldWorktreeOwnershipLockKey: string | undefined;
  /**
   * Whether the child is holding automatic work until this restore relocates
   * it. Armed only when the sidecar was still strict in the read under the
   * ownership lock; a hold left without a strict reconciliation can never be
   * released, so a later downgrade fails closed.
   */
  automaticWorkDeferred: boolean;
  /** Cold worktree follow-up: legacy sidecars must also carry a valid marker. */
  requireWorktreeOwnershipMarker: boolean;
  /** Checked just before the session is marked `persisted-v1`. */
  assertRuntimeGenerationOpen: (() => void) | undefined;
  /**
   * Releases the restored session, discarding a deferred question first;
   * awaited before any failure is rethrown. The reported outcome is for the
   * caller's disconnect log — every path here only awaits the release.
   */
  cleanupRestoredSession: () => Promise<unknown>;
  daemonLog: DaemonLogger | undefined;
}

interface LegacyWorktreeTarget {
  realTarget?: string;
  candidateRoots: string[];
  validationError?: unknown;
}

async function resolveLegacyWorktreeTarget(
  runtime: WorkspaceRuntime,
  workspaceCwd: string,
  sidecar: {
    originalCwd: string;
    worktreePath: string;
  },
): Promise<LegacyWorktreeTarget> {
  let realTarget: string | undefined;
  let candidateRoots: string[] = [];
  try {
    const realWorkspace = fs.realpathSync(workspaceCwd);
    const workspaceRoots = [realWorkspace];
    let repoTop: string | null = null;
    try {
      repoTop = await getCachedRepoTopLevel(realWorkspace);
    } catch {
      // Not a git repo or getRepoTopLevel unavailable.
    }
    if (repoTop) {
      const realRepoTop = fs.realpathSync(repoTop);
      if (!workspaceRoots.includes(realRepoTop)) {
        workspaceRoots.push(realRepoTop);
      }
    }
    const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
    const realOriginalCwd = fs.realpathSync(sidecar.originalCwd);
    if (!workspaceRoots.includes(realOriginalCwd)) {
      throw new Error('legacy sidecar belongs to another workspace');
    }
    candidateRoots = workspaceRoots.map((root) =>
      path.join(root, ...parsedWorktreeRoot.segments),
    );
    realTarget = fs.realpathSync(sidecar.worktreePath);
    const contained = isWorktreePathInManagedRoots(
      realTarget,
      workspaceRoots,
      parsedWorktreeRoot,
    );
    if (!contained) {
      throw new Error('worktree sidecar path failed containment');
    }
    return { realTarget, candidateRoots };
  } catch (error) {
    return { candidateRoots: [], validationError: error };
  }
}

async function resolveInitialWorktreeCwdForRestore(params: {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  restoredStorageSessionId: string;
  sidecar: {
    workspaceCwd?: string;
    originalCwd: string;
    worktreePath: string;
    supersededBy?: string;
    worktreeRemoved?: unknown;
  };
  heldWorktreeOwnershipLockKey: string | undefined;
  restoreSourceType: string | undefined;
}): Promise<{ path: string; allowedRoots: string[] } | undefined> {
  const {
    runtime,
    workspaceCwd,
    restoredStorageSessionId,
    sidecar,
    heldWorktreeOwnershipLockKey,
    restoreSourceType,
  } = params;
  if (
    !runtime.trusted ||
    runtime.provenance === 'live-conversation' ||
    sidecar.workspaceCwd === undefined ||
    sidecar.supersededBy !== undefined ||
    sidecar.worktreeRemoved !== undefined ||
    heldWorktreeOwnershipLockKey === undefined
  ) {
    return undefined;
  }
  if (
    restoreSourceType !== undefined &&
    (isReservedStandaloneSessionSource({ sourceType: restoreSourceType }) ||
      restoreSourceType === AGENT_HOST_SESSION_SOURCE_TYPE)
  ) {
    return undefined;
  }
  try {
    const realWorkspace = fs.realpathSync(workspaceCwd);
    const realSidecarWorkspace = fs.realpathSync(sidecar.workspaceCwd);
    if (realSidecarWorkspace !== realWorkspace) {
      return undefined;
    }
    const workspaceRoots = [realWorkspace];
    let repoTop: string | null = null;
    try {
      repoTop = await getCachedRepoTopLevel(realWorkspace);
    } catch {
      // Not a git repo or getRepoTopLevel unavailable.
    }
    if (repoTop) {
      const realRepoTop = fs.realpathSync(repoTop);
      if (!workspaceRoots.includes(realRepoTop)) {
        workspaceRoots.push(realRepoTop);
      }
    }
    const realOriginalCwd = fs.realpathSync(sidecar.originalCwd);
    if (!workspaceRoots.includes(realOriginalCwd)) {
      return undefined;
    }
    const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
    const realTarget = fs.realpathSync(sidecar.worktreePath);
    if (realTarget !== heldWorktreeOwnershipLockKey) {
      return undefined;
    }
    const allowedRoots: string[] = [];
    for (const baseDir of workspaceRoots) {
      if (
        isWorktreePathInManagedRoots(realTarget, [baseDir], parsedWorktreeRoot)
      ) {
        try {
          const realRoot = fs.realpathSync(
            path.join(baseDir, ...parsedWorktreeRoot.segments),
          );
          if (!allowedRoots.includes(realRoot)) {
            allowedRoots.push(realRoot);
          }
        } catch {
          // Root disappeared between containment check and realpath; skip.
        }
      }
    }
    if (allowedRoots.length === 0) {
      return undefined;
    }
    const targetStat = await fs.promises.lstat(realTarget);
    if (!targetStat.isDirectory()) {
      return undefined;
    }
    const marker = await readWorktreeSessionMarkerStrict(realTarget);
    if (
      marker.state !== 'valid' ||
      marker.sessionId !== restoredStorageSessionId
    ) {
      return undefined;
    }
    return { path: realTarget, allowedRoots };
  } catch {
    return undefined;
  }
}

function isSubdirectoryTrustedForEnv(
  realTarget: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): boolean {
  const configuredPath = readEnvironmentVariable(
    environment,
    'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  );
  const trustedFoldersPath =
    configuredPath && configuredPath.length > 0
      ? configuredPath
      : path.join(getGlobalQwenDirLite(environment), TRUSTED_FOLDERS_FILENAME);
  if (!fs.existsSync(trustedFoldersPath)) return false;
  const parsed = parseJsoncObject(fs.readFileSync(trustedFoldersPath, 'utf-8'));
  const config: Record<string, TrustLevel> = {};
  for (const [rulePath, level] of Object.entries(parsed)) {
    if (!Object.values(TrustLevel).includes(level as TrustLevel)) return false;
    config[rulePath] = level as TrustLevel;
  }
  return (
    new LoadedTrustedFolders(
      { path: trustedFoldersPath, config },
      [],
    ).isPathTrusted(realTarget) === true
  );
}

function resolveInitialSubdirectoryCwdForRestore({
  runtime,
  workspaceCwd,
  sessionService,
  restoredStorageSessionId,
  restoreSourceType,
}: {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionService: Partial<
    Pick<
      ReturnType<typeof createWorkspaceRuntimeSessionService>,
      'getChatsDirForArchiveState'
    >
  >;
  restoredStorageSessionId: string;
  restoreSourceType: string | undefined;
}): { path: string; allowedRoots: string[] } | undefined {
  if (
    !runtime.trusted ||
    runtime.provenance === 'live-conversation' ||
    runtime.routeFileSystemFactory?.sshWorkspace ||
    typeof sessionService.getChatsDirForArchiveState !== 'function'
  ) {
    return undefined;
  }
  if (
    restoreSourceType !== undefined &&
    (isReservedStandaloneSessionSource({ sourceType: restoreSourceType }) ||
      restoreSourceType === AGENT_HOST_SESSION_SOURCE_TYPE)
  ) {
    return undefined;
  }
  const environment = runtime.env?.effectiveEnv;
  if (!environment) return undefined;
  const sidecar = readSessionCwdSidecar(
    sessionCwdSidecarPath(
      sessionService.getChatsDirForArchiveState('active'),
      restoredStorageSessionId,
    ),
  );
  if (!sidecar?.projectRoot) return undefined;
  try {
    if (
      readEnvironmentVariable(environment, 'SEATBELT_PROFILE')?.startsWith(
        'restrictive-',
      )
    ) {
      return undefined;
    }
    const realWorkspace = fs.realpathSync.native(workspaceCwd);
    const realProjectRoot = fs.realpathSync.native(sidecar.projectRoot);
    if (realProjectRoot !== realWorkspace) return undefined;
    const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
    const realTarget = fs.realpathSync.native(sidecar.cwd);
    if (
      realTarget === realWorkspace ||
      !isWithinRoot(realTarget, realWorkspace) ||
      isWithinRoot(
        realTarget,
        path.join(realWorkspace, ...DEFAULT_WORKTREE_ROOT_SEGMENTS),
      ) ||
      isWithinRoot(
        realTarget,
        path.join(realWorkspace, ...parsedWorktreeRoot.segments),
      )
    ) {
      return undefined;
    }
    if (!fs.statSync(realTarget).isDirectory()) return undefined;
    const settings = readSettingsSnapshot(runtime.workspaceCwd, {
      environment,
      workspaceTrusted: runtime.trusted,
    });
    if (settings.merged.tools?.executionSandbox !== undefined) {
      return undefined;
    }
    if (
      settings.merged.security?.folderTrust?.enabled === true &&
      !isSubdirectoryTrustedForEnv(realTarget, environment)
    ) {
      return undefined;
    }
    return { path: realTarget, allowedRoots: [realWorkspace] };
  } catch {
    return undefined;
  }
}

async function assertLegacyWorktreeMarker(
  realTarget: string,
  restoredStorageSessionId: string,
  requireWorktreeOwnershipMarker: boolean,
): Promise<void> {
  const marker = await readWorktreeSessionMarkerStrict(realTarget);
  if (marker.state === 'missing') {
    if (requireWorktreeOwnershipMarker) {
      throw new WorktreeMarkerMissingError(restoredStorageSessionId);
    }
    return;
  }
  if (
    marker.state !== 'valid' ||
    marker.sessionId !== restoredStorageSessionId
  ) {
    throw new Error('Worktree marker ownership is invalid');
  }
}

/**
 * Re-attaches a restored session to the worktree its sidecar records,
 * after the bridge restore and before the response.
 *
 * A legacy sidecar (no recorded workspace) is best-effort and never earns
 * `persisted-v1`: a sidecar that fails validation, or a relocation that
 * throws, is logged and leaves the worktree unattached, but a checkout
 * marker that names another session or reads `invalid` fails the restore.
 * Any other sidecar must prove ownership: one that reads `invalid` always
 * fails, every failure releases the session and rethrows, and success
 * marks the session `persisted-v1` except in the one shape explained at
 * `hasUnlocatedRestoredPrompt`. When the deferred automatic-work hold is
 * installed — the read under the ownership lock saw a strict sidecar — the
 * sidecar must remain strict until reconciliation; it cannot become a
 * missing or legacy sidecar.
 *
 * The caller owns three things, as `restoreSessionHandler` does:
 * - The worktree ownership lock (`acquireWorktreeOwnershipOp`), taken when
 *   its own read before the bridge restore finds a sidecar that records
 *   its workspace, and held across the bridge restore and this call. Its
 *   key is passed in as `heldWorktreeOwnershipLockKey`: a sidecar that was
 *   missing, legacy or `invalid` at that earlier read, or that now names a
 *   different checkout, reaches the non-legacy checks without this
 *   checkout's lock and is refused there.
 * - A deferred restore question: fired only after this call returns, and
 *   discarded by `cleanupRestoredSession`.
 * - Live-conversation runtimes: they skip this call, and the caller places
 *   the restored entry in its isolated conversation directory instead.
 */
async function reconcileRestoredSessionWorktree({
  runtime,
  workspaceCwd,
  sessionId,
  restoredStorageSessionId,
  session,
  deferRestoreAskUserQuestionPrompt,
  heldWorktreeOwnershipLockKey,
  automaticWorkDeferred,
  requireWorktreeOwnershipMarker,
  assertRuntimeGenerationOpen,
  cleanupRestoredSession,
  daemonLog,
}: ReconcileRestoredSessionWorktreeInput): Promise<void> {
  const sidecarPath = createWorkspaceRuntimeSessionService(
    runtime,
  ).getWorktreeSessionPath(restoredStorageSessionId);
  const sidecarResult = await readWorktreeSessionStrict(sidecarPath);
  if (
    automaticWorkDeferred &&
    (sidecarResult.state !== 'valid' ||
      sidecarResult.session.workspaceCwd === undefined)
  ) {
    // The hold is installed only when the locked read saw a strict sidecar.
    // A record that degraded after that read leaves no strict reconciliation
    // to release it, so fail closed instead of handing back a session whose
    // automatic work can never resume. Legacy records that were never strict
    // under the lock keep the lock-free legacy path below.
    await cleanupRestoredSession();
    throw new Error('Worktree sidecar changed during restore');
  }
  if (
    sidecarResult.state === 'valid' &&
    sidecarResult.session.workspaceCwd === undefined
  ) {
    const sidecar = sidecarResult.session;
    const {
      realTarget,
      candidateRoots,
      validationError: legacyValidationError,
    } = await resolveLegacyWorktreeTarget(runtime, workspaceCwd, sidecar);
    if (realTarget) {
      try {
        await assertLegacyWorktreeMarker(
          realTarget,
          restoredStorageSessionId,
          requireWorktreeOwnershipMarker,
        );
      } catch (error) {
        await cleanupRestoredSession();
        throw error;
      }
    }
    if (!realTarget) {
      if (requireWorktreeOwnershipMarker) {
        const error =
          legacyValidationError instanceof Error
            ? legacyValidationError
            : new Error(String(legacyValidationError));
        await cleanupRestoredSession();
        throw error;
      }
      daemonLog?.warn('worktree sidecar path failed containment', {
        sessionId,
        path: sidecar.worktreePath,
        error:
          legacyValidationError instanceof Error
            ? legacyValidationError.message
            : String(legacyValidationError),
      });
    } else {
      const worktree = {
        slug: sidecar.slug,
        path: realTarget,
        branch: sidecar.worktreeBranch,
        baseCommit:
          sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
        baseBranch: sidecar.originalBranch || undefined,
        ...(sidecar.dependsOnSessionIds
          ? { dependsOnSessionIds: sidecar.dependsOnSessionIds }
          : {}),
      };
      try {
        if (!session.hasActivePrompt && session.currentCwd !== worktree.path) {
          await runtime.bridge.changeSessionCwd(sessionId, {
            path: worktree.path,
            allowedRoots: candidateRoots,
          });
          session.currentCwd = worktree.path;
        }
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        session.worktree = worktree;
      } catch (restoreErr) {
        if (requireWorktreeOwnershipMarker) {
          await cleanupRestoredSession();
          throw restoreErr;
        }
        daemonLog?.warn('worktree restore failed on load/resume', {
          sessionId,
          worktreePath: worktree.path,
          error:
            restoreErr instanceof Error
              ? restoreErr.message
              : String(restoreErr),
        });
      }
    }
  } else if (sidecarResult.state !== 'missing') {
    try {
      if (sidecarResult.state !== 'valid') {
        throw new WorktreeSidecarInvalidError(restoredStorageSessionId);
      }
      const sidecar = sidecarResult.session;
      // The ownership lock was keyed by the read before the bridge
      // restore. A sidecar that was missing, legacy or invalid then,
      // or that now names another checkout, reaches here without
      // this checkout's lock.
      assertWorktreeOwnershipLockHeld(
        heldWorktreeOwnershipLockKey,
        ownershipLockKeyForWorktree(sidecar.worktreePath),
      );
      // For a Channel restore whose earlier read found a sidecar that
      // records its workspace, restoreSessionHandler already refused a
      // superseded sidecar under the ownership lock; every other restore
      // relies on this check. A superseded session is released and never
      // handed back, whatever path raced us here.
      if (sidecar.supersededBy !== undefined) {
        throw new WorktreeSessionSupersededError(
          restoredStorageSessionId,
          sidecar.supersededBy,
        );
      }
      if (sidecar.worktreeRemoved !== undefined) {
        throw new WorktreeRestoreUnavailableError(
          'This session has a retained worktree. Use /session/:id/worktree-restore to restore its snapshot.',
        );
      }
      const realWorkspace = fs.realpathSync(workspaceCwd);
      if (sidecar.workspaceCwd !== undefined) {
        let realSidecarWorkspace: string;
        try {
          realSidecarWorkspace = fs.realpathSync(sidecar.workspaceCwd);
        } catch {
          throw new WorktreeSidecarMissingError(
            restoredStorageSessionId,
            formatSafeWorktreePath(sidecar.workspaceCwd, [
              realWorkspace,
              workspaceCwd,
            ]),
          );
        }
        if (realSidecarWorkspace !== realWorkspace) {
          throw new WorktreeSidecarForeignWorkspaceError(
            restoredStorageSessionId,
            formatSafeWorktreePath(sidecar.workspaceCwd, [
              realWorkspace,
              workspaceCwd,
            ]),
          );
        }
      }
      const workspaceRoots = [realWorkspace];
      let repoTop: string | null = null;
      try {
        repoTop = await getCachedRepoTopLevel(realWorkspace);
      } catch {
        // A missing repository makes containment validation fail below.
      }
      if (repoTop && repoTop !== realWorkspace) {
        workspaceRoots.push(fs.realpathSync(repoTop));
      }
      let realOriginalCwd: string;
      try {
        realOriginalCwd = fs.realpathSync(sidecar.originalCwd);
      } catch {
        throw new WorktreeSidecarMissingError(
          restoredStorageSessionId,
          formatSafeWorktreePath(sidecar.originalCwd, [
            ...workspaceRoots,
            workspaceCwd,
          ]),
        );
      }
      if (!workspaceRoots.includes(realOriginalCwd)) {
        throw new WorktreeSidecarForeignWorkspaceError(
          restoredStorageSessionId,
          formatSafeWorktreePath(sidecar.originalCwd, [
            ...workspaceRoots,
            workspaceCwd,
          ]),
        );
      }
      const parsedWorktreeRoot = readRuntimeWorktreeRoot(runtime);
      const candidateRoots = workspaceRoots.map((root) =>
        path.join(root, ...parsedWorktreeRoot.segments),
      );
      // Compared with the ownership lock key below, so it must keep the
      // rule stated in `server/worktree-ownership-op.ts`.
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(sidecar.worktreePath);
      } catch {
        throw new WorktreeCheckoutMissingError(
          restoredStorageSessionId,
          formatSafeWorktreePath(sidecar.worktreePath, [
            ...workspaceRoots,
            workspaceCwd,
          ]),
        );
      }
      // Again on the path the checks below act on, in case the
      // checkout appeared since the key was derived from the raw path.
      assertWorktreeOwnershipLockHeld(heldWorktreeOwnershipLockKey, realTarget);
      const contained = isWorktreePathInManagedRoots(
        realTarget,
        workspaceRoots,
        parsedWorktreeRoot,
      );
      if (!contained) {
        throw new WorktreeSidecarPathInvalidError(
          restoredStorageSessionId,
          formatSafeWorktreePath(sidecar.worktreePath, [
            ...workspaceRoots,
            workspaceCwd,
          ]),
        );
      }
      const marker = await readWorktreeSessionMarkerStrict(realTarget);
      if (
        marker.state !== 'valid' ||
        marker.sessionId !== restoredStorageSessionId
      ) {
        // Interrupted-transfer classification: this session's sidecar
        // names the session it supersedes, the old session's sidecar
        // agrees, and the marker never moved (or was cleaned). The
        // transfer crashed between the sidecar rewrite and the
        // flip; the repair is retrying the reset.
        if (
          sidecar.supersedes !== undefined &&
          (marker.state === 'missing' ||
            (marker.state === 'valid' &&
              marker.sessionId === sidecar.supersedes))
        ) {
          const oldSidecar = await readWorktreeSessionStrict(
            createWorkspaceRuntimeSessionService(
              runtime,
            ).getWorktreeSessionPath(sidecar.supersedes),
          );
          if (
            oldSidecar.state === 'valid' &&
            oldSidecar.session.supersededBy === restoredStorageSessionId
          ) {
            // The other side of this handoff is the SUPERSEDED
            // session, so it must not ride the wire as
            // `replacementSessionId`: that key tells a caller to load
            // the id it carries, and the session being restored here
            // already is the replacement. The old id is diagnostic.
            daemonLog?.warn('worktree restore found an interrupted reset', {
              sessionId: restoredStorageSessionId,
              supersedesSessionId: sidecar.supersedes,
            });
            throw new WorktreeResetInterruptedError(restoredStorageSessionId);
          }
        }
        if (marker.state === 'missing') {
          throw new WorktreeMarkerMissingError(restoredStorageSessionId);
        }
        throw new WorktreeMarkerInvalidError(
          restoredStorageSessionId,
          formatSafeWorktreePath(realTarget, [...workspaceRoots, workspaceCwd]),
        );
      }
      const worktree = {
        slug: sidecar.slug,
        path: realTarget,
        branch: sidecar.worktreeBranch,
        baseCommit:
          sidecar.worktreeBase || sidecar.originalHeadCommit || undefined,
        baseBranch: sidecar.originalBranch || undefined,
        ...(sidecar.dependsOnSessionIds
          ? { dependsOnSessionIds: sidecar.dependsOnSessionIds }
          : {}),
      };
      // A parked deferred restore prompt reads inactive here by
      // design (the bridge's restore response excludes it), so the
      // deferred shape still reaches the relocating branch and earns
      // its attestation. A genuinely active session refuses the
      // relocation instead of being moved under its prompt.
      //
      // A restore that never asked for the deferral still reports an
      // active prompt when `restoreAskUserQuestion` is on: the bridge
      // fires the re-hung question during the cold restore, and that
      // response carries no `currentCwd`. Relocating it is impossible
      // (`changeSessionCwd` chains onto the prompt queue and refuses
      // while a prompt is live), and failing closed would kill the
      // session the caller just recovered — inside a checkout a
      // non-suppressed restore lets the child place itself in. Keep
      // the pre-4B outcome for that one shape: worktree metadata
      // without the attestation this restore cannot earn.
      const hasUnlocatedRestoredPrompt =
        session.hasActivePrompt &&
        !session.attached &&
        session.currentCwd === undefined &&
        !deferRestoreAskUserQuestionPrompt;
      if (hasUnlocatedRestoredPrompt) {
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        session.worktree = worktree;
      } else {
        if (session.hasActivePrompt) {
          if (session.currentCwd !== realTarget) {
            throw new Error('Active session is outside its worktree');
          }
        } else if (session.currentCwd !== realTarget) {
          const changed = await runtime.bridge.changeSessionCwd(sessionId, {
            path: realTarget,
            allowedRoots: candidateRoots,
          });
          if (changed.newCwd !== realTarget) {
            throw new Error('Worktree relocation was rejected');
          }
          session.currentCwd = changed.newCwd;
        }
        runtime.bridge.setSessionWorktree(sessionId, worktree);
        assertRuntimeGenerationOpen?.();
        session.worktree = worktree;
        session.worktreeState = 'persisted-v1';
      }
    } catch (restoreErr) {
      daemonLog?.warn('worktree integrity validation failed', {
        sessionId: session.sessionId,
        error:
          restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
      });
      await cleanupRestoredSession();
      throw restoreErr;
    }
  }
}

export interface WorktreeRestoreHandoff {
  worktreeKey: string;
  release: () => void;
}

export type SessionRestoreResult =
  | { kind: 'restored'; session: BridgeRestoredSession }
  | { kind: 'cancelled' };

/**
 * The restore half of `POST /session/:id/load` and `/resume`, from the
 * restore admission through the worktree reconcile, the deferred question
 * and the response payload — with no `req`/`res` in sight, so an in-process
 * caller can restore a session too. The route keeps parsing, the
 * virtual-subagent and legacy standalone branches, redaction and error
 * mapping; typed errors propagate unchanged so both callers classify them
 * the same way.
 *
 * The reservation and the worktree ownership lock are taken and released
 * here, and every read that depends on them stays inside that window.
 */
export async function restoreSessionCore(options: {
  action: 'load' | 'resume';
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionId: string;
  /** Already-held ownership from the immediately preceding snapshot restore. */
  worktreeRestoreHandoff?: WorktreeRestoreHandoff;
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  assertRuntimeGenerationOpen: (() => void) | undefined;
  daemonLog: DaemonLogger | undefined;
  materializeLiveConversationDirectory:
    | ((sessionId: string) => Promise<string>)
    | undefined;
  historyPageSize: number | undefined;
  liveReplayMode: 'full' | 'summary' | undefined;
  compactedReplayMode: 'full' | 'summary' | undefined;
  clientId: string | undefined;
  approvalMode: ApprovalMode | undefined;
  restoreSource: { sourceType?: string; sourceId?: string };
  /**
   * True once the caller no longer wants the result. HTTP callers pass
   * `isClientDisconnected(res)`; `!res.writable` never flips on a disconnect.
   */
  isCancelled: () => boolean;
  /** HTTP telemetry sink; an in-process caller has none. */
  onWorkspaceResolved?: (workspaceCwd: string) => void;
  /**
   * Keep the daemon's strict worktree reconcile as the only sidecar/marker
   * writer: the child neither heals a missing marker nor clears a sidecar
   * whose checkout is missing or outside its roots.
   */
  suppressWorktreeContextRestore?: boolean;
  /**
   * Cold worktree follow-up: require an ownership marker even on legacy
   * sidecars that predate recorded workspace ownership.
   */
  requireWorktreeOwnershipMarker?: boolean;
  executionSandbox?: ExecutionSandboxSettings;
}): Promise<SessionRestoreResult> {
  const {
    action,
    runtime,
    workspaceCwd,
    sessionId,
    worktreeRestoreHandoff,
    archiveCoordinator,
    requestedSessionIdAdmission,
    assertRuntimeGenerationOpen,
    daemonLog,
    materializeLiveConversationDirectory,
    historyPageSize,
    liveReplayMode,
    compactedReplayMode,
    clientId,
    approvalMode,
    restoreSource,
    isCancelled,
    onWorkspaceResolved,
    suppressWorktreeContextRestore: forceSuppressWorktreeContextRestore,
    requireWorktreeOwnershipMarker,
    executionSandbox,
  } = options;
  let sessionIdReservation: RequestedSessionIdReservation | undefined;
  let restoredStorageSessionId = sessionId;
  let suppressWorktreeContextRestore =
    forceSuppressWorktreeContextRestore === true;
  let deferRestoreAskUserQuestionPrompt = false;
  let deferAutomaticWorkUntilCwdRestore = false;
  let releaseWorktreeRestore = worktreeRestoreHandoff?.release;
  let heldWorktreeOwnershipLockKey = worktreeRestoreHandoff?.worktreeKey;
  try {
    if (!isInternalWorkspaceRuntime(runtime)) {
      sessionIdReservation = requestedSessionIdAdmission.reserveRestore(
        sessionId,
        {
          bridge: runtime.bridge,
          workspaceCwd,
          workspaceId: runtime.workspaceId,
        },
      );
    }
    // The coordinator canonicalizes lock keys (every case variant of a
    // caller id contends on one key), so the request spelling alone
    // covers the raw-spelled batch delete/archive/unarchive locks.
    const session = await runWithWorkspaceRuntimeStorage(runtime, () =>
      archiveCoordinator.runSharedMany([sessionId], async () => {
        const sessionService = createWorkspaceRuntimeSessionService(runtime);
        const persistedSessionId = await resolveSessionIdForRestore(
          sessionService,
          sessionId,
        );
        if (persistedSessionId) {
          restoredStorageSessionId = persistedSessionId;
        } else if (isInternalWorkspaceRuntime(runtime)) {
          throw new SessionNotFoundError(sessionId);
        }
        const isLiveConversation = runtime.provenance === 'live-conversation';
        const [locationResult, metadataResult, sidecarBeforeRestoreResult] =
          await Promise.allSettled([
            (async () =>
              assertSessionRestorable(
                workspaceCwd,
                restoredStorageSessionId,
                sessionId,
                runtime.sessionRuntimeBaseDir,
                resolveRuntimeWorktreeRootSetting(runtime),
              ))(),
            // Recover the persisted parent lineage so the restored live entry
            // reports it (the bridge otherwise creates the entry without it, and
            // status calls would show a restored sub-session as top-level).
            (async () =>
              isLiveConversation
                ? readLoadableLiveConversationMetadata(
                    restoredStorageSessionId,
                    sessionService,
                  )
                : sessionService.readCreationMetadata(
                    restoredStorageSessionId,
                  ))(),
            (async () =>
              isLiveConversation
                ? undefined
                : readWorktreeSessionStrict(
                    sessionService.getWorktreeSessionPath(
                      restoredStorageSessionId,
                    ),
                  ))(),
          ]);
        if (locationResult.status === 'rejected') {
          throw locationResult.reason;
        }
        const location = locationResult.value;
        if (location === undefined && isInternalWorkspaceRuntime(runtime)) {
          throw new SessionNotFoundError(sessionId);
        }
        if (metadataResult.status === 'rejected') {
          throw metadataResult.reason;
        }
        const metadata = metadataResult.value;
        // The reserved standalone source is hidden only on the internal
        // Conversations runtime. Ordinary workspace restores keep
        // loading legacy transcripts that happen to carry the reserved
        // source string — create-side admission already blocks new ones,
        // so every such transcript on an ordinary store predates the
        // gate and must not become unreachable.
        if (
          metadata === undefined ||
          (isInternalWorkspaceRuntime(runtime) &&
            isReservedStandaloneSessionSource(metadata))
        ) {
          throw new SessionNotFoundError(sessionId);
        }
        const {
          sourceType: _reservedSourceType,
          sourceId: _reservedSourceId,
          ...metadataWithoutSource
        } = metadata;
        // Agent-source sessions strip their source on restore as well:
        // the restore is a person reading history, and the admission gate
        // in acpAgent refuses `sourceType: 'agent'` materialisation with
        // no live run behind it — keeping the source would make a finished
        // agent's transcript unopenable while it stays listed.
        const restoreMetadata =
          (!isInternalWorkspaceRuntime(runtime) &&
            isReservedStandaloneSessionSource(metadata)) ||
          metadata.sourceType === AGENT_SESSION_SOURCE_TYPE
            ? metadataWithoutSource
            : metadata;
        const hasPersistedSource =
          'sourceType' in restoreMetadata &&
          restoreMetadata.sourceType !== undefined;
        const restoreRequestMetadata = {
          ...restoreMetadata,
          ...(hasPersistedSource || isInternalWorkspaceRuntime(runtime)
            ? {}
            : restoreSource),
        };
        const isChannelRestore =
          restoreRequestMetadata.sourceType === 'channel';
        let isPart4AWorktreeRestore = false;
        let part4AWorktreeKey: string | undefined;
        let hasWorktreeSidecarBeforeRestore = false;
        if (!isLiveConversation) {
          if (sidecarBeforeRestoreResult.status === 'rejected') {
            throw sidecarBeforeRestoreResult.reason;
          }
          const sidecarBeforeRestore = sidecarBeforeRestoreResult.value!;
          hasWorktreeSidecarBeforeRestore =
            sidecarBeforeRestore.state !== 'missing';
          if (executionSandbox && sidecarBeforeRestore.state !== 'missing') {
            throw Object.assign(
              new Error(
                'Worktree session restore is unavailable with tools.executionSandbox.',
              ),
              { data: { errorKind: 'unsupported_operation' } },
            );
          }
          if (
            requireWorktreeOwnershipMarker &&
            sidecarBeforeRestore.state === 'valid' &&
            sidecarBeforeRestore.session.workspaceCwd === undefined
          ) {
            const legacyTarget = await resolveLegacyWorktreeTarget(
              runtime,
              workspaceCwd,
              sidecarBeforeRestore.session,
            );
            if (legacyTarget.realTarget) {
              await assertLegacyWorktreeMarker(
                legacyTarget.realTarget,
                restoredStorageSessionId,
                true,
              );
            } else if (legacyTarget.validationError !== undefined) {
              throw legacyTarget.validationError instanceof Error
                ? legacyTarget.validationError
                : new Error(String(legacyTarget.validationError));
            }
          }
          if (isChannelRestore) {
            // The superseded decision is deliberately NOT taken here:
            // this pre-read only supplies the ownership lock's key, and a
            // transfer that rolls back between the two would make this
            // route redirect the caller to a replacement the same daemon
            // is about to delete. It is re-read under the lock below.
            suppressWorktreeContextRestore =
              suppressWorktreeContextRestore ||
              !(
                sidecarBeforeRestore.state === 'valid' &&
                sidecarBeforeRestore.session.workspaceCwd === undefined
              );
          }
          // The ownership validation in reconcileRestoredSessionWorktree
          // runs for every non-live restore, and the reset route is
          // public, so the lock cannot be Channel-only: a source-less
          // restore would otherwise attest exclusive ownership while a
          // transfer moves it. Legacy sidecars (no recorded workspace)
          // validate on the legacy path and stay lock-free.
          isPart4AWorktreeRestore =
            sidecarBeforeRestore.state === 'valid' &&
            sidecarBeforeRestore.session.workspaceCwd !== undefined;
          if (
            isPart4AWorktreeRestore &&
            sidecarBeforeRestore.state === 'valid'
          ) {
            part4AWorktreeKey = ownershipLockKeyForWorktree(
              sidecarBeforeRestore.session.worktreePath,
            );
          }
        } else {
          suppressWorktreeContextRestore =
            suppressWorktreeContextRestore || isChannelRestore;
        }
        if (worktreeRestoreHandoff) {
          if (!isPart4AWorktreeRestore || part4AWorktreeKey === undefined) {
            throw new Error(
              'Restored worktree binding changed before session load',
            );
          }
          assertWorktreeOwnershipLockHeld(
            worktreeRestoreHandoff.worktreeKey,
            part4AWorktreeKey,
          );
        }
        const canDeferRestoreQuestion =
          runtime.bridge.fireDeferredRestoreAskUserQuestionPrompt !==
            undefined &&
          runtime.bridge.discardDeferredRestoreAskUserQuestionPrompt !==
            undefined;
        // The pre-read only decides whether to take the ownership lock: a
        // reset or transfer can replace the sidecar while this request waits
        // for it. The read under the lock is the authoritative one, and it
        // decides whether the strict path — and with it the automatic-work
        // hold — still applies. A sidecar that is already legacy there keeps
        // the pre-existing lock-free legacy behavior.
        let sidecarStrictUnderLock = false;
        let initialCwd: { path: string; allowedRoots: string[] } | undefined;
        if (isPart4AWorktreeRestore && part4AWorktreeKey !== undefined) {
          if (!worktreeRestoreHandoff) {
            releaseWorktreeRestore =
              await acquireWorktreeOwnershipOp(part4AWorktreeKey);
            heldWorktreeOwnershipLockKey = part4AWorktreeKey;
          }
          const sidecarUnderLock = await readWorktreeSessionStrict(
            sessionService.getWorktreeSessionPath(restoredStorageSessionId),
          );
          if (
            sidecarUnderLock.state === 'valid' &&
            sidecarUnderLock.session.workspaceCwd !== undefined
          ) {
            if (sidecarUnderLock.session.worktreeRemoved !== undefined) {
              throw new WorktreeRestoreUnavailableError(
                'This session has a retained worktree. Use /session/:id/worktree-restore before ordinary load or resume.',
              );
            }
            sidecarStrictUnderLock = true;
            if (isChannelRestore) {
              assertWorktreeOwnershipLockHeld(
                heldWorktreeOwnershipLockKey,
                ownershipLockKeyForWorktree(
                  sidecarUnderLock.session.worktreePath,
                ),
              );
            }
          }
          if (isChannelRestore) {
            // A reset moved this session's worktree ownership to a
            // replacement: never restore the superseded session — tell
            // the caller where the ownership went so it can redirect (and
            // self-heal its registry). Decided on the locked read, so a
            // transfer that rolled back while this request waited cannot
            // make it redirect to a replacement that no longer exists.
            if (
              sidecarUnderLock.state === 'valid' &&
              sidecarUnderLock.session.supersededBy !== undefined
            ) {
              throw new WorktreeSessionSupersededError(
                restoredStorageSessionId,
                sidecarUnderLock.session.supersededBy,
              );
            }
          }
          if (sidecarStrictUnderLock && sidecarUnderLock.state === 'valid') {
            initialCwd = await resolveInitialWorktreeCwdForRestore({
              runtime,
              workspaceCwd,
              restoredStorageSessionId,
              sidecar: sidecarUnderLock.session,
              heldWorktreeOwnershipLockKey,
              restoreSourceType: restoreRequestMetadata.sourceType,
            });
          }
        }
        let subdirInitialCwd:
          | { path: string; allowedRoots: string[] }
          | undefined;
        if (
          initialCwd === undefined &&
          !executionSandbox &&
          !isLiveConversation &&
          !isPart4AWorktreeRestore &&
          !hasWorktreeSidecarBeforeRestore
        ) {
          subdirInitialCwd = resolveInitialSubdirectoryCwdForRestore({
            runtime,
            workspaceCwd,
            sessionService,
            restoredStorageSessionId,
            restoreSourceType: restoreRequestMetadata.sourceType,
          });
          initialCwd = subdirInitialCwd;
        }
        deferAutomaticWorkUntilCwdRestore =
          isPart4AWorktreeRestore &&
          sidecarStrictUnderLock &&
          canDeferRestoreQuestion;
        // The hold does not imply suppression: the child's own worktree
        // restore only heals a missing ownership marker and sets the resumed
        // notice — it never relocates nor starts automatic work — so it must
        // keep running for non-Channel restores. Suppressing it would turn a
        // missing marker into a permanent 409 and drop the notice.
        deferRestoreAskUserQuestionPrompt =
          (suppressWorktreeContextRestore ||
            deferAutomaticWorkUntilCwdRestore) &&
          canDeferRestoreQuestion;
        assertRuntimeGenerationOpen?.();
        if (isInternalWorkspaceRuntime(runtime)) {
          sessionIdReservation = requestedSessionIdAdmission.reserveRestore(
            sessionId,
            {
              bridge: runtime.bridge,
              workspaceCwd,
              workspaceId: runtime.workspaceId,
            },
          );
          onWorkspaceResolved?.(runtime.workspaceCwd);
        }
        let liveConversationCwd: string | undefined;
        if (runtime.provenance === 'live-conversation') {
          const materialize = materializeLiveConversationDirectory;
          if (!materialize) {
            throw new Error('Live conversation workspace is unavailable.');
          }
          // Keyed on the canonical id, not the persisted spelling: the
          // bridge registers the live entry under the canonical id, and
          // every later materialize/discard call derives the directory
          // from that same id.
          liveConversationCwd = await materialize(sessionId);
        }
        assertRuntimeGenerationOpen?.();
        const promptReconciliationTarget =
          action === 'load' && runtime.provenance !== 'live-conversation'
            ? await readDanglingPromptReconciliationTarget(
                sessionService,
                restoredStorageSessionId,
              )
            : undefined;
        const restored =
          action === 'load'
            ? await runtime.bridge.loadSession({
                sessionId,
                workspaceCwd,
                ...(suppressWorktreeContextRestore
                  ? { suppressWorktreeContextRestore: true }
                  : {}),
                ...(deferRestoreAskUserQuestionPrompt
                  ? { deferRestoreAskUserQuestionPrompt: true }
                  : {}),
                ...(deferAutomaticWorkUntilCwdRestore
                  ? { deferAutomaticWorkUntilCwdRestore: true }
                  : {}),
                ...(initialCwd !== undefined ? { initialCwd } : {}),
                historyReplay: 'response',
                deferShellAck: true,
                ...(historyPageSize !== undefined ? { historyPageSize } : {}),
                ...(liveReplayMode !== undefined ? { liveReplayMode } : {}),
                ...(compactedReplayMode !== undefined
                  ? { compactedReplayMode }
                  : {}),
                ...(clientId !== undefined ? { clientId } : {}),
                ...(approvalMode !== undefined ? { approvalMode } : {}),
                ...(promptReconciliationTarget !== undefined
                  ? { promptReconciliationTarget }
                  : {}),
                ...restoreRequestMetadata,
              })
            : await runtime.bridge.resumeSession({
                sessionId,
                workspaceCwd,
                ...(suppressWorktreeContextRestore
                  ? { suppressWorktreeContextRestore: true }
                  : {}),
                ...(deferRestoreAskUserQuestionPrompt
                  ? { deferRestoreAskUserQuestionPrompt: true }
                  : {}),
                ...(deferAutomaticWorkUntilCwdRestore
                  ? { deferAutomaticWorkUntilCwdRestore: true }
                  : {}),
                ...(initialCwd !== undefined ? { initialCwd } : {}),
                ...(clientId !== undefined ? { clientId } : {}),
                ...(approvalMode !== undefined ? { approvalMode } : {}),
                ...restoreRequestMetadata,
              });
        // Every path that can register a Live entry relocates it before a
        // prompt can start. Re-queuing cd for an active entry would block
        // this load behind the prompt it is meant to observe.
        if (liveConversationCwd !== undefined) {
          if (restored.hasActivePrompt) {
            if (restored.currentCwd === liveConversationCwd) {
              return restored;
            }
            try {
              if (restored.clientId) {
                await runtime.bridge.detachClient(
                  restored.sessionId,
                  restored.clientId,
                );
              }
            } catch {
              // Preserve the isolation error. Never kill an active owner.
            }
            throw new Error(
              'Active Live session is outside its isolated conversation directory.',
            );
          }
          try {
            const changed = await runtime.bridge.changeSessionCwd(sessionId, {
              path: liveConversationCwd,
              allowedRoots: [runtime.workspaceCwd],
              managedRelocation: 'live-conversation',
            });
            if (changed.newCwd !== liveConversationCwd) {
              throw new Error(
                'Live conversation directory relocation was rejected.',
              );
            }
            restored.currentCwd = changed.newCwd;
          } catch (error) {
            try {
              if (restored.attached) {
                if (restored.clientId) {
                  await runtime.bridge.detachClient(
                    restored.sessionId,
                    restored.clientId,
                  );
                }
              } else {
                await runtime.bridge.killSession(restored.sessionId, {
                  requireZeroAttaches: true,
                });
              }
            } catch {
              // Preserve the relocation error.
            }
            throw error;
          }
        }
        if (
          subdirInitialCwd !== undefined &&
          !restored.attached &&
          !restored.hasActivePrompt &&
          restored.currentCwd !== subdirInitialCwd.path
        ) {
          try {
            const changed = await runtime.bridge.changeSessionCwd(sessionId, {
              path: subdirInitialCwd.path,
              allowedRoots: subdirInitialCwd.allowedRoots,
            });
            if (changed.newCwd === subdirInitialCwd.path) {
              restored.currentCwd = changed.newCwd;
            }
          } catch (error) {
            daemonLog?.warn(
              'restored subdirectory cwd relocation failed, keeping workspace root',
              {
                sessionId,
                targetCwd: subdirInitialCwd.path,
                error: error instanceof Error ? error.message : String(error),
              },
            );
          }
        }
        // Prompt terminal ledger: reconcile prompts left in_flight by
        // a dead previous daemon before responding. Only the cold path
        // (no live entry attached and no active prompt on a live entry)
        // is eligible — an attached load has a live owner that will
        // publish the real terminal itself, and live-conversation
        // workspaces store transcripts outside the runtime layout this
        // reconciliation reads. Gated on `action === 'load'` to match
        // the load-mediation contract (resume keeps its exact
        // pre-existing response shape).
        if (
          action === 'load' &&
          !restored.attached &&
          !restored.hasActivePrompt &&
          !deferRestoreAskUserQuestionPrompt &&
          runtime.provenance !== 'live-conversation'
        ) {
          try {
            await reconcileDanglingPromptTerminals(
              sessionService,
              sessionId,
              restored.promptTerminalReconciliation,
            );
          } catch {
            // Best-effort: a failure leaves dangling prompts unknown
            // (fail-closed) and must never fail the load itself.
          }
        }
        return restored;
      }),
    );
    // Returns the outcome instead of swallowing it: the cleanup stays
    // best-effort (no caller is forced to handle a rejection), but a caller
    // that logs the result must not report success for a refused kill.
    const cleanupRestoredSession = async (): Promise<
      'detached' | 'removed' | 'kept' | 'failed'
    > => {
      try {
        if (deferRestoreAskUserQuestionPrompt) {
          runtime.bridge.discardDeferredRestoreAskUserQuestionPrompt?.(
            session.sessionId,
            session.clientId,
          );
        }
        if (session.attached) {
          await runtime.bridge.detachClient(
            session.sessionId,
            session.clientId,
          );
          return 'detached';
        }
        const killed = await runtime.bridge.killSession(session.sessionId, {
          requireZeroAttaches: true,
        });
        return killed ? 'removed' : 'kept';
      } catch {
        return 'failed';
      }
    };
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    // Mirror the `POST /session` disconnect-cleanup path (see the
    // long comment above the matching `if (isClientDisconnected(res))`
    // there for why `res.writable` is the wrong signal and why
    // `req.aborted` / `req.destroyed` do not work either, plus the
    // `requireZeroAttaches` race
    // and the attach-rollback case). Restore needs the
    // same cleanup because a client that disconnects during a
    // multi-second `session/load` would otherwise leave a freshly
    // restored session in `byId` with no client holding its id.
    if (isCancelled()) {
      void cleanupRestoredSession().then((outcome) => {
        logDisconnectRelease(
          daemonLog,
          runtime,
          RESTORE_CLEANUP_MESSAGES,
          sessionId,
          outcome,
        );
      });
      return { kind: 'cancelled' };
    }
    if (runtime.provenance !== 'live-conversation') {
      await reconcileRestoredSessionWorktree({
        runtime,
        workspaceCwd,
        sessionId,
        restoredStorageSessionId,
        session,
        deferRestoreAskUserQuestionPrompt,
        heldWorktreeOwnershipLockKey,
        automaticWorkDeferred: deferAutomaticWorkUntilCwdRestore,
        requireWorktreeOwnershipMarker: requireWorktreeOwnershipMarker === true,
        assertRuntimeGenerationOpen,
        cleanupRestoredSession,
        daemonLog,
      });
    }
    // Re-apply the persisted branch point for a checkpoint-branch session
    // (persist-only at branch time, so no live entry captured it there). The
    // setter is fill-only: a session that already recorded a start commit
    // (spawn capture, or branch/worktree meta) is left untouched (R8-2).
    try {
      const branchSidecar = readSessionBranchSidecar(
        createWorkspaceRuntimeSessionService(
          runtime,
        ).getBranchSessionPathForArchiveState(
          restoredStorageSessionId,
          'active',
        ),
      );
      if (branchSidecar) {
        runtime.bridge.setSessionBaseCommit?.(
          session.sessionId,
          branchSidecar.baseCommit,
        );
      }
    } catch {
      // Best-effort hydration; the restore stays valid without it.
    }
    if (isCancelled()) {
      await cleanupRestoredSession();
      return { kind: 'cancelled' };
    }
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    const deferredRestorePromptAdmitted =
      deferRestoreAskUserQuestionPrompt &&
      (runtime.bridge.fireDeferredRestoreAskUserQuestionPrompt?.(
        session.sessionId,
        session.clientId,
      ) ??
        false);
    if (deferredRestorePromptAdmitted) {
      session.hasActivePrompt = true;
    } else if (
      deferRestoreAskUserQuestionPrompt &&
      action === 'load' &&
      !session.attached &&
      !session.hasActivePrompt &&
      runtime.provenance !== 'live-conversation'
    ) {
      try {
        await reconcileDanglingPromptTerminals(
          createWorkspaceRuntimeSessionService(runtime),
          sessionId,
          session.promptTerminalReconciliation,
        );
      } catch {
        // Best-effort: a failure leaves dangling prompts unknown
        // (fail-closed) and must never fail the load itself.
      }
    }
    const postRestoreSessionService =
      createWorkspaceRuntimeSessionService(runtime);
    const [
      hydratedDisplayNameResult,
      recentPromptTerminalsResult,
      restoredFollowupSuggestionResult,
    ] = await Promise.allSettled([
      (async () =>
        hydrateSessionDisplayName({
          liveDisplayName: session.displayName,
          storageSessionId: restoredStorageSessionId,
          sessionService: postRestoreSessionService,
        }))(),
      (async () =>
        action === 'load'
          ? readRecentPromptTerminals(postRestoreSessionService, sessionId)
          : undefined)(),
      (async () =>
        action === 'load' && !session.hasActivePrompt
          ? readRestoredFollowupSuggestion({
              sessionService: postRestoreSessionService,
              sessionId: session.sessionId,
              storageSessionId: restoredStorageSessionId,
              workspaceCwd: runtime.workspaceCwd,
              workspaceTrusted: runtime.trusted,
              environment: runtime.env?.effectiveEnv,
            })
          : undefined)(),
    ]);
    if (hydratedDisplayNameResult.status === 'rejected') {
      throw hydratedDisplayNameResult.reason;
    }
    const hydratedDisplayName = hydratedDisplayNameResult.value;
    try {
      assertRuntimeGenerationOpen?.();
    } catch (error) {
      await cleanupRestoredSession();
      throw error;
    }
    daemonLog?.info(
      `session ${action}${session.attached ? ' (attached)' : ''}`,
      { sessionId: session.sessionId, clientId: session.clientId },
    );
    if (recentPromptTerminalsResult.status === 'rejected') {
      throw recentPromptTerminalsResult.reason;
    }
    // The load response embeds the replay snapshot inline; redact the
    // skill bodies there just like the SSE egress does (#9234).
    const restoredFollowupSuggestion =
      restoredFollowupSuggestionResult.status === 'fulfilled'
        ? restoredFollowupSuggestionResult.value
        : undefined;
    const responseSession = withFollowupSuggestion(
      withPromptTerminals(
        hydratedDisplayName && session.displayName !== hydratedDisplayName
          ? { ...session, displayName: hydratedDisplayName }
          : session,
        recentPromptTerminalsResult.value,
      ),
      restoredFollowupSuggestion,
    );
    if (action === 'load' && isCancelled()) {
      await cleanupRestoredSession();
      return { kind: 'cancelled' };
    }
    return { kind: 'restored', session: responseSession };
  } finally {
    sessionIdReservation?.release();
    releaseWorktreeRestore?.();
  }
}

/**
 * Restores a cold session for a sub-session follow-up through the normal
 * restore pipeline so admission, archive/ownership locks, strict sidecar
 * validation and cwd relocation stay identical to opening the session. The
 * child's own worktree context restore is suppressed so a missing checkout,
 * marker or sidecar is refused without being healed or cleared.
 */
export async function restoreSessionForFollowUp(options: {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionId: string;
  archiveCoordinator: SessionArchiveCoordinator;
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  assertRuntimeGenerationOpen: (() => void) | undefined;
  daemonLog: DaemonLogger | undefined;
  materializeLiveConversationDirectory:
    | ((sessionId: string) => Promise<string>)
    | undefined;
  executionSandbox?: ExecutionSandboxSettings;
}): Promise<BridgeRestoredSession> {
  const result = await restoreSessionCore({
    action: 'resume',
    runtime: options.runtime,
    workspaceCwd: options.workspaceCwd,
    sessionId: options.sessionId,
    archiveCoordinator: options.archiveCoordinator,
    requestedSessionIdAdmission: options.requestedSessionIdAdmission,
    assertRuntimeGenerationOpen: options.assertRuntimeGenerationOpen,
    daemonLog: options.daemonLog,
    materializeLiveConversationDirectory:
      options.materializeLiveConversationDirectory,
    historyPageSize: undefined,
    liveReplayMode: undefined,
    compactedReplayMode: undefined,
    clientId: undefined,
    approvalMode: undefined,
    restoreSource: {},
    isCancelled: () => false,
    suppressWorktreeContextRestore: true,
    requireWorktreeOwnershipMarker: true,
    executionSandbox: options.executionSandbox,
  });
  if (result.kind === 'cancelled') {
    throw new Error('Follow-up session restore was cancelled.');
  }
  return result.session;
}

export class SessionRestoreUnavailableError extends Error {
  constructor() {
    super(
      'Session restore is unavailable while the workspace runtime is starting. Retry the follow-up shortly.',
    );
    this.name = 'SessionRestoreUnavailableError';
  }
}

export interface SubSessionWorktreeRestorerAppLocals {
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  materializeLiveConversationDirectory?: (sessionId: string) => Promise<string>;
  executionSandbox?: ExecutionSandboxSettings;
}

export function createSubSessionWorktreeRestorer(deps: {
  getRuntime: () => WorkspaceRuntime | undefined;
  getArchiveCoordinator: () => SessionArchiveCoordinator | undefined;
  getAppLocals: () => SubSessionWorktreeRestorerAppLocals | undefined;
  daemonLog: DaemonLogger | undefined;
}): (input: {
  sessionId: string;
  workspaceCwd: string;
}) => Promise<BridgeRestoredSession> {
  return async ({ sessionId, workspaceCwd }) => {
    const runtime = deps.getRuntime();
    const archiveCoordinator = deps.getArchiveCoordinator();
    const locals = deps.getAppLocals();
    const admission = locals?.requestedSessionIdAdmission;
    if (!runtime || !archiveCoordinator || !admission) {
      throw new SessionRestoreUnavailableError();
    }
    if (runtime.workspaceCwd !== workspaceCwd) {
      throw new Error(
        'The destination worktree session belongs to another workspace.',
      );
    }
    return restoreSessionForFollowUp({
      runtime,
      workspaceCwd,
      sessionId,
      archiveCoordinator,
      requestedSessionIdAdmission: admission,
      assertRuntimeGenerationOpen: () => runtime.generationGuard?.assertOpen(),
      daemonLog: deps.daemonLog,
      materializeLiveConversationDirectory:
        locals.materializeLiveConversationDirectory,
      executionSandbox: locals.executionSandbox,
    });
  };
}

export function createSubSessionWorktreeRestorerFactory(deps: {
  getApp: () => { locals?: Record<string, unknown> } | undefined;
  daemonLog: DaemonLogger | undefined;
}) {
  const getLocals = () =>
    deps.getApp()?.locals as
      | (SubSessionWorktreeRestorerAppLocals & {
          sessionArchiveCoordinator?: SessionArchiveCoordinator;
        })
      | undefined;
  const getArchiveCoordinator = () => getLocals()?.sessionArchiveCoordinator;
  return {
    getArchiveCoordinator,
    createRestorer: (getRuntime: () => WorkspaceRuntime | undefined) =>
      createSubSessionWorktreeRestorer({
        getRuntime,
        getArchiveCoordinator,
        getAppLocals: getLocals,
        daemonLog: deps.daemonLog,
      }),
  };
}
