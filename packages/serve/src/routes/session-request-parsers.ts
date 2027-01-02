/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Request-body field parsers for the serve session routes. Each reads from the
 * request body (and headers for restore fields), replies 400 itself on a
 * malformed or reserved value, and returns `undefined` when an optional field
 * is absent or `null` when it already responded.
 */
import type { Request, Response } from 'express';
import {
  isManagedSubSessionKey,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  SESSION_AUTOMATIC_MEMORY_POLICIES,
  isValidSessionAutomaticMemoryPolicy,
  type SessionAutomaticMemoryPolicy,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SESSION_TITLE_MAX_LENGTH } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { parseSessionSource } from '@qwen-code/acp-bridge';
import { MAX_SUB_SESSION_WORKSPACE_CHARS } from '@qwen-code/acp-bridge/bridgeOptions';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../support/runtime/agent-session-source.js';
import {
  isReservedLiveSessionSource,
  isReservedStandaloneSessionSource,
} from '../support/runtime/live-session-source.js';
import type { ParsedSessionRestoreFields } from './restore-request-fields.js';
import { DAEMON_LINK_LABEL } from '../daemon-link-grants.js';
import { parseClientIdHeader } from '../server/request-helpers.js';

export function parseSubSessionWorkspace(
  body: Record<string, unknown>,
  res: Response,
  managedSubSessionBinding?: string,
): { daemon?: string; workspace?: string; idempotencyKey?: string } | null {
  const daemon = body['daemon'];
  if (
    daemon !== undefined &&
    (typeof daemon !== 'string' || !DAEMON_LINK_LABEL.test(daemon))
  ) {
    res.status(400).json({
      code: 'invalid_sub_session_daemon',
      error: '`daemon` must be a daemon link name',
    });
    return null;
  }
  const workspace = body['workspace'];
  const binding = body['managedSubSessionBinding'];
  const managedId =
    typeof workspace === 'string'
      ? parseManagedSubSessionWorkspace(workspace.trim())
      : undefined;
  if (
    managedId === null ||
    (binding !== undefined && !managedId) ||
    (managedId && daemon !== undefined)
  ) {
    res.status(400).json({
      code: 'invalid_sub_session_workspace',
      error: 'Expected a valid managed:<workspaceId> without daemon',
    });
    return null;
  }
  if (binding !== undefined && binding !== managedSubSessionBinding) {
    res.status(409).json({
      code: 'managed_sub_session_binding_mismatch',
      error: 'Managed sub-session binding does not match the destination',
    });
    return null;
  }
  const idempotencyKey = body['idempotencyKey'];
  if (
    idempotencyKey !== undefined &&
    (!isManagedSubSessionKey(idempotencyKey) || !managedId)
  ) {
    res.status(400).json({
      code: 'invalid_sub_session_idempotency_key',
      error:
        'Expected a Managed target and 1-256 visible ASCII characters for idempotencyKey',
    });
    return null;
  }
  if (daemon === undefined && workspace === undefined) return {};
  if (
    typeof workspace !== 'string' ||
    workspace.trim().length === 0 ||
    workspace.length > MAX_SUB_SESSION_WORKSPACE_CHARS ||
    // eslint-disable-next-line no-control-regex -- rejecting C0 control chars
    /[\x00-\x1f\x7f]/.test(workspace)
  ) {
    res.status(400).json({
      code: 'invalid_sub_session_workspace',
      error: `\`workspace\` must be a non-empty string of at most ${MAX_SUB_SESSION_WORKSPACE_CHARS} characters without control characters`,
    });
    return null;
  }
  if (idempotencyKey !== undefined) return { workspace, idempotencyKey };
  return daemon === undefined ? { workspace } : { daemon, workspace };
}

function parseHistoryPageSize(
  body: Record<string, unknown>,
  res: Response,
): number | undefined | null {
  const value = body['historyPageSize'];
  if (value === undefined) return undefined;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (value as number) > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    res.status(400).json({
      error: `\`historyPageSize\` must be between 1 and ${SESSION_TRANSCRIPT_MAX_LIMIT}`,
      code: 'invalid_transcript_limit',
      maxLimit: SESSION_TRANSCRIPT_MAX_LIMIT,
    });
    return null;
  }
  return value as number;
}

