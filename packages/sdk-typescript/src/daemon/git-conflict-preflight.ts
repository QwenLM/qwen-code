/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonGitConflictPreflightStatus =
  | 'clean'
  | 'conflicting'
  | 'unavailable';

export type DaemonGitConflictPreflightUnavailableReason =
  | 'invalid_base_ref'
  | 'not_a_git_repo'
  | 'no_head'
  | 'base_ref_not_found'
  | 'shallow_unrelated_histories'
  | 'unrelated_histories'
  | 'git_too_old'
  | 'missing_objects'
  | 'filter_unavailable'
  | 'timeout'
  | 'aborted'
  | 'error';

export interface DaemonGitConflictPreflightOptions {
  sessionId?: string;
  baseRef?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DaemonGitConflictPreflightResult {
  v: 1;
  status: DaemonGitConflictPreflightStatus;
  reason?: DaemonGitConflictPreflightUnavailableReason;
  baseRef?: string;
  baseRefRemoteName?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  behindCount?: number;
  aheadCount?: number;
  isShallow: boolean;
  partialCloneFilter?: string;
  conflictedFiles: string[];
  totalConflictedFiles?: number;
  truncated: boolean;
}

export interface DaemonGitConflictPreflightRequestOptions {
  method: 'GET';
  timeoutMs?: number;
  mode: 'rest';
  signal?: AbortSignal;
}

export function buildWorkspaceGitConflictPreflightRequest(
  options?: DaemonGitConflictPreflightOptions,
): [
  path: string,
  label: string,
  opts: DaemonGitConflictPreflightRequestOptions,
] {
  const params = new URLSearchParams();
  if (options?.sessionId !== undefined)
    params.set('sessionId', options.sessionId);
  if (options?.baseRef !== undefined) params.set('baseRef', options.baseRef);
  const qs = params.toString();
  return [
    qs ? `/git/conflict-preflight?${qs}` : '/git/conflict-preflight',
    'GET /workspaces/:workspace/git/conflict-preflight',
    {
      method: 'GET',
      mode: 'rest',
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    },
  ];
}
