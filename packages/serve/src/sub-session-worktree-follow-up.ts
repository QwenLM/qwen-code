/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, realpathSync } from 'node:fs';
import type {
  AcpSessionBridge,
  BridgeRestoredSession,
  BridgeSession,
} from '@qwen-code/acp-bridge/bridgeTypes';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { InvalidWorktreeRootError } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { resolveSessionIdForRestore } from './server/session-archive.js';
import { classifyRecordedSubSessionCwd } from './sub-session-worktree-cwd.js';
import { normalizeSessionIdForLookup } from './support/config/session-id.js';

export type RestoreColdWorktreeSession = (input: {
  sessionId: string;
  workspaceCwd: string;
}) => Promise<BridgeRestoredSession>;

export interface ColdParentWorktreeOptions {
  runtimeBaseDir?: string;
  getWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
  isTrusted?: (bridge: AcpSessionBridge) => boolean;
  restore?: RestoreColdWorktreeSession;
}

type ColdWorktreeRestoreContext = 'follow-up' | 'parent-completion';

const PARENT_NOT_DELIVERED =
  'Completion was not delivered to the main workspace; it will be retried after the daemon restarts.';

export function isSessionRestoreUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error && error.name === 'SessionRestoreUnavailableError'
  );
}

function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function formatWorktreeSupersededRefusal(
  sessionId: string,
  replacementSessionId?: string,
  context: ColdWorktreeRestoreContext = 'follow-up',
): string {
  if (context === 'parent-completion') {
    return (
      `Parent session ${sessionId} was superseded by a worktree reset` +
      `${replacementSessionId ? ` (replacement ${replacementSessionId})` : ''}. ` +
      'Completion cannot be delivered to the superseded parent and was not delivered to the main workspace.'
    );
  }
  return (
    `Session ${sessionId} was superseded by a worktree reset; send the ` +
    `follow-up to the replacement session${
      replacementSessionId ? ` ${replacementSessionId}` : ''
    } instead. The follow-up was not sent to the main workspace.`
  );
}

function formatWorktreeRetainedRefusal(
  sessionId: string,
  context: ColdWorktreeRestoreContext = 'follow-up',
): string {
  if (context === 'parent-completion') {
    return (
      `Parent session ${sessionId} has a retained worktree snapshot. Restore it with ` +
      `POST /session/${sessionId}/worktree-restore; it was not recreated automatically. ` +
      PARENT_NOT_DELIVERED
    );
  }
  return (
    `Session ${sessionId} has a retained worktree snapshot. Restore it with ` +
    `POST /session/${sessionId}/worktree-restore before sending a follow-up; ` +
    'it was not recreated automatically. The follow-up was not sent to the main workspace.'
  );
}

