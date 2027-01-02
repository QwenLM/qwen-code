/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Centralized error taxonomy for ACP bridge operations.
 *
 * Each class is a structurally-distinct subclass of `Error` that the
 * HTTP route layer (and embedded callers) can `instanceof`-branch on
 * to map to a specific status code without text-matching the message.
 * The fields on each class (`sessionId`, `bound`/`requested`, `limit`,
 * etc.) are the structured payload that `sendBridgeError` surfaces in
 * the JSON body, so SDK consumers can render typed prompts (e.g.
 * "session limit reached, retry after N seconds") without parsing
 * free-form text.
 *
 *
 * The bridge package owns the error contract directly. The
 * 7 error classes server.ts imports + 1 each from workspace-agents.ts
 * and workspace-memory.ts continue to resolve through the
 * httpAcpBridge.ts re-export shim.
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { MAX_WORKSPACE_PATH_LENGTH } from './utils/workspacePaths.js';

export const NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE =
  'Not currently generating' as const;

export interface AcpChildCapacity {
  code: 'acp_child_capacity_exhausted';
  maxConcurrentChildren: number;
  committedAcpChildren: number;
}

export class AcpChildCapacityExceededError
  extends Error
  implements AcpChildCapacity
{
  override readonly name = 'AcpChildCapacityExceededError';
  readonly code = 'acp_child_capacity_exhausted' as const;

  constructor(
    readonly maxConcurrentChildren: number,
    readonly committedAcpChildren: number,
  ) {
    super(
      'The service has reached its concurrent process limit. Try again later or cancel this operation.',
    );
  }
}

export class StandaloneSessionSpawnError extends Error {
  override readonly name = 'StandaloneSessionSpawnError';

  constructor(
    readonly dispatched: boolean,
    cause: unknown,
  ) {
    super('Daemon-owned standalone session creation failed', { cause });
  }
}

/**
 * ACP idle-cancel compatibility contract.
 *
 * The current CLI agent throws `NOT_CURRENTLY_GENERATING_CANCEL_MESSAGE`
 * when a client sends `cancel` while no prompt is active. Older ACP
 * surfaces may wrap that text in either `message` or `data.details`.
 * Treat harmless wording extensions such as
 * "Not currently generating (session idle)" as the same no-op cancel,
 * but keep this matcher narrow so unrelated cancel failures still
 * propagate to callers.
 */
export function isNotCurrentlyGeneratingCancelError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { message?: unknown; data?: unknown };
  if (isNotCurrentlyGeneratingText(maybe.message)) return true;
  if (!maybe.data || typeof maybe.data !== 'object') return false;
  return isNotCurrentlyGeneratingText(
    (maybe.data as { details?: unknown }).details,
  );
}

function isNotCurrentlyGeneratingText(value: unknown): boolean {
  return (
    typeof value === 'string' && /\bnot currently generating\b/i.test(value)
  );
}

export class SessionNotFoundError extends Error {
  readonly sessionId: string;
  readonly code: 'session_not_found' | 'session_closing';
  constructor(
    sessionId: string,
    extra?: string,
    code: 'session_not_found' | 'session_closing' = 'session_not_found',
  ) {
    super(`No session with id "${sessionId}"` + (extra ? `. ${extra}` : ''));
    this.name = 'SessionNotFoundError';
    this.sessionId = sessionId;
    this.code = code;
  }
}

/**
 * A caller-supplied session ID that a paired Bridge rejects before dispatch.
 * Direct ACP callers still see invalid params (-32602); hosts map `errorKind`
 * to 400 `invalid_session_id` or 409 `session_id_conflict`. An invalid ID is
 * not echoed back.
 */
export class RequestedSessionIdRejectedError extends RequestError {
  override readonly name = 'RequestedSessionIdRejectedError';

