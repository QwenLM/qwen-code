/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import { SessionAttachmentUploadError } from '@qwen-code/acp-bridge/sessionAttachments';
import { TrustGateError } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionSourceError } from '@qwen-code/qwen-code-core/services/session-sources.js';
import {
  InvalidSessionTranscriptCursorError,
  InvalidSessionTranscriptTurnAnchorError,
  SessionTranscriptPageTooLargeError,
  SessionTranscriptSnapshotUnavailableError,
  SessionTranscriptTooLargeError,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionWriterError } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { recordDaemonBridgeError } from '@qwen-code/qwen-code-core/telemetry/daemon-metrics.js';
import {
  emitDaemonLog,
  recordDaemonError,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import type { Response } from 'express';
import { restoreRetryAfterSeconds } from '@qwen-code/acp-bridge/sessionRestoreTimeout';
import { SessionExecutionEngineError } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import { GeneratedUiStateError } from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import {
  SessionArtifactLibraryError,
  SessionMoveError,
  SessionStorageEntryError,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { InvalidWorktreeRootError } from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  AcpChildCapacityExceededError,
  BranchWhilePromptActiveError,
  BridgeChannelQuarantinedError,
  BridgeTimeoutError,
  CancelSentinelCollisionError,
  CdWhilePromptActiveError,
  InvalidClientIdError,
  InvalidPermissionOptionError,
  InvalidRewindTargetError,
  InvalidSessionMetadataError,
  InvalidSessionScopeError,
  ManagedSessionBranchUnsupportedError,
  McpAuthenticationInProgressError,
  McpServerNotFoundError,
  McpServerRestartFailedError,
  PermissionForbiddenError,
  PermissionPolicyNotImplementedError,
  PromptQueueFullError,
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
  SessionRestoreTimeoutError,
  SessionArtifactAuthorizationError,
  SessionArchivedError,
  SessionArchivingError,
  SessionBusyError,
  SessionConflictError,
  SessionLimitExceededError,
  SessionNotArchivedError,
  SessionNotFoundError,
  SessionResetPendingError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  WorkspaceInitConflictError,
  WorkspaceInitPathEscapeError,
  WorkspaceInitRaceError,
  WorkspaceInitSymlinkError,
  WorkspaceMismatchError,
  WorkspaceDrainingError,
  TotalSessionLimitExceededError,
  SystemOverloadedError,
} from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import { workflowRequestErrorStatus } from '../workflow-errors.js';
import { mapWorkspaceSkillToggleError } from '../workspace-service/types.js';
import { sendGenerationClosedError } from '../workspace-route-runtime.js';
import {
  WorkspaceRuntimeInitializationError,
  WorkspaceRuntimeStillStartingError,
} from '../workspace-runtime-coordinator.js';
import { DaemonDrainingError } from './session-archive.js';
import { StandaloneSessionServiceError } from '../conversations/standalone-session-service.js';
import { ConversationRuntimeOwnershipError } from '../conversations/conversation-runtime-errors.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetActiveError,
  WorktreeResetInterruptedError,
  WorktreeResetInvalidStateError,
  WorktreeResetUnsupportedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import {
  WorktreeRestoreIntegrityError,
  WorktreeRestoreUnavailableError,
} from './worktree-restore-errors.js';

export type BridgeErrorContext = {
  route?: string;
  sessionId?: string;
  /**
   * The caller asserts that, on this request path, the channel-initialize
   * handshake strictly precedes every durable mutation (git branch/worktree
   * prep, committed forks, dispatched ACP requests). Only then may the
   * `init_timeout` response promise `sideEffectPossible: false`. Routes
   * that mutate before or around initialization must leave it unset so the
   * response reports an unknown outcome instead.
   */
  initPrecedesMutations?: boolean;
  [key: string]: string | number | boolean | undefined;
};

export type SendBridgeError = (
  res: Response,
  err: unknown,
  ctx?: BridgeErrorContext,
) => void;

function reportBridgeError(
  err: unknown,
  ctx: BridgeErrorContext | undefined,
  daemonLog: DaemonLogger | undefined,
): void {
  recordDaemonBridgeError(err);
  const extraContext = bridgeErrorExtraContext(ctx);
  recordDaemonError(undefined, err, {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
  });
  emitDaemonLog('Daemon bridge error.', {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
    ...extraContext,
    'error.type': err instanceof Error ? err.name : typeof err,
    'error.message': (err instanceof Error ? err.message : String(err)).slice(
      0,
      1024,
    ),
  });
  if (daemonLog) {
    daemonLog.error(
      err instanceof Error ? err.message : String(err),
      err instanceof Error ? err : undefined,
      {
        ...(ctx?.route ? { route: ctx.route } : {}),
        ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        ...extraContext,
      },
    );
    return;
  }
  const ctxParts = [
    ctx?.route,
    ctx?.sessionId ? `session=${ctx.sessionId}` : undefined,
    ...Object.entries(extraContext).map(([key, value]) => `${key}=${value}`),
  ].filter(Boolean);
  const ctxStr = ctxParts.length > 0 ? ` (${ctxParts.join(' ')})` : '';
  writeStderrLine(
    `qwen serve: bridge error${ctxStr}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
}

const SESSION_WRITER_ERROR_MESSAGES = {
  session_writer_conflict:
    'This session is already open in another Qwen process.',
  session_writer_lost: 'Write ownership for this session was lost.',
  session_transcript_changed:
    'The session transcript changed outside its active writer.',
  session_writer_unavailable: 'Session write ownership could not be verified.',
} as const;

function bridgeErrorExtraContext(
  ctx: BridgeErrorContext | undefined,
): Record<string, string | number | boolean> {
  const extra: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(ctx ?? {})) {
    if (
      key === 'route' ||
      key === 'sessionId' ||
      key === 'initPrecedesMutations' ||
      value === undefined
    ) {
      continue;
    }
    extra[key] = value;
  }
  return extra;
}

function recordExpectedBridgeError(
  err: Error,
  ctx: BridgeErrorContext | undefined,
  daemonLog: DaemonLogger | undefined,
): void {
  recordDaemonBridgeError(err);
  recordDaemonError(undefined, err, {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
  });
  emitDaemonLog('Daemon bridge request failed.', {
    ...(ctx?.route ? { 'http.route': ctx.route } : {}),
    ...(ctx?.sessionId ? { 'session.id': ctx.sessionId } : {}),
    'error.type': err.name,
    'error.message': err.message.slice(0, 1024),
  });
  daemonLog?.warn(err.message, {
    ...(ctx?.route ? { route: ctx.route } : {}),
    ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    errorType: err.name,
  });
}

export function sendPermissionVoteError(
  res: Response,
  err: unknown,
  ctx: { route: string; sessionId?: string },
  daemonLog?: DaemonLogger,
): void {
  // BkwQI: voter's `optionId` wasn't in the option set the agent
  // originally offered (e.g. forging `ProceedAlways*` when the
  // prompt's `hideAlwaysAllow` policy suppressed it). 400, not
  // 404 — the requestId IS known, but the chosen option isn't.
  if (err instanceof InvalidPermissionOptionError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_option_id',
      requestId: err.requestId,
      optionId: err.optionId,
    });
    return;
  }
  // Designated voter mismatch / `local-only` remote
  // rejection. 403 because the request is well-formed and the voter
  // was authenticated; the policy refuses their vote.
  if (err instanceof PermissionForbiddenError) {
    res.status(403).json({
      error: err.message,
      code: 'permission_forbidden',
      requestId: err.requestId,
      sessionId: err.sessionId,
      reason: err.reason,
    });
    return;
  }
  // Operator configured a permission policy whose
  // implementation has not landed in this build yet. 501 (not 500)
  // so the SDK can render "your daemon is older than your settings
  // expect; upgrade" rather than a generic Internal Server Error.
  if (err instanceof PermissionPolicyNotImplementedError) {
    res.status(501).json({
      error: err.message,
      code: 'permission_policy_not_implemented',
      policy: err.policy,
    });
    return;
  }
  // Agent declared an `allowedOptionIds` set that
  // includes the cancel-vote sentinel. This is a contract violation
  // between agent and daemon (not a client mistake), so 500 is the
  // right shape; structured `code` lets the SDK distinguish from
  // unrelated 500s.
  if (err instanceof CancelSentinelCollisionError) {
    res.status(500).json({
      error: err.message,
      code: 'cancel_sentinel_collision',
      requestId: err.requestId,
      sentinel: err.sentinel,
    });
    return;
  }
  sendBridgeError(res, err, ctx, daemonLog);
}

/**
 * Map a thrown bridge error to an HTTP response.
 *
 * `ctx` is operator-facing: route + sessionId folded into the stderr
 * log line so a bare `ECONNRESET` / `ENOMEM` stack trace is
 * attributable to a specific session and request without having to
 * timestamp-correlate against client logs. Pass via the route handlers
 * — see how they call `sendBridgeError(res, err, { route: 'POST
 * /session/:id/prompt', sessionId })`. Optional so test/dev call
 * sites that don't care about the log can omit it.
 */
export function sendBridgeError(
  res: Response,
  err: unknown,
  ctx?: BridgeErrorContext,
  daemonLog?: DaemonLogger,
): void {
  if (
    err instanceof Error &&
    'code' in err &&
    err.code === 'session_retirement_fenced'
  ) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({ code: err.code, error: err.message });
    return;
  }
  if (err instanceof SessionAttachmentUploadError) {
    if (err.status >= 500) {
      reportBridgeError(err.cause ?? err, ctx, daemonLog);
    } else {
      recordExpectedBridgeError(err, ctx, daemonLog);
    }
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.code === 'attachment_upload_store_busy'
        ? { retryable: true }
        : {}),
    });
    return;
  }
  if (err instanceof GeneratedUiStateError) {
    const status =
      err.code === 'state_unavailable'
        ? 503
        : err.code === 'state_card_limit'
          ? 409
          : 400;
    if (status >= 500) reportBridgeError(err, ctx, daemonLog);
    else recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(status).json({ error: err.message, code: err.code });
    return;
  }
  const sourceErrorKind =
    err instanceof SessionSourceError
      ? err.code
      : (err as { data?: { errorKind?: unknown } } | null)?.data?.errorKind;
  const sourceErrorStatus =
    sourceErrorKind === 'invalid_source'
      ? 400
      : sourceErrorKind === 'source_limit_reached'
        ? 409
        : sourceErrorKind === 'source_persistence_unavailable'
          ? 503
          : sourceErrorKind === 'source_attachment_not_found'
            ? 404
            : undefined;
  if (sourceErrorStatus !== undefined) {
    const sourceError =
      err instanceof Error ? err : new Error('Source operation failed');
    if (sourceErrorStatus >= 500) {
      reportBridgeError(sourceError, ctx, daemonLog);
    } else {
      recordExpectedBridgeError(sourceError, ctx, daemonLog);
    }
    res.status(sourceErrorStatus).json({
      error: err instanceof Error ? err.message : 'Source operation failed',
      code: sourceErrorKind,
    });
    return;
  }
  if (err instanceof BridgeTimeoutError && err.label === 'initialize') {
    recordExpectedBridgeError(err, ctx, daemonLog);
    if (ctx?.initPrecedesMutations === true) {
      res.set('Retry-After', '5');
      // The caller asserted initialization strictly precedes every durable
      // mutation on this path (plain session creation: the initialize
      // handshake runs before the ACP newSession request is dispatched), so
      // clients that understand the structured body can safely distinguish
      // this timeout from an ambiguous mutation outcome.
      res.status(504).json({
        error: err.message,
        code: 'init_timeout',
        errorKind: 'init_timeout',
        retryable: true,
        sideEffectPossible: false,
        phase: 'channel.initialize',
        timeoutMs: err.timeoutMs,
      });
      return;
    }
    // Mutations may precede or interleave with initialization on this path
    // (branch/worktree preparation on POST /session, committed forks on the
    // branch and side-task restore flows). Report the timeout WITHOUT the
    // safe-retry contract: no Retry-After, no retryable, and no
    // sideEffectPossible claim — the mutation outcome is unknown, and a
    // contract-trusting client must not auto-retry.
    res.status(504).json({
      error: err.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      phase: 'channel.initialize',
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof SessionRestoreTimeoutError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    // The state this 504 leaves behind is the abandoned-restore fence, which
    // outlives one full budget. A 5s hint here just buys one wasted round trip
    // before the 409 tells the client the real backoff.
    res.set('Retry-After', String(restoreRetryAfterSeconds(err.timeoutMs)));
    res.status(504).json({
      error: err.message,
      code: 'session_restore_timeout',
      errorKind: 'restore_timeout',
      retryable: true,
      sessionId: err.sessionId,
      action: err.action,
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof BridgeTimeoutError && err.label === 'newSession') {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.set('Retry-After', String(restoreRetryAfterSeconds(err.timeoutMs)));
    res.status(504).json({
      error: err.message,
      code: 'init_timeout',
      errorKind: 'init_timeout',
      retryable: true,
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (
    err instanceof BridgeTimeoutError &&
    err.label === 'guardedSetSessionModel'
  ) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(504).json({
      error: err.message,
      code: 'model_switch_timeout',
      errorKind: 'model_switch_timeout',
      timeoutMs: err.timeoutMs,
    });
    return;
  }
  if (err instanceof BridgeChannelQuarantinedError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    // Quarantine lasts until the channel drains, which is strictly longer than
    // the fence — and a fresh-id request never reaches the 409 that carries the
    // correct hint, so this header is the only backoff signal it gets.
    res.set('Retry-After', String(err.retryAfterSeconds));
    res.status(503).json({
      error: err.message,
      code: 'acp_channel_unavailable',
      errorKind: 'acp_channel_unavailable',
      retryable: true,
      reason: err.reason,
      retryAfterSeconds: err.retryAfterSeconds,
    });
    return;
  }
  if (err instanceof DaemonDrainingError) {
    res.status(503).json({
      error: err.message,
      code: err.code,
      errorKind: err.code,
    });
    return;
  }
  if (err instanceof ConversationRuntimeOwnershipError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      retryable: err.retryable,
    });
    return;
  }
  if (err instanceof StandaloneSessionServiceError) {
    const status = err.capacity
      ? 503
      : err.code === 'managed_engine_quarantined'
        ? 503
        : err.code === 'invalid_request'
          ? 400
          : err.code === 'standalone_session_not_found'
            ? 404
            : err.code === 'standalone_creation_outcome_unknown' ||
                err.code === 'standalone_creation_rolled_back' ||
                err.code === 'standalone_session_operation_failed' ||
                err.code === 'transcript_deletion_failed' ||
                err.code === 'transcript_deletion_outcome_unknown' ||
                err.code === 'working_directory_recovery_failed'
              ? 500
              : 409;
    if (status === 500) {
      const safeError = err.creationDiagnostic
        ? Object.assign(new Error(err.message), {
            name: err.name,
            code: err.code,
            stack: err.stack,
          })
        : err;
      recordExpectedBridgeError(
        safeError,
        {
          ...ctx,
          sessionId:
            ctx?.sessionId ??
            err.creationDiagnostic?.sessionId ??
            err.sessionId,
        },
        daemonLog,
      );
    }
    if (err.retryable && !err.capacity) res.set('Retry-After', '5');
    res.status(status).json({
      error: err.message,
      code: err.code,
      errorKind: err.code,
      retryable: err.retryable,
      ...(err.capacity ? { capacity: err.capacity } : {}),
      ...(err.sessionId !== undefined ? { sessionId: err.sessionId } : {}),
    });
    return;
  }
  if (sendGenerationClosedError(res, err)) return;
  if (err instanceof WorkspaceRuntimeStillStartingError) {
    reportBridgeError(err, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'runtime_still_starting',
    });
    return;
  }
  const capacityError =
    err instanceof WorkspaceRuntimeInitializationError ? err.cause : err;
  if (capacityError instanceof AcpChildCapacityExceededError) {
    recordExpectedBridgeError(capacityError, ctx, daemonLog);
    res.status(503).json({
      error: capacityError.message,
      code: capacityError.code,
      errorKind: capacityError.code,
      maxConcurrentChildren: capacityError.maxConcurrentChildren,
      committedAcpChildren: capacityError.committedAcpChildren,
    });
    return;
  }
  if (err instanceof WorkspaceRuntimeInitializationError) {
    reportBridgeError(err.cause ?? err, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'runtime_initialization_failed',
    });
    return;
  }
  if (
    err instanceof Error &&
    'code' in err &&
    (err.code === 'session_attachment_gone' ||
      err.code === 'invalid_session_attachment_reference')
  ) {
    res
      .status(err.code === 'session_attachment_gone' ? 410 : 400)
      .json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof SessionArtifactLibraryError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof SessionMoveError) {
    recordExpectedBridgeError(err, ctx, daemonLog);
    if (err.reason === 'not_found') {
      res.status(404).json({
        error: 'Session not found.',
        code: 'session_not_found',
        sessionId: err.sessionId,
      });
      return;
    }
    res.status(409).json({
      error: err.message,
      code:
        err.reason === 'target_exists' || err.reason === 'subagent_conflict'
          ? 'session_move_conflict'
          : 'session_move_unsupported',
      reason: err.reason,
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionStorageEntryError) {
    const foreign = err.reason === 'foreign_project';
    res.status(foreign ? 404 : 409).json({
      error: foreign ? 'Session not found.' : err.message,
      code: foreign ? 'session_not_found' : 'session_storage_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionWriterError) {
    res.status(err.httpStatus).json({
      error: err.message,
      code: err.errorKind,
      errorKind: err.errorKind,
    });
    return;
  }
  if (err instanceof SessionExecutionEngineError) {
    // The response names no cause, so the log keeps it: an operator must be
    // able to tell a transcript that cannot prove its owner from an owner
    // that cannot run here.
    recordExpectedBridgeError(err, ctx, daemonLog);
    res.status(409).json({
      error:
        'This session cannot be resumed with the current execution engine.',
      code: err.errorKind,
      errorKind: err.errorKind,
    });
    return;
  }
  const skillError = mapWorkspaceSkillToggleError(err);
  if (skillError) {
    res.status(404).json(skillError);
    return;
  }
  if (err instanceof InvalidSessionTranscriptCursorError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_transcript_cursor',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof InvalidSessionTranscriptTurnAnchorError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_turn_anchor',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof SessionTranscriptSnapshotUnavailableError) {
    res.status(409).json({
      error: err.message,
      code: 'transcript_snapshot_unavailable',
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof SessionTranscriptPageTooLargeError) {
    res.status(413).json({
      error: err.message,
      code: 'transcript_page_too_large',
      sessionId: err.sessionId,
      pageBytes: err.pageBytes,
      maxBytes: err.maxBytes,
    });
    return;
  }
  if (err instanceof SessionTranscriptTooLargeError) {
    res.status(413).json({
      error: err.message,
      code: 'transcript_too_large',
      sessionId: err.sessionId,
      snapshotSize: err.snapshotSize,
      maxBytes: err.maxBytes,
      ...(err.dimension !== 'snapshot' ? { dimension: err.dimension } : {}),
      ...(err.measuredBytes !== undefined
        ? { measuredBytes: err.measuredBytes }
        : {}),
      ...(err.retryable !== undefined ? { retryable: err.retryable } : {}),
    });
    return;
  }
  if (err instanceof WorkspaceDrainingError) {
    if (err.cause !== undefined) reportBridgeError(err.cause, ctx, daemonLog);
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'workspace_draining',
      workspaceCwd: err.workspaceCwd,
    });
    return;
  }
  if (err instanceof WorkspaceInitConflictError) {
    // The target file already exists with non-
    // whitespace content and the caller did not pass `force: true`.
    // Body carries the resolved path + size so SDK clients can render
    // a "file already exists; pass force: true to overwrite" prompt
    // without re-stat'ing the workspace.
    res.status(409).json({
      error: err.message,
      code: 'workspace_init_conflict',
      path: err.path,
      existingSize: err.existingSize,
    });
    return;
  }
  if (err instanceof WorkspaceInitPathEscapeError) {
    // The configured `context.fileName` resolves outside the bound
    // workspace. 400 because this is a fixable misconfiguration.
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_path_escape',
      filename: err.filename,
      boundWorkspace: err.boundWorkspace,
    });
    return;
  }
  if (err instanceof WorkspaceInitSymlinkError) {
    // Either the target file is a symlink, or a parent directory is
    // a symlink that escapes the workspace.
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_symlink',
      target: err.target,
      kind: err.kind,
    });
    return;
  }
  if (err instanceof WorkspaceInitRaceError) {
    // Race-condition: EEXIST after absence check or ENOENT after
    // content check (concurrent writer). Distinct
    // `code: 'workspace_init_race'` for dashboard classification.
    res.status(400).json({
      error: err.message,
      code: 'workspace_init_race',
      target: err.target,
      kind: err.kind,
    });
    return;
  }
  if (err instanceof McpAuthenticationInProgressError) {
    res.status(409).json({
      error: err.message,
      code: 'mcp_authentication_in_progress',
    });
    return;
  }
  if (err instanceof McpServerNotFoundError) {
    // Stable 404 for "MCP server name not in config".
    res.status(404).json({
      error: err.message,
      code: 'mcp_server_not_found',
      serverName: err.serverName,
    });
    return;
  }
  if (err instanceof McpServerRestartFailedError) {
    // 502 because the MCP server failed to come back online.
    res.status(502).json({
      error: err.message,
      code: 'mcp_server_restart_failed',
      errorKind: 'protocol_error',
      serverName: err.serverName,
      mcpStatus: err.mcpStatus,
    });
    return;
  }
  if (err instanceof BranchWhilePromptActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'branch_while_prompt_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof ManagedSessionBranchUnsupportedError) {
    res.status(409).json({
      error: err.message,
      code: 'managed_session_branch_unsupported',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof RequestedSessionIdRejectedError) {
    if (err.errorKind === 'invalid_session_id') {
      res.status(400).json({ error: err.message, code: err.errorKind });
      return;
    }
    res.status(409).json({
      error: err.message,
      code: err.errorKind,
      sessionId: err.sessionId,
      conflict: 'live',
    });
    return;
  }
  if (err instanceof CdWhilePromptActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'cd_while_prompt_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionResetPendingError) {
    // The prompt barrier the worktree-reset route arms for the superseded
    // session. 409 + the shared reset code: callers that know the reset flow
    // (Channel worker) retry the task; non-Channel callers get a bounded
    // message with no path or transfer internals.
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeSessionSupersededError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_session_superseded',
      sessionId: err.sessionId,
      replacementSessionId: err.replacementSessionId,
    });
    return;
  }
  if (err instanceof WorktreeRestoreUnavailableError) {
    res.status(409).json({
      error: err.message,
      code: err.code,
      ...(ctx?.sessionId === undefined ? {} : { sessionId: ctx.sessionId }),
    });
    return;
  }
  if (err instanceof WorktreeRestoreIntegrityError) {
    res.status(409).json({
      error: err.message,
      code: err.code,
      sessionId: err.sessionId,
      ...(err.path === undefined ? {} : { path: err.path }),
    });
    return;
  }
  if (err instanceof WorktreeMarkerMissingError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_marker_missing',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetInterruptedError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_interrupted',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetActiveError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_active',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetUnsupportedError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_unsupported',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof WorktreeResetInvalidStateError) {
    res.status(409).json({
      error: err.message,
      code: 'worktree_reset_invalid_state',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidWorktreeRootError) {
    res.status(400).json({
      error: err.message,
      code: err.code,
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    });
    return;
  }
  if (err instanceof TrustGateError) {
    // Trust-folder rejection. 403 because the workspace's trust posture
    // forbids the privileged mode.
    res.status(403).json({
      error: err.message,
      code: 'trust_gate',
      errorKind: 'auth_env_error',
    });
    return;
  }
  if (err instanceof SessionNotFoundError) {
    res
      .status(404)
      .json({ error: err.message, code: err.code, sessionId: err.sessionId });
    return;
  }
  if (err instanceof SessionArchivedError) {
    res.status(409).json({
      error: err.message,
      code: 'session_archived',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionNotArchivedError) {
    res.status(409).json({
      error: err.message,
      code: 'session_not_archived',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionConflictError) {
    res.status(409).json({
      error: err.message,
      code: 'session_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionIdCaseConflictError) {
    res.status(409).json({
      error: err.message,
      code: 'session_conflict',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof SessionArchivingError) {
    res.set('Retry-After', '5');
    res.status(409).json({
      error: err.message,
      code: 'session_archiving',
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidClientIdError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_client_id',
      sessionId: err.sessionId,
      clientId: err.clientId,
    });
    return;
  }
  if (err instanceof SessionArtifactAuthorizationError) {
    res.status(403).json({
      error: err.message,
      code: 'session_artifact_forbidden',
      sessionId: err.sessionId,
      artifactId: err.artifactId,
    });
    return;
  }
  if (err instanceof SessionShellDisabledError) {
    res.status(403).json({
      error: err.message,
      code: 'session_shell_disabled',
      errorKind: 'session_shell_disabled',
    });
    return;
  }
  if (err instanceof SessionShellClientRequiredError) {
    res.status(403).json({
      error: err.message,
      code: 'client_id_required',
      errorKind: 'client_id_required',
    });
    return;
  }
  if (err instanceof WorkspaceMismatchError) {
    // Each bridge binds to one workspace runtime; a cross-workspace POST that
    // reaches the selected bridge is rejected here.
    // 400 (not 404 — the daemon is "fine", but the client selected an
    // unregistered runtime or reached a mismatched bridge). Body includes both
    // paths so clients can refresh the registry, register the workspace, or
    // select the right runtime.
    //
    // Operator log line: unlike SessionNotFoundError (per-session
    // 404 with rich URL context), workspace_mismatch indicates an
    // orchestration / deployment drift (the workspace was not registered, or
    // runtime selection and bridge dispatch disagree).
    // Without a breadcrumb the daemon's log looks healthy while
    // every client request silently 400s. Limited to requests admitted by the
    // upstream bearer/listener policy, so probing-DoS log noise stays bounded
    // by the configured deployment boundary.
    // SECURITY: `err.requested` is derived from the request body
    // (`req.workspaceCwd` → `canonicalizeWorkspace` → here). `path.resolve`
    // + `realpathSync.native` both preserve control characters inside
    // path segments — they only normalize separators / `..` / `.` and
    // walk symlinks. A body like `{"cwd": "/legit/path\nqwen serve:
    // FAKE LOG LINE"}` would otherwise emit two valid-looking daemon
    // log lines, weaponizing line-based log shippers (Splunk / Loki /
    // journald → SIEM). `JSON.stringify` escapes control chars and
    // wraps in quotes so any injection attempt surfaces as
    // visible-as-quoted-noise rather than forged-line. `err.bound` is
    // safe (canonicalized at boot from operator-controlled
    // `--workspace` / `process.cwd()`) but quoted symmetrically for
    // readability.
    writeStderrLine(
      `qwen serve: workspace_mismatch (POST /session): ` +
        `runtime bound to ${JSON.stringify(err.bound)}, ` +
        `rejected ${JSON.stringify(err.requested)}`,
    );
    res.status(400).json({
      error: err.message,
      code: 'workspace_mismatch',
      boundWorkspace: err.bound,
      requestedWorkspace: err.requested,
    });
    return;
  }
  if (isSessionStartupConfigError(err)) {
    res.status(err.code === 'invalid_startup_config' ? 400 : 422).json({
      error: err.message,
      code: err.code,
    });
    return;
  }
  if (err instanceof InvalidSessionScopeError) {
    // Same wire shape as the route-layer 400 (`server.ts` validates
    // body['sessionScope'] before calling the bridge). A direct embed
    // / test caller bypassing the route would otherwise see a generic
    // 500 — the typed translation keeps both layers in agreement so
    // SDK clients can branch on `code` regardless of which layer
    // surfaced the rejection.
    res.status(400).json({
      error: err.message,
      code: 'invalid_session_scope',
    });
    return;
  }
  if (err instanceof InvalidSessionMetadataError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_metadata',
      field: err.field,
    });
    return;
  }
  if (err instanceof SessionLimitExceededError) {
    // 503 Service Unavailable + `Retry-After` is the canonical
    // "we'd serve you, but we're full right now" shape. The hint
    // is intentionally conservative (5s) because a session that
    // finishes a prompt frees a slot quickly under normal load;
    // a client that backs off too aggressively wastes capacity.
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'session_limit_exceeded',
      limit: err.limit,
      scope: 'workspace',
    });
    return;
  }
  if (err instanceof TotalSessionLimitExceededError) {
    const totalSessionError = err as TotalSessionLimitExceededError & {
      operation?: string;
      workspaceCwd?: string;
      sourceSessionId?: string;
    };
    daemonLog?.warn('total session admission rejected', {
      ...(ctx?.route ? { route: ctx.route } : {}),
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
      limit: totalSessionError.limit,
      scope: totalSessionError.scope,
      ...(totalSessionError.operation
        ? { operation: totalSessionError.operation }
        : {}),
      ...(totalSessionError.workspaceCwd
        ? { workspaceCwd: totalSessionError.workspaceCwd }
        : {}),
      ...(totalSessionError.sourceSessionId
        ? { sourceSessionId: totalSessionError.sourceSessionId }
        : {}),
    });
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'session_limit_exceeded',
      limit: err.limit,
      scope: err.scope,
    });
    return;
  }
  if (err instanceof SystemOverloadedError) {
    const loadError = err as SystemOverloadedError & {
      operation?: string;
      workspaceCwd?: string;
      sessionId?: string;
      sourceSessionId?: string;
    };
    const loggedSessionId = ctx?.sessionId ?? loadError.sessionId;
    daemonLog?.warn('load admission rejected', {
      ...(ctx?.route ? { route: ctx.route } : {}),
      ...(loggedSessionId ? { sessionId: loggedSessionId } : {}),
      reason: err.reason,
      loadRatio: err.loadRatio,
      eventLoopLagP99Ms: err.eventLoopLagP99Ms,
      ...(loadError.operation ? { operation: loadError.operation } : {}),
      ...(loadError.workspaceCwd
        ? { workspaceCwd: loadError.workspaceCwd }
        : {}),
      ...(loadError.sourceSessionId
        ? { sourceSessionId: loadError.sourceSessionId }
        : {}),
    });
    // Host load drains more slowly than a session slot frees, so the hint
    // is longer than the count gates' 5s.
    res.set('Retry-After', '15');
    res.status(503).json({
      error: err.message,
      code: 'system_overloaded',
      reason: err.reason,
      loadRatio: err.loadRatio,
      eventLoopLagP99Ms: err.eventLoopLagP99Ms,
    });
    return;
  }
  if (err instanceof PromptQueueFullError) {
    res.set('Retry-After', '5');
    res.status(503).json({
      error: err.message,
      code: 'prompt_queue_full',
      sessionId: err.sessionId,
      limit: err.limit,
      pendingCount: err.pendingCount,
    });
    return;
  }
  if (err instanceof RestoreInProgressError) {
    // An ordinary in-flight restore matches `SessionLimitExceededError`'s 5s
    // hint (above). A fence left behind by a timed-out restore carries a much
    // longer hint from the bridge, because the late ACP request has to settle
    // before the id frees up — a 5s cadence there is a tight loop against a
    // 409 the client cannot clear. `reason` lets clients tell the two apart.
    res.set('Retry-After', String(err.retryAfterSeconds));
    res.status(409).json({
      error: err.message,
      code: 'restore_in_progress',
      reason: err.reason,
      retryable: true,
      sessionId: err.sessionId,
      activeAction: err.activeAction,
      requestedAction: err.requestedAction,
    });
    return;
  }
  if (err instanceof SessionBusyError) {
    res.set('Retry-After', '5');
    res.status(409).json({
      error: err.message,
      code: 'session_busy',
      errorKind: 'session_busy',
      retryable: true,
      sessionId: err.sessionId,
    });
    return;
  }
  if (err instanceof InvalidRewindTargetError) {
    res.status(400).json({
      error: err.message,
      code: 'invalid_rewind_target',
      sessionId: err.sessionId,
    });
    return;
  }
  // Errors from the ACP child with `data.errorKind` carry structured
  // error semantics. Map known kinds to stable HTTP status codes.
  if (err && typeof err === 'object') {
    const data = (err as { data?: unknown }).data;
    if (data && typeof data === 'object') {
      const kind = (data as { errorKind?: unknown }).errorKind;
      if (kind === 'invalid_mod_row') {
        res.status(400).json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'auth_type_enforced') {
        res.status(403).json({ error: errorMessage(err), code: kind });
        return;
      }
      const workflowStatus = workflowRequestErrorStatus(kind);
      if (workflowStatus !== undefined) {
        res.status(workflowStatus).json({
          error: errorMessage(err),
          code: kind,
        });
        return;
      }
      if (kind === 'session_history_context_unavailable') {
        res.status(503).json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'message_deletion_context_unavailable') {
        res.status(503).json({
          error: errorMessage(err),
          code: kind,
          persisted: true,
          deletedGroupIds: (data as { deletedGroupIds?: unknown })
            .deletedGroupIds,
          deletedPromptIds: (data as { deletedPromptIds?: unknown })
            .deletedPromptIds,
        });
        return;
      }
      if (
        kind === 'message_groups_conflict' ||
        kind === 'message_history_invalid' ||
        kind === 'invalid_message_groups' ||
        kind === 'session_message_deletion_unsupported'
      ) {
        res
          .status(
            kind === 'message_groups_conflict' ||
              kind === 'message_history_invalid'
              ? 409
              : kind === 'invalid_message_groups'
                ? 400
                : 422,
          )
          .json({ error: errorMessage(err), code: kind });
        return;
      }
      if (kind === 'session_busy') {
        res.set('Retry-After', '5');
        res.status(409).json({
          error: 'The session is busy.',
          code: kind,
          errorKind: kind,
          retryable: true,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (kind === 'model_route_changed') {
        res.status(409).json({
          error: errorMessage(err),
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (
        kind === 'working_directory_missing' ||
        kind === 'working_directory_compromised'
      ) {
        const retryable = kind === 'working_directory_missing';
        if (retryable) res.set('Retry-After', '5');
        res.status(409).json({
          error:
            kind === 'working_directory_missing'
              ? 'The standalone working directory is missing.'
              : 'The standalone working directory identity is compromised.',
          code: kind,
          errorKind: kind,
          retryable,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (
        kind === 'session_writer_conflict' ||
        kind === 'session_writer_lost' ||
        kind === 'session_transcript_changed'
      ) {
        res.status(409).json({
          error: SESSION_WRITER_ERROR_MESSAGES[kind],
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_writer_unavailable') {
        res.status(503).json({
          error: SESSION_WRITER_ERROR_MESSAGES[kind],
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'managed_engine_quarantined') {
        // A temporary refusal while a Runtime worker's stop is unproven:
        // the reason travels in the message, and 503 says "retry later",
        // never the resume-conflict 409 the engine selector's errors take.
        recordExpectedBridgeError(
          err instanceof Error ? err : new Error(errorMessage(err)),
          ctx,
          daemonLog,
        );
        res.status(503).json({
          error: errorMessage(err),
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_execution_engine_unavailable') {
        recordExpectedBridgeError(
          err instanceof Error ? err : new Error(errorMessage(err)),
          ctx,
          daemonLog,
        );
        res.status(409).json({
          error:
            'This session cannot be resumed with the current execution engine.',
          code: kind,
          errorKind: kind,
        });
        return;
      }
      if (kind === 'untrusted_workspace') {
        res.status(403).json({
          error: errorMessage(err),
          code: kind,
        });
        return;
      }
      if (
        kind === 'goal_conflict' ||
        kind === 'goal_invalid_transition' ||
        kind === 'goal_persist_failed'
      ) {
        const d = data as { current?: unknown };
        res.status(kind === 'goal_persist_failed' ? 500 : 409).json({
          error: errorMessage(err),
          code: kind,
          ...(d.current !== undefined ? { current: d.current } : {}),
        });
        return;
      }
      if (kind === 'branch_point_invalid') {
        res.status(409).json({
          error: errorMessage(err),
          code: 'branch_point_invalid',
          errorKind: kind,
        });
        return;
      }
      if (kind === 'session_not_found') {
        res.status(404).json({
          error: errorMessage(err),
          code: kind,
          errorKind: kind,
          ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
        });
        return;
      }
      if (kind === 'mcp_budget_would_exceed') {
        const d = data as { serverName?: string };
        res.status(409).json({
          error: errorMessage(err),
          code: 'mcp_budget_would_exceed',
          serverName: d.serverName,
        });
        return;
      }
      if (kind === 'mcp_server_spawn_failed') {
        const d = data as {
          errorKind: string;
          serverName?: string;
          exitCode?: number | null;
          stderr?: string;
          timeout?: boolean;
        };
        res.status(502).json({
          error: errorMessage(err),
          code: 'mcp_server_spawn_failed',
          serverName: d.serverName,
          exitCode: d.exitCode,
          stderr: d.stderr,
          ...(d.timeout !== undefined ? { timeout: d.timeout } : {}),
        });
        return;
      }
      if (kind === 'invalid_config') {
        const d = data as { serverName?: string; reason?: string };
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_config',
          serverName: d.serverName,
          reason: d.reason,
        });
        return;
      }
      if (kind === 'acp_channel_unavailable') {
        res.status(503).json({
          error: errorMessage(err),
          code: 'acp_channel_unavailable',
        });
        return;
      }
      if (kind === 'restrictive_sandbox') {
        res.status(403).json({
          error: errorMessage(err),
          code: 'restrictive_sandbox',
        });
        return;
      }
      if (
        kind === 'directory_not_found' ||
        (kind === 'containment_violation' &&
          ctx?.route === 'POST /session/:id/cd')
      ) {
        const d = data as { path?: string };
        res.status(400).json({
          error: errorMessage(err),
          code: kind,
          path: d.path,
        });
        return;
      }
      if (kind === 'directory_not_trusted') {
        const d = data as { path?: string };
        res.status(403).json({
          error: errorMessage(err),
          code: 'directory_not_trusted',
          path: d.path,
        });
        return;
      }
      // An operation this session does not offer, such as a directory change
      // in an SSH workspace or a Managed session.
      if (kind === 'unsupported_operation') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'unsupported_operation',
        });
        return;
      }
      if (kind === 'invalid_transcript_cursor') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_transcript_cursor',
        });
        return;
      }
      if (kind === 'invalid_transcript_limit') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_transcript_limit',
        });
        return;
      }
      if (kind === 'invalid_turn_anchor') {
        res.status(400).json({
          error: errorMessage(err),
          code: 'invalid_turn_anchor',
        });
        return;
      }
      if (kind === 'transcript_snapshot_unavailable') {
        const d = data as { sessionId?: string };
        res.status(409).json({
          error: errorMessage(err),
          code: 'transcript_snapshot_unavailable',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        });
        return;
      }
      if (kind === 'transcript_too_large') {
        const d = data as {
          sessionId?: string;
          snapshotSize?: number;
          maxBytes?: number;
          dimension?: string;
          measuredBytes?: number;
          retryable?: boolean;
        };
        res.status(413).json({
          error: errorMessage(err),
          code: 'transcript_too_large',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
          ...(typeof d.snapshotSize === 'number'
            ? { snapshotSize: d.snapshotSize }
            : {}),
          ...(typeof d.maxBytes === 'number' ? { maxBytes: d.maxBytes } : {}),
          ...(typeof d.dimension === 'string' && d.dimension !== 'snapshot'
            ? { dimension: d.dimension }
            : {}),
          ...(typeof d.measuredBytes === 'number'
            ? { measuredBytes: d.measuredBytes }
            : {}),
          ...(typeof d.retryable === 'boolean'
            ? { retryable: d.retryable }
            : {}),
        });
        return;
      }
      if (kind === 'transcript_page_too_large') {
        const d = data as {
          sessionId?: string;
          pageBytes?: number;
          maxBytes?: number;
        };
        res.status(413).json({
          error: errorMessage(err),
          code: 'transcript_page_too_large',
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
          ...(typeof d.pageBytes === 'number'
            ? { pageBytes: d.pageBytes }
            : {}),
          ...(typeof d.maxBytes === 'number' ? { maxBytes: d.maxBytes } : {}),
        });
        return;
      }
      if (
        kind === 'mcp_app_call_duplicate' ||
        kind === 'mcp_app_resource_unavailable' ||
        kind === 'mcp_app_tool_unavailable'
      ) {
        const status =
          kind === 'mcp_app_call_duplicate'
            ? 409
            : kind === 'mcp_app_resource_unavailable'
              ? 404
              : 403;
        res.status(status).json({ error: errorMessage(err), code: kind });
        return;
      }
    }
  }
  if (sendAcpMethodNotFoundError(res, err, ctx, daemonLog)) return;
  // 5xx is the kind of error operators need to see in their daemon log
  // — bridge ENOMEM, agent stack trace, unexpected throw, etc. Without
  // logging here every 500 disappears once the caller consumes the
  // response body. When `daemonLog` is provided, route through the
  // structured daemon logger (which tees to stderr + log file). When
  // absent (tests, direct embeds), fall back to the legacy stderr-only
  // `writeStderrLine` path.
  reportBridgeError(err, ctx, daemonLog);
  res.status(500).json(errorPayload(err));
}

const ACP_METHOD_NOT_FOUND_CODE = -32601;

function findAcpMethodNotFoundObject(
  err: unknown,
): { message?: unknown; data?: unknown } | undefined {
  let current: unknown = err;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      code?: unknown;
      message?: unknown;
      data?: unknown;
      cause?: unknown;
    };
    if (record.code === ACP_METHOD_NOT_FOUND_CODE) {
      return record;
    }
    if (current instanceof Error && current.constructor !== Error) {
      return undefined;
    }
    current = record.cause;
  }
  return undefined;
}

export function isAcpMethodNotFoundError(err: unknown): boolean {
  return findAcpMethodNotFoundObject(err) !== undefined;
}

export function extractAcpMethodNotFoundMethod(
  err: unknown,
): string | undefined {
  const found = findAcpMethodNotFoundObject(err);
  if (!found) return undefined;
  if (found.data && typeof found.data === 'object') {
    const method = (found.data as { method?: unknown }).method;
    if (typeof method === 'string' && method.length > 0) return method;
  }
  return undefined;
}

export function acpMethodNotFoundPayload(err: unknown): {
  error: string;
  code: 'not_implemented';
  errorKind: 'not_implemented';
  method?: string;
} {
  const method = extractAcpMethodNotFoundMethod(err);
  return {
    error: method
      ? `ACP method "${method}" is not supported by this engine.`
      : 'This operation is not supported by the current ACP engine.',
    code: 'not_implemented',
    errorKind: 'not_implemented',
    ...(method ? { method } : {}),
  };
}

export function sendAcpMethodNotFoundError(
  res: Response,
  err: unknown,
  ctx?: BridgeErrorContext,
  daemonLog?: DaemonLogger,
): boolean {
  if (!isAcpMethodNotFoundError(err)) return false;
  const payload = acpMethodNotFoundPayload(err);
  recordExpectedBridgeError(
    err instanceof Error ? err : new Error(payload.error),
    ctx,
    daemonLog,
  );
  res.status(501).json(payload);
  return true;
}

export async function fallbackOnAcpMethodNotFound<T>(
  run: () => Promise<T>,
  fallback: () => T | Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isAcpMethodNotFoundError(err)) return await fallback();
    throw err;
  }
}

/**
 * Coerce an arbitrary thrown value to a useful string. Plain `String(err)`
 * yields `[object Object]` for JSON-RPC-shaped errors (`{code, message,
 * data}`) which are exactly what the ACP SDK forwards from the agent. Try
 * the `message` field first, fall back to JSON-stringify, then `String`.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const maybe = (err as { message?: unknown }).message;
    if (typeof maybe === 'string' && maybe.length > 0) return maybe;
    try {
      return JSON.stringify(err);
    } catch {
      /* fall through */
    }
  }
  return String(err);
}

/**
 * Build the JSON body for a 5xx response. The ACP SDK forwards
 * JSON-RPC-shaped errors like `{code: -32000, message: "Internal error",
 * data: {reason: "model quota exceeded"}}` — discarding `code`/`data`
 * collapses every distinct failure (quota / rate-limit / auth /
 * crash) to the same opaque `"Internal error"` string at the client.
 * Forward both fields so callers can triage from response body alone.
 * `error` stays as the human-readable string for backward compatibility
 * with clients that only consumed `error` in the original shape.
 *
 * BSA0G acknowledged: forwarding `data` verbatim leaks per-error
 * detail (file paths in upstream tool failures, partial API response
 * snippets, etc.) to every authenticated SSE subscriber that
 * observes 5xx responses. In Stage 1's single-user / small-team
 * trust model (every authenticated client is the same human or
 * collaborators they trust) this is acceptable — and the triage
 * value of the rich error is high. Stage 2 multi-tenant deployments
 * will need an opt-in `--redact-errors` flag (or per-deployment
 * policy hook) that strips `data` and replaces it with an
 * error-class identifier.
 */
function errorPayload(err: unknown): {
  error: string;
  code?: unknown;
  data?: unknown;
} {
  const out: { error: string; code?: unknown; data?: unknown } = {
    error: errorMessage(err),
  };
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if ('code' in obj) out.code = obj['code'];
    if ('data' in obj) out.data = obj['data'];
  }
  return out;
}
