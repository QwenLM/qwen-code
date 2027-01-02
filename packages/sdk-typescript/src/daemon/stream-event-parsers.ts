/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonSessionSummary,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from './types.js';

export function parseArtifactLibraryStreamEvent(
  eventName: string | undefined,
  data: Record<string, unknown>,
): DaemonWorkspaceArtifactLibraryStreamEvent | undefined {
  if (data['v'] !== 1) return undefined;
  switch (eventName) {
    case 'start':
      if (
        typeof data['total'] !== 'number' ||
        !Number.isSafeInteger(data['total']) ||
        data['total'] < 0
      ) {
        return undefined;
      }
      return { type: 'start', v: 1, total: data['total'] };
    case 'session': {
      const session = data['session'];
      const limits = data['limits'];
      if (
        typeof data['sessionId'] !== 'string' ||
        !Array.isArray(data['artifacts']) ||
        typeof data['generatedAt'] !== 'string' ||
        typeof session !== 'object' ||
        session === null ||
        Array.isArray(session) ||
        typeof limits !== 'object' ||
        limits === null
      ) {
        return undefined;
      }
      const meta = session as Record<string, unknown>;
      if (
        typeof meta['createdAt'] !== 'string' ||
        (meta['archiveState'] !== 'active' &&
          meta['archiveState'] !== 'archived') ||
        typeof meta['sourceType'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session',
        v: 1,
        sessionId: data['sessionId'],
        artifacts: data[
          'artifacts'
        ] as DaemonArtifactLibrarySessionEnvelope['artifacts'],
        generatedAt: data['generatedAt'],
        limits: limits as DaemonArtifactLibrarySessionEnvelope['limits'],
        session: meta as unknown as DaemonArtifactLibrarySessionMetadata,
        ...(Array.isArray(data['warnings'])
          ? { warnings: data['warnings'] as string[] }
          : {}),
        ...(Array.isArray(data['warningDetails'])
          ? {
              warningDetails: data[
                'warningDetails'
              ] as DaemonArtifactLibrarySessionEnvelope['warningDetails'],
            }
          : {}),
      };
    }
    case 'session_error':
      if (
        typeof data['sessionId'] !== 'string' ||
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'session_error',
        v: 1,
        sessionId: data['sessionId'],
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    case 'complete':
      if (
        typeof data['total'] !== 'number' ||
        typeof data['succeeded'] !== 'number' ||
        typeof data['failed'] !== 'number' ||
        typeof data['skipped'] !== 'number'
      ) {
        return undefined;
      }
      return {
        type: 'complete',
        v: 1,
        total: data['total'],
        succeeded: data['succeeded'],
        failed: data['failed'],
        skipped: data['skipped'],
      };
    case 'error':
      if (
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'error',
        v: 1,
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    default:
      return undefined;
  }
}

/** Body of `POST /sessions/search/stream`. */
export interface DaemonSessionSearchStreamRequest {
  /** Trimmed query, 1–200 characters. Use '' for recent references. */
  q: string;
  /**
   * Search referenceable session titles and IDs without scanning transcripts.
   * Only send for workspaces advertising crossWorkspaceSessionReferences.
   * Put the receiving workspace first to give its UUIDs precedence.
   */
  referencesOnly?: boolean;
  /**
   * Registered workspace ids or absolute cwds to search, in priority order.
   * Omit for every trusted registered workspace. Each entry is authorized
   * against its own resolved runtime; an unknown or untrusted entry is
   * reported per workspace rather than served from the primary runtime.
   */
  workspaces?: string[];
  /** Maximum matching sessions per workspace, 1–50. */
  maxResults?: number;
  /**
   * Optional session source filter applied to server-side metadata matching
   * (same syntax and `'default'` grouping as `GET /workspaces/:workspace/sessions`).
   */
  sourceType?: string;
}

/** One workspace's worth of server-side metadata matches. */
export interface DaemonSessionSearchStreamWorkspace {
  workspaceCwd: string;
  displayName?: string;
}

export interface DaemonSessionSearchStreamHit {
  workspaceCwd: string;
  session: DaemonSessionSummary;
  snippet?: string;
  matchField?: 'content' | 'title_history';
}

export interface DaemonSessionSearchStreamProgress {
  stage: 'metadata' | 'content';
  completedWorkspaces: number;
  totalWorkspaces: number;
  activeWorkspace?: string;
  scannedFiles?: number;
  totalFiles?: number;
}

export interface DaemonSessionSearchStreamWorkspaceDone {
  workspaceCwd: string;
  timedOut?: boolean;
  truncated?: boolean;
  error?: { code: string; message: string };
}

export type DaemonSessionSearchStreamEvent =
  | {
      type: 'start';
      v: 1;
      totalWorkspaces: number;
      workspaces: DaemonSessionSearchStreamWorkspace[];
    }
  | ({ type: 'metadata_hits'; v: 1 } & DaemonSessionSearchStreamHit)
  | ({ type: 'content_hit'; v: 1 } & DaemonSessionSearchStreamHit)
  | ({ type: 'progress'; v: 1 } & DaemonSessionSearchStreamProgress)
  | ({ type: 'workspace_done'; v: 1 } & DaemonSessionSearchStreamWorkspaceDone)
  | { type: 'done'; v: 1 }
  | { type: 'error'; v: 1; status: number; code: string; message: string };

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseStreamHit(
  data: Record<string, unknown>,
): DaemonSessionSearchStreamHit | undefined {
  const session = data['session'];
  if (
    typeof data['workspaceCwd'] !== 'string' ||
    typeof session !== 'object' ||
    session === null ||
    Array.isArray(session) ||
    typeof (session as Record<string, unknown>)['sessionId'] !== 'string'
  ) {
    return undefined;
  }
  const snippet = data['snippet'];
  if (snippet !== undefined && typeof snippet !== 'string') return undefined;
  const rawMatchField = data['matchField'];
  const matchField =
    rawMatchField === 'content' || rawMatchField === 'title_history'
      ? rawMatchField
      : undefined;
  return {
    workspaceCwd: data['workspaceCwd'],
    session: session as unknown as DaemonSessionSummary,
    ...(snippet !== undefined ? { snippet } : {}),
    ...(matchField !== undefined ? { matchField } : {}),
  };
}

/**
 * Validates one named SSE frame of `POST /sessions/search/stream`. Unknown
 * event names and malformed payloads are dropped rather than thrown so a newer
 * daemon adding a frame type cannot break an older client mid-search.
 */
export function parseSessionSearchStreamEvent(
  eventName: string | undefined,
  data: Record<string, unknown>,
): DaemonSessionSearchStreamEvent | undefined {
  if (data['v'] !== 1) return undefined;
  switch (eventName) {
    case 'start': {
      const workspaces = data['workspaces'];
      if (
        !isSafeCount(data['totalWorkspaces']) ||
        !Array.isArray(workspaces) ||
        workspaces.length !== data['totalWorkspaces']
      ) {
        return undefined;
      }
      const parsed: DaemonSessionSearchStreamWorkspace[] = [];
      for (const entry of workspaces) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof (entry as Record<string, unknown>)['workspaceCwd'] !== 'string'
        ) {
          return undefined;
        }
        const row = entry as Record<string, unknown>;
        const displayName = row['displayName'];
        if (displayName !== undefined && typeof displayName !== 'string') {
          return undefined;
        }
        parsed.push({
          workspaceCwd: row['workspaceCwd'] as string,
          ...(displayName !== undefined ? { displayName } : {}),
        });
      }
      return {
        type: 'start',
        v: 1,
        totalWorkspaces: data['totalWorkspaces'],
        workspaces: parsed,
      };
    }
    case 'metadata_hits':
    case 'content_hit': {
      const hit = parseStreamHit(data);
      if (!hit) return undefined;
      return { type: eventName, v: 1, ...hit };
    }
    case 'progress': {
      if (
        (data['stage'] !== 'metadata' && data['stage'] !== 'content') ||
        !isSafeCount(data['completedWorkspaces']) ||
        !isSafeCount(data['totalWorkspaces']) ||
        data['completedWorkspaces'] > data['totalWorkspaces']
      ) {
        return undefined;
      }
      const activeWorkspace = data['activeWorkspace'];
      const scannedFiles = data['scannedFiles'];
      const totalFiles = data['totalFiles'];
      if (
        (activeWorkspace !== undefined &&
          typeof activeWorkspace !== 'string') ||
        (scannedFiles !== undefined && !isSafeCount(scannedFiles)) ||
        (totalFiles !== undefined && !isSafeCount(totalFiles)) ||
        (isSafeCount(scannedFiles) &&
          isSafeCount(totalFiles) &&
          scannedFiles > totalFiles)
      ) {
        return undefined;
      }
      return {
        type: 'progress',
        v: 1,
        stage: data['stage'],
        completedWorkspaces: data['completedWorkspaces'],
        totalWorkspaces: data['totalWorkspaces'],
        ...(activeWorkspace !== undefined ? { activeWorkspace } : {}),
        ...(scannedFiles !== undefined ? { scannedFiles } : {}),
        ...(totalFiles !== undefined ? { totalFiles } : {}),
      };
    }
    case 'workspace_done': {
      if (typeof data['workspaceCwd'] !== 'string') return undefined;
      const error = data['error'];
      if (error !== undefined) {
        if (
          typeof error !== 'object' ||
          error === null ||
          typeof (error as Record<string, unknown>)['code'] !== 'string' ||
          typeof (error as Record<string, unknown>)['message'] !== 'string'
        ) {
          return undefined;
        }
      }
      const errorRow = error as Record<string, unknown> | undefined;
      return {
        type: 'workspace_done',
        v: 1,
        workspaceCwd: data['workspaceCwd'],
        ...(data['timedOut'] === true ? { timedOut: true } : {}),
        ...(data['truncated'] === true ? { truncated: true } : {}),
        ...(errorRow
          ? {
              error: {
                code: errorRow['code'] as string,
                message: errorRow['message'] as string,
              },
            }
          : {}),
      };
    }
    case 'done':
      return { type: 'done', v: 1 };
    case 'error':
      if (
        typeof data['status'] !== 'number' ||
        typeof data['code'] !== 'string' ||
        typeof data['message'] !== 'string'
      ) {
        return undefined;
      }
      return {
        type: 'error',
        v: 1,
        status: data['status'],
        code: data['code'],
        message: data['message'],
      };
    default:
      return undefined;
  }
}