export function parseReplayMode(
  body: Record<string, unknown>,
  res: Response,
  key: 'liveReplayMode' | 'compactedReplayMode' | 'eventDetailMode',
): 'full' | 'summary' | undefined | null {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value !== 'full' && value !== 'summary') {
    res.status(400).json({
      error: `\`${key}\` must be \`full\` or \`summary\``,
      code:
        key === 'liveReplayMode'
          ? 'invalid_live_replay_mode'
          : key === 'compactedReplayMode'
            ? 'invalid_compacted_replay_mode'
            : 'invalid_event_detail_mode',
    });
    return null;
  }
  return value;
}

export function parseOptionalApprovalMode(
  body: Record<string, unknown>,
  res: Response,
): ApprovalMode | undefined | null {
  const rawApprovalMode = body['approvalMode'];
  if (rawApprovalMode === undefined) {
    return undefined;
  }
  if (
    typeof rawApprovalMode !== 'string' ||
    !APPROVAL_MODES.includes(rawApprovalMode as ApprovalMode)
  ) {
    res.status(400).json({
      error: '`approvalMode` must be a known approval mode when provided',
      code: 'invalid_approval_mode',
      allowed: APPROVAL_MODES,
    });
    return null;
  }
  return rawApprovalMode as ApprovalMode;
}

export function parseOptionalPlanMode(
  body: Record<string, unknown>,
  approvalMode: ApprovalMode | undefined,
  sessionScope: 'single' | 'thread' | undefined,
  res: Response,
): boolean | undefined | null {
  const rawPlanMode = body['planMode'];
  if (rawPlanMode === undefined) {
    return undefined;
  }
  if (typeof rawPlanMode !== 'boolean') {
    res.status(400).json({
      error: '`planMode` must be a boolean with a non-plan execution mode',
      code: 'invalid_plan_mode',
    });
    return null;
  }
  if (!rawPlanMode) {
    return false;
  }
  if (!approvalMode || approvalMode === 'plan') {
    res.status(400).json({
      error: '`planMode` must be a boolean with a non-plan execution mode',
      code: 'invalid_plan_mode',
    });
    return null;
  }
  if (sessionScope === 'single') {
    res.status(400).json({
      error: '`planMode` cannot be combined with sessionScope "single"',
      code: 'invalid_plan_mode',
    });
    return null;
  }
  return true;
}

export function parseOptionalAutomaticMemory(
  body: Record<string, unknown>,
  sessionScope: 'single' | 'thread' | undefined,
  res: Response,
): SessionAutomaticMemoryPolicy | undefined | null {
  const raw = body['automaticMemory'];
  if (raw === undefined) {
    return undefined;
  }
  if (!isValidSessionAutomaticMemoryPolicy(raw)) {
    res.status(400).json({
      error: '`automaticMemory` must be "default" or "off" when provided',
      code: 'invalid_automatic_memory',
      allowed: SESSION_AUTOMATIC_MEMORY_POLICIES,
    });
    return null;
  }
  if (raw === 'off' && sessionScope === 'single') {
    res.status(400).json({
      error:
        '`automaticMemory` "off" cannot be combined with sessionScope "single"',
      code: 'invalid_automatic_memory',
    });
    return null;
  }
  return raw;
}

export interface ParsedSessionInitialDisplayName {
  displayName: string;
  titleSource: 'manual' | 'auto';
}

