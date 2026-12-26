/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { DAEMON_PERMISSION_CANCEL_REASON_META_KEY } from '../bridgeTypes.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';

export const PERMISSION_REJECTION_REASON_META_KEY = 'qwen-code/rejectionReason';
const MAX_PERMISSION_REJECTION_REASON_CHARS = 1024;

export function readPermissionRejectionReason(
  response: RequestPermissionResponse,
  resolvedOutcome?: ToolConfirmationOutcome,
): string | undefined {
  const { outcome } = response;
  if (
    resolvedOutcome !== undefined
      ? resolvedOutcome !== ToolConfirmationOutcome.Cancel
      : outcome.outcome !== 'cancelled' &&
        (outcome.outcome !== 'selected' ||
          outcome.optionId !== ToolConfirmationOutcome.Cancel)
  ) {
    return undefined;
  }
  const reason =
    response._meta?.[PERMISSION_REJECTION_REASON_META_KEY] ??
    response._meta?.['rejectionReason'];
  const trimmed =
    typeof reason === 'string'
      ? stripAnsiAndControl(
          reason.replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' '),
        )
          .replace(/\p{Bidi_Control}/gu, '')
          .trim()
      : '';
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_PERMISSION_REJECTION_REASON_CHARS) return trimmed;

  let characters = 0;
  let end = 0;
  for (const character of trimmed) {
    if (characters === MAX_PERMISSION_REJECTION_REASON_CHARS) {
      return trimmed.slice(0, end).trimEnd();
    }
    characters++;
    end += character.length;
  }
  return trimmed;
}

/**
 * `PermissionMediator` — interface contract for daemon permission flow.
 * `MultiClientPermissionMediator` in `permissionMediator.ts` owns the
 * policy dispatch and pending/resolved permission state used by
 * `BridgeClient.requestPermission` plus the `respondToPermission` route
 * in `createHttpAcpBridge`.
 *
 * The four policy contracts are ordered from cheapest to strongest:
 *
 * - `first-responder` — first valid `POST /permission/:requestId`
 *   wins; later voters get `permission_already_resolved`. Today's
 *   default; preserves the live-collaboration UX.
 * - `designated` — only the `originatorClientId` that started the
 *   prompt may answer; other clients see `permission_forbidden`.
 *   Prompts with no originator fall back to first-responder. Use case:
 *   per-tenant SaaS where a UI surface must own its own approvals.
 * - `consensus` — N-of-M quorum across the session client IDs
 *   captured when the permission request is issued. Client identity is
 *   self-declared until pair-token authentication lands; intermediate
 *   `permission_partial_vote` events let UIs render progress. Use case:
 *   enterprise change review where two operators must agree.
 * - `local-only` — refuses any HTTP voter; the prompt blocks until
 *   a loopback client (the local TUI super-client) resolves it.
 *   Use case: workstations where remote control should never grant
 *   privilege escalation.
 *
 * See `permissionMediator.ts` for the implementation details.
 */
export type PermissionPolicy =
  | 'first-responder'
  | 'designated'
  | 'consensus'
  | 'local-only';

/**
 * One pending permission tracked by a `PermissionMediator`.
 */
export interface PermissionRequestRecord {
  /** ACP `RequestPermission` request id, unique per session. */
  readonly requestId: string;
  /** Session that the request belongs to. Permission scope is
   * always per-session — workspace-scoped permission is out of
   * scope for v1. */
  readonly sessionId: string;
  /** Admitted prompt that produced this permission request, when known. */
  readonly promptId?: string;
  /** Child's id for withdrawing this specific permission request. */
  readonly childRequestId?: string;
  /** ACP tool call that owns this permission for a detached workflow. */
  readonly workflowApprovalToolCallId?: string;
  readonly desktopProject?: true;
  /**
   * `originatorClientId` that triggered the underlying prompt.
   * `designated` policy votes are only accepted from this id;
   * `first-responder` ignores it for resolution but stamps it on
   * the outgoing `permission_request` event for audit.
   */
  readonly originatorClientId: string | undefined;
  /**
   * Allowed option ids the agent declared. Voters who submit an
   * `optionId` outside this set get `invalid_permission_option`
   * rejection regardless of policy.
   */
  readonly allowedOptionIds: ReadonlySet<string>;
  /**
   * Wallclock ms when the request was issued; the mediator decides
   * resolution timeouts relative to this.
   */
  readonly issuedAtMs: number;
}

/**
 * One vote landing on `POST /session/:sessionId/permission/:requestId`.
 */
export interface PermissionVote {
  readonly requestId: string;
  readonly sessionId: string;
  /**
   * Daemon-stamped (the daemon) — never client self-declared.
   * `local-only` rejects votes whose remote address is not
   * loopback regardless of `clientId`.
   */
  readonly clientId: string | undefined;
  /** ACP option id the voter chose. Validated against
   * `allowedOptionIds` before the mediator sees it. */
  readonly optionId: string;
  /** Wallclock ms when the vote arrived. */
  readonly receivedAtMs: number;
  /** True when the request originated on a loopback connection.
   * `local-only` requires this. */
  readonly fromLoopback: boolean;
  readonly localDesktopRequest?: true;
  /** Opaque metadata forwarded from the voter's response body to
   * the resolution (e.g. AskUserQuestion answers). */
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly rejectionReason?: string;
}