  constructor(
    readonly errorKind: 'invalid_session_id' | 'session_id_conflict',
    readonly sessionId?: string,
  ) {
    super(
      -32602,
      errorKind === 'invalid_session_id'
        ? 'Invalid params: Requested session ID is invalid'
        : `Invalid params: Session ${sessionId} is already live`,
      errorKind === 'invalid_session_id'
        ? { errorKind }
        : { errorKind, sessionId },
    );
  }
}

/** Managed sessions cannot be branched or forked into side tasks. */
export class ManagedSessionBranchUnsupportedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session ${sessionId} runs on the Managed execution engine, which does not support branching`,
    );
    this.name = 'ManagedSessionBranchUnsupportedError';
    this.sessionId = sessionId;
  }
}

export class SessionArchivedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session "${sessionId}" is archived. Unarchive it before loading.`);
    this.name = 'SessionArchivedError';
    this.sessionId = sessionId;
  }
}

// Used by daemon archived-export routes; ACP itself does not throw this error.
export class SessionNotArchivedError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" is active. Archive it before exporting from archived storage.`,
    );
    this.name = 'SessionNotArchivedError';
    this.sessionId = sessionId;
  }
}

export class SessionConflictError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" exists in both active and archived directories. ` +
        `Delete the session with POST /sessions/delete before loading.`,
    );
    this.name = 'SessionConflictError';
    this.sessionId = sessionId;
  }
}

export class SessionArchivingError extends Error {
  readonly sessionId: string;
  readonly lockKind: 'exclusive' | 'shared';

  constructor(
    sessionId: string,
    lockKind: 'exclusive' | 'shared' = 'exclusive',
  ) {
    super(
      `Session "${sessionId}" is being archived or unarchived; retry later.`,
    );
    this.name = 'SessionArchivingError';
    this.sessionId = sessionId;
    this.lockKind = lockKind;
  }
}

/**
 * Why a restore of this id is fenced.
 *
 * `restore_in_progress` is the ordinary case: a restore is running and the
 * caller can retry shortly. `awaiting_abandoned_cleanup` means the public
 * caller already received a timeout or registration failure, but registration
 * or cleanup has not settled yet. Its conservative backoff is not an estimate
 * of when cleanup will complete.
 */
export type RestoreInProgressReason =
  | 'restore_in_progress'
  | 'awaiting_abandoned_cleanup';

/** Fallback retry hint, in seconds, for an ordinary in-flight restore. */
export const RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS = 5;

/**
 * A session-id registration operation. `requestedAction` is the caller's
 * operation; `activeAction` is the operation that already owns the id.
 * `spawn` means a fresh `POST /session` carrying a caller-supplied id.
 */
export type RestoreBlockedAction = 'load' | 'resume' | 'spawn';

export class RestoreInProgressError extends Error {
  readonly sessionId: string;
  readonly activeAction: RestoreBlockedAction;
  readonly requestedAction: RestoreBlockedAction;
  readonly reason: RestoreInProgressReason;
  readonly retryAfterSeconds: number;

  constructor(
    sessionId: string,
    activeAction: RestoreBlockedAction,
    requestedAction: RestoreBlockedAction,
    opts?: {
      reason?: RestoreInProgressReason;
      retryAfterSeconds?: number;
    },
  ) {
    const reason = opts?.reason ?? 'restore_in_progress';
    const retryTarget =
      requestedAction === 'spawn' ? 'the spawn' : `session/${requestedAction}`;
    const activeTarget =
      activeAction === 'spawn'
        ? 'a caller-supplied-id spawn'
        : `session/${activeAction}`;
    super(
      reason === 'awaiting_abandoned_cleanup'
        ? `Session "${sessionId}" has an abandoned registration from ${activeTarget} whose cleanup has not settled yet; retry ${retryTarget} once cleanup completes`
        : activeAction === 'spawn'
          ? `Session "${sessionId}" is already being registered by ${activeTarget}; retry ${retryTarget} after it completes`
          : `Session "${sessionId}" is already being restored via ${activeTarget}; retry ${retryTarget} after it completes`,
    );
    this.name = 'RestoreInProgressError';
    this.sessionId = sessionId;
    this.activeAction = activeAction;
    this.requestedAction = requestedAction;
    this.reason = reason;
    this.retryAfterSeconds =
      opts?.retryAfterSeconds ?? RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS;
  }
}

