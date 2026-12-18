/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  carriedOverlayStillHeldBySource,
  computeCarriedIdentities,
  GitWorktreeService,
  readWorktreeSessionMarkerStrict,
  WORKTREE_SESSION_FILE,
  worktreeBranchForSlug,
  hasHiddenIndexBit,
  worktreeHasPendingGitOperation,
  worktreeHasPopulatedGitlink,
  worktreeHasWork,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  getDisposableBuildEntries,
  isBuildCandidate,
} from '@qwen-code/qwen-code-core/services/worktree-status.js';
import { isDisposableIgnoredEntry } from '@qwen-code/qwen-code-core/services/worktree-disposable-paths.js';
import {
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type {
  SessionService,
  WorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  WorktreeSnapshotBoundExceededError,
  anchorDetachedSnapshotCommit,
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
  type WorktreeSnapshotPaths,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { withWorktreeSnapshotAnchorOp } from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import { runGit } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import { NO_EXEC_CONFIG } from '@qwen-code/qwen-code-core/utils/gitUtils.js';
import {
  assertWorktreeRootContainmentSync,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';
import {
  canonicalPath,
  PERMANENT_SIDECAR_CORRUPTION_REASONS,
  readSidecarForDaemonDecision,
  type WorktreeSidecarIndex,
} from './worktree-sidecar-index.js';
import { evaluateRemovedWorkspaceRetentionClaim } from './worktree-retention-claims.js';
import { hasRegisteredWorkspaceInsideCheckout } from './worktree-retention-shared-root.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { safeLogValue } from './request-helpers.js';

/**
 * Ownership-verified worktree cleanup for the delete path (#11024).
 *
 * `deleteDaemonSessions` removes the persisted record AND the sidecar
 * (the ownership evidence), so cleanup classification must happen before
 * the record is deleted and execution after the deletion is confirmed.
 * Every step fails closed: any doubt preserves the checkout and logs a
 * named warning; the session record deletion itself is never blocked.
 */

export interface WorktreeCleanupPlan {
  sessionId: string;
  sidecar: WorktreeSession;
  sidecarPath: string;
  /** Canonical worktree path: realpath when resolvable, raw otherwise. */
  lockKey: string;
  /** Validated repository-relative worktree root for this workspace. */
  worktreeRoot?: string;
  /**
   * The sidecar dir of the other archive state, when it differs from the
   * one `sidecarPath` lives in.
   */
  otherStateSidecarDir?: string;
}

/**
 * Also derives the ownership lock key, so it must keep the rule stated in
 * `worktree-ownership-op.ts`, which the restore and the reset route follow
 * too.
 */
export const canonicalPathForTesting = canonicalPath;

function logWarning(message: string): void {
  writeStderrLine(`qwen serve: ${message}`);
}

function logInfo(message: string): void {
  // An explicit level marker so a successful capture is distinguishable from
  // the preserve/failure warnings on the same stderr channel (F4-1).
  writeStderrLine(`qwen serve: level=info ${message}`);
}

export function logWorktreeCleanupPreserve(
  sessionId: string,
  reason: string,
  subject: 'checkout' | 'snapshot anchor' = 'checkout',
  context?: { directory: string; error: string },
): void {
  // Keep these bounded fields separate so a path cannot consume
  // reason's budget and erase the causal error.
  const contextSuffix = context
    ? ` directory=${safeLogValue(context.directory)} error=${safeLogValue(
        context.error,
      )}`
    : '';
  logWarning(
    `worktree cleanup preserved ${subject} action=delete session=${safeLogValue(
      sessionId,
    )} reason=${safeLogValue(reason)}${contextSuffix}`,
  );
}

export function logWorktreeCleanupSnapshot(
  sessionId: string,
  snapshotPath: string,
): void {
  // A successful capture is normal operation, not an alert: keep it out of
  // the warning channel so log scanners do not treat it as a preserve/failure.
  // The archive path is the only durable pointer until U5 lands, so it must be
  // a usable full path — do NOT run it through safeLogValue's 82-char budget
  // (R4-4). It is daemon-generated; JSON.stringify still escapes control chars.
  logInfo(
    `worktree cleanup snapshotted checkout action=delete session=${safeLogValue(
      sessionId,
    )} snapshot=${JSON.stringify(snapshotPath)}`,
  );
}

/**
 * Advisory pre-read of the session's sidecar (no locks held). Returns a
 * cleanup plan only for a daemon-route-owned worktree session
 * (strict-valid sidecar with `workspaceCwd`). A `supersededBy` link
 * marks the expected post-reset state — the checkout belongs to the
 * replacement now — and skips silently so preserve-and-log keeps its
 * meaning. A `supersedes` link means this session IS the current owner
 * (it took the checkout from a predecessor), so it stays cleanable;
 * the sharing scan discounts tombstones (sibling sidecars carrying
 * `supersededBy`) instead: its direct predecessor alone always, older
 * ones once no superseded session naming the checkout is still live.
 *
 * The sidecar is an untrusted input class (crash-truncated or
 * hand-edited), so the two fields that later derive the containment
 * allow-list and select the removal target are validated here, before
 * either one is trusted: both must be absolute, and when the runtime's
 * own workspace cwd is supplied they must belong to that workspace —
 * `workspaceCwd` must realpath to it exactly and `originalCwd` must be
 * the workspace or its repo top-level, the same pair the sibling
 * routes accept. Any doubt preserves the checkout with a named log
 * line; the session record deletion itself is never blocked.
 */
export async function preclassifyWorktreeCleanup(
  service: SessionService,
  sessionId: string,
  runtimeWorkspaceCwd?: string,
  options: {
    quiet?: boolean;
    runtimeRoots?: readonly string[];
    worktreeRoot?: string;
  } = {},
): Promise<WorktreeCleanupPlan | undefined> {
  const preserve = (reason: string): undefined => {
    if (!options.quiet) logWorktreeCleanupPreserve(sessionId, reason);
    return undefined;
  };
  let parsedWorktreeRoot: ParsedWorktreeRoot;
  try {
    parsedWorktreeRoot = parseWorktreeRoot(options.worktreeRoot);
  } catch (error) {
    return preserve(
      `invalid worktree.root (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  // The delete path covers active and archived records alike, and the
  // sidecar moves with the record — check the active location first.
  let sidecarPath = service.getWorktreeSessionPath(sessionId);
  let sidecar = await readSidecarForDaemonDecision(sidecarPath);
  if (sidecar.state === 'missing') {
    const archivedPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      'archived',
    );
    if (archivedPath !== sidecarPath) {
      sidecarPath = archivedPath;
      sidecar = await readSidecarForDaemonDecision(sidecarPath);
    }
  }
  if (sidecar.state === 'missing') return undefined;
  if (sidecar.state === 'invalid') {
    return preserve(`unreadable sidecar (${sidecar.reason})`);
  }
  const session = sidecar.session;
  if (session.workspaceCwd === undefined) return undefined;
  if (session.supersededBy !== undefined) return undefined;
  if (
    !path.isAbsolute(session.workspaceCwd) ||
    !path.isAbsolute(session.originalCwd)
  ) {
    return preserve('sidecar base is not an absolute path');
  }
  if (runtimeWorkspaceCwd !== undefined) {
    if (
      canonicalPath(session.workspaceCwd) !== canonicalPath(runtimeWorkspaceCwd)
    ) {
      return preserve('sidecar belongs to another workspace');
    }
    const workspaceRoots = (options.runtimeRoots ?? [runtimeWorkspaceCwd]).map(
      canonicalPath,
    );
    if (options.runtimeRoots === undefined) {
      try {
        const repoTop = await new GitWorktreeService(
          runtimeWorkspaceCwd,
        ).getRepoTopLevel();
        if (repoTop && canonicalPath(repoTop) !== workspaceRoots[0]) {
          workspaceRoots.push(canonicalPath(repoTop));
        }
      } catch {
        // Not a git repo — the workspace root alone bounds originalCwd.
      }
    }
    if (!workspaceRoots.includes(canonicalPath(session.originalCwd))) {
      return preserve('sidecar original cwd is outside the accepted roots');
    }
  }
  const activeDir = path.dirname(service.getWorktreeSessionPath(sessionId));
  const archivedDir = path.dirname(
    service.getWorktreeSessionPathForArchiveState(sessionId, 'archived'),
  );
  const ownDir = path.dirname(sidecarPath);
  const otherStateSidecarDir = ownDir === activeDir ? archivedDir : activeDir;
  return {
    sessionId,
    sidecar: session,
    sidecarPath,
    lockKey: canonicalPath(session.worktreePath),
    ...(parsedWorktreeRoot.isDefault
      ? {}
      : { worktreeRoot: parsedWorktreeRoot.normalized }),
    ...(otherStateSidecarDir !== ownDir ? { otherStateSidecarDir } : {}),
  };
}

/** Serialize one session's record mutation + cleanup with restores and resets. */
export function acquireWorktreeCleanupLock(
  plan: WorktreeCleanupPlan,
): Promise<() => void> {
  return acquireWorktreeOwnershipOp(plan.lockKey);
}

// The archive lock deliberately keeps strict fail-closed inspection: a record
// mutation must not proceed on an unsafe sidecar, and the committed contract
// treats a hardlinked (nlink === 2) sidecar as unsafe here. Reclamation and
// claim capture instead use readSidecarForDaemonDecision, where a benign crash
// residue must not permanently disable the decision.
async function readSidecarForArchiveLock(sidecarPath: string) {
  let sidecar = await readWorktreeSessionStrict(sidecarPath);
  for (const delayMs of [5, 10, 20]) {
    if (
      sidecar.state !== 'invalid' ||
      PERMANENT_SIDECAR_CORRUPTION_REASONS.has(sidecar.reason)
    ) {
      return sidecar;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    sidecar = await readWorktreeSessionStrict(sidecarPath);
  }
  return sidecar;
}

function isWorktreeSidecarAbsent(sidecarPath: string): boolean {
  try {
    fs.lstatSync(sidecarPath);
    return false;
  } catch (error) {
    // Only a genuinely missing entry skips the strict sidecar read. A
    // dangling symlink, unreadable parent or other stat error stays on the
    // fail-closed path below.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Synchronous presence check across a session's active and archived sidecar
 * locations. Returns true only when both paths are genuine ENOENT so callers
 * can stay on their synchronous coordinator prefix without treating dangling
 * symlinks or unreadable parents as absent.
 */
export function areWorktreeSidecarsAbsent(
  service: SessionService,
  sessionId: string,
): boolean {
  const activeSidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    'active',
  );
  if (!isWorktreeSidecarAbsent(activeSidecarPath)) {
    return false;
  }
  const archivedSidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    'archived',
  );
  return (
    archivedSidecarPath === activeSidecarPath ||
    isWorktreeSidecarAbsent(archivedSidecarPath)
  );
}

export async function withWorktreeArchiveMove<T>(
  service: SessionService,
  sessionId: string,
  sourceState: 'active' | 'archived',
  move: () => Promise<T>,
): Promise<T> {
  // Keep no-sidecar work on the caller's synchronous prefix so the next batch
  // item cannot acquire its coordinator first.
  if (areWorktreeSidecarsAbsent(service, sessionId)) {
    return move();
  }
  const otherState: 'active' | 'archived' =
    sourceState === 'active' ? 'archived' : 'active';
  const lockKeys = new Set<string>();
  for (const state of [sourceState, otherState] as const) {
    const sidecarPath = service.getWorktreeSessionPathForArchiveState(
      sessionId,
      state,
    );
    const sidecar = await readSidecarForArchiveLock(sidecarPath);
    if (sidecar.state === 'valid') {
      lockKeys.add(canonicalPath(sidecar.session.worktreePath));
    } else if (
      sidecar.state === 'invalid' &&
      !PERMANENT_SIDECAR_CORRUPTION_REASONS.has(sidecar.reason)
    ) {
      throw new Error(
        `Could not read worktree sidecar for archive lock: ${sidecar.reason}`,
      );
    }
  }
  if (lockKeys.size === 0) return move();
  const releases: Array<() => void> = [];
  try {
    // Acquire in deterministic order to avoid ABBA deadlocks if a conflict
    // state names two different worktree paths across active/archived.
    for (const key of [...lockKeys].sort()) {
      releases.push(await acquireWorktreeOwnershipOp(key));
    }
    return await move();
  } finally {
    for (let i = releases.length - 1; i >= 0; i -= 1) {
      releases[i]!();
    }
  }
}

export async function worktreeAllowedRoots(
  workspaceCwd: string,
  originalCwd: string,
  worktreeRoot?: string,
): Promise<string[]> {
  const parsedRoot = parseWorktreeRoot(worktreeRoot);
  const roots = new Set<string>();
  const tryAddRoot = (base: string): void => {
    const candidate = path.join(base, ...parsedRoot.segments);
    try {
      assertWorktreeRootContainmentSync(
        base,
        candidate,
        parsedRoot,
        path.join(base, '.git'),
      );
      roots.add(candidate);
    } catch {
      // Unsafe symlink/junction containment — refuse to admit this root.
    }
  };
  for (const base of [workspaceCwd, originalCwd]) {
    // A relative or empty base would resolve against the daemon's own
    // cwd — never let it derive a root. preclassify already rejects
    // such sidecars; this is the defense in depth underneath it.
    if (!path.isAbsolute(base)) continue;
    tryAddRoot(base);
    try {
      const repoTop = await new GitWorktreeService(base, {
        worktreeRoot: parsedRoot.normalized,
      }).getRepoTopLevel();
      if (repoTop) {
        tryAddRoot(repoTop);
      }
    } catch {
      // Not a git repo from this base — its own root still counts.
    }
  }
  return [...roots];
}

const SIDECAR_SUFFIX = '.worktree.json';

export { buildWorktreeSidecarIndex } from './worktree-sidecar-index.js';
export type {
  WorktreeSidecarIndex,
  WorktreeSidecarIndexEntry,
} from './worktree-sidecar-index.js';

/**
 * Full ownership verification, called under the cleanup lock before the
 * record is deleted or archived. The sidecar is re-read because the pre-read was
 * advisory; the marker must name exactly this session; the checkout
 * must resolve under the workspace worktree roots; and no other
 * session's sidecar may name the same checkout (a freshly transferred
 * replacement satisfies the naive ownership bar during exactly the
 * window the superseded redirect exists to heal). The exception is a
 * tombstone, a sidecar carrying `supersededBy`: the direct predecessor
 * alone always, older ones once `isSessionLive` reports every session
 * naming the checkout gone.
 */
export async function verifyWorktreeCleanupOwnership(
  plan: WorktreeCleanupPlan,
  isSessionLive: (sessionId: string) => boolean,
  sidecarIndex?: WorktreeSidecarIndex,
  additionalSidecarDirs?: readonly string[],
  isClaimWorkspaceActive?: (workspaceCwd: string) => boolean,
  ownSidecarRemoved = false,
  workspaceRegistry?: WorkspaceRegistry,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { sessionId, sidecar } = plan;
  if (
    workspaceRegistry !== undefined &&
    hasRegisteredWorkspaceInsideCheckout(workspaceRegistry, plan.lockKey)
  ) {
    return {
      ok: false,
      reason: 'checkout contains a registered workspace',
    };
  }
  let current = sidecar;
  if (ownSidecarRemoved) {
    // The caller already unlinked its own sidecar, so a record present here is
    // a race rather than the benign crash residue; strict inspection keeps the
    // refusal's reason faithful to that state.
    const removed = await readWorktreeSessionStrict(plan.sidecarPath);
    if (removed.state !== 'missing') {
      return {
        ok: false,
        reason:
          removed.state === 'valid'
            ? 'sidecar reappeared after delete'
            : `unreadable sidecar (${removed.reason})`,
      };
    }
  } else {
    const locked = await readSidecarForDaemonDecision(plan.sidecarPath);
    if (locked.state !== 'valid') {
      return {
        ok: false,
        reason:
          locked.state === 'missing'
            ? 'sidecar disappeared before delete'
            : `unreadable sidecar (${locked.reason})`,
      };
    }
    current = locked.session;
    if (
      current.workspaceCwd === undefined ||
      current.supersededBy !== undefined ||
      current.slug !== sidecar.slug ||
      current.worktreePath !== sidecar.worktreePath ||
      current.originalCwd !== sidecar.originalCwd ||
      current.workspaceCwd !== sidecar.workspaceCwd
    ) {
      // A `supersededBy` link appearing here means the session was
      // superseded between the advisory read and the lock — its checkout
      // ownership moved away mid-flight, so there is nothing to clean.
      return { ok: false, reason: 'sidecar changed before delete' };
    }
  }
  if (current.workspaceCwd === undefined) {
    return { ok: false, reason: 'sidecar workspace cwd is unavailable' };
  }
  const marker = await readWorktreeSessionMarkerStrict(plan.lockKey);
  if (
    marker.state === 'invalid' ||
    (marker.state === 'valid' && marker.sessionId !== sessionId)
  ) {
    return {
      ok: false,
      reason:
        marker.state === 'valid'
          ? 'marker names another session'
          : `marker ${marker.state}`,
    };
  }
  if (
    !ownSidecarRemoved &&
    (marker.state !== 'valid' || marker.sessionId !== sessionId)
  ) {
    return { ok: false, reason: `marker ${marker.state}` };
  }
  let allowedRoots: string[];
  try {
    allowedRoots = await worktreeAllowedRoots(
      current.workspaceCwd,
      current.originalCwd,
      plan.worktreeRoot,
    );
  } catch (error) {
    return {
      ok: false,
      reason: `invalid worktree.root (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const contained = allowedRoots.some((root) => {
    try {
      const realRoot = fs.realpathSync(root);
      return (
        plan.lockKey === realRoot ||
        plan.lockKey.startsWith(realRoot + path.sep)
      );
    } catch {
      return false;
    }
  });
  if (!contained) {
    return { ok: false, reason: 'checkout outside workspace worktree roots' };
  }
  const currentDir = path.dirname(plan.sidecarPath);
  const ownDirs = new Set([path.resolve(currentDir)]);
  const directories = new Set([currentDir]);
  if (plan.otherStateSidecarDir !== undefined) {
    ownDirs.add(path.resolve(plan.otherStateSidecarDir));
    directories.add(plan.otherStateSidecarDir);
  }
  for (const extraDir of additionalSidecarDirs ?? []) {
    directories.add(extraDir);
  }
  const ownFile = path.resolve(plan.sidecarPath);
  const tombstoneIds = new Set<string>();
  let olderTombstone = false;
  const resolvedDirs = [...directories].map((d) => path.resolve(d));
  const useIndex =
    sidecarIndex !== undefined &&
    resolvedDirs.every((d) => sidecarIndex.scannedDirs.has(d));
  if (useIndex) {
    for (const dir of resolvedDirs) {
      const scanError = sidecarIndex.scanErrors.get(dir);
      if (scanError !== undefined) {
        return { ok: false, reason: scanError };
      }
    }
    const dirSet = new Set(resolvedDirs);
    for (const [resolvedPath, invalid] of sidecarIndex.invalidFiles) {
      if (resolvedPath === ownFile || !dirSet.has(invalid.dir)) continue;
      return {
        ok: false,
        reason: `unreadable sibling sidecar ${path.relative(
          path.dirname(currentDir),
          invalid.filePath,
        )}`,
      };
    }
    for (const other of sidecarIndex.byLockKey.get(plan.lockKey) ?? []) {
      if (other.resolvedPath === ownFile) continue;
      const otherDir = path.dirname(other.resolvedPath);
      if (!dirSet.has(otherDir)) continue;
      if (!ownDirs.has(otherDir) || other.session.supersededBy === undefined) {
        return { ok: false, reason: `checkout shared with ${other.entry}` };
      }
      tombstoneIds.add(other.entry.slice(0, -SIDECAR_SUFFIX.length));
      if (other.session.supersededBy !== sessionId) olderTombstone = true;
    }
  } else {
    for (const directory of directories) {
      const isOwnDir = ownDirs.has(path.resolve(directory));
      let entries: string[];
      try {
        entries = await fsp.readdir(directory);
      } catch (error) {
        if (
          directory !== currentDir &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          continue;
        }
        return {
          ok: false,
          reason: `sidecar scan failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      for (const entry of entries) {
        if (!entry.endsWith(SIDECAR_SUFFIX)) continue;
        const filePath = path.join(directory, entry);
        if (path.resolve(filePath) === ownFile) continue;
        const other = await readSidecarForDaemonDecision(filePath);
        if (other.state === 'missing') continue;
        if (other.state === 'invalid') {
          return {
            ok: false,
            reason: `unreadable sibling sidecar ${path.relative(
              path.dirname(currentDir),
              filePath,
            )}`,
          };
        }
        if (canonicalPath(other.session.worktreePath) !== plan.lockKey) {
          continue;
        }
        if (!isOwnDir || other.session.supersededBy === undefined) {
          return { ok: false, reason: `checkout shared with ${entry}` };
        }
        tombstoneIds.add(entry.slice(0, -SIDECAR_SUFFIX.length));
        if (other.session.supersededBy !== sessionId) olderTombstone = true;
      }
    }
  }
  // With only the direct predecessor, the one-reset rule discounts it
  // regardless: the bridge may have reopened it at the workspace root since
  // (scheduled-task keepalive, ACP load), and refusing then would leak the
  // checkout for good. Older tombstones are discounted only once no
  // superseded session naming the checkout is still on the bridge, in
  // either archive state's dir: a reset whose sever did not finish leaves
  // its superseded session running, possibly with background work in the
  // checkout.
  if (olderTombstone) {
    for (const otherId of tombstoneIds) {
      if (isSessionLive(otherId)) {
        return {
          ok: false,
          reason: `superseded session ${otherId} is still live`,
        };
      }
    }
  }
  const ownSidecarPaths = [plan.sidecarPath];
  if (plan.otherStateSidecarDir !== undefined) {
    ownSidecarPaths.push(
      path.join(plan.otherStateSidecarDir, path.basename(plan.sidecarPath)),
    );
  }
  let removedWorkspaceClaim: string | undefined;
  try {
    removedWorkspaceClaim = await evaluateRemovedWorkspaceRetentionClaim(
      plan.lockKey,
      (workspaceCwd) => isClaimWorkspaceActive?.(workspaceCwd) === true,
      plan.sidecar.workspaceCwd === undefined
        ? undefined
        : canonicalPath(plan.sidecar.workspaceCwd),
      ownSidecarPaths,
    );
  } catch (error) {
    // Callers rely on this function returning `{ok:false}`; a throw here would
    // escape into the session-record delete, which must never be blocked. The
    // reason must stay blocking — `undefined` means "no claim references this
    // checkout", not "could not evaluate".
    removedWorkspaceClaim = `removed-workspace claim evaluation failed: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  if (removedWorkspaceClaim !== undefined) {
    return { ok: false, reason: removedWorkspaceClaim };
  }
  // Every guard above verified plan.lockKey, but the removal call
  // re-derives its own target from originalCwd + slug. Assert the two
  // denote the same directory before the destructive phase may run —
  // both sides canonicalized, because the sidecar stores the realpath'd
  // path while the service joins against a merely resolved root.
  const removalTarget = canonicalPath(
    new GitWorktreeService(current.originalCwd, {
      worktreeRoot: plan.worktreeRoot,
    }).getUserWorktreePath(current.slug),
  );
  if (removalTarget !== plan.lockKey) {
    return {
      ok: false,
      reason: 'slug does not resolve to the verified checkout',
    };
  }
  // Verification passed against the locked re-read — the destructive
  // phase must consume those values, not the advisory snapshot.
  plan.sidecar = current;
  return { ok: true };
}

/**
 * Whether the checkout still holds any entries. `removeWorktree` can
 * delete the contents and fail only the final `rmdir` (its fallback
 * `fs.rm(recursive, force)` removes children first, and git itself
 * unlinks files before a failing `rmdir`), so a `success: false`
 * result does not mean the checkout survived intact — the log line
 * must re-observe the filesystem instead of certifying preservation.
 * Unreadable or missing counts as not populated: when we cannot see
 * the contents we do not claim they survived.
 */
async function checkoutStillPopulated(worktreePath: string): Promise<boolean> {
  try {
    return (await fsp.readdir(worktreePath)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Identity of everything the archive can lose: a per-path record of its status
 * and raw-byte content identity — the same collapsed `status --ignored=matching
 * -z` listing the has-work gate and the capture exclusion consult (R6-1), with
 * `git hash-object --no-filters` identities for each non-disposable file record.
 * The earlier status+`diff HEAD` digest saw only untracked NAMES and tracked
 * content, so an autosave rewriting an untracked or ignored file mid-tar went
 * unnoticed (R8-1); it also executed any configured textconv driver (R8-2).
 * Disposable ignored output and daemon bookkeeping never count as drift —
 * otherwise a build writing node_modules during the tar would strand every
 * checkout. Returns null on read failure so the caller preserves (fail-closed).
 */
async function checkoutChangeDigest(
  worktreePath: string,
): Promise<string | null> {
  try {
    const status = await runGit(
      worktreePath,
      [
        ...NO_EXEC_CONFIG,
        '--no-optional-locks',
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored=matching',
        '-z',
      ],
      undefined,
      64 * 1024 * 1024,
    );
    const records = status.split('\0');
    const paths: string[] = [];
    const types = new Map<string, string>();
    const symlinkTargets = new Map<string, string>();
    const pending: Array<{ xy: string; rel: string }> = [];
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.length === 0) continue;
      const xy = record.slice(0, 2);
      pending.push({ xy, rel: record.slice(3) });
      // Rename/copy entries have a second BARE source-path record: it has no
      // status prefix or path kind. Consuming it here avoids lstat-ing a
      // truncated source and making every rename look unreadable (audit).
      if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
        i += 1;
      }
    }
    const buildCandidates = pending
      .filter(({ xy, rel }) => xy === '!!' && isBuildCandidate(rel))
      .map(({ rel }) => rel);
    const disposable = new Set(
      await getDisposableBuildEntries(worktreePath, buildCandidates),
    );
    const originalStatusCount = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const { xy, rel } = pending[i];
      // Disposable ignored output and daemon bookkeeping are waived by the
      // same gate geometry; they are not work and never count as drift.
      if (
        rel === WORKTREE_SESSION_FILE ||
        (rel.startsWith(`${WORKTREE_SESSION_FILE}.`) &&
          !rel.slice(WORKTREE_SESSION_FILE.length + 1).includes('/') &&
          rel.endsWith('.tmp'))
      ) {
        continue;
      }
      // Only the ORIGINAL collapsed ignored entry can authorize a disposable
      // waiver. A non-disposable parent makes the tar include every child,
      // including a nested node_modules subtree, so the digest must see it.
      if (
        i < originalStatusCount &&
        xy === '!!' &&
        (isBuildCandidate(rel)
          ? disposable.has(rel)
          : isDisposableIgnoredEntry(rel))
      ) {
        continue;
      }
      // Enumerate collapsed directories without following links so a rewrite
      // inside an ignored directory or an untracked nested repository has a
      // raw identity just like an ordinary file. The archive walks both too.
      if ((xy === '!!' || xy === '??') && rel.endsWith('/')) {
        const entries = await fsp.readdir(path.join(worktreePath, rel), {
          withFileTypes: true,
        });
        for (const entry of entries) {
          const child = `${rel}${entry.name}${entry.isDirectory() ? '/' : ''}`;
          pending.push({ xy, rel: child });
        }
        continue;
      }
      const stat = await fsp
        .lstat(path.join(worktreePath, rel))
        .catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
      if (stat === null) {
        // A tracked deletion is a real, archivable state, not a digest read
        // failure. computeCarriedIdentities records it as a null identity.
        types.set(rel, xy);
        paths.push(rel);
        continue;
      }
      paths.push(rel);
      types.set(rel, xy);
      if (stat.isSymbolicLink()) {
        symlinkTargets.set(
          rel,
          await fsp.readlink(path.join(worktreePath, rel)),
        );
      }
    }
    const identities = new Map(
      (await computeCarriedIdentities(worktreePath, paths)).map((e) => [
        e.path,
        e,
      ]),
    );
    const lines = paths.sort().map((rel) => {
      const id = identities.get(rel);
      return `${rel}\0${types.get(rel)}\0${id?.hash ?? ''}\0${
        id?.executable ? '1' : '0'
      }\0${
        id?.hash === null
          ? 'absent'
          : id
            ? 'regular'
            : symlinkTargets.has(rel)
              ? `symlink:${JSON.stringify(symlinkTargets.get(rel))}`
              : 'nonregular'
      }`;
    });
    return lines.join('\0');
  } catch {
    return null;
  }
}

export const checkoutChangeDigestForTesting = checkoutChangeDigest;

/**
 * Execute a verified cleanup after the record deletion or archive move was
 * confirmed, still under the cleanup lock. Archive keeps its sidecar in the
 * archived location; delete has already removed its ownership record. The marker is
 * re-verified (nothing may have flipped it since classification). A checkout
 * with work is snapshotted then deleted (P6 U3); a pristine one is deleted
 * bare only while the carry source still holds the overlay; a state the
 * snapshot cannot represent faithfully is preserved. The branch is deleted
 * safely (never forced) and a preserved branch is logged so "checkout
 * removed, branch kept" stays distinguishable from "checkout kept,
 * ownership doubtful".
 */
export interface WorktreeCleanupExecutionOptions {
  /** Retained chats always require an archive, unlike a bare carried delete. */
  requireSnapshot?: boolean;
  /** Last chance to protect a newly live/pinned chat before physical removal. */
  beforeRemoval?: (snapshot?: WorktreeSnapshotPaths) => Promise<boolean>;
  /** Runs after all guards, immediately before the destructive Git operation. */
  beforePhysicalRemoval?: () => Promise<boolean>;
}

export interface WorktreeCleanupExecution {
  removed: boolean;
  snapshot?: WorktreeSnapshotPaths;
  removal?: Awaited<ReturnType<GitWorktreeService['removeUserWorktree']>>;
  /**
   * Set when an operation errored (capture, guard, or removal failure) rather
   * than a guard legitimately preserving the checkout; the retention sweep
   * backs off retrying such candidates instead of re-capturing on every tick.
   */
  failed?: boolean;
}

export async function executeWorktreeCleanup(
  plan: WorktreeCleanupPlan,
  options: WorktreeCleanupExecutionOptions = {},
): Promise<WorktreeCleanupExecution> {
  const { sessionId, sidecar } = plan;
  let snapshot: WorktreeSnapshotPaths | undefined;
  const preserved = (
    removal?: WorktreeCleanupExecution['removal'],
    failed = false,
  ): WorktreeCleanupExecution => ({
    removed: false,
    ...(snapshot ? { snapshot } : {}),
    ...(removal ? { removal } : {}),
    ...(failed ? { failed } : {}),
  });
  const marker = await readWorktreeSessionMarkerStrict(plan.lockKey);
  if (marker.state !== 'valid' || marker.sessionId !== sessionId) {
    logWorktreeCleanupPreserve(
      sessionId,
      'marker changed after session mutation',
    );
    return preserved();
  }
  // An initialized submodule holds its own object database (possibly unpushed
  // commits) that neither the worktree tar nor the removal preserves, so the
  // checkout must be kept whole — before either the snapshot or the clean
  // deletion path (P1 submodule). The probe is fail-closed: an unreadable
  // checkout also reads as populated, so the reason names both arms (R5-7).
  if (await worktreeHasPopulatedGitlink(plan.lockKey)) {
    logWorktreeCleanupPreserve(
      sessionId,
      'initialized submodule present (or gitlink probe unreadable)',
    );
    return preserved();
  }
  // Exempt the recorded carried overlay only while its content still matches
  // the carry-time identities, so a checkout whose only content is the
  // pristine carried copy is collected rather than preserved forever, while
  // a session change to a carried path reads as work and is snapshotted
  // (R9-6). Absent carriedEntries (legacy sidecars, no-carry creations) keeps
  // the gate behaving exactly as before. Fingerprint the checkout BEFORE
  // this classification: source verification may read a large carried file,
  // and a new session file saved meanwhile must differ from this baseline.
  const beforeDigest = await checkoutChangeDigest(plan.lockKey);
  let needsSnapshot =
    options.requireSnapshot === true ||
    (await worktreeHasWork(plan.lockKey, sidecar.carriedEntries, {
      worktreeRoot: plan.worktreeRoot,
    }));
  if (
    !needsSnapshot &&
    sidecar.carriedEntries &&
    sidecar.carriedEntries.length > 0 &&
    !(await carriedOverlayStillHeldBySource(
      sidecar.carriedFrom ?? sidecar.originalCwd,
      sidecar.carriedEntries,
      plan.lockKey,
    ))
  ) {
    needsSnapshot = true;
  }
  let checkoutMatchesCapture = true;

  if (needsSnapshot) {
    try {
      await withWorktreeSnapshotAnchorOp(
        sidecar.originalCwd,
        async (repoCommonDir) => {
          const meta = await buildWorktreeSnapshotMeta(plan.lockKey, {
            sessionId,
            slug: sidecar.slug,
            baseCommit: sidecar.worktreeBase || sidecar.originalHeadCommit,
          });

          snapshot = await captureWorktreeSnapshot({
            worktreePath: plan.lockKey,
            snapshotDir: path.dirname(plan.sidecarPath),
            meta,
            worktreeRoot: plan.worktreeRoot,
          });
          // Publishing the pair and its anchor under this lock prevents an
          // orphan/no-plan release from deleting the ref between those steps.
          if (repoCommonDir !== undefined && meta.branch === '') {
            await anchorDetachedSnapshotCommit(
              sidecar.originalCwd,
              sessionId,
              meta.headCommit,
            );
          }
          checkoutMatchesCapture = snapshot.checkoutMatchesCapture;
          logWorktreeCleanupSnapshot(sessionId, snapshot.snapshotPath);
        },
      );
    } catch (error) {
      const label =
        error instanceof WorktreeSnapshotBoundExceededError
          ? 'snapshot bound exceeded'
          : 'snapshot failed';
      logWorktreeCleanupPreserve(
        sessionId,
        `${label}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return preserved(undefined, true);
    }
  }
  const checkoutRemovalGuardsPass = async (): Promise<boolean> => {
    if (
      options.beforePhysicalRemoval &&
      !(await options.beforePhysicalRemoval())
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'retention scope is no longer exclusively owned',
      );
      return false;
    }
    // An editor autosave can land between the has-work gate and the end of the
    // tar stream (P1 edits during capture). Removal is conditional on the
    // checkout still matching the captured contents: any drift — a late file,
    // a new edit, a staged change — preserves rather than deleting what the
    // archive could not cover (fail-closed on a read failure too).
    const currentDigest = await checkoutChangeDigest(plan.lockKey);
    if (
      beforeDigest === null ||
      currentDigest === null ||
      beforeDigest !== currentDigest
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'checkout changed during cleanup (or its change digest is unreadable)',
      );
      return false;
    }
    // An index bit set during capture can hide a tracked edit from every
    // content digest. The shared probe keeps the clean-sparse carve-out.
    if (await hasHiddenIndexBit(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'hidden index bit appeared during cleanup',
      );
      return false;
    }
    // The archive check below also runs Git, so administrative state must be
    // observed after it (and every other guard) rather than before it.
    if (
      !needsSnapshot &&
      sidecar.carriedEntries &&
      sidecar.carriedEntries.length > 0 &&
      !(await carriedOverlayStillHeldBySource(
        sidecar.carriedFrom ?? sidecar.originalCwd,
        sidecar.carriedEntries,
        plan.lockKey,
      ))
    ) {
      logWorktreeCleanupPreserve(
        sessionId,
        'carried source changed during cleanup',
      );
      return false;
    }
    // A submodule initialized during capture keeps its object store outside
    // the checkout root: neither the archive nor removal preserves that store.
    if (await worktreeHasPopulatedGitlink(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'initialized submodule appeared during cleanup',
      );
      return false;
    }
    if (snapshot !== undefined) {
      const selected = await selectWorktreeSnapshot({
        directory: path.dirname(plan.sidecarPath),
        sessionId,
        slug: sidecar.slug,
        archiveKey: path.basename(snapshot.snapshotPath),
      });
      if (
        !selected ||
        selected.snapshotPath !== snapshot.snapshotPath ||
        selected.metaPath !== snapshot.metaPath ||
        !(await verifyRestoredWorktreeSnapshot({
          worktreePath: plan.lockKey,
          snapshotPath: selected.snapshotPath,
          meta: selected.meta,
          worktreeRoot: plan.worktreeRoot,
        }))
      ) {
        logWorktreeCleanupPreserve(
          sessionId,
          'checkout no longer matches the captured snapshot',
        );
        return false;
      }
    }
    if (await worktreeHasPendingGitOperation(plan.lockKey)) {
      logWorktreeCleanupPreserve(
        sessionId,
        'git operation became pending during cleanup',
      );
      return false;
    }
    return true;
  };
  try {
    if (!(await checkoutRemovalGuardsPass())) return preserved();
  } catch (error) {
    logWorktreeCleanupPreserve(
      sessionId,
      `guard failed before removal: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return preserved(undefined, true);
  }
  if (!checkoutMatchesCapture) {
    logWorktreeCleanupPreserve(sessionId, 'checkout changed during capture');
    return preserved();
  }
  if (options.beforeRemoval) {
    if (!(await options.beforeRemoval(snapshot))) {
      logWorktreeCleanupPreserve(
        sessionId,
        'retention eligibility changed before removal',
      );
      return preserved();
    }
    // The eligibility callback may wait, but no new capture follows it. Close
    // that ack-to-removal window with the same fail-closed guards; a rejected
    // removal still preserves every new file and any non-content Git state.
    try {
      if (!(await checkoutRemovalGuardsPass())) return preserved();
    } catch (error) {
      logWorktreeCleanupPreserve(
        sessionId,
        `post-binding guard failed before removal: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return preserved(undefined, true);
    }
  }
  const result = await new GitWorktreeService(sidecar.originalCwd, {
    worktreeRoot: plan.worktreeRoot,
  }).removeUserWorktree(sidecar.slug, {
    deleteBranch: true,
    // A sidecar recording the slug-derived branch names a named creation
    // (which owns its ref); '' or a user branch means detached/in-place,
    // which never created the slug ref. The recorded base lets the guard
    // tell agent commits from an unreachable creation base.
    branchOwned:
      sidecar.worktreeBranch !== '' &&
      sidecar.worktreeBranch === worktreeBranchForSlug(sidecar.slug),
    baseCommit: sidecar.worktreeBase || sidecar.originalHeadCommit,
  });
  const remaining = await fsp
    .lstat(plan.lockKey)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      return undefined;
    });
  if (remaining === undefined) {
    logWorktreeCleanupPreserve(
      sessionId,
      'checkout presence could not be confirmed after removal',
    );
    return preserved(result, true);
  }
  if (!result.success) {
    const errorText = result.error ?? 'unknown error';
    if (remaining !== null) {
      if (await checkoutStillPopulated(plan.lockKey)) {
        logWorktreeCleanupPreserve(
          sessionId,
          `checkout removal failed: ${errorText}`,
        );
      } else {
        logWarning(
          `worktree cleanup removal failed, checkout may be partially deleted action=delete session=${safeLogValue(
            sessionId,
          )} reason=${safeLogValue(errorText)}`,
        );
      }
      return preserved(result, true);
    }
    // A later prune or bookkeeping step can fail after the directory really
    // disappeared. Keep that diagnostic, but use the observed ENOENT so the
    // caller can persist the already-complete snapshot binding.
    logWarning(
      `worktree cleanup removal failed, checkout may be partially deleted action=delete session=${safeLogValue(
        sessionId,
      )} reason=${safeLogValue(errorText)}`,
    );
  }
  if (result.branchPreserved || result.keptBranch) {
    logWarning(
      `worktree cleanup removed checkout but kept branch action=delete session=${safeLogValue(
        sessionId,
      )} slug=${safeLogValue(sidecar.slug)} branch=${safeLogValue(
        result.keptBranch ?? sidecar.worktreeBranch,
      )} reason=${result.branchPreserved ? 'unmerged commits' : 'branch kept'}`,
    );
  }
  if (remaining !== null) {
    logWorktreeCleanupPreserve(
      sessionId,
      'checkout still present after removal',
    );
    return preserved(result, true);
  }
  return {
    removed: true,
    ...(snapshot ? { snapshot } : {}),
    removal: result,
  };
}