function describeColdWorktreeRestoreFailure(
  error: unknown,
  sessionId: string,
  context: ColdWorktreeRestoreContext = 'follow-up',
): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  const replacement = (
    error as { replacementSessionId?: unknown } | null | undefined
  )?.replacementSessionId;
  const isParent = context === 'parent-completion';
  const notSent = isParent
    ? PARENT_NOT_DELIVERED
    : 'The follow-up was not sent to the main workspace.';
  const target = isParent ? 'parent' : 'destination';
  const action = isParent ? 'delivering completion' : 'sending a follow-up';
  const retry = isParent ? 'completion delivery' : 'the follow-up';
  const thenRetry = isParent
    ? 'then restart the daemon to retry'
    : 'then retry';
  const beforeRetrying = isParent
    ? 'before restarting the daemon'
    : 'before retrying';
  const retryCompletion = isParent
    ? 'Restart the daemon to retry completion delivery.'
    : `Retry ${retry}.`;
  switch (name) {
    case 'SessionArchivedError':
      return `Session ${sessionId} is archived. Unarchive it before ${action}.${
        isParent ? ` ${PARENT_NOT_DELIVERED}` : ''
      }`;
    case 'SessionConflictError':
      return `Session ${sessionId} exists in both active and archived storage. Resolve the conflict before ${action}.${
        isParent ? ` ${PARENT_NOT_DELIVERED}` : ''
      }`;
    case 'SessionArchivingError':
      return `Session ${sessionId} is being archived or unarchived. Retry ${retry} once that completes.`;
    case 'SessionNotFoundError':
      return `The ${target} session ${sessionId} is no longer available. It may have been deleted or archived; it was not recreated.`;
    case 'WorktreeSessionSupersededError':
      return formatWorktreeSupersededRefusal(
        sessionId,
        typeof replacement === 'string' ? replacement : undefined,
        context,
      );
    case 'WorktreeRestoreUnavailableError':
      return formatWorktreeRetainedRefusal(sessionId, context);
    case 'WorktreeMarkerMissingError':
      return `The worktree ownership marker for session ${sessionId} is missing. Reset the task to recreate the marker before ${action}. ${notSent}`;
    case 'WorktreeResetInterruptedError':
      return `A previous worktree reset for session ${sessionId} was interrupted. Retry the reset against the superseded session to finish or roll it back. ${notSent}`;
    case 'RequestedSessionIdAdmissionError':
      return `${message} Retry once the other operation finishes.`;
    case 'InvalidWorktreeRootError':
      return `The workspace worktree.root setting is invalid (${message}). Fix it before ${action}. ${notSent}`;
    // Upstream typed these integrity failures (#20692); match the stable
    // error name rather than the message text, which now embeds the session
    // id and a safe path.
    case 'WorktreeCheckoutMissingError':
      return `The ${target} worktree checkout is missing or inaccessible. It was not recreated; restore the checkout or open the ${target} session, ${thenRetry}. ${notSent}`;
    case 'WorktreeMarkerInvalidError':
      return `The ${target} worktree ownership marker is invalid or belongs to another session. Inspect or reset the ${target} worktree ${beforeRetrying}. ${notSent}`;
    case 'WorktreeSidecarInvalidError':
      return `The ${target} worktree state is missing or invalid. Open the ${target} session or inspect its worktree sidecar, ${thenRetry}. ${notSent}`;
    case 'WorktreeSidecarForeignWorkspaceError':
      return `The ${target} worktree belongs to another workspace. Open the ${target} session in that workspace, ${thenRetry}. ${notSent}`;
    case 'WorktreeSidecarMissingError':
      return `The ${target} worktree workspace directory is missing or inaccessible. Restore the workspace or open the ${target} session, ${thenRetry}. ${notSent}`;
    case 'WorktreeSidecarPathInvalidError':
      return `The ${target} worktree path is outside the allowed worktree roots. Fix the sidecar or worktree.root setting ${beforeRetrying}. ${notSent}`;
    default:
      break;
  }
  switch (message) {
    case 'Worktree checkout is missing or inaccessible':
      return `The ${target} worktree checkout is missing or inaccessible. It was not recreated; restore the checkout or open the ${target} session, ${thenRetry}. ${notSent}`;
    case 'Worktree marker ownership is invalid':
      return `The ${target} worktree ownership marker is invalid or belongs to another session. Inspect or reset the ${target} worktree ${beforeRetrying}. ${notSent}`;
    case 'Worktree sidecar is missing or invalid':
      return `The ${target} worktree state is missing or invalid. Open the ${target} session or inspect its worktree sidecar, ${thenRetry}. ${notSent}`;
    case 'Worktree sidecar changed during restore':
      return `The ${target} worktree state changed during restore. ${retryCompletion} ${notSent}`;
    case 'Worktree sidecar belongs to another workspace':
      return `The ${target} worktree belongs to another workspace. Open the ${target} session in that workspace, ${thenRetry}. ${notSent}`;
    case 'Worktree sidecar workspace is missing or inaccessible':
      return `The ${target} worktree workspace directory is missing or inaccessible. Restore the workspace or open the ${target} session, ${thenRetry}. ${notSent}`;
    case 'Worktree sidecar path failed containment':
      return `The ${target} worktree path is outside the allowed worktree roots. Fix the sidecar or worktree.root setting ${beforeRetrying}. ${notSent}`;
    case 'Worktree relocation was rejected':
    case 'Active session is outside its worktree':
      return `The ${target} session could not be relocated into its worktree. Open the ${target} session and ${isParent ? 'restart the daemon to retry' : 'retry'}. ${notSent}`;
    default:
      return `Could not restore the ${target} worktree session: ${message}. ${notSent}`;
  }
}