export function parseOptionalSessionDisplayName(
  body: Record<string, unknown>,
  res: Response,
): ParsedSessionInitialDisplayName | undefined | null {
  const rawDisplayName = body['displayName'];
  const rawTitleSource = body['titleSource'];
  if (rawDisplayName === undefined) {
    if (rawTitleSource !== undefined) {
      res.status(400).json({
        error: 'Invalid session metadata: `titleSource` requires `displayName`',
        code: 'invalid_metadata',
        field: 'titleSource',
      });
      return null;
    }
    return undefined;
  }
  if (typeof rawDisplayName !== 'string') {
    res.status(400).json({
      error: '`displayName` must be a string',
      code: 'invalid_metadata',
      field: 'displayName',
    });
    return null;
  }
  const displayName = rawDisplayName.slice(0, SESSION_TITLE_MAX_LENGTH);
  if (displayName.trim() === '') {
    res.status(400).json({
      error: 'Invalid session metadata: `displayName` must not be empty',
      code: 'invalid_metadata',
      field: 'displayName',
    });
    return null;
  }
  if (
    Array.from(displayName).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    res.status(400).json({
      error:
        'Invalid session metadata: `displayName` must not contain control characters',
      code: 'invalid_metadata',
      field: 'displayName',
    });
    return null;
  }
  let titleSource: 'manual' | 'auto' = 'auto';
  if (rawTitleSource !== undefined) {
    if (rawTitleSource !== 'manual' && rawTitleSource !== 'auto') {
      res.status(400).json({
        error:
          'Invalid session metadata: `titleSource` must be either `manual` or `auto`',
        code: 'invalid_metadata',
        field: 'titleSource',
      });
      return null;
    }
    titleSource = rawTitleSource;
  }
  return { displayName, titleSource };
}

export function parseRequestedSessionSource(
  body: Record<string, unknown>,
  res: Response,
): { sourceType?: string; sourceId?: string } | null {
  // Agent sessions are created by the session-agents orchestrator
  // in-process, never through this route. Accepting the source here would let
  // a client relabel a session it restores so a real run is sent into it.
  if (
    body['sourceType'] === AGENT_HOST_SESSION_SOURCE_TYPE ||
    body['sourceType'] === AGENT_SESSION_SOURCE_TYPE
  ) {
    res.status(400).json({
      error:
        'The requested session source is reserved for daemon-owned agent sessions.',
      code: 'reserved_session_source',
    });
    return null;
  }
  if (
    isReservedStandaloneSessionSource({
      sourceType:
        typeof body['sourceType'] === 'string' ? body['sourceType'] : undefined,
    })
  ) {
    res.status(400).json({
      error:
        'The requested session source is reserved for daemon-owned standalone sessions.',
      code: 'reserved_session_source',
    });
    return null;
  }
  const source = parseSessionSource(body['sourceType'], body['sourceId']);
  if ('error' in source) {
    res.status(400).json({
      error: source.error,
      code: 'invalid_session_source',
    });
    return null;
  }
  if (isReservedLiveSessionSource(source)) {
    res.status(400).json({
      error:
        'The requested session source is reserved for daemon-owned Live Voice sessions.',
      code: 'reserved_session_source',
    });
    return null;
  }
  return source;
}

export function parseSessionRestoreFields(
  req: Request,
  res: Response,
  body: Record<string, unknown>,
  action: 'load' | 'resume',
): ParsedSessionRestoreFields | null {
  const approvalMode = parseOptionalApprovalMode(body, res);
  if (approvalMode === null) return null;
  const historyPageSize =
    action === 'load' ? parseHistoryPageSize(body, res) : undefined;
  if (historyPageSize === null) return null;
  // Resume restores the full journal and neither uses nor rejects load-only
  // replay fields (see restore-request-fields.ts).
  const liveReplayMode =
    action === 'load'
      ? parseReplayMode(body, res, 'liveReplayMode')
      : undefined;
  if (liveReplayMode === null) return null;
  const compactedReplayMode =
    action === 'load'
      ? parseReplayMode(body, res, 'compactedReplayMode')
      : undefined;
  if (compactedReplayMode === null) return null;
  const restoreSource = parseRequestedSessionSource(body, res);
  if (restoreSource === null) return null;
  const clientId = parseClientIdHeader(req, res);
  if (clientId === null) return null;
  return {
    approvalMode,
    historyPageSize,
    liveReplayMode,
    compactedReplayMode,
    restoreSource,
    clientId,
  };
}
