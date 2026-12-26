/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonSessionCompactStatus =
  | 'compacted'
  | 'already_compact'
  | 'dry_run';

export interface DaemonSessionCompactResult {
  v: 1;
  sessionId: string;
  status: DaemonSessionCompactStatus;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  removedRecords: {
    attributionSnapshots: number;
    redundantReanchors: number;
  };
  rewiredParentUuids: number;
  migratedAttributionSidecar: boolean;
}

export interface DaemonWorkspaceSessionCompactOptions {
  dryRun?: boolean;
  clientId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DaemonSessionCompactOptions
  extends DaemonWorkspaceSessionCompactOptions {
  workspace?: string;
  cwd?: string;
}

export interface DaemonSessionCompactRequestOptions {
  method: 'POST';
  body: Record<string, unknown>;
  clientId?: string;
  timeoutMs?: number;
  mode: 'rest';
  signal?: AbortSignal;
}

function buildCompactRequestOptions(
  body: Record<string, unknown>,
  options?: DaemonWorkspaceSessionCompactOptions,
): DaemonSessionCompactRequestOptions {
  return {
    method: 'POST',
    body,
    mode: 'rest',
    ...(options?.clientId !== undefined ? { clientId: options.clientId } : {}),
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };
}

export function buildSessionCompactRequest(
  sessionId: string,
  options?: DaemonSessionCompactOptions,
): [path: string, label: string, opts: DaemonSessionCompactRequestOptions] {
  const body: Record<string, unknown> = {
    ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    ...(options?.workspace !== undefined
      ? { workspace: options.workspace }
      : {}),
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
  };
  return [
    `/session/${encodeURIComponent(sessionId)}/compact`,
    'POST /session/:id/compact',
    buildCompactRequestOptions(body, options),
  ];
}

export function buildWorkspaceSessionCompactRequest(
  sessionId: string,
  options?: DaemonWorkspaceSessionCompactOptions,
): [path: string, label: string, opts: DaemonSessionCompactRequestOptions] {
  const body: Record<string, unknown> = {
    ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
  };
  return [
    `/session/${encodeURIComponent(sessionId)}/compact`,
    'POST /workspaces/:workspace/session/:id/compact',
    buildCompactRequestOptions(body, options),
  ];
}