/**
 * Outcome of a single vote attempt. The mediator returns this so
 * the route handler can shape the HTTP response (200 / 409 / 410)
 * and the audit emitter can log the trail.
 */
export type PermissionVoteOutcome =
  | { readonly kind: 'resolved'; readonly resolvedOptionId: string }
  | { readonly kind: 'recorded'; readonly votesNeeded: number }
  | { readonly kind: 'already_resolved'; readonly resolvedOptionId: string }
  | {
      readonly kind: 'forbidden';
      /**
       * `designated_mismatch` fires for both:
       *   - `designated` policy: voter `clientId` is not the prompt
       *     `originatorClientId`.
       *   - `consensus` policy: voter `clientId` is undefined OR not
       *     in the issue-time `votersAtIssue` snapshot. Overloaded
       *     here to keep the contract closed; future versions may
       *     widen this union with a more specific reason if SDK
       *     consumers need to distinguish.
       *
       * `remote_not_allowed` fires under `local-only` policy when
       * `vote.fromLoopback === false`.
       */
      readonly reason: 'designated_mismatch' | 'remote_not_allowed';
    }
  | { readonly kind: 'unknown_request' };

/**
 * Final resolution shape. The implementation will produce one per request once
 * either a quorum is reached, the originator votes (designated), or
 * a timeout expires.
 */
export type PermissionResolution =
  | {
      readonly kind: 'option';
      readonly optionId: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
      readonly rejectionReason?: string;
    }
  | {
      readonly kind: 'cancelled';
      readonly reason: 'timeout' | 'session_closed' | 'agent_cancelled';
      readonly rejectionReason?: string;
    };

/** Only the live requester needs the payload. Keep feedback and answers out of audit and replay state. */
export function permissionDecision(
  resolution: PermissionResolution,
): PermissionResolution {
  return resolution.kind === 'option'
    ? { kind: 'option', optionId: resolution.optionId }
    : { kind: 'cancelled', reason: resolution.reason };
}

/** The child uses `_meta` to distinguish a timeout from a deliberate cancel. */
export function resolutionToAcpResponse(
  resolution: PermissionResolution,
): RequestPermissionResponse & Record<string, unknown> {
  const rejectionMetadata =
    resolution.rejectionReason === undefined
      ? undefined
      : { [PERMISSION_REJECTION_REASON_META_KEY]: resolution.rejectionReason };
  if (resolution.kind === 'option') {
    return {
      outcome: { outcome: 'selected', optionId: resolution.optionId },
      ...(resolution.metadata ?? {}),
      ...(rejectionMetadata ? { _meta: rejectionMetadata } : {}),
    };
  }
  return {
    outcome: { outcome: 'cancelled' },
    _meta: {
      [DAEMON_PERMISSION_CANCEL_REASON_META_KEY]: resolution.reason,
      ...rejectionMetadata,
    },
  };
}

/**
 * The contract `qwen serve`'s permission route layer talks to.
 * `MultiClientPermissionMediator` provides the implementation.
 */
export interface PermissionMediator {
  /** Active policy. May be reconfigured per session in future
   * versions, but the current version ships with daemon-wide policy only. */
  readonly policy: PermissionPolicy;

  /**
   * Register a fresh permission request from the agent. The
   * mediator returns a Promise that resolves once a vote
   * resolves the request or it times out. The bridge awaits this
   * in `BridgeClient.requestPermission` and forwards the result
   * back to the agent over ACP.
   */
  request(
    record: PermissionRequestRecord,
    timeoutMs: number,
  ): Promise<PermissionResolution>;

  /**
   * Record an incoming vote. The mediator decides whether it
   * resolves, accumulates, or is rejected. The route handler
   * shapes the HTTP reply from the returned outcome.
   */
  vote(vote: PermissionVote): PermissionVoteOutcome;

  /**
   * Drop any pending state for the session — called when the
   * session is closed or evicted. Pending requests resolve as
   * `{ kind: 'cancelled', reason: 'session_closed' }`.
   */
  forgetSession(sessionId: string): void;

  /**
   * Cancel the pending requests belonging to one prompt within the
   * session — called when an automatic background turn ends while its
   * approval is still outstanding, so the orphaned request resolves as
   * `{ kind: 'cancelled', reason: 'agent_cancelled' }` instead of pending
   * for the life of the session. Requests attributed to any other prompt
   * (a live user prompt sharing the session) are left alone, and so are
   * detached workflow approvals, which have their own owner.
   */
  cancelForPrompt(sessionId: string, promptId: string): void;

  /**
   * Cancel every pending request of the session except detached workflow
   * approvals — called when a turn is cancelled. MCP App call approvals,
   * which carry their app call id rather than the turn's, end with it.
   */
  cancelForTurnCancel(sessionId: string): void;

  cancelChildPermission?(sessionId: string, childRequestId: string): void;

  /** Withdraw the detached workflow's approval when its tool call ends. */
  cancelWorkflowApproval(sessionId: string, toolCallId: string): void;

  /** Cancel pending Desktop project approvals originated by a detached/unavailable client. */
  cancelDesktopProjectApprovalsForClient?(
    sessionId: string,
    clientId: string,
  ): void;

  /** Cancel pending Desktop project approvals for a session (e.g. switch to Plan mode). */
  cancelDesktopProjectApprovalsForSession?(sessionId: string): void;
}
