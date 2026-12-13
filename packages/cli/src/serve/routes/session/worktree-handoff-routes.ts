/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Application, Request, RequestHandler, Response } from 'express';
import {
  GitWorktreeService,
  WorktreeDirtyCarryConflictError,
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionMarkerStrict,
  worktreeBranchForSlug,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  clearWorktreeSessionDurable,
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { ParsedWorktreeRoot } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '@qwen-code/serve/support/runtime/agent-session-source.js';
import {
  BridgeTimeoutError,
  CdWhilePromptActiveError,
} from '../../acp-session-bridge.js';
import type { DaemonLogger } from '../../daemon-logger.js';
import type { SendBridgeError } from '../../server/error-response.js';
import {
  getHeadCommit,
  isCommitAncestor,
  probeCommitAncestry,
} from '../../server/git-branch-ops.js';
import { requireSessionId, safeBody } from '../../server/request-helpers.js';
import {
  resolveSessionIdForRestore,
  type SessionArchiveCoordinator,
} from '../../server/session-archive.js';
import { WorktreeRestoreUnavailableError } from '../../server/session-worktree-restore.js';
import { acquireWorktreeOwnershipOp } from '../../server/worktree-ownership-op.js';
import { WorktreeResetInvalidStateError } from '../../server/worktree-reset-errors.js';
import {
  assertAnyManagedRootContained,
  readRuntimeWorktreeRootForRoute,
} from '../../server/worktree-root.js';
import { parseVirtualSubagentSessionId } from '../../virtual-subagent-sessions.js';
import type { WorkspaceRuntime } from '../../workspace-registry.js';
import { realpathAsync } from '../../workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from '../../workspace-runtime-storage.js';
import * as wtInit from '../worktree-initial-cwd.js';
import {
  isValidGitBranchName,
  sendConversationRuntimeError,
  type CaptureRuntimeGenerationAssertion,
  type ResolveRuntimeForSessionRestore,
  type RunOwnerRuntimeActivity,
} from './shared.js';
import { createWorktreeOwnershipTargetResolver } from './worktree-ownership-routes.js';

// The two restoreFailed refusal notes for a handoff-to-local snapshot conflict,
// chosen from rollback()'s actual result. Named so each arm is greppable by its
// text (the route tests assert on these substrings).
const HANDOFF_RESTORE_NOTE_RESTORED =
  ' — the local checkout was force-restored by rollback; inspect it if conflict markers remain';
const HANDOFF_RESTORE_NOTE_FAILED =
  ' — the local checkout could not be restored and may still hold conflict markers; inspect it before retrying';

export interface SessionWorktreeHandoffRouteDeps {
  archiveCoordinator: SessionArchiveCoordinator;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  sendBridgeError: SendBridgeError;
  daemonLog?: DaemonLogger;
  captureRuntimeGenerationAssertion: CaptureRuntimeGenerationAssertion;
  resolveRuntimeForSessionRestore: ResolveRuntimeForSessionRestore;
  runOwnerRuntimeActivity: RunOwnerRuntimeActivity;
}

export function registerSessionWorktreeHandoffRoutes(
  app: Application,
  deps: SessionWorktreeHandoffRouteDeps,
): void {
  const {
    archiveCoordinator,
    mutate,
    sendBridgeError,
    daemonLog,
    captureRuntimeGenerationAssertion,
    resolveRuntimeForSessionRestore,
    runOwnerRuntimeActivity,
  } = deps;
  const resolveWorktreeOwnershipTarget =
    createWorktreeOwnershipTargetResolver(daemonLog);

  // "Hand off" (Codex parity): move the SAME session between its managed
  // worktree and the local checkout, carrying the work. Design D6 documents
  // the protocol and the v1 limitations (local-clean stands in for occupancy;
  // no crash-window atomic rollback).
  const worktreeHandoffHandler = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
    const route = 'POST /session/:id/worktree-handoff';
    const sessionId = requireSessionId(req, res);
    if (!sessionId) return;
    if (parseVirtualSubagentSessionId(sessionId)) {
      res.status(400).json({
        error: 'Virtual subagent sessions do not support worktree handoff',
        code: 'unsupported_action',
        sessionId,
      });
      return;
    }
    const body = safeBody(req);
    const to = body['to'];
    if (to !== 'local' && to !== 'worktree') {
      res.status(400).json({
        error: "`to` must be 'local' or 'worktree'",
        code: 'invalid_handoff_target',
      });
      return;
    }
    const name = body['name'];
    if (
      name !== undefined &&
      (typeof name !== 'string' ||
        name.length === 0 ||
        !isValidGitBranchName(name))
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
            runtime.bridge.getSessionSummary(sessionId);
            storageSessionId = sessionId;
          }
          const sidecarPath =
            sessionService.getWorktreeSessionPath(storageSessionId);
          const realWorkspace = await realpathAsync(workspaceCwd);

          if (to === 'local') {
            const preRead = await readWorktreeSessionStrict(sidecarPath);
            if (
              preRead.state === 'missing' ||
              (preRead.state === 'valid' &&
                preRead.session.workspaceCwd === undefined)
            ) {
              res.status(409).json({
                error: 'Session has no managed worktree',
                code: 'worktree_handoff_unsupported',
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
            const releaseOwnership =
              await acquireWorktreeOwnershipOp(realTarget);
            // The reset-pending fence is a non-refcounted set: only clear it
            // in the finally if THIS request armed it. A refusal that exits
            // before arming (superseded sidecar, marker mismatch, ...) must
            // not release a fence another operation (e.g. a refused reset)
            // is still holding.
            let barrierArmed = false;
            // R11-1: the realTarget lock serializes the worktree being LEFT,
            // not the local checkout being mutated. Two handoffs from
            // different worktrees into one checkout hold different realTarget
            // keys, so also lock the local checkout (nested) once its path is
            // known; released in the same finally.
            let releaseLocalOwnership: (() => void) | null = null;
            try {
              const lockedRead = await readWorktreeSessionStrict(sidecarPath);
              if (lockedRead.state !== 'valid') {
                throw new WorktreeResetInvalidStateError(storageSessionId);
              }
              const sidecar = lockedRead.session;
              // A superseded sidecar means a reset moved the checkout to a
              // replacement session; the marker must still name this session.
              if (sidecar.worktreeRemoved !== undefined) {
                throw new WorktreeRestoreUnavailableError(
                  'This session has a retained worktree. Use /session/:id/worktree-restore before modifying it.',
                );
              }
              if (sidecar.supersededBy !== undefined) {
                throw new WorktreeResetInvalidStateError(storageSessionId);
              }
              const handoffMarker =
                await readWorktreeSessionMarkerStrict(realTarget);
              if (
                handoffMarker.state !== 'valid' ||
                handoffMarker.sessionId !== storageSessionId
              ) {
                throw new WorktreeResetInvalidStateError(storageSessionId);
              }
              // Fence prompt admission for the whole transfer. The busy
              // gate below only sees prompts already active; a prompt
              // admitted mid-handoff would write files after the snapshot
              // and lose its last edits (the queue-tail check runs after
              // the queue drains, so it cannot catch that interleaving).
              // The reset-pending barrier is the bridge's existing
              // admission fence: sendPrompt, cd, workflow actions and goal
              // control all fail closed on it while it is armed.
              if (
                runtime.bridge.setSessionResetPending === undefined ||
                runtime.bridge.clearSessionResetPending === undefined
              ) {
                throw new Error(
                  'Bridge does not support handoff serialization',
                );
              }
              runtime.bridge.setSessionResetPending(storageSessionId);
              barrierArmed = true;
              let localCwd: string;
              try {
                localCwd = await realpathAsync(sidecar.originalCwd);
              } catch {
                throw new WorktreeResetInvalidStateError(storageSessionId);
              }
              // Serialize on the checkout actually being mutated (R11-1), so
              // the cleanliness/occupancy gates below and the carry/checkout
              // cannot interleave with another handoff into the same tree.
              releaseLocalOwnership =
                await acquireWorktreeOwnershipOp(localCwd);
              const localService = new GitWorktreeService(localCwd);
              // An upgraded checkout may still hold the old daemon-written
              // .qwen/.gitignore; migrate it before the clean gate so the
              // daemon's own residue does not refuse the handoff.
              await localService.migrateLegacyWorktreeGitignore();
              if (await localService.hasWorktreeChanges(localCwd)) {
                res.status(409).json({
                  error: 'Local checkout has uncommitted changes',
                  code: 'local_checkout_dirty',
                  sessionId: storageSessionId,
                });
                return;
              }
              // Refuse a busy session before any git mutation: the
              // snapshot/branch/checkout below do not run on the bridge's
              // prompt queue, so an in-flight turn could write files after
              // the copy and leave its last edits behind. Same gate as the
              // worktree-reset route; changeSessionCwd re-checks at the
              // queue tail for the race window after this read.
              const localBusySummary =
                runtime.bridge.getSessionSummary(storageSessionId);
              if (
                localBusySummary.hasActivePrompt ||
                (localBusySummary.pendingPromptCount ?? 0) > 0
              ) {
                throw new CdWhilePromptActiveError(storageSessionId);
              }
              // Refuse when another live client-attached non-worktree session
              // occupies the local checkout: the branch checkout below moves
              // its shared HEAD (and the snapshot writes its files), which
              // would silently relocate that session onto the handed-off
              // branch. The branch route applies the same predicate; ownership
              // is keyed on the worktree path, so two sessions from different
              // worktrees sharing one originalCwd hold different locks over
              // this same checkout. Worktree sessions are exempt — they run in
              // their own cwd, including the handing-off session itself.
              // listWorkspaceSessions only answers for the BOUND workspace;
              // asking about localCwd when it differs (a branch-route sidecar
              // whose originalCwd is the repo top while the daemon is bound to
              // a subdirectory) silently returns [], hiding exactly the
              // occupants of the shared checkout (R9-1). Query the bound
              // workspace, and fail closed when the checkout being moved is
              // not that workspace — its occupants cannot be enumerated.
              let boundWorkspaceReal: string;
              try {
                boundWorkspaceReal = await realpathAsync(runtime.workspaceCwd);
              } catch {
                boundWorkspaceReal = runtime.workspaceCwd;
              }
              if (localCwd !== boundWorkspaceReal) {
                res.status(409).json({
                  error:
                    'Cannot verify the occupants of the local checkout; handing off would move a shared checkout',
                  code: 'handoff_workspace_occupied',
                  sessionId: storageSessionId,
                });
                return;
              }
              // Policy (6902429921): the occupancy guard protects a live
              // HUMAN attachment — a user actively viewing/editing the shared
              // checkout whose HEAD a handoff would move. Agent sessions
              // (AGENT_HOST / AGENT source types) are daemon-spawned subagent
              // subprocesses, not independent user attachments: they have no
              // user watching the checkout, and their work is owned by the
              // parent session's worktree lifecycle, so they are deliberately
              // excluded. Worktree sessions are excluded too (they live in
              // their own checkout, not this shared one). clientCount > 0
              // keeps only sessions with a live attachment.
              const occupyingSession = runtime.bridge
                .listWorkspaceSessions(runtime.workspaceCwd)
                .find(
                  (session) =>
                    session.sourceType !== AGENT_HOST_SESSION_SOURCE_TYPE &&
                    session.sourceType !== AGENT_SESSION_SOURCE_TYPE &&
                    !session.worktree &&
                    session.clientCount > 0,
                );
              if (occupyingSession) {
                res.status(409).json({
                  error:
                    'Another session is already active in this workspace; handing off would move its shared checkout',
                  code: 'handoff_workspace_occupied',
                  existingSessionId: occupyingSession.sessionId,
                  sessionId: storageSessionId,
                });
                return;
              }
              let localHandoffRoot: ParsedWorktreeRoot;
              try {
                localHandoffRoot = readRuntimeWorktreeRootForRoute(runtime);
              } catch (error) {
                res.status(400).json({
                  error:
                    error instanceof Error
                      ? error.message
                      : 'Invalid worktree.root setting',
                  code: 'invalid_worktree_root',
                  sessionId: storageSessionId,
                });
                return;
              }
              const wtService = new GitWorktreeService(workspaceCwd, {
                worktreeRoot: localHandoffRoot.normalized,
              });
              const wtCheckoutService = new GitWorktreeService(realTarget);
              // gateBase describes originalCwd's checkout (the local HEAD
              // the gate compares against); base is the commit the worktree
              // was created at (the promotion test). They differ when a
              // branch worktree was created from a sibling managed worktree.
              const gateBase = sidecar.originalHeadCommit;
              const base = sidecar.worktreeBase ?? sidecar.originalHeadCommit;
              // The local checkout may have moved ahead of the recorded
              // base — committing locally while the agent works in the
              // worktree is the normal reason to use one. A descendant is
              // reconcilable for the snapshot-only path (the snapshot
              // applies on top; a conflicting apply is refused below). A
              // divergent or unreadable HEAD is terminal. The descendant
              // case is re-checked below once we know whether a branch will
              // be checked out — checking out a branch would drop the user's
              // own ahead-of-base commit from the working tree.
              let localHead: string | undefined;
              if (gateBase) {
                localHead = await getHeadCommit(localCwd);
                if (
                  !localHead ||
                  (localHead !== gateBase &&
                    !(await isCommitAncestor(gateBase, localHead, localCwd)))
                ) {
                  res.status(409).json({
                    error:
                      'Local checkout HEAD moved past the recorded handoff base',
                    code: 'local_head_moved',
                    sessionId: storageSessionId,
                  });
                  return;
                }
              }
              // Carry the work before moving the session: branch checkout
              // first, then the tracked dirty snapshot, then the untracked
              // overlay (stash create excludes untracked files).
              const info =
                await wtService.getRegisteredWorktreeBranch(realTarget);
              const head = info?.headCommit ?? '';
              // Trust the checkout's actual branch, not the sidecar's
              // record: the agent runs git freely in its worktree and may
              // have switched branches since the sidecar was written.
              // Checking out the recorded branch would leave the real
              // work behind behind a 200.
              if (!info || info.branch !== sidecar.worktreeBranch) {
                res.status(409).json({
                  error:
                    'The worktree branch no longer matches the session record',
                  code: 'worktree_branch_mismatch',
                  sessionId: storageSessionId,
                });
                return;
              }
              let branch = info.branch;
              // Fail closed when the worktree HEAD or its recorded base
              // cannot be verified: skipping the promotion would report
              // success while the agent's commits stay in the worktree.
              if (!branch && (!head || !base)) {
                res.status(409).json({
                  error:
                    'Cannot verify the worktree HEAD against its recorded base',
                  code: 'worktree_handoff_base_unavailable',
                  sessionId: storageSessionId,
                });
                return;
              }
              // Promotion carries the agent's work to the local checkout only
              // when the worktree HEAD moved PAST its creation base. A HEAD
              // behind the base (an ancestor of it) would rewind the user's
              // clean checkout. This applies to the recorded-branch shape too
              // (no `!branch` short-circuit, R10-1), and the ancestry probe is
              // three-valued so an unreadable/pruned base fails closed instead
              // of being misread as "not behind" and promoted (R11-14).
              let headBehindBase = false;
              if (head && base && head !== base) {
                const ancestry = await probeCommitAncestry(
                  head,
                  base,
                  realTarget,
                );
                if (ancestry === 'unanswerable') {
                  res.status(409).json({
                    error:
                      'Cannot verify the worktree HEAD against its recorded base',
                    code: 'worktree_handoff_base_unavailable',
                    sessionId: storageSessionId,
                  });
                  return;
                }
                headBehindBase = ancestry === 'ancestor';
              }
              // A recorded branch whose tip is behind the base must be checked
              // out by the handoff, which would rewind the local checkout —
              // refuse (R10-1). The detached shape instead stays snapshot-only
              // below (R9-4), since its promotion is optional.
              if (headBehindBase && branch !== '') {
                res.status(409).json({
                  error:
                    'The worktree branch tip is behind the recorded handoff base',
                  code: 'worktree_head_behind_base',
                  sessionId: storageSessionId,
                });
                return;
              }
              // A descendant local HEAD is reconcilable only when no branch
              // is checked out (the snapshot applies on top of the local
              // HEAD). Checking out a branch — recorded, or promoted at the
              // worktree HEAD — would remove the user's own ahead-of-base
              // commit from the working tree, so refuse that combination.
              const willCheckoutBranch =
                branch !== '' || (head !== base && !headBehindBase);
              // A legacy sidecar may carry an empty originalHeadCommit, which
              // skips the local-HEAD gate above. The snapshot-only path is
              // still safe (it applies on top of the local HEAD), but a
              // branch checkout would move the local checkout without ever
              // verifying its HEAD — fail closed like the detached sibling
              // rather than silently dropping the user's ahead-of-base work.
              if (willCheckoutBranch && !gateBase) {
                res.status(409).json({
                  error:
                    'Cannot verify the local HEAD against its recorded handoff base',
                  code: 'worktree_handoff_base_unavailable',
                  sessionId: storageSessionId,
                });
                return;
              }
              // The checkout target must CONTAIN the local HEAD, else the
              // checkout rewinds the user's work — including a divergent base
              // where localHead === gateBase (so no moved-ahead flag fires)
              // but the worktree tip sits on another line (R11-6). Subsumes
              // the moved-ahead refusal; scoped to an actual branch checkout.
              if (
                willCheckoutBranch &&
                (!localHead ||
                  !(await isCommitAncestor(localHead, head, realTarget)))
              ) {
                res.status(409).json({
                  error:
                    'Local checkout HEAD moved past the recorded handoff base',
                  code: 'local_head_moved',
                  sessionId: storageSessionId,
                });
                return;
              }
              // Captured before any mutation, so a capture failure needs no
              // rollback. A silent `stash create` failure must refuse the
              // handoff rather than relocate the session without the
              // worktree's tracked edits (R13-1).
              let snapshot: string;
              try {
                snapshot = await wtService.createStashSnapshot(realTarget);
              } catch (error) {
                res.status(409).json({
                  error:
                    'The worktree snapshot could not be captured from the worktree',
                  code: 'handoff_carry_failed',
                  detail:
                    error instanceof Error ? error.message : String(error),
                  sessionId: storageSessionId,
                });
                return;
              }
              // Everything below mutates the local checkout, the worktree,
              // or the sidecar; a late failure (checkout hook, stash
              // conflict, busy-turn refusal at the queue tail) must restore
              // the pre-handoff shape so a retry is not stranded.
              let autoBranch: string | null = null;
              let localOriginalBranch: string | null = null;
              let detachedFrom: string | null = null;
              let copiedUntracked: string[] = [];
              const rollback = async (): Promise<boolean> => {
                // Whether the local checkout was force-restored to its
                // pre-handoff committed state. A failed force-checkout (e.g.
                // the same held index lock that failed the apply's own reset)
                // leaves conflict markers behind, so the refusal must not
                // claim a restore that did not happen (round-9 S18).
                let localRestored = false;
                if (copiedUntracked.length > 0) {
                  const localTop =
                    (await localService.getRepoTopLevel().catch(() => null)) ??
                    localCwd;
                  for (const rel of copiedUntracked) {
                    try {
                      await fs.promises.rm(path.join(localTop, rel), {
                        force: true,
                      });
                    } catch {
                      // Best-effort: the file may already be gone.
                    }
                  }
                }
                if (localOriginalBranch !== null) {
                  localRestored = await localService
                    .forceCheckoutBranch(localCwd, localOriginalBranch)
                    .then(() => true)
                    .catch(() => false);
                }
                if (autoBranch !== null) {
                  const deleted = await wtService
                    .deleteLocalBranch(autoBranch)
                    .then(() => true)
                    .catch(() => false);
                  if (deleted) {
                    await writeWorktreeSession(sidecarPath, {
                      ...sidecar,
                      worktreeBranch: '',
                    }).catch(() => undefined);
                  } else {
                    // The delete was refused — typically because
                    // detachCheckout failed and the worktree still sits on
                    // the branch. Keep the sidecar naming it (a retry then
                    // matches); if the worktree is detached, re-attach it so
                    // the record describes the checkout again. Rewriting the
                    // sidecar to '' here would wedge every later handoff in
                    // worktree_branch_mismatch.
                    await wtService
                      .checkoutBranchInCheckout(realTarget, autoBranch)
                      .catch(() => undefined);
                  }
                } else if (detachedFrom !== null) {
                  // The worktree sat on a named branch the handoff did not
                  // create ("Create branch here"). Re-attach it after the
                  // local restore releases the ref, or the sidecar records
                  // a branch the detached checkout no longer matches and
                  // every retry 409s worktree_branch_mismatch.
                  await wtService
                    .checkoutBranchInCheckout(realTarget, detachedFrom)
                    .catch(() => undefined);
                }
                return localRestored;
              };
              // Capture the local ref before ANY mutation (the stash apply
              // and untracked carry run even when no branch is promoted),
              // so a late failure can restore the pre-handoff shape. A
              // detached local checkout rolls back to its commit, not to
              // 'HEAD' (which would stay at the promoted tip).
              const origBranch = await localService
                .getCurrentBranch()
                .catch(() => null);
              localOriginalBranch =
                origBranch === 'HEAD'
                  ? ((await getHeadCommit(localCwd)) ?? null)
                  : origBranch;
              if (!branch && head !== base && !headBehindBase) {
                branch = name || worktreeBranchForSlug(sidecar.slug);
                // Same typed refusal as the explicit-name path: an occupied
                // auto name must not degrade into a generic bridge error.
                if (await wtService.localBranchExists(branch)) {
                  res.status(409).json({
                    error: `Branch ${branch} already exists`,
                    code: 'branch_already_exists',
                    sessionId: storageSessionId,
                  });
                  return;
                }
                await wtService.createWorktreeBranch(realTarget, branch);
                autoBranch = branch;
                // Persist immediately: a later failure must not leave the
                // branch unrecorded, or every retry re-derives the same
                // name and hits branch_already_exists forever.
                await writeWorktreeSession(sidecarPath, {
                  ...sidecar,
                  worktreeBranch: branch,
                });
              }
              if (branch) {
                try {
                  // Release the branch from the worktree first: git forbids
                  // the same branch checked out in two worktrees at once.
                  // The session is leaving, so the worktree stays detached
                  // at the same commit (its dirty state survives).
                  await wtService.detachCheckout(realTarget);
                  detachedFrom = branch;
                  // Refuse (atomically) to overwrite a local ignored file the
                  // branch tracks: the clean gate cannot see ignored files, so
                  // a plain checkout could destroy unrecoverable local content.
                  await localService.checkoutBranchInCheckout(
                    localCwd,
                    branch,
                    {
                      noOverwriteIgnore: true,
                    },
                  );
                } catch (error) {
                  await rollback();
                  res.status(409).json({
                    error: `Cannot check out ${branch} in the local checkout`,
                    code: 'handoff_checkout_failed',
                    detail:
                      error instanceof Error ? error.message : String(error),
                    sessionId: storageSessionId,
                  });
                  return;
                }
              }
              let relocatedCwd: string;
              try {
                if (snapshot) {
                  try {
                    await localService.applyStashSnapshot(localCwd, snapshot);
                  } catch (error) {
                    // A conflicting 3-way apply writes markers and unmerged
                    // index entries into the user's checkout. An environment
                    // failure (unwritable index, unreadable index state) did
                    // not land the work at all; a conflict whose own restore
                    // failed (restoreFailed) leaves markers behind for
                    // rollback's force-checkout to clear. Refuse with a typed
                    // code that distinguishes content to resolve from a carry
                    // that could not apply, and surface restoreFailed so the
                    // refusal never claims a clean restore the service could
                    // not make (6903276958). The note must track what rollback
                    // actually did: when the same fault (e.g. a held index
                    // lock) also fails rollback's force-checkout, the checkout
                    // still holds markers and the refusal must say so rather
                    // than claim a restore that never happened (round-9 S18).
                    const localRestored = await rollback();
                    const isConflict =
                      error instanceof WorktreeDirtyCarryConflictError &&
                      error.conflict;
                    const restoreFailed =
                      error instanceof WorktreeDirtyCarryConflictError &&
                      error.restoreFailed;
                    res.status(409).json({
                      error: isConflict
                        ? 'The worktree snapshot conflicts with the local checkout'
                        : 'The worktree snapshot could not be applied to the local checkout',
                      code: isConflict
                        ? 'handoff_snapshot_conflict'
                        : 'handoff_carry_failed',
                      detail:
                        (error instanceof Error
                          ? error.message
                          : String(error)) +
                        (restoreFailed
                          ? localRestored
                            ? HANDOFF_RESTORE_NOTE_RESTORED
                            : HANDOFF_RESTORE_NOTE_FAILED
                          : ''),
                      sessionId: storageSessionId,
                    });
                    return;
                  }
                }
                // The stash omits a tracked deletion whose path became a
                // directory; remove the local file so the untracked carry can
                // mkdir the directory there (R11-10, the create-direction
                // carry already does this). The removed tracked file is
                // restored by rollback's forceCheckoutBranch, so it is not
                // added to copiedUntracked. A local modification to that file
                // conflicts just like a snapshot conflict — refuse, not clobber.
                try {
                  await wtCheckoutService.removeDeletedToDirectoryFiles(
                    localCwd,
                  );
                } catch (error) {
                  if (
                    error instanceof WorktreeDirtyCarryConflictError &&
                    error.conflict
                  ) {
                    await rollback();
                    res.status(409).json({
                      error:
                        'The worktree snapshot conflicts with the local checkout',
                      code: 'handoff_snapshot_conflict',
                      detail:
                        error instanceof Error ? error.message : String(error),
                      sessionId: storageSessionId,
                    });
                    return;
                  }
                  throw error;
                }
                copiedUntracked =
                  await wtCheckoutService.carryUntrackedFilesTo(localCwd);
                assertRuntimeGenerationOpen?.();
                const repoTop =
                  (await wtService.getRepoTopLevel().catch(() => null)) ??
                  realWorkspace;
                const realRepoTop = await realpathAsync(repoTop);
                const changed = await runtime.bridge.changeSessionCwd(
                  storageSessionId,
                  {
                    path: localCwd,
                    allowedRoots: [realWorkspace, realRepoTop],
                    // This route owns the reset-pending barrier armed above.
                    allowWhileResetPending: true,
                  },
                );
                if (changed.newCwd !== localCwd) {
                  throw new Error('Handoff relocation was rejected');
                }
                relocatedCwd = changed.newCwd;
              } catch (error) {
                // A caller-facing timeout does NOT abort the queued cd
                // (mirrors the to=worktree arm): it can still land the
                // session in localCwd after this rejection. Decide by
                // observed state rather than rolling back the carried work.
                if (error instanceof BridgeTimeoutError) {
                  const observedCwd =
                    runtime.bridge.getSessionExecutionSnapshot(
                      storageSessionId,
                    ).effectiveCwd;
                  if (observedCwd === localCwd) {
                    // The cd landed: finish the transfer instead of
                    // discarding the branch/snapshot just applied locally.
                    await clearWorktreeSessionDurable(sidecarPath);
                    // Promote the worktree base into the plain start commit so
                    // the commit fallback keeps a boundary after the worktree
                    // meta is removed (R5-1).
                    if (base) {
                      runtime.bridge.setSessionBaseCommit?.(
                        storageSessionId,
                        base,
                      );
                    }
                    runtime.bridge.clearSessionWorktree?.(storageSessionId);
                    res.status(200).json({
                      sessionId: storageSessionId,
                      worktree: null,
                      currentCwd: localCwd,
                    });
                    return;
                  }
                  // Undetermined: keep the checkout + sidecar (the cd may
                  // still land); rolling back would discard the carried
                  // local work and contradict the session's real cwd.
                  throw error;
                }
                await rollback();
                throw error;
              }
              await clearWorktreeSessionDurable(sidecarPath);
              // Promote the worktree base into the plain start commit so the
              // commit fallback keeps a boundary after the worktree meta is
              // removed (R5-1).
              if (base) {
                runtime.bridge.setSessionBaseCommit?.(storageSessionId, base);
              }
              runtime.bridge.clearSessionWorktree?.(storageSessionId);
              res.status(200).json({
                sessionId: storageSessionId,
                worktree: null,
                currentCwd: relocatedCwd,
              });
            } finally {
              if (barrierArmed) {
                runtime.bridge.clearSessionResetPending?.(storageSessionId);
              }
              // Release in reverse acquisition order (local nested in realTarget).
              if (releaseLocalOwnership) {
                releaseLocalOwnership();
              }
              releaseOwnership();
            }
            return;
          }

          // to === 'worktree'
          const execution =
            runtime.bridge.getSessionExecutionSnapshot(storageSessionId);
          let sourceCwd: string;
          try {
            sourceCwd = await realpathAsync(execution.effectiveCwd);
          } catch {
            throw new WorktreeResetInvalidStateError(storageSessionId);
          }
          const releaseOwnership = await acquireWorktreeOwnershipOp(sourceCwd);
          // Only clear the reset-pending fence in the finally if THIS
          // request armed it (the set is non-refcounted); the "already has a
          // managed worktree" 409 exits before arming and must not release a
          // fence a concurrent transfer is holding.
          let barrierArmed = false;
          try {
            // Decide inside the ownership lock, mirroring the to=local and
            // worktree-branch siblings: a pre-read outside it let two
            // concurrent requests both create a worktree, and treating an
            // invalid sidecar as "no worktree" overwrote the record and
            // orphaned the previous checkout.
            const preRead = await readWorktreeSessionStrict(sidecarPath);
            if (preRead.state === 'valid') {
              if (preRead.session.worktreeRemoved !== undefined) {
                throw new WorktreeRestoreUnavailableError(
                  'This session has a retained worktree. Use /session/:id/worktree-restore before modifying it.',
                );
              }
              res.status(409).json({
                error: 'Session already has a managed worktree',
                code: 'worktree_handoff_unsupported',
                sessionId: storageSessionId,
              });
              return;
            }
            if (preRead.state !== 'missing') {
              throw new WorktreeResetInvalidStateError(storageSessionId);
            }
            // Arm the admission fence FIRST, then read the busy gate: a
            // prompt admitted between the gate read and the arm would
            // slip past both. With the barrier armed, sendPrompt fails
            // closed synchronously, so the gate only has to catch prompts
            // admitted before the arm (pendingPromptCount covers the
            // attachment-resolution window where promptActive is false).
            if (
              runtime.bridge.setSessionResetPending === undefined ||
              runtime.bridge.clearSessionResetPending === undefined
            ) {
              throw new Error('Bridge does not support handoff serialization');
            }
            runtime.bridge.setSessionResetPending(storageSessionId);
            barrierArmed = true;
            const wtBusySummary =
              runtime.bridge.getSessionSummary(storageSessionId);
            if (
              wtBusySummary.hasActivePrompt ||
              (wtBusySummary.pendingPromptCount ?? 0) > 0
            ) {
              throw new CdWhilePromptActiveError(storageSessionId);
            }
            const sourceService = new GitWorktreeService(sourceCwd);
            await sourceService.migrateLegacyWorktreeGitignore();
            const currentBranch = await sourceService
              .getCurrentBranch()
              .catch(() => undefined);
            // Read the base from the checkout the sidecar records as
            // originalCwd (the workspace root), NOT from the session's
            // effective cwd: the return leg compares originalCwd's HEAD
            // against this base, so the pair must describe one checkout.
            // A session cd'd into a sibling checkout with a divergent HEAD
            // therefore starts its worktree at the workspace HEAD (the
            // sibling's own commits stay in the sibling); its dirty files
            // are still carried from sourceCwd below, and a carry conflict
            // fails the handoff closed rather than relocating without them.
            const baseCommit = await getHeadCommit(workspaceCwd);
            if (!baseCommit) {
              res.status(409).json({
                error: 'Cannot read the local HEAD to record the handoff base',
                code: 'worktree_handoff_base_unavailable',
                sessionId: storageSessionId,
              });
              return;
            }
            let handoffWorktreeRoot: ParsedWorktreeRoot;
            try {
              handoffWorktreeRoot = readRuntimeWorktreeRootForRoute(runtime);
            } catch (error) {
              res.status(400).json({
                error:
                  error instanceof Error
                    ? error.message
                    : 'Invalid worktree.root setting',
                code: 'invalid_worktree_root',
                sessionId: storageSessionId,
              });
              return;
            }
            const slug = GitWorktreeService.generateAutoSlug();
            // Place the worktree under the workspace's managed root (the
            // same root POST /session uses), not the session's effective
            // cwd — a /cd into a subdirectory must not move the managed
            // directory. Capture the dirty state from the session's own
            // checkout, which may differ from the placement root. Base the
            // worktree on the recorded SHA, not a branch name: the service
            // resolves names in the placement repository, so a branch name
            // could start the worktree at a different commit than recorded.
            const placementService = new GitWorktreeService(workspaceCwd, {
              worktreeRoot: handoffWorktreeRoot.normalized,
            });
            const created = await placementService.createUserWorktree(
              slug,
              baseCommit,
              {
                detached: true,
                carryDirtyState: true,
                dirtyStateSource: sourceCwd,
              },
            );
            if (!created.success || !created.worktree) {
              if (created.code === 'invalid_worktree_root') {
                res.status(400).json({
                  error: created.error ?? 'Invalid worktree.root setting',
                  code: 'invalid_worktree_root',
                  sessionId: storageSessionId,
                });
                return;
              }
              // An in-progress merge/rebase is a user-clearable state, not a
              // daemon fault: surface the typed 409 here too (R13-2).
              if (created.code === 'worktree_merge_in_progress') {
                res.status(409).json({
                  error:
                    created.error ?? 'The workspace has an in-progress merge',
                  code: 'worktree_merge_in_progress',
                  sessionId: storageSessionId,
                });
                return;
              }
              const error = created.error ?? 'Failed to create worktree';
              daemonLog?.warn('worktree creation failed', {
                route,
                workspaceCwd,
                slug,
                error,
              });
              res.status(500).json({
                error,
                code: 'worktree_create_failed',
                sessionId: storageSessionId,
              });
              return;
            }
            const worktree = created.worktree;
            // The bridge reports the canonical (realpath'd) cwd while the
            // service returns the raw join; a symlinked workspace root
            // (macOS /var → /private/var) must not roll back the checkout
            // the session now lives in.
            let canonicalWorktreePath = worktree.path;
            try {
              canonicalWorktreePath = await realpathAsync(worktree.path);
              await createWorktreeSessionMarkerExclusive(
                worktree.path,
                storageSessionId,
              );
              await writeWorktreeSession(sidecarPath, {
                slug,
                worktreePath: worktree.path,
                worktreeBranch: '',
                // The ownership-checked routes accept originalCwd only at
                // the workspace root or repo top; recording the session's
                // effective cwd (a /cd may point into a subdirectory)
                // would strand the session with 409s on every later route.
                originalCwd: workspaceCwd,
                workspaceCwd,
                originalBranch: currentBranch ?? '',
                originalHeadCommit: baseCommit,
                worktreeBase: baseCommit,
                // Record the carried overlay so the orphan reaper can exempt
                // it (R9-6). Absent when the handoff carried nothing.
                carriedEntries: created.carriedEntries,
                // The carry came from the session's own checkout, which a
                // /cd may have moved to a sibling: the reaper's source-side
                // check must verify THAT checkout, not originalCwd (R5-14).
                carriedFrom: sourceCwd,
              });
              assertRuntimeGenerationOpen?.();
              const changed = await runtime.bridge.changeSessionCwd(
                storageSessionId,
                {
                  path: worktree.path,
                  allowedRoots: [placementService.getUserWorktreesDir()],
                  // This route owns the reset-pending barrier armed above.
                  allowWhileResetPending: true,
                },
              );
              if (changed.newCwd !== canonicalWorktreePath) {
                throw new Error('Handoff relocation was rejected');
              }
              runtime.bridge.setSessionWorktree?.(storageSessionId, {
                slug,
                path: worktree.path,
                branch: '',
                baseCommit,
                baseBranch: currentBranch ?? undefined,
              });
              res.status(200).json({
                sessionId: storageSessionId,
                worktree: {
                  slug,
                  path: worktree.path,
                  branch: '',
                  baseCommit,
                  baseBranch: currentBranch ?? undefined,
                },
                currentCwd: changed.newCwd,
              });
            } catch (error) {
              // A bridge timeout is caller-facing: the queued cd can still
              // land the session in the worktree after this await rejects.
              // Decide by observed state — deleting a checkout the session
              // now lives in would strand it in a vanished directory with
              // the sidecar gone and every route failing on realpath.
              const observedCwd =
                runtime.bridge.getSessionExecutionSnapshot(
                  storageSessionId,
                ).effectiveCwd;
              if (observedCwd === canonicalWorktreePath) {
                runtime.bridge.setSessionWorktree?.(storageSessionId, {
                  slug,
                  path: worktree.path,
                  branch: '',
                  baseCommit,
                  baseBranch: currentBranch ?? undefined,
                });
                res.status(200).json({
                  sessionId: storageSessionId,
                  worktree: {
                    slug,
                    path: worktree.path,
                    branch: '',
                    baseCommit,
                    baseBranch: currentBranch ?? undefined,
                  },
                  currentCwd: worktree.path,
                });
                return;
              }
              // A caller-facing timeout does NOT abort the underlying cd
              // (withTimeout only ends the caller's wait): the queued cd can
              // still land the session in this worktree after this rejection
              // and update effectiveCwd to it, so the observed-cwd read above
              // may be stale. Rolling back on an undetermined timeout would
              // delete the checkout the session is about to inhabit and
              // strand it in a vanished directory. Keep the checkout +
              // sidecar so a late-landing cd has a valid home; only a
              // definitive failure (the cd rejected, or settled elsewhere)
              // is safe to roll back.
              if (error instanceof BridgeTimeoutError) {
                throw error;
              }
              // Roll back the fresh worktree, sidecar, and marker; the
              // session stays in the local checkout.
              await clearWorktreeSessionDurable(sidecarPath).catch(
                () => undefined,
              );
              await wtInit.removeWorktreeOrLog({
                worktreeMeta: {
                  slug,
                  path: worktree.path,
                  branch: '',
                  sessionId: storageSessionId,
                },
                removeWorktree: () =>
                  placementService.removeUserWorktree(slug, {
                    deleteBranch: true,
                    baseCommit,
                  }),
                removalFailureMessage:
                  'worktree removal failed during handoff rollback',
                daemonLog,
              });
              throw error;
            }
          } finally {
            if (barrierArmed) {
              runtime.bridge.clearSessionResetPending?.(storageSessionId);
            }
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
  app.post('/session/:id/worktree-handoff', mutate(), worktreeHandoffHandler);
}