/**
 * Thrown by `spawnOrAttach` when `req.sessionScope` is set to a value
 * outside the `'single' | 'thread'` enum. The HTTP route validates the
 * body field at the boundary first (so HTTP callers get a typed
 * `400 invalid_session_scope` before ever reaching the bridge); this
 * class exists for direct callers — tests, embeds, future entry points
 * — and so the route's catch-block can translate it back to the same
 * 400 shape rather than the generic 500 every other thrown `Error`
 * collapses to. Distinct type so routes can branch without
 * text-matching the message.
 */
export class InvalidSessionScopeError extends Error {
  readonly sessionScope: unknown;
  constructor(sessionScope: unknown) {
    super(
      `Invalid sessionScope: ${JSON.stringify(sessionScope)}. ` +
        `Expected 'single' or 'thread'.`,
    );
    this.name = 'InvalidSessionScopeError';
    this.sessionScope = sessionScope;
  }
}

/**
 * Thrown by `spawnOrAttach` when a fresh-spawn would push `sessionCount`
 * past `BridgeOptions.maxSessions`. The HTTP route maps this to 503
 * with a `Retry-After` hint. Attaches (same workspace under `single`
 * scope) never trip this — only NEW children. Distinct error type so
 * routes can branch without text-matching.
 */
export class SessionLimitExceededError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Session limit reached (${limit})`);
    this.name = 'SessionLimitExceededError';
    this.limit = limit;
  }
}

export class TotalSessionLimitExceededError extends Error {
  readonly limit: number;
  readonly scope = 'total' as const;
  constructor(limit: number) {
    super(`Total session limit reached (${limit})`);
    this.name = 'TotalSessionLimitExceededError';
    this.limit = limit;
  }
}

/**
 * Thrown by the daemon's fresh-session admission when its load monitor
 * reports sustained host saturation or daemon event-loop starvation. The
 * HTTP route maps this to 503 with a `Retry-After` hint. Only NEW children
 * are refused — live sessions and the control plane stay open. Distinct
 * error type so routes can branch without text-matching.
 */
export class SystemOverloadedError extends Error {
  readonly reason: 'cpu_load' | 'event_loop_lag' | 'observation_gap';
  readonly loadRatio: number;
  readonly eventLoopLagP99Ms: number;
  constructor(
    reason: 'cpu_load' | 'event_loop_lag' | 'observation_gap',
    loadRatio: number,
    eventLoopLagP99Ms: number,
    loadReadable?: boolean,
  ) {
    super(
      `System overloaded (${reason}: load ratio ` +
        `${loadReadable === false ? 'n/a' : loadRatio.toFixed(2)}, ` +
        `event-loop p99 ${Math.round(eventLoopLagP99Ms)} ms); ` +
        'new sessions are paused until load subsides',
    );
    this.name = 'SystemOverloadedError';
    this.reason = reason;
    this.loadRatio = loadRatio;
    this.eventLoopLagP99Ms = eventLoopLagP99Ms;
  }
}

/**
 * Thrown by `sendPrompt` when a session already has too many accepted
 * prompts waiting or running. The REST route maps this to 503 with
 * `Retry-After`; SDK clients can retry after observing a turn completion.
 * The TypeScript SDK maps the same `prompt_queue_full` wire condition to
 * `DaemonPendingPromptLimitError`.
 */
export class PromptQueueFullError extends Error {
  readonly limit: number;
  readonly pendingCount: number;
  readonly sessionId: string;

  constructor(limit: number, pendingCount: number, sessionId: string) {
    super(
      `Prompt queue full for session "${sessionId}" ` +
        `(${pendingCount}/${limit} pending)`,
    );
    this.name = 'PromptQueueFullError';
    this.limit = limit;
    this.pendingCount = pendingCount;
    this.sessionId = sessionId;
  }
}

/**
 * Rejected by `sendPrompt` when an accepted prompt exceeds its wallclock
 * deadline (`BridgeClientRequestContext.deadlineMs`). The bridge publishes a
 * `turn_error{code:'prompt_deadline_exceeded'}` terminal, releases the FIFO,
 * and best-effort cancels the agent — the agent may still be executing.
 * Exported so tests and routes can match on the class identity.
 */
export class PromptDeadlineExceededError extends Error {
  readonly deadlineMs: number;
  constructor(deadlineMs: number) {
    super(`prompt exceeded the ${deadlineMs}ms deadline`);
    this.name = 'PromptDeadlineExceededError';
    this.deadlineMs = deadlineMs;
  }
}

/**
 * Thrown by `spawnOrAttach` when the requested `workspaceCwd` doesn't
 * canonicalize to the bridge's bound workspace. Every bridge instance is bound
 * to exactly one runtime; a multi-workspace daemon selects a bridge before
 * dispatch. Cross-workspace requests that reach this boundary are rejected.
 * The server route translates this to a 400 response with
 * `code: 'workspace_mismatch'`
 * and both paths in the body so clients can refresh the workspace catalog,
 * register the requested workspace, or route to the correct runtime.
 */
export class WorkspaceMismatchError extends Error {
  readonly bound: string;
  readonly requested: string;
  constructor(bound: string, requested: string) {
    // Truncate `requested` to PATH_MAX so a malicious or buggy client
    // can't amplify a multi-MB `cwd` body through this error.
    const safeRequested =
      requested.length > MAX_WORKSPACE_PATH_LENGTH
        ? `${requested.slice(0, MAX_WORKSPACE_PATH_LENGTH)}…[truncated]`
        : requested;
    super(
      `Workspace mismatch: runtime is bound to "${bound}" but ` +
        `request asked for "${safeRequested}". Select a registered ` +
        `runtime for "${safeRequested}" or register it before retrying; ` +
        `this bridge will not fall back to the primary workspace.`,
    );
    this.name = 'WorkspaceMismatchError';
    this.bound = bound;
    this.requested = safeRequested;
  }
}

/**
 * Thrown when an HTTP caller echoes a client id that this daemon did not
 * issue for the addressed live session. Create/attach calls may receive a
 * fresh id instead; state-changing session routes reject unknown ids so
 * originator metadata stays daemon-stamped rather than caller-asserted.
 */
export class InvalidClientIdError extends Error {
  readonly sessionId: string;
  readonly clientId: string;
  constructor(sessionId: string, clientId: string) {
    super(`Client id "${clientId}" is not registered for session ${sessionId}`);
    this.name = 'InvalidClientIdError';
    this.sessionId = sessionId;
    this.clientId = clientId;
  }
}

/**
 * Thrown when a direct daemon shell command is attempted without the operator
 * explicitly enabling the high-risk session shell surface.
 */
export class SessionShellDisabledError extends Error {
  constructor() {
    super('Direct session shell is disabled for this daemon');
    this.name = 'SessionShellDisabledError';
  }
}

/**
 * Thrown when a direct daemon shell command has no client id bound to the
 * addressed session. Deployment policy authorizes the caller to the daemon;
 * this error means the caller has not proven ownership of the session.
 */
export class SessionShellClientRequiredError extends Error {
  constructor() {
    super('Direct session shell requires a session-bound client id');
    this.name = 'SessionShellClientRequiredError';
  }
}

/**
 * Thrown by `bridge.respondToPermission` when the voter's
 * `optionId` isn't in the set of options the agent originally
 * offered. Server route catches this and returns 400 (distinct from
 * 404 unknown-requestId).
 */
export class InvalidPermissionOptionError extends Error {
  readonly requestId: string;
  readonly optionId: string;
  constructor(requestId: string, optionId: string) {
    super(
      `Permission ${requestId}: optionId "${optionId}" is not in the ` +
        `set of options the agent offered.`,
    );
    this.name = 'InvalidPermissionOptionError';
    this.requestId = requestId;
    this.optionId = optionId;
  }
}

export class InvalidSessionMetadataError extends Error {
  readonly field: string;
  constructor(field: string, reason: string) {
    super(`Invalid session metadata: ${field} ${reason}`);
    this.name = 'InvalidSessionMetadataError';
    this.field = field;
  }
}

/**
 * Typed error for unimplemented permission policies. Thrown by `MultiClientPermissionMediator.vote` when the
 * active policy is wired into the schema/registry but the mediator
 * implementation has not been built yet.
 *
 * **Currently unreachable in production** — the current code implements
 * all 4 policies in the frozen `PermissionPolicy` union. The class +
 * route-level 501 mapping in `server.ts:sendPermissionVoteError` are
 * RETAINED as forward-compat infrastructure: when a future PR adds a
 * 5th policy literal to `PermissionPolicy` and lands its mediator
 * implementation across multiple commits, the intermediate-build
 * stub can throw this typed error and the operator gets a clean 501
 * instead of a generic 500.
 *
 * Routes map this to HTTP 501 with a structured body so SDK clients
 * can render "your daemon is older than your settings expect;
 * upgrade".
 */
export class PermissionPolicyNotImplementedError extends Error {
  readonly policy: string;
  constructor(policy: string) {
    super(
      `Permission policy "${policy}" is declared in the contract but ` +
        'not yet implemented in this daemon build.',
    );
    this.name = 'PermissionPolicyNotImplementedError';
    this.policy = policy;
  }
}

/**
 * Collision defense. Thrown by `MultiClientPermissionMediator.request`
 * when an agent-declared `allowedOptionIds` set contains the
 * cancel-vote sentinel string. The bridge maps voter cancel intent
 * to that exact `optionId`; if the agent legitimately uses it as
 * an option label, the mediator can no longer disambiguate. We
 * fail loudly at request issue time so the operator sees a clear
 * misconfiguration rather than the silent "voter approval was
 * treated as cancel" semantic flip.
 *
 * Routes map this to HTTP 500 — it represents a contract violation
 * between agent and daemon, not a client mistake.
 */
export class CancelSentinelCollisionError extends Error {
  readonly requestId: string;
  readonly sentinel: string;
  constructor(requestId: string, sentinel: string) {
    super(
      `Permission ${requestId}: agent-declared optionId set contains ` +
        `the cancel-vote sentinel "${sentinel}", which would prevent ` +
        'the daemon from disambiguating cancel intent from a real vote.',
    );
    this.name = 'CancelSentinelCollisionError';
    this.requestId = requestId;
    this.sentinel = sentinel;
  }
}

/**
 * Permission forbidden error. Thrown by `bridge.respondToSessionPermission` /
 * `bridge.respondToPermission` when the active permission policy
 * rejects the vote (designated voter mismatch, or remote vote under
 * `local-only`). The bridge converts the mediator's
 * `PermissionVoteOutcome { kind: 'forbidden', reason: ... }` into
 * this typed error so the route layer can map to HTTP 403 without
 * pattern-matching on the error message.
 *
 * `reason` is forwarded verbatim from the mediator's outcome so SDK
 * clients can render a precise UI ("you weren't designated to
 * approve" vs "this daemon only accepts loopback approvals").
 */
export class PermissionForbiddenError extends Error {
  readonly requestId: string;
  readonly sessionId: string;
  readonly reason: 'designated_mismatch' | 'remote_not_allowed';
  constructor(
    requestId: string,
    sessionId: string,
    reason: 'designated_mismatch' | 'remote_not_allowed',
  ) {
    super(
      `Permission ${requestId} on session ${sessionId}: ` +
        `vote rejected by policy (${reason}).`,
    );
    this.name = 'PermissionForbiddenError';
    this.requestId = requestId;
    this.sessionId = sessionId;
    this.reason = reason;
  }
}

/**
 * Workspace init conflict. Thrown by `initWorkspace` when the target file
 * already exists with non-whitespace content and the caller did not
 * pass `force: true`. Translated to HTTP 409 by the route. The
 * `path` and `existingSize` fields let SDK clients render a clear
 * "file already exists; pass `force: true` to overwrite" prompt
 * without re-stat'ing the workspace.
 */
export class WorkspaceInitConflictError extends Error {
  readonly path: string;
  readonly existingSize: number;
  constructor(path: string, existingSize: number) {
    super(
      `Workspace file ${path} already exists ` +
        `(${existingSize} bytes); pass {force: true} to overwrite.`,
    );
    this.name = 'WorkspaceInitConflictError';
    this.path = path;
    this.existingSize = existingSize;
  }
}

/**
 * Path escape guard. Thrown by `initWorkspace` when
 * the configured `context.fileName` resolves outside the bound
 * workspace via path arithmetic (e.g. `../outside.md`). Translated
 * to HTTP 400 by the route — distinguishable from a generic 500 so
 * an operator sees "your workspace config is wrong" rather than
 * "the daemon is broken." The `filename` and `boundWorkspace`
 * fields let clients display a precise diagnostic.
 */
export class WorkspaceInitPathEscapeError extends Error {
  readonly filename: string;
  readonly boundWorkspace: string;
  constructor(filename: string, boundWorkspace: string) {
    super(
      `Configured workspace context filename ${JSON.stringify(filename)} ` +
        `resolves outside the bound workspace ${JSON.stringify(boundWorkspace)}. ` +
        `Refusing to write.`,
    );
    this.name = 'WorkspaceInitPathEscapeError';
    this.filename = filename;
    this.boundWorkspace = boundWorkspace;
  }
}

/**
 * Path escape guard. Thrown by `initWorkspace` when
 * the target file is itself a symlink, OR when the parent path
 * canonicalizes (via `realpath`) outside the bound workspace.
 * Translated to HTTP 400 by the route — same operator-clarity
 * rationale as `WorkspaceInitPathEscapeError`. `target` is the
 * resolved path the bridge attempted, `kind` distinguishes the two
 * symlink scenarios for diagnostics.
 */
export class WorkspaceInitSymlinkError extends Error {
  readonly target: string;
  readonly kind: 'target' | 'parent';
  constructor(target: string, kind: 'target' | 'parent', detail: string) {
    super(detail);
    this.name = 'WorkspaceInitSymlinkError';
    this.target = target;
    this.kind = kind;
  }
}

/**
 * Race condition guard. Thrown by
 * `initWorkspace` when the target file's inode misbehaved at write
 * time IN A NON-SYMLINK WAY — typically a TOCTOU race against a
 * concurrent writer:
 *   - `'eexist'`: a regular file (or symlink) appeared at the target
 *     path between the absence check and our atomic `'wx'` create.
 *   - `'enoent'`: the target was deleted between the content check
 *     and the `O_NOFOLLOW` overwrite (concurrent git checkout, editor
 *     save, etc.).
 *
 * Split out from `WorkspaceInitSymlinkError` so the HTTP error code
 * isn't misleading: an operator chasing a `workspace_init_race`
 * code knows it's a benign concurrent-modification window, not a
 * symlink attack vector. Same 400 mapping as the sibling class —
 * the route layer still recognizes both.
 */
export class WorkspaceInitRaceError extends Error {
  readonly target: string;
  readonly kind: 'eexist' | 'enoent';
  constructor(target: string, kind: 'eexist' | 'enoent', detail: string) {
    super(detail);
    this.name = 'WorkspaceInitRaceError';
    this.target = target;
    this.kind = kind;
  }
}

/**
 * MCP server not found. Thrown by `restartMcpServer` when the
 * caller asks for a server name that isn't in the daemon's
 * `McpServers` config. Translated to HTTP 404 + structured body by
 * the route — distinguishable from a generic 500 so a bad server
 * name doesn't look like an internal daemon failure.
 */
export class McpServerNotFoundError extends Error {
  readonly serverName: string;
  constructor(serverName: string) {
    super(`MCP server not configured: ${JSON.stringify(serverName)}`);
    this.name = 'McpServerNotFoundError';
    this.serverName = serverName;
  }
}

/**
 * MCP restart failure. Thrown by `restartMcpServer` when
 * `discoverMcpToolsForServer` resolves but the MCP client fails to
 * end up `CONNECTED` post-discover. The manager catches reconnect
 * errors and returns void, so without an explicit post-check the
 * route would report `restarted: true` while the server stays
 * disconnected. Translated to HTTP 502 + `errorKind:
 * 'protocol_error'` by the route.
 */
export class McpServerRestartFailedError extends Error {
  readonly serverName: string;
  readonly mcpStatus: string;
  constructor(serverName: string, mcpStatus: string) {
    super(
      `MCP server ${JSON.stringify(serverName)} did not reach a connected ` +
        `state after restart (status: ${mcpStatus}).`,
    );
    this.name = 'McpServerRestartFailedError';
    this.serverName = serverName;
    this.mcpStatus = mcpStatus;
  }
}

export class SessionBusyError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message?: string) {
    super(message ?? `Session ${sessionId} is busy (prompt running)`);
    this.name = 'SessionBusyError';
    this.sessionId = sessionId;
  }
}

export class WorkspaceDrainingError extends Error {
  readonly code = 'workspace_draining';
  readonly workspaceCwd: string;
  override readonly cause: unknown;
  constructor(workspaceCwd: string, cause?: unknown) {
    super(`Workspace ${JSON.stringify(workspaceCwd)} is being removed`);
    this.name = 'WorkspaceDrainingError';
    this.workspaceCwd = workspaceCwd;
    this.cause = cause;
  }
}

/**
 * Why a channel is closed to new session work. Cleanup failures mean the
 * child's state is unknown; settlement-overdue states mean the child still
 * holds work the bridge can neither cancel nor account for. Existing sessions
 * remain usable. Cleanup-failed states last until channel recycle;
 * settlement-overdue states may clear when the abandoned request settles. On a
 * paired Bridge any of them quarantines the channel: its sessions get no new
 * work either, and the refusal lasts until the channel is gone, unless a late
 * acknowledgement ends a workspace-change quarantine first.
 */
export type BridgeChannelUnavailableReason =
  | 'restore_cleanup_failed'
  | 'restore_settlement_overdue'
  | 'new_session_cleanup_failed'
  | 'new_session_settlement_overdue'
  /**
   * A paired Bridge terminated a quarantined channel but cannot confirm that
   * its process tree is gone; the engine stays closed until it can, which may
   * need an operator.
   */
  | 'channel_exit_unverified'
  /**
   * The channel of another engine did not acknowledge a session-affecting
   * workspace change. A late acknowledgement of every missing change may end
   * the quarantine before its drain deadline.
   */
  | 'workspace_change_unacknowledged';

export class BridgeChannelQuarantinedError extends Error {
  readonly reason: BridgeChannelUnavailableReason;
  /**
   * How long the caller should wait before retrying fresh session work. The
   * operation-budget-derived hint avoids polling these longer-lived states at
   * the ordinary 5-second cadence.
   */
  readonly retryAfterSeconds: number;

  constructor(
    reason: BridgeChannelUnavailableReason = 'restore_cleanup_failed',
    retryAfterSeconds: number = RESTORE_IN_PROGRESS_RETRY_AFTER_SECONDS,
    work: 'sessions' | 'prompts' = 'sessions',
  ) {
    super(
      `The ACP channel is unavailable for new ${work} ` +
        (reason === 'restore_settlement_overdue'
          ? 'because an abandoned session restore did not settle in time'
          : reason === 'new_session_settlement_overdue'
            ? 'because an abandoned session initialization did not settle in time'
            : reason === 'new_session_cleanup_failed'
              ? 'while timed-out session initialization cleanup is pending'
              : reason === 'channel_exit_unverified'
                ? 'until its terminated process tree is confirmed gone; operator action may be required'
                : reason === 'workspace_change_unacknowledged'
                  ? 'because it did not acknowledge a workspace change'
                  : 'while timed-out restore cleanup is pending'),
    );
    this.name = 'BridgeChannelQuarantinedError';
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Another live engine did not acknowledge a session-affecting workspace
 * change, so its channel is quarantined. A change the workspace-control engine
 * saved must still not be reported as applied.
 */
export class WorkspaceChangePartiallyAppliedError extends Error {
  readonly revision: number;
  readonly kind: string;
  /** Channels that did not acknowledge the change. */
  readonly unacknowledgedChannelIds: readonly string[];
  /** The workspace-control engine's answer, when it applied the change. */
  readonly result: unknown;

  constructor(
    revision: number,
    kind: string,
    unacknowledgedChannelIds: readonly string[],
    result?: unknown,
    /** The workspace-control engine's own failure, if it had one. */
    cause?: unknown,
  ) {
    super(
      `Workspace change ${revision} (${kind}) was not acknowledged by every live ACP channel`,
    );
    this.name = 'WorkspaceChangePartiallyAppliedError';
    this.revision = revision;
    this.kind = kind;
    this.unacknowledgedChannelIds = unacknowledgedChannelIds;
    this.result = result;
    if (cause !== undefined) this.cause = cause;
  }
}

export class InvalidRewindTargetError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message?: string) {
    super(
      message ??
        `Cannot rewind to the requested turn (compressed or does not exist)`,
    );
    this.name = 'InvalidRewindTargetError';
    this.sessionId = sessionId;
  }
}

export class BranchWhilePromptActiveError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, sideRequest = false) {
    super(
      sideRequest
        ? `Cannot branch session ${sessionId}: a side request (for example a running shell command) is currently active`
        : `Cannot branch session ${sessionId}: a prompt is currently active`,
    );
    this.name = 'BranchWhilePromptActiveError';
    this.sessionId = sessionId;
  }

  static forState(
    sessionId: string,
    state: {
      checkoutSideRequestCount: number;
      pendingPromptCount: number;
      promptActive: boolean;
      backgroundTurn?: unknown;
    },
  ): BranchWhilePromptActiveError {
    return new BranchWhilePromptActiveError(
      sessionId,
      state.checkoutSideRequestCount > 0 &&
        state.pendingPromptCount === 0 &&
        !state.promptActive &&
        !state.backgroundTurn,
    );
  }
}

export class CdWhilePromptActiveError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Cannot change directory for session ${sessionId}: a prompt is currently active`,
    );
    this.name = 'CdWhilePromptActiveError';
    this.sessionId = sessionId;
  }
}