async function restoreColdWorktreeSessionGuarded(input: {
  sessionId: string;
  boundWorkspace: string;
  sidecars: readonly WorktreeSession[];
  isTrusted: boolean;
  restore: RestoreColdWorktreeSession | undefined;
  context: ColdWorktreeRestoreContext;
}): Promise<BridgeSession> {
  const isParent = input.context === 'parent-completion';
  const target = isParent ? 'parent' : 'destination';
  if (
    new Set(input.sidecars.map((sidecar) => sidecar.worktreePath)).size !== 1
  ) {
    throw new Error(
      `The ${target} worktree state is ambiguous: its sidecar entries name different worktrees. Open the ${target} session to resolve it ${isParent ? 'before restarting the daemon' : 'before retrying'}.${
        isParent ? ` ${PARENT_NOT_DELIVERED}` : ''
      }`,
    );
  }
  for (const sidecar of input.sidecars) {
    if (sidecar.supersededBy !== undefined) {
      throw new Error(
        formatWorktreeSupersededRefusal(
          input.sessionId,
          sidecar.supersededBy,
          input.context,
        ),
      );
    }
    if (sidecar.worktreeRemoved !== undefined) {
      throw new Error(
        formatWorktreeRetainedRefusal(input.sessionId, input.context),
      );
    }
  }
  if (!input.isTrusted) {
    throw new Error(
      isParent
        ? `The parent workspace is not trusted, so its worktree session cannot be restored for completion delivery. Trust the workspace, then restart the daemon to retry. ${PARENT_NOT_DELIVERED}`
        : 'The destination workspace is not trusted, so its worktree session cannot be restored for a follow-up. Trust the workspace, then retry or open the destination session.',
    );
  }
  if (!input.restore) {
    throw new Error(
      isParent
        ? `Open the parent worktree session ${input.sessionId} before delivering completion, then restart the daemon to retry. ${PARENT_NOT_DELIVERED}`
        : 'Open the destination worktree session before sending a follow-up.',
    );
  }
  try {
    return await input.restore({
      sessionId: input.sessionId,
      workspaceCwd: input.boundWorkspace,
    });
  } catch (error) {
    if (isSessionRestoreUnavailableError(error)) {
      const unavailable = new Error(
        isParent
          ? 'The workspace runtime is still starting while restoring the parent worktree session. Completion was not delivered to the main workspace and will be retried shortly.'
          : 'The workspace runtime is still starting while restoring the destination worktree session. Retry the follow-up shortly. The follow-up was not sent to the main workspace.',
      );
      unavailable.name = 'SessionRestoreUnavailableError';
      throw unavailable;
    }
    throw new Error(
      describeColdWorktreeRestoreFailure(error, input.sessionId, input.context),
    );
  }
}

/**
 * Refuses unsafe cold worktree targets, then restores through the injected
 * normal restore pipeline. Returns only a session already restored in the
 * original workspace; failures leave any cleanup to the restore pipeline.
 */
export async function restoreColdWorktreeFollowUp(input: {
  sessionId: string;
  boundWorkspace: string;
  sidecars: readonly WorktreeSession[];
  isTrusted: boolean;
  restore: RestoreColdWorktreeSession | undefined;
}): Promise<BridgeSession> {
  return restoreColdWorktreeSessionGuarded({
    ...input,
    context: 'follow-up',
  });
}

