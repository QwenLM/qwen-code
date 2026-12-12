/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { errorMessage } from '../server/error-response.js';
import { DaemonDrainingError } from '../server/session-archive.js';
import {
  RestoreInProgressError,
  SessionArchivingError,
} from '../acp-session-bridge.js';
import { RequestedSessionIdAdmissionError } from '../session-id-admission.js';
import type { DaemonLogger } from '../daemon-logger.js';

export class HiddenRestartRecoverySessionError extends Error {
  constructor() {
    super('Restart recovery session became hidden before dispatch.');
  }
}

/**
 * The ceilings one bounded page can clear: the all-replay cap
 * (`transcript_too_large`, dimension `replay`) and the unpaged envelope's own
 * byte/update budget, which the agent reports as `transcript_page_too_large`
 * carrying `reason` and no dimension. The same kind without a `reason` is the
 * per-line size cap hit while building the index, which a bounded page rebuilds
 * and therefore cannot clear. Every other failure must surface unchanged.
 */
export function isOversizedReplayRejection(error: unknown): boolean {
  const data = (error as { data?: unknown } | null | undefined)?.data;
  if (typeof data !== 'object' || data === null) return false;
  const { errorKind, dimension, reason } = data as {
    errorKind?: unknown;
    dimension?: unknown;
    reason?: unknown;
  };
  if (errorKind === 'transcript_page_too_large') {
    return reason === 'bytes' || reason === 'updates';
  }
  return errorKind === 'transcript_too_large' && dimension === 'replay';
}

/**
 * Maps a batch-continuation failure to its result member. The route keeps the
 * session-not-found check at its call site: that classifier is shared with
 * three other routes and stays with them.
 */
export function mapRestartRecoveryContinueError(
  error: unknown,
  ctx: {
    base: { workspace: string; sessionId: string };
    workspaceId: string;
    sessionId: string;
    route: string;
    runtimeUnavailable: boolean;
    daemonLog?: DaemonLogger;
  },
): Record<string, unknown> {
  const { base, workspaceId, sessionId, route, daemonLog } = ctx;
  if (error instanceof HiddenRestartRecoverySessionError) {
    return { ...base, status: 'not_continuable', code: 'hidden_session' };
  }
  if (error instanceof DaemonDrainingError) {
    return { ...base, status: 'error', code: 'daemon_draining' };
  }
  if (error instanceof SessionArchivingError) {
    return { ...base, status: 'error', code: 'session_archiving' };
  }
  if (error instanceof RequestedSessionIdAdmissionError) {
    return { ...base, status: 'error', code: error.code };
  }
  if (ctx.runtimeUnavailable) {
    return { ...base, status: 'error', code: 'workspace_runtime_unavailable' };
  }
  // The restore core fences the id for an in-flight restore or an
  // abandoned registration whose cleanup has not settled; both are
  // transient. A pending caller-supplied-id create is answered earlier
  // by the admission arm above, as session_id_conflict.
  if (error instanceof RestoreInProgressError) {
    return {
      ...base,
      status: 'error',
      code: 'restore_in_progress',
      reason: error.reason,
      retryable: true,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  }
  // `errorMessage` keeps only `message`, which is generic for ACP
  // failures; the discriminator lives in `code` and `data.errorKind`.
  const acp = error as
    | { code?: unknown; data?: { errorKind?: unknown } }
    | null
    | undefined;
  daemonLog?.error(
    errorMessage(error),
    error instanceof Error ? error : undefined,
    {
      route,
      workspaceId,
      sessionId,
      ...(typeof acp?.code === 'number' ? { code: acp.code } : {}),
      ...(typeof acp?.data?.errorKind === 'string'
        ? { errorKind: acp.data.errorKind }
        : {}),
    },
  );
  return { ...base, status: 'error', code: 'continue_failed' };
}
