/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonLogContext, DaemonLogger } from '../daemon-logger.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';

/**
 * What releasing a session for a gone caller actually did. A refused kill is
 * not a reap, and a resolved detach only drops one reference.
 */
export type DisconnectReleaseOutcome =
  | 'detached'
  | 'removed'
  | 'kept'
  | 'failed';

/**
 * A refused kill is not evidence of an attach: `killSession` also resolves
 * false while the runtime drains or a closing entry has no channel. Record
 * what the bridge actually reports instead of naming a cause.
 */
export function readClientCount(
  runtime: WorkspaceRuntime,
  sessionId: string,
): number | undefined {
  try {
    return runtime.bridge.getSessionSummary(sessionId).clientCount;
  } catch {
    return undefined;
  }
}

/**
 * A completed release is a routine per-request record, so it goes to the
 * file-only access log; only an outcome that leaves something behind earns
 * a WARN on the supervisor's unrotated stderr.
 */
export function logReleaseOutcome(
  daemonLog: DaemonLogger | undefined,
  message: string,
  ctx: DaemonLogContext,
  outcome: string,
): void {
  if (!daemonLog) return;
  if (outcome === 'removed' || outcome === 'detached') {
    daemonLog.info(message, ctx, { accessLog: true });
  } else {
    daemonLog.warn(message, ctx);
  }
}

/**
 * Releases an entry the request created once its caller is gone: detach an
 * already-attached caller, otherwise reap only if nobody else holds it.
 * Total by construction, so the caller's `.then` needs no `.catch`, and the
 * outcome — not an assumption — decides what gets logged.
 */
export async function releaseDisconnectedSession(
  runtime: WorkspaceRuntime,
  entry: { sessionId: string; clientId?: string; attached?: boolean },
): Promise<DisconnectReleaseOutcome> {
  try {
    if (entry.attached) {
      await runtime.bridge.detachClient(entry.sessionId, entry.clientId);
      return 'detached';
    }
    const killed = await runtime.bridge.killSession(entry.sessionId, {
      requireZeroAttaches: true,
    });
    return killed ? 'removed' : 'kept';
  } catch {
    return 'failed';
  }
}

/**
 * Records the release under the site's own wording. `kept` carries the
 * observed client count so a drain with nobody attached reads as a drain.
 */
export function logDisconnectRelease(
  daemonLog: DaemonLogger | undefined,
  runtime: WorkspaceRuntime,
  messages: Record<DisconnectReleaseOutcome, string>,
  sessionId: string,
  outcome: DisconnectReleaseOutcome,
): void {
  logReleaseOutcome(
    daemonLog,
    messages[outcome],
    {
      sessionId,
      outcome,
      ...(outcome === 'kept'
        ? { clientCount: readClientCount(runtime, sessionId) }
        : {}),
    },
    outcome,
  );
}

export const LIVE_BRANCH_RELEASE_MESSAGES: Record<
  DisconnectReleaseOutcome,
  string
> = {
  removed: 'branch session reaped (caller disconnected)',
  kept: 'branch session kept (caller disconnected)',
  detached: 'branch session detached (caller disconnected)',
  failed: 'branch session release failed',
};

export const LEGACY_ADOPTION_RELEASE_MESSAGES: Record<
  DisconnectReleaseOutcome,
  string
> = {
  removed: 'adopted session reaped (caller disconnected)',
  kept: 'adopted session kept (caller disconnected)',
  detached: 'adopted session detached (caller disconnected)',
  failed: 'adopted session release failed',
};

export const BRANCH_RESTORE_RELEASE_MESSAGES: Record<
  DisconnectReleaseOutcome,
  string
> = {
  removed: 'branch restore reaped (caller disconnected)',
  kept: 'branch restore kept (caller disconnected)',
  detached: 'branch restore detached (caller disconnected)',
  failed: 'branch restore release failed',
};

/**
 * The side-task twin of the post-spawn reap. A refused kill keeps the
 * transcript and the catalog entry; a successful kill still has to remove the
 * persisted directory and bump the catalog, or the caller leaves both behind.
 * Side tasks only accept `name` — they never allocate a worktree or a branch
 * reservation.
 */
export function releaseDisconnectedSideTask(
  runtime: WorkspaceRuntime,
  result: { sessionId: string; clientId?: string; attached?: boolean },
  daemonLog: DaemonLogger | undefined,
): void {
  if (result.attached) {
    void (async () => {
      try {
        await runtime.bridge.detachClient(result.sessionId, result.clientId);
        logReleaseOutcome(
          daemonLog,
          'side task detached (caller disconnected)',
          { sessionId: result.sessionId, outcome: 'detached' },
          'detached',
        );
      } catch (detachError: unknown) {
        daemonLog?.warn('side task detach failed', {
          sessionId: result.sessionId,
          outcome: 'failed',
          error:
            detachError instanceof Error
              ? detachError.message
              : String(detachError),
        });
      }
    })();
    return;
  }
  void (async () => {
    let killed: boolean;
    try {
      killed = await runtime.bridge.killSession(result.sessionId, {
        requireZeroAttaches: true,
      });
    } catch (killError: unknown) {
      daemonLog?.warn('side task kill failed (caller disconnected)', {
        sessionId: result.sessionId,
        outcome: 'failed',
        error:
          killError instanceof Error ? killError.message : String(killError),
      });
      return;
    }
    if (!killed) {
      daemonLog?.warn('side task kept (caller disconnected)', {
        sessionId: result.sessionId,
        outcome: 'kept',
        clientCount: readClientCount(runtime, result.sessionId),
      });
      return;
    }
    // The child is already dead. Keep transcript removal in its own boundary so
    // a storage error is never confused with a failed kill (which leaves the
    // child alive), and never log a kept transcript under the plain reap line.
    try {
      const removed = await createWorkspaceRuntimeSessionService(
        runtime,
      ).removeSession(result.sessionId);
      if (removed) {
        runtime.bridge.markSessionCatalogChanged();
        logReleaseOutcome(
          daemonLog,
          'side task reaped (caller disconnected)',
          { sessionId: result.sessionId, outcome: 'removed' },
          'removed',
        );
      } else {
        daemonLog?.warn(
          'side task killed but transcript kept (caller disconnected)',
          { sessionId: result.sessionId, outcome: 'transcript-kept' },
        );
      }
    } catch (removeError: unknown) {
      daemonLog?.warn(
        'side task killed but transcript removal failed (caller disconnected)',
        {
          sessionId: result.sessionId,
          outcome: 'transcript-removal-failed',
          error:
            removeError instanceof Error
              ? removeError.message
              : String(removeError),
        },
      );
    }
  })();
}