function readSidecarVersion(sidecarPath: string): string | undefined {
  const stat = lstatSync(sidecarPath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  return stat && `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export async function inspectWorktreeSidecars(input: {
  service: SessionService;
  boundWorkspace: string;
  sessionIds: readonly string[];
  storedId: string | undefined;
  worktreeRoot: string | undefined;
  checkRecordedCwd: boolean;
  context: ColdWorktreeRestoreContext;
  sessionId: string;
}): Promise<{
  validWorktrees: WorktreeSession[];
  sidecarsUnchanged: () => boolean;
}> {
  const isParent = input.context === 'parent-completion';
  const sidecars = [...new Set(input.sessionIds)].map((id) => {
    const sidecarPath = input.service.getWorktreeSessionPath(id);
    return { path: sidecarPath, version: readSidecarVersion(sidecarPath) };
  });
  const worktrees = await Promise.all(
    sidecars.map(({ path }) => readWorktreeSessionStrict(path)),
  );
  const sidecarsUnchanged = () =>
    sidecars.every(({ path, version }) => readSidecarVersion(path) === version);
  if (!sidecarsUnchanged()) {
    throw new Error(
      isParent
        ? `Parent session ${input.sessionId} worktree state changed before completion delivery. ${PARENT_NOT_DELIVERED}`
        : 'The destination worktree state changed while preparing the follow-up. Retry the follow-up.',
    );
  }
  if (worktrees.some(({ state }) => state === 'invalid')) {
    throw new Error(
      isParent
        ? `Parent session ${input.sessionId} worktree state is invalid. ${PARENT_NOT_DELIVERED}`
        : 'The destination worktree state is invalid. Open the destination session or repair its worktree sidecar, then retry; the follow-up was not sent.',
    );
  }
  const validWorktrees = worktrees.flatMap((result) =>
    result.state === 'valid' ? [result.session] : [],
  );
  if (
    input.checkRecordedCwd &&
    validWorktrees.length === 0 &&
    input.storedId !== undefined
  ) {
    const recordedCwd = await input.service.readSessionRecordedCwdIfReadable(
      input.storedId,
      'active',
    );
    if (recordedCwd !== undefined) {
      const { recordedInWorktree, invalidWorktreeRoot } =
        classifyRecordedSubSessionCwd(
          recordedCwd,
          input.boundWorkspace,
          input.worktreeRoot,
        );
      if (recordedInWorktree) {
        if (invalidWorktreeRoot) {
          throw new InvalidWorktreeRootError(
            isParent
              ? `The workspace worktree.root setting is invalid or unreadable. Completion for parent ${input.sessionId} was not delivered to the main workspace; it will be retried after the daemon restarts.`
              : 'The workspace worktree.root setting is invalid or unreadable. Fix it before sending a follow-up. The follow-up was not sent to the main workspace.',
          );
        }
        throw new Error(
          isParent
            ? `Parent session ${input.sessionId} worktree state is missing or invalid. ${PARENT_NOT_DELIVERED}`
            : 'The destination worktree state is missing or invalid. Open the destination session or inspect its worktree sidecar, then retry. The follow-up was not sent to the main workspace.',
        );
      }
    }
  }
  return { validWorktrees, sidecarsUnchanged };
}

/** Shared execution-cwd readiness guard for restored worktree sessions. */
export function createWorktreeReadinessAsserter(input: {
  bridge: AcpSessionBridge;
  persistedPaths: readonly string[];
  notRestoredMessage: string;
}): (sessionId: string) => void {
  let checkedRoot: string | undefined;
  return (sessionId) => {
    const { effectiveCwd, worktree } =
      input.bridge.getSessionExecutionSnapshot(sessionId);
    const worktreePath =
      worktree?.path ?? input.persistedPaths[0] ?? checkedRoot;
    if (!worktreePath) return;
    let ready = false;
    try {
      const root = realpathSync.native(worktreePath);
      ready =
        (checkedRoot === undefined || checkedRoot === root) &&
        input.persistedPaths.every(
          (candidate) => root === realpathSync.native(candidate),
        ) &&
        isWithinRoot(realpathSync.native(effectiveCwd), root);
      if (ready) checkedRoot = root;
    } catch {
      // A path that cannot be resolved is not ready.
    }
    if (!ready) {
      throw new Error(input.notRestoredMessage);
    }
  };
}

/**
 * Restores a cold parent session for sub-session completion delivery.
 * Worktree-bound parents go through the normal worktree restore pipeline and
 * fail closed on missing/invalid/untrusted worktree state instead of resuming
 * in the main workspace root (which strands active prompts outside their
 * worktree). Ordinary non-worktree parents resume directly via the bridge.
 */
export async function restoreColdParentSessionForCompletion(input: {
  bridge: AcpSessionBridge;
  boundWorkspace: string;
  parentSessionId: string;
  runtimeBaseDir?: string;
  getWorktreeRoot?: () => string | undefined | Promise<string | undefined>;
  isTrusted?: (bridge: AcpSessionBridge) => boolean;
  restore?: RestoreColdWorktreeSession;
  stopSignal: AbortSignal;
  assertCallerCurrent?: () => void;
}): Promise<{
  session: BridgeSession;
  assertParentReady: () => void;
}> {
  if (input.stopSignal.aborted) throw input.stopSignal.reason;
  input.assertCallerCurrent?.();

  const worktreeRoot = await input.getWorktreeRoot?.();
  if (input.stopSignal.aborted) throw input.stopSignal.reason;
  input.assertCallerCurrent?.();

  const service = new SessionService(input.boundWorkspace, {
    ...(input.runtimeBaseDir !== undefined
      ? { runtimeBaseDir: input.runtimeBaseDir }
      : {}),
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
  });
  const normalizedParentId = normalizeSessionIdForLookup(input.parentSessionId);
  const hasPersistedSessions =
    lstatSync(service.getChatsDirForArchiveState('active'), {
      throwIfNoEntry: false,
    }) !== undefined ||
    lstatSync(service.getChatsDirForArchiveState('archived'), {
      throwIfNoEntry: false,
    }) !== undefined ||
    lstatSync(service.getHarnessProjectDir(), {
      throwIfNoEntry: false,
    }) !== undefined;

  let validWorktrees: WorktreeSession[] = [];
  let sidecarsUnchanged: () => boolean;
  let storedId: string | undefined;
  if (hasPersistedSessions) {
    storedId = await resolveSessionIdForRestore(service, input.parentSessionId);
    if (input.stopSignal.aborted) throw input.stopSignal.reason;
    input.assertCallerCurrent?.();
    if (storedId !== undefined) {
      const location = await service.getSessionLocation(storedId);
      if (input.stopSignal.aborted) throw input.stopSignal.reason;
      input.assertCallerCurrent?.();
      if (location === 'archived' || location === 'conflict') {
        throw new Error(
          describeColdWorktreeRestoreFailure(
            namedError(
              location === 'archived'
                ? 'SessionArchivedError'
                : 'SessionConflictError',
            ),
            input.parentSessionId,
            'parent-completion',
          ),
        );
      }
    }

    const inspected = await inspectWorktreeSidecars({
      service,
      boundWorkspace: input.boundWorkspace,
      sessionIds: [
        input.parentSessionId,
        normalizedParentId,
        ...(storedId !== undefined ? [storedId] : []),
      ],
      storedId,
      worktreeRoot,
      checkRecordedCwd: true,
      context: 'parent-completion',
      sessionId: input.parentSessionId,
    });
    validWorktrees = inspected.validWorktrees;
    sidecarsUnchanged = inspected.sidecarsUnchanged;
  } else {
    const sidecars = [
      ...new Set([input.parentSessionId, normalizedParentId]),
    ].map((id) => {
      const sidecarPath = service.getWorktreeSessionPath(id);
      return { path: sidecarPath, version: readSidecarVersion(sidecarPath) };
    });
    sidecarsUnchanged = () =>
      sidecars.every(
        ({ path, version }) => readSidecarVersion(path) === version,
      );
  }
  if (input.stopSignal.aborted) throw input.stopSignal.reason;
  input.assertCallerCurrent?.();

  if (validWorktrees.length > 0) {
    const session = await restoreColdWorktreeSessionGuarded({
      sessionId: input.parentSessionId,
      boundWorkspace: input.boundWorkspace,
      sidecars: validWorktrees,
      isTrusted: input.isTrusted?.(input.bridge) === true,
      restore: input.restore,
      context: 'parent-completion',
    });
    if (normalizeSessionIdForLookup(session.sessionId) !== normalizedParentId) {
      if (session.clientId !== undefined) {
        await input.bridge
          .detachClient(session.sessionId, session.clientId)
          .catch(() => {});
      }
      throw new Error(
        `Parent worktree session ${input.parentSessionId} was restored under an unexpected identity. ${PARENT_NOT_DELIVERED}`,
      );
    }
    const persistedPaths = validWorktrees.map(
      (sidecar) => sidecar.worktreePath,
    );
    const assertWorktreeReady = createWorktreeReadinessAsserter({
      bridge: input.bridge,
      persistedPaths,
      notRestoredMessage: `Parent session ${input.parentSessionId} has not restored its worktree directory. ${PARENT_NOT_DELIVERED}`,
    });
    const assertParentReady = () => {
      if (!sidecarsUnchanged()) {
        throw new Error(
          `Parent session ${input.parentSessionId} worktree state changed during completion delivery. ${PARENT_NOT_DELIVERED}`,
        );
      }
      assertWorktreeReady(session.sessionId);
    };
    return { session, assertParentReady };
  }

  const metadata =
    storedId !== undefined
      ? await service.readCreationMetadataIfReadable(storedId, 'active')
      : undefined;
  if (input.stopSignal.aborted) throw input.stopSignal.reason;
  input.assertCallerCurrent?.();
  const session = await input.bridge.resumeSession({
    sessionId: input.parentSessionId,
    workspaceCwd: input.boundWorkspace,
    backgroundClient: true,
    ...(metadata ?? {}),
  });
  return {
    session,
    assertParentReady: () => {
      if (!sidecarsUnchanged()) {
        throw new Error(
          `Parent session ${input.parentSessionId} worktree state changed during completion delivery. ${PARENT_NOT_DELIVERED}`,
        );
      }
      const snapshot = input.bridge.getSessionExecutionSnapshot(
        session.sessionId,
      );
      if (snapshot.worktree?.path) {
        let ready = false;
        try {
          ready = isWithinRoot(
            realpathSync.native(snapshot.effectiveCwd),
            realpathSync.native(snapshot.worktree.path),
          );
        } catch {
          // A path that cannot be resolved is not ready.
        }
        if (!ready) {
          throw new Error(
            `Parent session ${input.parentSessionId} has not restored its worktree directory. ${PARENT_NOT_DELIVERED}`,
          );
        }
      }
    },
  };
}