/**
 * Admission refusal for a session whose worktree ownership is being
 * transferred to a replacement session (worktree reset). The daemon arms the
 * barrier before the transfer's first side effect, so every prompt source and
 * every other writer that could reach the session's checkout or cwd fails
 * closed for its duration; the session id in the message is the superseded
 * one.
 */
export class SessionCwdChangedError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Session ${sessionId} changed directory while the shell command was preparing; retry the command`,
    );
    this.name = 'SessionCwdChangedError';
    this.sessionId = sessionId;
  }
}

export class SessionResetPendingError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is mid worktree operation; prompt admission is closed until the operation completes`,
    );
    this.name = 'SessionResetPendingError';
    this.sessionId = sessionId;
  }
}

export class McpAuthenticationInProgressError extends Error {
  constructor() {
    super('Another MCP authentication is already in progress');
    this.name = 'McpAuthenticationInProgressError';
  }
}

export class WorkspaceRuntimeStopError extends Error {
  constructor(
    readonly code:
      | 'workspace_runtime_stop_stale'
      | 'workspace_runtime_stop_blocked',
  ) {
    super(
      code === 'workspace_runtime_stop_stale'
        ? 'The workspace changed. Refresh and confirm the affected sessions again.'
        : 'The workspace cannot be stopped while other runtime work is pending.',
    );
    this.name = 'WorkspaceRuntimeStopError';
  }
}
