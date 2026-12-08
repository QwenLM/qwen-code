/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { ApprovalMode } from '@qwen-code/qwen-code-core';
import type { Response } from 'express';
import type { WorkspaceRuntime } from '../workspace-registry.js';

/**
 * Body fields accepted by `POST /session/:id/load` and
 * `POST /session/:id/resume`. The restore handler parses exactly these
 * fields — resume skips the load-only ones — and the REST documentation
 * contract test verifies the public OpenAPI schemas against this list, so a
 * drift between the implementation and the published contract fails CI.
 */

/** Fields shared by both restore actions. */
export const RESTORE_SHARED_REQUEST_FIELDS = [
  'approvalMode',
  'cwd',
  'sourceId',
  'sourceType',
  'workspaceGeneration',
] as const;

/**
 * Load-only fields. Load replays history; resume restores the full journal,
 * so resume neither uses nor validates them.
 */
export const RESTORE_LOAD_ONLY_REQUEST_FIELDS = [
  'compactedReplayMode',
  'historyPageSize',
  'liveReplayMode',
] as const;

/** Accepted body fields of `POST /session/:id/load`, sorted. */
export const RESTORE_LOAD_REQUEST_FIELDS: readonly string[] = [
  ...RESTORE_SHARED_REQUEST_FIELDS,
  ...RESTORE_LOAD_ONLY_REQUEST_FIELDS,
].sort();

/** Accepted body fields of `POST /session/:id/resume`, sorted. */
export const RESTORE_RESUME_REQUEST_FIELDS: readonly string[] = [
  ...RESTORE_SHARED_REQUEST_FIELDS,
].sort();

export function parseTranscriptTurnAnchorQuery(
  rawAnchor: unknown,
  res: Response,
): string | undefined | null {
  if (rawAnchor === undefined) return undefined;
  if (
    typeof rawAnchor !== 'string' ||
    rawAnchor.trim() === '' ||
    rawAnchor.length > 200
  ) {
    res.status(400).json({
      error: '`atRecordId` must be a non-empty record id',
      code: 'invalid_turn_anchor',
    });
    return null;
  }
  return rawAnchor;
}

export function parseHistoryPageSize(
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

export interface ParsedSessionRestoreFields {
  approvalMode: ApprovalMode | undefined;
  historyPageSize: number | undefined;
  liveReplayMode: 'full' | 'summary' | undefined;
  compactedReplayMode: 'full' | 'summary' | undefined;
  restoreSource: { sourceType?: string; sourceId?: string };
  clientId: string | undefined;
}

/**
 * Refuses a restore that names a workspace generation other than the open
 * one of the runtime it resolved, as a browser opening a sub-session another
 * daemon started does. Returns whether it answered.
 */
export function refuseStaleWorkspaceGeneration(
  body: Record<string, unknown>,
  runtime: WorkspaceRuntime,
  res: Response,
): boolean {
  const expected = body['workspaceGeneration'];
  if (expected === undefined) return false;
  const guard = runtime.generationGuard;
  if (guard?.id !== undefined && guard.id === expected && !guard.closed) {
    return false;
  }
  res.status(409).json({
    error: 'This workspace was registered again since the session started.',
    code: 'workspace_changed',
  });
  return true;
}
